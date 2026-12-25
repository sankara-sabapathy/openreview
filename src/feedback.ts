/**
 * Feedback rollup and repo memory helpers (R4). Pure summarisation plus a
 * small, safe memory-file loader. Reactions are counted per bot comment;
 * generated suppression suggestions are advisory (operators copy accepted
 * patterns into .github/openreview-memory.yml).
 */
import { existsSync, readFileSync } from "node:fs";
import * as YAML from "yaml";

export type FeedbackItem = {
  kind?: "sticky" | "inline" | "answer";
  commentId: number;
  url?: string;
  file?: string;
  line?: number;
  excerpt?: string;
  counts: Record<string, number>;
};

export type FeedbackSummary = {
  reactions: number;
  positive: number;
  negative: number;
  byReaction: Record<string, number>;
  /** positive / (positive + negative); null when no thumbs signals exist. */
  acceptanceRate: number | null;
  replies: number;
  inline: { file: string; line?: number; excerpt: string; positive: number; negative: number }[];
  suggestedSuppress: string[];
};

const POSITIVE = new Set(["+1", "heart", "hooray", "rocket"]);
const NEGATIVE = new Set(["-1", "confused"]);

export function summarizeFeedback(items: FeedbackItem[], replies = 0): FeedbackSummary {
  const byReaction: Record<string, number> = {};
  let positive = 0;
  let negative = 0;
  let reactions = 0;
  const inline: FeedbackSummary["inline"] = [];
  for (const item of items) {
    let p = 0;
    let n = 0;
    for (const [key, count] of Object.entries(item.counts ?? {})) {
      if (typeof count !== "number" || count <= 0) continue;
      byReaction[key] = (byReaction[key] ?? 0) + count;
      reactions += count;
      if (POSITIVE.has(key)) {
        p += count;
        positive += count;
      } else if (NEGATIVE.has(key)) {
        n += count;
        negative += count;
      }
    }
    if (item.kind === "inline" && item.file) {
      inline.push({
        file: item.file,
        ...(item.line !== undefined ? { line: item.line } : {}),
        excerpt: (item.excerpt ?? "").replace(/\s+/g, " ").trim().slice(0, 140),
        positive: p,
        negative: n,
      });
    }
  }
  const denom = positive + negative;
  const suggestedSuppress: string[] = [];
  for (const it of inline) {
    if (it.negative > it.positive && it.excerpt.length >= 12) {
      const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const phrase = it.excerpt.slice(0, 50);
      const pattern = `^${esc(it.file)} ${esc(phrase)}`;
      if (!suggestedSuppress.includes(pattern)) suggestedSuppress.push(pattern);
    }
  }
  return {
    reactions,
    positive,
    negative,
    byReaction,
    acceptanceRate: denom > 0 ? positive / denom : null,
    replies,
    inline,
    suggestedSuppress,
  };
}

export function renderFeedbackSummary(s: FeedbackSummary): string {
  const pct = s.acceptanceRate === null ? "n/a" : `${(s.acceptanceRate * 100).toFixed(1)}%`;
  const lines = [
    "### OpenReview feedback",
    "",
    `Reactions: ${s.reactions} (${s.positive} positive, ${s.negative} negative) · acceptance ${pct} · replies ${s.replies}`,
  ];
  if (s.inline.length > 0) {
    lines.push("", "| File | Line | Positive | Negative | Excerpt |", "|---|---:|---:|---:|---|");
    for (const it of s.inline.slice(0, 20)) {
      lines.push(
        `| \`${it.file}\` | ${it.line ?? "—"} | ${it.positive} | ${it.negative} | ${it.excerpt.replace(/\|/g, "\\|")} |`
      );
    }
  }
  if (s.suggestedSuppress.length > 0) {
    lines.push(
      "",
      "Suggested suppressions for `.github/openreview-memory.yml` (review before accepting):",
      "",
      "```yaml",
      "suppress:",
      ...s.suggestedSuppress.map((p) => `  - ${JSON.stringify(p)}`),
      "```"
    );
  }
  return lines.join("\n");
}

/** Compact feedback payload emitted by the action (`outputs.feedback`). */
export type FeedbackRecord = {
  reactions?: number;
  positive?: number;
  negative?: number;
  replies?: number;
  inline?: number;
  byReaction?: Record<string, number>;
  suggestedSuppress?: string[];
};

export type FeedbackRollup = {
  runs: number;
  runsWithSignals: number;
  reactions: number;
  positive: number;
  negative: number;
  acceptanceRate: number | null;
  replies: number;
  inline: number;
  byReaction: Record<string, number>;
  suggestedSuppress: { pattern: string; runs: number }[];
};

const n = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

