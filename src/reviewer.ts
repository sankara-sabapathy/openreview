export function matchesAny(path: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => matchGlob(path, p));
}

// Minimal glob: supports **, *, exact. Good enough for path scoping without deps.
export function matchGlob(path: string, pattern: string): boolean {
  if (pattern === "**" || pattern === "**/**") return true;
  const segs = pattern.split("/");
  let rx = "";
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const last = i === segs.length - 1;
    if (seg === "**") {
      // A whole `**` segment means "zero or more path segments", so `**/*.ts`
      // matches BOTH `main.ts` and `src/a/b.ts`. Emitting `.*` here instead
      // required a following "/", which silently dropped every root-level file
      // (issue #48).
      rx += last ? ".*" : "(?:[^/]+/)*";
      continue;
    }
    // Inside a segment, `**` keeps its legacy "crosses directories" meaning
    // (`**.lock` still matches `sub/dir/x.lock`, as shipped configs rely on)
    // and a lone `*` stays within one segment.
    const body = seg
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      // split/join (not sequential replaces): substituting `**` -> `.*` first
      // would let the single-star pass rewrite the `*` inside that `.*`.
      .split("**")
      // `?` is one character within a segment. Left unescaped it reached the
      // RegExp as a quantifier: `src/?.ts` threw "Nothing to repeat" and
      // crashed the whole run, and `a?b` matched `b`.
      .map((part) => part.replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]"))
      .join(".*");
    rx += `(?:${body})`;
    if (!last) rx += "/";
  }
  return new RegExp(`^${rx}$`).test(path);
}

export function filterIgnored(files: string[], ignore: string[]): string[] {
  if (!ignore.length) return files;
  return files.filter((f) => !ignore.some((p) => matchGlob(f, p)));
}

/** One file's slice of a unified diff, as GitHub returns it. */
export type DiffFile = { file: string; patch: string };

/**
 * Cheap prompt-injection tripwire (issue #58a). The diff is untrusted
 * PR-author text inside every agent prompt; instruction-shaped lines get
 * flagged in the logs and the sticky so a human sees them. Heuristic, not
 * a block: a flagged line is still reviewed as code.
 */
const INJECTION_RES = [
  /\bignore\s+(all\s+)?(previous|prior|above|all)\s+instructions?\b/i,
  /\bdisregard\b[^\n]{0,80}\binstructions?\b/i,
  /\byou are now\b/i,
];

export function scanPromptInjection(diff: string, cap = 5): string[] {
  const hits: string[] = [];
  for (const line of diff.split("\n")) {
    const t = /^[+\- ]/.test(line) ? line.slice(1).trim() : line.trim();
    if (t && INJECTION_RES.some((re) => re.test(t))) {
      hits.push(t.slice(0, 120));
      if (hits.length >= cap) break;
    }
  }
  return hits;
}

/**
 * Render the previous round's open findings for an incremental review
 * prompt (issue #18). Numbered, capped, locations flagged as stale: line
 * numbers refer to the OLD head and may have shifted, so agents must match
 * by file and issue, never by exact line. Callers treat unlisted remainder
 * as still open (fail-safe: only an explicit "fixed" label resolves).
 */
export const PRIOR_FINDINGS_CAP = 20;

export function renderPriorReview(
  findings: { file: string; line?: number; severity: string; category: string; comment: string }[]
): { block: string; shown: number; total: number } {
  const shown = findings.slice(0, PRIOR_FINDINGS_CAP);
  const lines = shown.map((f, i) => {
    const at = f.line !== undefined ? `:${f.line}` : "";
    return `P${i + 1}. [${f.severity}] ${f.file}${at} (${f.category}) — ${f.comment.replace(/\s+/g, " ").slice(0, 300)}`;
  });
  lines.unshift("Prior round's open findings (OLD head line numbers - locations may have shifted, match by file and issue):");
  if (findings.length > shown.length) {
    lines.push(`(+${findings.length - shown.length} more prior findings not shown; treat them as still open.)`);
  }
  return { block: lines.join("\n"), shown: shown.length, total: findings.length };
}

