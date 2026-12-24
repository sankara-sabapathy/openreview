/**
 * Scoring for the bug benchmark (benchmark/cases). Pure: no I/O, no network,
 * so the matching rules are unit-tested and a saved run can be re-scored
 * without spending provider budget.
 */
import { addUsage, formatTokens, uncachedInput, type TokenUsage, type Usage } from "./providers.js";

export type Severity = "high" | "medium" | "suggestion";

/** Token/call accounting for one benchmark case. `known` counts calls whose
 * provider reported usage; unknown calls are never treated as zero spend. */
export type CaseUsage = {
  calls: number;
  known: number;
  tokens: TokenUsage | null;
};

export function mergeCaseUsage(usages: CaseUsage[]): CaseUsage {
  let calls = 0;
  let known = 0;
  let tokens: Usage = null;
  for (const u of usages) {
    calls += u.calls;
    known += u.known;
    tokens = addUsage(tokens, u.tokens);
  }
  return { calls, known, tokens };
}

/** One seeded bug. `lines` are new-file line numbers, inclusive. */
export type ExpectedBug = {
  id: string;
  file: string;
  lines: [number, number];
  severity: Exclude<Severity, "suggestion">;
  summary: string;
  /** Used only for findings that carry no line number. */
  keywords: string[];
};

export type BenchCase = {
  id: string;
  language: string;
  description: string;
  /** Empty for clean cases: every finding on them is a false positive. */
  bugs: ExpectedBug[];
};

/** The subset of a reviewer Finding the scorer reads. */
export type ScoredFinding = {
  file: string;
  line?: number;
  severity: Severity;
  comment: string;
};

export type ScoreOptions = {
  /** Lines of slack around a bug's range (models often point one line off). */
  tolerance: number;
  /** Findings below this severity are dropped before scoring. */
  minSeverity: Severity;
};

export const DEFAULT_SCORE_OPTIONS: ScoreOptions = { tolerance: 3, minSeverity: "suggestion" };

const RANK: Record<Severity, number> = { high: 0, medium: 1, suggestion: 2 };

/**
 * Does `f` point at `bug`? Same file, and either a line inside the bug's range
 * (± tolerance) or, when the model gave no line, a keyword in the comment.
 * A finding with a line far from the bug never matches on keywords alone:
 * "SQL injection on line 40" is not credit for a bug on line 14.
 */
export function findingMatchesBug(f: ScoredFinding, bug: ExpectedBug, tolerance: number): boolean {
  if (!samePath(f.file, bug.file)) return false;
  if (typeof f.line === "number" && f.line > 0) {
    return f.line >= bug.lines[0] - tolerance && f.line <= bug.lines[1] + tolerance;
  }
  const text = f.comment.toLowerCase();
  return bug.keywords.some((k) => text.includes(k.toLowerCase()));
}

/** Models sometimes echo the diff header's `b/` (or a `./`) on the path. Only
 * the finding's side is lenient: a case whose real top-level directory is
 * `a/` or `b/` still matches exactly. */
