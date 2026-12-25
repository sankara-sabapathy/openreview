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