const normHead = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 60);

/**
 * Link this round's findings back to the prior round's (issue #18).
 * A carried finding is "fixed" only when an agent explicitly labeled a
 * matching finding fixed AND no agent reports it open/new: disagreement
 * resolves toward open, and an unmentioned prior finding stays open
 * (fail-safe — an incremental diff cannot prove a negative). Matching is
 * same-file plus close line (±5, tolerating shifted hunks) or equal
 * comment head, falling back to comment head alone for line-less findings.
 * Unmatched current findings are new by definition: the review can only
 * validate what the previous round recorded.
 */
export function matchCarriedFindings<
  P extends { file: string; line?: number; comment: string },
  C extends { file: string; line?: number; comment: string; status?: "fixed" | "open" | "new" },
>(
  prior: P[],
  current: C[]
): { fixed: P[]; open: P[]; unverified: P[]; fresh: C[]; confirmed: C[]; resolved: C[] } {
  const used = new Set<number>();
  const fixed: P[] = [];
  const open: P[] = [];
  const unverified: P[] = [];
  const confirmed: C[] = [];
  const resolved: C[] = [];
  for (const p of prior) {
    const hits = current
      .map((c, i) => ({ c, i }))
      .filter(
        ({ c, i }) =>
          !used.has(i) &&
          c.file === p.file &&
          (p.line !== undefined && c.line !== undefined
            ? Math.abs(p.line - c.line) <= 5
            : normHead(p.comment) === normHead(c.comment))
      );
    if (hits.length === 0) {
      open.push(p);
      unverified.push(p);
      continue;
    }
    const anyOpen = hits.some(({ c }) => (c.status ?? "new") !== "fixed");
    for (const { c, i } of hits) {
      used.add(i);
      ((c.status ?? "new") === "fixed" ? resolved : confirmed).push(c);
    }
    (anyOpen ? open : fixed).push(p);
  }
  const fresh = current
    .filter((_, i) => !used.has(i))
    .map((c) => ((c.status ?? "new") === "fixed" ? { ...c, status: "new" as const } : c));
  return { fixed, open, unverified, fresh, confirmed, resolved };
}

/**
 * Split a multi-file unified diff into per-file patches (issue #47).
 * GitHub hands us one blob built as
 *   --- a/<file>\n+++ b/<file>\n<patch>
 * so the `+++ b/` header is the reliable boundary: every line inside a patch
 * body starts with ' ', '+' or '-', so no body line can itself start with
 * `+++ b/` — an added line reading `+++ b/x` is written `++++ b/x` and a
 * context line carries a leading space.
 *
 * A file whose content legitimately contains that sequence cannot be
 * represented — no caller builds such a diff, so this is a documented
 * limitation rather than a guess.
 */
export function splitDiff(diff: string): DiffFile[] {
  const out: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let curBody: string[] = [];
  const flush = () => {
    if (cur && curBody.length) {
      const body = curBody.join("\n");
      // Patch lines only (skip the ---/+++ headers we consumed).
      if (body.startsWith("@@") || body.startsWith("+") || body.startsWith("-")) {
        out.push({ file: cur.file, patch: body });
      }
    }
    cur = null;
    curBody = [];
  };
  for (const rawLine of diff.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.startsWith("+++ b/")) {
      flush();
      cur = { file: line.slice(6).trim(), patch: "" };
      continue;
    }
    if (cur && !line.startsWith("--- a/")) curBody.push(line);
  }
  flush();
  return out;
}

/**
 * The diff restricted to `files`, with an honest manifest header.
 *
 * `if_paths` used to only decide *whether* a review ran: agents always received
 * the entire PR diff, so a review scoped to `src/**` still saw (and paid for,
 * and could comment on) the website/ and dist/ changes (issue #47).
 */