function samePath(found: string, expected: string): boolean {
  const clean = (p: string) => p.replace(/^(\.\/)+/, "");
  const f = clean(found);
  const e = clean(expected);
  return f === e || f.replace(/^[ab]\//, "") === e;
}

export type CaseScore = {
  id: string;
  bugs: number;
  findings: number;
  /** Bugs found (each counted once). */
  tp: number;
  /** Findings that match no seeded bug. */
  fp: number;
  /** Bugs nobody found. */
  fn: number;
  /** Extra findings on a bug already credited: neither TP nor FP. */
  duplicates: number;
  found: string[];
  missed: string[];
  falsePositives: ScoredFinding[];
  /** Attached by the runner from provider usage; absent on old replay files. */
  usage?: CaseUsage;
};

/**
 * Score one case. Findings are assigned to bugs by maximum bipartite matching,
 * so one vague finding that touches two adjacent bugs cannot starve the
 * precise finding for the second one.
 */
export function scoreCase(c: BenchCase, findings: ScoredFinding[], opts: ScoreOptions = DEFAULT_SCORE_OPTIONS): CaseScore {
  const kept = findings.filter((f) => RANK[f.severity] <= RANK[opts.minSeverity]);
  const candidates = kept.map((f) => c.bugs.map((b, j) => (findingMatchesBug(f, b, opts.tolerance) ? j : -1)).filter((j) => j >= 0));
  const owner: number[] = new Array(c.bugs.length).fill(-1);
  const tryAssign = (i: number, seen: boolean[]): boolean => {
    for (const j of candidates[i]) {
      if (seen[j]) continue;
      seen[j] = true;
      if (owner[j] === -1 || tryAssign(owner[j], seen)) {
        owner[j] = i;
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < kept.length; i++) tryAssign(i, new Array(c.bugs.length).fill(false));

  const assigned = new Set(owner.filter((i) => i >= 0));
  const falsePositives: ScoredFinding[] = [];
  let duplicates = 0;
  kept.forEach((f, i) => {
    if (assigned.has(i)) return;
    if (candidates[i].length > 0) duplicates++;
    else falsePositives.push(f);
  });
  const found = c.bugs.filter((_, j) => owner[j] >= 0).map((b) => b.id);
  const missed = c.bugs.filter((_, j) => owner[j] < 0).map((b) => b.id);
  return {
    id: c.id,
    bugs: c.bugs.length,
    findings: kept.length,
    tp: found.length,
    fp: falsePositives.length,
    fn: missed.length,
    duplicates,
    found,
    missed,
    falsePositives,
  };
}

export type Totals = {
  cases: number;
  bugs: number;
  findings: number;
  tp: number;
  fp: number;
  fn: number;
  duplicates: number;
  /** Null when there were no non-duplicate findings: precision is undefined, not 0 or 1. */
  precision: number | null;
  /** Null when the cases seed no bugs. */
  recall: number | null;
  f1: number | null;
  /** False positives on cases with no seeded bugs. */
  cleanCaseFalsePositives: number;
  /** Token/call accounting across all cases; calls is 0 for old score-only callers. */
  usage: CaseUsage;
};

export function totals(scores: CaseScore[]): Totals {
  const sum = (k: "bugs" | "findings" | "tp" | "fp" | "fn" | "duplicates") => scores.reduce((n, s) => n + s[k], 0);
  const tp = sum("tp");
  const fp = sum("fp");
  const bugs = sum("bugs");
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = bugs > 0 ? tp / bugs : null;
  // P = R = 0 is a defined (bad) score, not an undefined one.
  const f1 = precision === null || recall === null ? null : precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    cases: scores.length,
    bugs,
    findings: sum("findings"),
    tp,
    fp,
    fn: sum("fn"),
    duplicates: sum("duplicates"),
    precision,
    recall,
    f1,
    cleanCaseFalsePositives: scores.filter((s) => s.bugs === 0).reduce((n, s) => n + s.fp, 0),
    usage: mergeCaseUsage(scores.map((s) => s.usage ?? { calls: 0, known: 0, tokens: null })),
  };
}

const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);

/** Markdown report: per-case quality table, totals, then token usage. */
export function renderReport(scores: CaseScore[], t: Totals, notes: string[] = []): string {
  const rows = scores.map(
    (s) =>
      `| ${s.id} | ${s.bugs} | ${s.findings} | ${s.tp} | ${s.fp} | ${s.fn} | ${s.missed.join(", ") || "—"} |`
  );
  const lines = [
    "| case | bugs | findings | TP | FP | FN | missed |",
    "|---|---:|---:|---:|---:|---:|---|",
    ...rows,
    "",
    `**Precision ${pct(t.precision)}** (${t.tp}/${t.tp + t.fp}) · **Recall ${pct(t.recall)}** (${t.tp}/${t.bugs}) · F1 ${pct(t.f1)}`,
    `${t.cases} cases, ${t.findings} findings, ${t.duplicates} duplicate(s) not counted, ${t.cleanCaseFalsePositives} false positive(s) on clean cases.`,
  ];
  const usageScores = scores.filter((s) => s.usage && s.usage.calls > 0);
  if (usageScores.length > 0) {
    const n = (v: number | undefined) => formatTokens(v ?? 0);
    const tokPerTp = (tokens: TokenUsage | null, tp: number) =>
      tokens && tp > 0 ? formatTokens(Math.round((tokens.in + tokens.out) / tp)) : "—";
    lines.push(
      "",
      "## Usage (tokens)",
      "",
      "| case | calls | uncached in | cache read | cache write | out | reasoning | tok/TP |",
      "|---|---:|---:|---:|---:|---:|---:|---:|"
    );
    for (const s of usageScores) {
      const u = s.usage!;
      const x = u.tokens;
      lines.push(
        `| ${s.id} | ${u.calls} | ${x ? formatTokens(uncachedInput(x)) : "—"} | ${x ? n(x.cacheRead) : "—"} | ` +
          `${x ? n(x.cacheWrite) : "—"} | ${x ? formatTokens(x.out) : "—"} | ${x ? n(x.reasoning) : "—"} | ${tokPerTp(x, s.tp)} |`
      );
    }
    const x = t.usage.tokens;
    lines.push(
      `| **Total** | ${t.usage.calls} | ${x ? formatTokens(uncachedInput(x)) : "—"} | ${x ? n(x.cacheRead) : "—"} | ` +
        `${x ? n(x.cacheWrite) : "—"} | ${x ? formatTokens(x.out) : "—"} | ${x ? n(x.reasoning) : "—"} | ${tokPerTp(x, t.tp)} |`,
      "",
      `${t.usage.known}/${t.usage.calls} call(s) reported usage` +
        (t.usage.known < t.usage.calls ? "; calls that omitted usage are unknown, not zero." : ".")
    );
  }
  lines.push(...notes.map((n) => `> ${n}`));
  return lines.join("\n");
}

/** Validate a parsed case.json; throws naming the case and the field. */
export function parseCase(raw: any, where: string): BenchCase {
  const fail = (msg: string): never => {
    throw new Error(`${where}: ${msg}`);
  };
  if (!raw || typeof raw !== "object") fail("not a JSON object");
  if (typeof raw.id !== "string" || !raw.id) fail("missing id");
  if (!Array.isArray(raw.bugs)) fail("bugs must be an array");
  const ids = new Set<string>();
  for (const b of raw.bugs) {
    if (typeof b.id !== "string" || !b.id) fail("a bug is missing id");
    if (ids.has(b.id)) fail(`duplicate bug id ${b.id}`);
    ids.add(b.id);
    if (typeof b.file !== "string" || !b.file) fail(`${b.id}: missing file`);
    if (!Array.isArray(b.lines) || b.lines.length !== 2 || !b.lines.every((n: unknown) => Number.isInteger(n) && (n as number) > 0) || b.lines[0] > b.lines[1])
      fail(`${b.id}: lines must be [start, end] with 1 <= start <= end`);
    if (b.severity !== "high" && b.severity !== "medium") fail(`${b.id}: severity must be high or medium`);
    if (!Array.isArray(b.keywords) || b.keywords.length === 0 || !b.keywords.every((k: unknown) => typeof k === "string" && k.trim() !== ""))
      fail(`${b.id}: keywords must be a non-empty array of non-empty strings`);
  }
  return {
    id: raw.id,
    language: String(raw.language ?? ""),
    description: String(raw.description ?? ""),
    bugs: raw.bugs,
  };
}