function asRecord(input: unknown): FeedbackRecord | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if ("feedback" in raw) return asRecord(raw.feedback);
  const hasKnown =
    "reactions" in raw ||
    "positive" in raw ||
    "negative" in raw ||
    "replies" in raw ||
    "inline" in raw ||
    "byReaction" in raw ||
    "suggestedSuppress" in raw;
  if (!hasKnown) return null;
  const byReaction: Record<string, number> = {};
  if (raw.byReaction && typeof raw.byReaction === "object" && !Array.isArray(raw.byReaction)) {
    for (const [k, v] of Object.entries(raw.byReaction as Record<string, unknown>)) {
      const count = n(v);
      if (count > 0) byReaction[k] = count;
    }
  }
  const suggestedSuppress = Array.isArray(raw.suggestedSuppress)
    ? raw.suggestedSuppress.filter((p): p is string => typeof p === "string" && p.trim() !== "")
    : [];
  return {
    reactions: n(raw.reactions),
    positive: n(raw.positive),
    negative: n(raw.negative),
    replies: n(raw.replies),
    inline: n(raw.inline),
    ...(Object.keys(byReaction).length > 0 ? { byReaction } : {}),
    suggestedSuppress,
  };
}

function collectRecords(input: unknown, out: FeedbackRecord[]): void {
  if (Array.isArray(input)) {
    for (const item of input) collectRecords(item, out);
    return;
  }
  const rec = asRecord(input);
  if (rec) out.push(rec);
}

/** Aggregate per-run feedback outputs from many runs/artifacts. Invalid shapes
 * are ignored; repeated suppression suggestions count once per run. */
export function rollupFeedback(inputs: unknown[]): FeedbackRollup {
  const records: FeedbackRecord[] = [];
  collectRecords(inputs, records);
  const byReaction: Record<string, number> = {};
  const suggestions = new Map<string, number>();
  let reactions = 0;
  let positive = 0;
  let negative = 0;
  let replies = 0;
  let inline = 0;
  let runsWithSignals = 0;
  for (const r of records) {
    const p = r.positive ?? 0;
    const neg = r.negative ?? 0;
    const re = r.reactions ?? 0;
    const rep = r.replies ?? 0;
    reactions += re;
    positive += p;
    negative += neg;
    replies += rep;
    const inlineCount = r.inline ?? 0;
    const suggestCount = (r.suggestedSuppress ?? []).length;
    inline += inlineCount;
    if (re > 0 || rep > 0 || inlineCount > 0 || suggestCount > 0) runsWithSignals++;
    for (const [k, v] of Object.entries(r.byReaction ?? {})) {
      byReaction[k] = (byReaction[k] ?? 0) + v;
    }
    for (const pattern of new Set(r.suggestedSuppress ?? [])) {
      suggestions.set(pattern, (suggestions.get(pattern) ?? 0) + 1);
    }
  }
  const denom = positive + negative;
  return {
    runs: records.length,
    runsWithSignals,
    reactions,
    positive,
    negative,
    acceptanceRate: denom > 0 ? positive / denom : null,
    replies,
    inline,
    byReaction,
    suggestedSuppress: [...suggestions.entries()]
      .map(([pattern, runs]) => ({ pattern, runs }))
      .sort((a, b) => b.runs - a.runs || a.pattern.localeCompare(b.pattern)),
  };
}

export function renderFeedbackRollup(r: FeedbackRollup): string {
  const pct = r.acceptanceRate === null ? "n/a" : `${(r.acceptanceRate * 100).toFixed(1)}%`;
  const lines = [
    "### OpenReview feedback rollup",
    "",
    `Runs: ${r.runs} (${r.runsWithSignals} with signals) · reactions: ${r.reactions} (${r.positive} positive, ${r.negative} negative) · acceptance ${pct} · replies ${r.replies} · inline signals ${r.inline}`,
  ];
  const reactions = Object.entries(r.byReaction).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (reactions.length > 0) {
    lines.push("", "| Reaction | Count |", "|---|---:|");
    for (const [key, count] of reactions) lines.push(`| ${key} | ${count} |`);
  }
  if (r.suggestedSuppress.length > 0) {
    lines.push(
      "",
      "Suggested suppressions (advisory — review before adding to `.github/openreview-memory.yml`):",
      "",
      "| Pattern | Runs |",
      "|---|---:|",
      ...r.suggestedSuppress.map((s) => `| \`${s.pattern.replace(/\|/g, "\\|")}\` | ${s.runs} |`)
    );
  }
  return lines.join("\n");
}

export type MemoryParse = { suppress: string[]; invalid: string[] };

/** Parse and validate the optional repo memory file. Only `suppress` regexes
 * are read: no free-text prompt instructions from a PR can enter the model. */
export function parseMemorySuppressions(text: string): MemoryParse {
  const out: MemoryParse = { suppress: [], invalid: [] };
  let raw: any;
  try {
    raw = YAML.parse(text);
  } catch {
    return { suppress: [], invalid: ["<invalid YAML>"] };
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.suppress)) return out;
  for (const p of raw.suppress) {
    if (typeof p !== "string" || !p.trim()) continue;
    try {
      new RegExp(p, "i");
      out.suppress.push(p);
    } catch {
      out.invalid.push(p);
    }
  }
  return out;
}

export function loadMemorySuppressions(file: string): MemoryParse & { found: boolean } {
  if (!file || !existsSync(file)) return { suppress: [], invalid: [], found: false };
  try {
    return { ...parseMemorySuppressions(readFileSync(file, "utf8")), found: true };
  } catch {
    return { suppress: [], invalid: ["<unreadable>"], found: true };
  }
}