export function scopeDiff(files: string[], parsed: DiffFile[], totalInScope: number): string {
  const wanted = new Set(files);
  const picked = parsed.filter((p) => wanted.has(p.file));
  const body = picked.map((p) => `--- a/${p.file}\n+++ b/${p.file}\n${p.patch}`).join("\n\n");
  if (totalInScope <= 0 || picked.length === totalInScope) return body;
  const omitted = totalInScope - picked.length;
  if (picked.length === 0) {
    // Should not happen when fileNames and the diff come from the same call, so
    // say so plainly instead of telling the model to judge an empty prompt.
    return (
      `# OpenReview scope note: NO patch text is available for the ${totalInScope} in-scope ` +
      `changed file(s) this review matched (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}). ` +
      `They may be binary or too large for GitHub to render. Report no findings rather than guessing.`
    );
  }
  return (
    `${body}\n\n# OpenReview scope note: ${picked.length} of ${totalInScope} in-scope changed ` +
    `file(s) are included, matched against if_paths. ${omitted} omitted. Judge only the ` +
    `files above.`
  );
}

/**
 * Review priority for one changed path: 0 = source and everything else,
 * 1 = docs, 2 = low-value lockfiles/build output/vendored files.
 */
export function diffFilePriority(file: string): 0 | 1 | 2 {
  const base = (file.split("/").pop() ?? file).toLowerCase();
  const under = (dir: string) => file.startsWith(`${dir}/`) || file.includes(`/${dir}/`);
  if (
    base === "package-lock.json" ||
    base === "npm-shrinkwrap.json" ||
    base === "yarn.lock" ||
    base === "pnpm-lock.yaml" ||
    base === "go.sum" ||
    base.endsWith(".lock") ||
    /\.min\.(?:js|css)$/.test(base) ||
    base.endsWith(".map") ||
    base.endsWith(".snap") ||
    ["dist", "build", "vendor", "node_modules"].some(under)
  ) {
    return 2;
  }
  if (/\.(?:md|mdx|rst|txt)$/.test(base) || ["docs", "website"].some(under)) return 1;
  return 0;
}

/**
 * Split a scoped diff's files into batches that each fit `maxChars` (each
 * file costs its `--- a/... +++ b/... patch` text plus a 2-char separator).
 * Files are ranked source/all (0), docs (1), then low-value files like
 * lockfiles and build output (2), stable within each group, and packed
 * first-fit in ranked order. Files past `maxBatches` go to `leftOut`, which
 * the sticky comment names; an oversized file that gets its own batch is
 * also listed in `oversized` because the agent will cut inside it. When
 * everything fits in one batch, files keep their original `files` order so
 * small PRs send exactly the same diff as before.
 */
export function planDiffBatches(
  files: string[],
  parsed: DiffFile[],
  maxChars: number,
  maxBatches: number
): { batches: string[][]; leftOut: string[]; oversized: string[] } {
  const byFile = new Map(parsed.map((p) => [p.file, p]));
  const entries = files
    .filter((file) => byFile.has(file))
    .map((file) => {
      const p = byFile.get(file)!;
      return { file, size: `--- a/${file}\n+++ b/${file}\n${p.patch}`.length + 2 };
    });
  if (entries.length === 0) return { batches: [], leftOut: [], oversized: [] };
  const total = entries.reduce((sum, e) => sum + e.size, 0);
  if (maxBatches >= 1 && total <= maxChars) {
    return { batches: [entries.map((e) => e.file)], leftOut: [], oversized: [] };
  }
  const ranked = [...entries].sort(
    (a, b) => diffFilePriority(a.file) - diffFilePriority(b.file)
  );
  const batches: string[][] = [];
  const used: number[] = [];
  const leftOut: string[] = [];
  const oversized: string[] = [];
  for (const e of ranked) {
    if (e.size > maxChars) {
      if (batches.length < maxBatches) {
        batches.push([e.file]);
        used.push(e.size);
        oversized.push(e.file);
      } else {
        leftOut.push(e.file);
      }
      continue;
    }
    let placed = false;
    for (let i = 0; i < batches.length; i++) {
      if (used[i] + e.size <= maxChars) {
        batches[i].push(e.file);
        used[i] += e.size;
        placed = true;
        break;
      }
    }
    if (placed) continue;
    if (batches.length < maxBatches) {
      batches.push([e.file]);
      used.push(e.size);
    } else {
      leftOut.push(e.file);
    }
  }
  return { batches, leftOut, oversized };
}

/**
 * Commentable line ranges of a unified patch, in new-file coordinates
 * (issue #53). GitHub only accepts inline comments on lines that are part of
 * the diff, so a model-invented line number must be checked against these —
 * otherwise one bad position 422s the whole `createReview` batch and every
 * finding is lost. Parsed from `@@ -a,b +c,d @@` headers; a `+c,0` hunk
 * (pure deletion) contributes no commentable lines.
 */
export function parseHunkRanges(patch: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const line of patch.split("\n")) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const len = m[2] === undefined ? 1 : Number(m[2]);
    if (len > 0) out.push({ start, end: start + len - 1 });
  }
  return out;
}

/** True when `line` falls inside any commentable range. */
export function lineInRanges(line: number, ranges: { start: number; end: number }[]): boolean {
  return ranges.some((r) => line >= r.start && line <= r.end);
}

/** Findings that can be merged by dedupeFindings: identity plus the fields
 * a merge combines (agents, providers, confidence, severity). */
export type MergeableFinding = {
  file: string;
  line?: number;
  comment: string;
  severity: "high" | "medium" | "suggestion";
  confidence: number;
  agent: string;
  provider: string;
  model: string;
  voters?: string[];
};

const DEDUPE_JACCARD = 0.8;

function commentTokens(s: string): Set<string> {
  return new Set(s.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 3));
}

function tokenJaccard(a: Set<string>, b: Set<string>): number {
  // No qualifying tokens on either side is no signal, not a perfect match:
  // identical comments already merge via the exact-equality fast path.
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

const SEVERITY_RANK = { high: 0, medium: 1, suggestion: 2 } as const;

/**
 * Near-duplicate merging (issue #56). Exact duplicates collapse with
 * combined attribution, and same-file/same-line findings whose comments
 * are near-identical (token-set Jaccard >= 0.8) merge into one row
 * attributed to every reporting agent (confidence = max, severity = max),
 * so two agents confirming one bug render once instead of twice — and the
 * merged row keeps voting in each source provider's ballot via `voters`.
 * Two genuinely different findings that merely share an 80-char comment
 * prefix no longer collapse (the old key), and findings on different lines
 * never merge even when the prose matches (repeated code patterns are
 * distinct bugs until proven otherwise).
 */
export function dedupeFindings<T extends MergeableFinding>(findings: T[]): T[] {
  const out: T[] = [];
  const toks: Set<string>[] = [];
  for (const f of findings) {
    let at = -1;
    for (let i = 0; i < out.length; i++) {
      const o = out[i];
      if (o.file !== f.file || (o.line ?? -1) !== (f.line ?? -1)) continue;
      if (o.comment === f.comment || tokenJaccard(toks[i], commentTokens(f.comment)) >= DEDUPE_JACCARD) {
        at = i;
        break;
      }
    }
    if (at < 0) {
      out.push(f);
      toks.push(commentTokens(f.comment));
      continue;
    }
    const o = out[at];
    const agents = [...new Set([...o.agent.split("+"), ...f.agent.split("+")])];
    const voters = [...new Set([...(o.voters ?? [o.provider]), ...(f.voters ?? [f.provider])])];
    out[at] = {
      ...o,
      severity: SEVERITY_RANK[o.severity] <= SEVERITY_RANK[f.severity] ? o.severity : f.severity,
      confidence: Math.max(o.confidence, f.confidence),
      agent: agents.join("+"),
      voters,
    };
    toks[at] = new Set([...toks[at], ...commentTokens(f.comment)]);
  }
  return out;
}

/**
 * Drop findings on files outside the review's scope (issue #56, field
 * validation). Model output is untrusted: a finding on a file the review
 * was never sent must neither show nor vote. Dropped findings are returned
 * (not silently lost) so the caller can name them in the logs.
 */
export function validateFindingFiles<T extends { file: string; comment: string }>(
  findings: T[],
  scopedFiles: string[]
): { visible: T[]; dropped: T[] } {
  const allowed = new Set(scopedFiles);
  const visible: T[] = [];
  const dropped: T[] = [];
  for (const f of findings) (allowed.has(f.file) ? visible : dropped).push(f);
  return { visible, dropped };
}

/**
 * Group findings into one ballot per agent (issue #56a). A finding merged
 * from several agents' reports (agent "sec+corr") counts in each source
 * agent's ballot, so `strategy: all | majority` resolves real multi-agent
 * disagreement instead of degenerating to a single voter when every agent
 * shares one provider. The old per-provider grouping collapsed main and all
 * subagents on the same transport into one ballot.
 */
export function groupByAgent<T extends { agent: string }>(findings: T[]): Map<string, T[]> {
  const by = new Map<string, T[]>();
  for (const f of findings) {
    const agents = f.agent
      .split("+")
      .map((a) => a.trim())
      .filter(Boolean);
    for (const a of agents.length > 0 ? agents : [f.agent]) {
      const list = by.get(a) ?? [];
      list.push(f);
      by.set(a, list);
    }
  }
  return by;
}

/**
 * One verdict per agent that reviewed (issue #56a). Every voter gets a
 * ballot, including agents that reported nothing: a clean look is an
 * approving ballot. Building ballots from groupByAgent alone left those
 * agents out, so `strategy: all` and `majority` only ever counted agents
 * that found something, and one agent's finding decided the review.
 * Agents named on findings but missing from `voters` still vote.
 */
export function agentBallots<T extends { agent: string; severity: "high" | "medium" | "suggestion" }>(
  voters: string[],
  findings: T[],
  mode: Verdict,
  minSeverity: "suggestion" | "medium" | "high"
): Map<string, Verdict> {
  const byAgent = groupByAgent(findings);
  // Trimmed like groupByAgent trims finding attributions, or " a" and "a"
  // would be two ballots, one of them an empty approve.
  const names = [...new Set([...voters.map((v) => v.trim()).filter(Boolean), ...byAgent.keys()])];
  return new Map(names.map((n) => [n, decideReviewVerdict(mode, minSeverity, byAgent.get(n) ?? [])] as const));
}

const ESCALATE_TO: Record<string, "high" | "medium" | "suggestion"> = {
  suggestion: "medium",
  medium: "high",
  high: "high",
};

/**
 * Consensus escalation (issue #56c): a finding confirmed by >=2 independent
 * agents (merged attribution from dedupe or synthesis) escalates one
 * severity level before verdict math. Two independent agents agreeing is a
 * stronger signal than one. Returns the escalated list plus the count, so
 * callers can log what changed. Single-agent findings pass through
 * untouched; already-high findings stay high.
 */
export function escalateConsensus<T extends { agent: string; severity: "high" | "medium" | "suggestion" }>(
  findings: T[]
): { findings: T[]; escalated: number } {
  let escalated = 0;
  const out = findings.map((f) => {
    const distinct = new Set(
      f.agent
        .split("+")
        .map((a) => a.trim())
        .filter(Boolean)
    );
    if (distinct.size < 2 || f.severity === "high") return f;
    escalated++;
    return { ...f, severity: ESCALATE_TO[f.severity] };
  });
  return { findings: out, escalated };
}

/**
 * Drop findings matching decided-item patterns (rebutted items that must not
 * resurrect). Each pattern is a case-insensitive regex against
 * "<file> <comment>". Runs after dedupe, before noise controls and verdict
 * math - suppressed findings neither show nor vote.
 */
export function applySuppression<T extends { file: string; comment: string }>(
  findings: T[],
  patterns: string[]
): { visible: T[]; suppressed: number } {
  if (patterns.length === 0) return { visible: findings, suppressed: 0 };
  const res = patterns.map((s) => new RegExp(s, "i"));
  const visible = findings.filter((f) => !res.some((re) => re.test(`${f.file} ${f.comment}`)));
  return { visible, suppressed: findings.length - visible.length };
}

/**
 * A review where only some agents produced a usable result must not report a
 * clean pass: we did not get the whole picture (issue #46). Blocking verdicts
 * are preserved — a degraded review can still escalate.
 */
export function applyDegradedFloor(verdict: Verdict, counted: number, total: number): Verdict {
  if (counted <= 0 || counted >= total) return verdict;
  return verdict === "approve" ? "comment" : verdict;
}

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Verdict = "approve" | "comment" | "request_changes";

export type NoiseProfile = "quiet" | "balanced" | "assertive";

// Presets for noise control. balanced ≈ historical behavior (no effective
// filtering: floor 0, cap above the display limits). Severity stays owned by
// verdict.min_severity; profiles only add confidence + cap.
export const NOISE_PRESETS: Record<NoiseProfile, { min_confidence: number; max_findings: number }> = {
  quiet: { min_confidence: 0.85, max_findings: 3 },
  balanced: { min_confidence: 0, max_findings: 50 },
  assertive: { min_confidence: 0, max_findings: 100 },
};

export type NoiseSettings = {
  min_confidence: number;
  max_findings: number;
};

export function resolveNoise(opts: {
  profile?: NoiseProfile;
  min_confidence?: number;
  max_findings?: number;
}): NoiseSettings {
  const preset = NOISE_PRESETS[opts.profile ?? "balanced"];
  return {
    min_confidence: opts.min_confidence ?? preset.min_confidence,
    max_findings: opts.max_findings ?? preset.max_findings,
  };
}

export function applyNoiseControls<T extends { confidence: number; severity: string }>(
  findings: T[],
  settings: NoiseSettings
): { visible: T[]; dropped: number } {
  const kept = findings.filter((f) => (f.confidence ?? 0.7) >= settings.min_confidence);
  const rank: Record<string, number> = { high: 0, medium: 1, suggestion: 2 };
  kept.sort(
    (a, b) => rank[a.severity] - rank[b.severity] || (b.confidence ?? 0.7) - (a.confidence ?? 0.7)
  );
  const visible = kept.slice(0, Math.max(1, settings.max_findings));
  return { visible, dropped: findings.length - visible.length };
}

export function decideReviewVerdict(
  mode: Verdict,
  minSeverity: "suggestion" | "medium" | "high",
  findings: { severity: "high" | "medium" | "suggestion" }[]
): Verdict {
  const rank = { suggestion: 0, medium: 1, high: 2 } as const;
  const need = rank[minSeverity];
  const hasBlocking = findings.some((f) => rank[f.severity] >= need);
  if (!hasBlocking) return "approve";
  return mode;
}

/**
 * Combine per-review verdicts (issue #45). Fail-closed: without a quorum of
 * approvals the result is the most severe verdict on the table, so a lone
 * `request_changes` is never outvoted into `approve` and the result never
 * depends on the order reviews were declared in.
 * - any_blocking / max_severity: most severe verdict wins (max_severity is a
 *   documented alias — both are the same operation on verdict enums).
 * - majority: `approve` iff a quorum (> half) approved — which is the whole
 *   point of opting into `majority`, so 3 approvals DO outvote 1 request_changes
 *   here. Without that quorum the most severe verdict wins, and ties never
 *   resolve toward `approve`. Before this rule, ['approve','comment',
 *   'request_changes'] resolved to `approve`.
 */
export function combineVerdicts(
  verdicts: Verdict[],
  strategy: "any_blocking" | "max_severity" | "majority"
): Verdict {
  if (verdicts.length === 0) return "comment";
  const rank: Record<Verdict, number> = { approve: 0, comment: 1, request_changes: 2 };
  const mostSevere = () =>
    verdicts.reduce((a, b) => (rank[b] > rank[a] ? b : a), verdicts[0]);
  if (strategy === "majority") {
    const approvals = verdicts.filter((v) => v === "approve").length;
    // Quorum rule: without a real majority of approvals, `approve` is unreachable.
    if (approvals * 2 > verdicts.length) return "approve";
    return mostSevere();
  }
  return mostSevere();
}

type Semver = [number, number, number];

function parseSemver(s: string): Semver | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(s.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmpSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// Per-review agent ballots (issues #12, #56a). Each agent casts one ballot:
// its own verdict over its own findings. A merged finding votes in each
// contributing agent's ballot.
// - any: most severe ballot wins (identical to the old pooled behavior).
// - all: unanimous to escalate (minimum severity wins).
// - majority: median ballot; even-count ties break toward more severe.
export function combineBallots(
  ballots: Verdict[],
  strategy: "any" | "all" | "majority"
): Verdict {
  if (ballots.length === 0) return "approve";
  if (ballots.length === 1) return ballots[0];
  const rank = { approve: 0, comment: 1, request_changes: 2 } as const;
  if (strategy === "all") {
    if (ballots.every((v) => v === "request_changes")) return "request_changes";
    if (ballots.every((v) => v !== "approve")) return "comment";
    return "approve";
  }
  if (strategy === "majority") {
    const sorted = [...ballots].sort((a, b) => rank[a] - rank[b]);
    return sorted[Math.ceil((sorted.length - 1) / 2)];
  }
  return [...ballots].sort((a, b) => rank[b] - rank[a])[0];
}

// Supports ">=1.2.3", ">1.2.3", "=1.2.3", "1.2.3", "^1.2.3", "~1.2.3".
export function satisfiesActionVersion(requires: string, running: string): boolean {
  const req = requires.trim();
  const runningV = parseSemver(running);
  if (!runningV) return true; // unknown runner version -> don't block
  const m = /^(>=|>|=|\^|~)?\s*v?(\d+\.\d+\.\d+(?:[-+].*)?)$/.exec(req);
  if (!m) return true; // unparseable constraint -> don't block (validated elsewhere)
  const floor = parseSemver(m[2]);
  if (!floor) return true;
  const op = m[1] ?? "=";
  const c = cmpSemver(runningV, floor);
  switch (op) {
    case ">": return c > 0;
    case ">=": return c >= 0;
    case "^": return c >= 0 && runningV[0] === floor[0];
    case "~": return c >= 0 && runningV[0] === floor[0] && runningV[1] === floor[1];
    default: return c === 0;
  }
}

// Best-effort running version: exact tag ref (v0.3.0) or explicit env override.
// Floating refs (v1, main) can't be resolved locally -> null means "skip the check".
export function runningActionVersion(env: NodeJS.ProcessEnv): string | null {
  if (env["OPENREVIEW_ACTION_VERSION"]) return env["OPENREVIEW_ACTION_VERSION"] as string;
  const ref = env["GITHUB_ACTION_REF"] ?? "";
  if (/^v?\d+\.\d+\.\d+/.test(ref)) return ref;
  return null;
}

/**
 * The release version the action is running as (issue #58c). The workflow
 * usually pins a floating ref (`@v1`), which `GITHUB_ACTION_REF` cannot
 * resolve — so the `requires_action` floor used to skip silently. Instead,
 * read the action's own `package.json` (present both in the marketplace
 * download and in a local `./` checkout via GITHUB_ACTION_PATH), falling
 * back to the bundle directory. No new committed artifact: release-please
 * already bumps the version, and any extra dist file would go stale on
 * every release and trip the dist-fresh check. Returns null when nothing
 * version-shaped is found — the floor keeps its old skip-if-unknown
 * behavior. Takes directories explicitly so tests can use fixtures.
 */
export function builtActionVersion(dirs: { actionPath?: string; distDir?: string }): string | null {
  for (const dir of [dirs.actionPath, dirs.distDir]) {
    if (!dir) continue;
    try {
      const pkg: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg && typeof pkg === "object" && typeof (pkg as { version?: unknown }).version === "string") {
        const v = (pkg as { version: string }).version.trim();
        if (/^v?\d+\.\d+\.\d+/.test(v)) return v;
      }
    } catch {
      // Missing or unparseable: try the next location.
    }
  }
  return null;
}
