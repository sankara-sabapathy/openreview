import { readFileSync, readdirSync, statSync, realpathSync, type Dirent } from "node:fs";
import * as path from "node:path";
import { logInfo, logWarning } from "./logger.js";
import { matchesAny } from "./reviewer.js";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-src",
  "website/build",
  ".docusaurus",
  "coverage",
  ".next",
  "vendor",
  "__pycache__",
]);

const SKIP_EXT = new Set([
  ".lock",
  ".snap",
  ".map",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".pdf",
  ".zip",
  ".woff",
  ".woff2",
  ".ttf",
  ".ico",
]);

export type ContextMode = "auto" | "full" | "off";

/** Resolve the effective context strategy. `context_mode` wins over the legacy
 * `include_full_files` alias; with neither set, auto is the default. */
export function resolveContextMode(
  review: { context_mode?: ContextMode; include_full_files?: boolean },
  defaults: { context_mode?: ContextMode; include_full_files?: boolean }
): ContextMode {
  if (review.context_mode) return review.context_mode;
  if (defaults.context_mode) return defaults.context_mode;
  if (review.include_full_files !== undefined) return review.include_full_files ? "full" : "auto";
  if (defaults.include_full_files !== undefined) return defaults.include_full_files ? "full" : "auto";
  return "auto";
}

export type ContextInput = {
  repoRoot: string;
  scopedFiles: string[]; // changed, in-scope files for this review
  contextFiles: string[]; // extra globs from review config
  includeFullFiles: boolean;
  /** When omitted, includeFullFiles keeps its pre-auto meaning (true=full,
   * false=no changed-file content). Main/bench always pass a resolved mode. */
  mode?: ContextMode;
  /** New-file hunk line ranges per changed file (inclusive, 1-based), used by
   * auto mode to keep only enclosing functions/blocks around the change. */
  changedRanges?: ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;
  /** Deterministic analyzer evidence (exact file:line findings), budgeted like
   * any other context part. */
  extraEvidence?: string;
  maxContextChars: number;
  ignore: string[];
};

function walkFiles(root: string, ignore: string[], out: string[] = []): string[] {
  return walkInto(root, root, ignore, out);
}

function walkInto(top: string, dir: string, ignore: string[], out: string[]): string[] {
  let entries: Dirent[];
  try {
    // withFileTypes: symlink/dir/file kinds come free with the listing, so
    // one readdir replaces the old lstat + stat + stat-per-size round trips.
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    // Never descend into or through symlinks: the Dirent kind is lstat
    // information, so a symlinked intermediate directory can never escape.
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walkInto(top, full, ignore, out);
    } else if (e.isFile()) {
      // Paths are repo-relative from the walk ROOT (not the recursion level):
      // computing them against `dir` flattened every nested file to a bare
      // name, so candidate reads silently missed on any repo with
      // subdirectories (issue #55).
      const rel = path.relative(top, full).replace(/\\/g, "/");
      if (SKIP_EXT.has(path.extname(e.name))) continue;
      if (ignore.length > 0 && matchesAny(rel, ignore)) continue;
      try {
        if (statSync(full).size > 200_000) continue; // skip huge files
      } catch {
        continue;
      }
      out.push(rel);
    }
  }
  return out;
}

function readCapped(root: string, rel: string, cap: number): string | null {
  const full = path.resolve(root, rel);
  // Containment on the REAL path (resolves symlinked intermediate dirs too, and
  // the root itself — e.g. /tmp -> /private/tmp on macOS):
  // never read outside the repo (config + file list are PR-controlled).
  let realRoot: string;
  try {
    realRoot = realpathSync(path.resolve(root));
  } catch {
    return null;
  }
  let real: string;
  try {
    real = realpathSync(full);
  } catch {
    return null;
  }
  const normRoot = realRoot + path.sep;
  if (real !== realRoot && !real.startsWith(normRoot)) return null;
  try {
    const content = readFileSync(real, "utf8");
    return content.length > cap ? content.slice(0, cap) + "\n...[file truncated]" : content;
  } catch {
    return null;
  }
}

// Top-level defined names: export function|const|class|interface|type X,
// def X / class X (python), ^func X (go), ^(public|private)? (class|function) X (php/java-ish).
//
// Masked first (issue #87): a `^`-anchored scan cannot tell code from a
// multi-line template literal, so a doc example starting with `export` at
// column 0 inside backticks used to register as a defined symbol (and the
// same holds for `/* */` block comments spanning lines). Masking replaces
// those spans with spaces, keeping newlines so line structure and `^`
// anchors are unaffected. `${...}` interpolations hold real code and stay
// visible. Known gaps, unchanged from before: Python triple-quoted
// docstrings, and a backtick inside a single-line regular string (rare;
// errs toward fewer false positives).
export function maskTemplateLiterals(content: string): string {
  const out: string[] = [];
  // Only `${...}` pushes a frame (brace depth of that interpolation).
  // Backticks flip between code and template without pushing: after a
  // nested template closes, the stack top is still its interpolation.
  const stack: number[] = [];
  let inTemplate = false;
  let i = 0;
  const n = content.length;
  const blank = (ch: string) => (ch === "\n" ? "\n" : " ");
  while (i < n) {
    const ch = content[i];
    const next = i + 1 < n ? content[i + 1] : "";
    if (!inTemplate) {
      if (ch === "`") {
        inTemplate = true;
        out.push(" ");
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        out.push(" ", " ");
        i += 2;
        while (i < n && !(content[i] === "*" && content[i + 1] === "/")) {
          out.push(blank(content[i]));
          i++;
        }
        if (i < n) {
          out.push(" ", " ");
          i += 2;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        // Single-line string: copy verbatim. It cannot contain a line
        // starting at column 0, and skipping it keeps a backtick, brace,
        // or /* inside from falsely opening template/comment/brace
        // tracking (e.g. "`" in a regular string, or "}" in `${...}`).
        const quote = ch;
        out.push(ch);
        i++;
        while (i < n && content[i] !== "\n") {
          out.push(content[i]);
          if (content[i] === "\\" && i + 1 < n) {
            out.push(content[i + 1]);
            i += 2;
            continue;
          }
          i++;
          if (content[i - 1] === quote) break;
        }
        continue;
      }
      if (ch === "/" && next === "/") {
        // `//` line comment: mask to end of line. A backtick inside the
        // comment must not open template masking (dogfood on #89). Runs
        // after string skipping, so `http://...` inside quotes is safe.
        // Masking stops at the newline, so a `}` closing an interpolation
        // on a later line is still seen; a `}` after `//` on the same
        // line is a real comment and correctly ignored.
        out.push(" ", " ");
        i += 2;
        while (i < n && content[i] !== "\n") {
          out.push(" ");
          i++;
        }
        continue;
      }
      if (stack.length > 0) {
        if (ch === "{") {
          stack[stack.length - 1]++;
          out.push(ch);
          i++;
          continue;
        }
        if (ch === "}") {
          if (stack[stack.length - 1] > 0) {
            stack[stack.length - 1]--;
            out.push(ch);
            i++;
            continue;
          }
          stack.pop();
          inTemplate = true;
          out.push(ch);
          i++;
          continue;
        }
      }
      out.push(ch);
      i++;
      continue;
    }
    // Inside a template literal (or Go raw string).
    if (ch === "\\" && next !== "") {
      out.push(" ", " ");
      i += 2;
      continue;
    }
    if (ch === "`") {
      inTemplate = false;
      out.push(" ");
      i++;
      continue;
    }
    if (ch === "$" && next === "{") {
      stack.push(0);
      inTemplate = false;
      out.push(" ", " ");
      i += 2;
      continue;
    }
    out.push(blank(ch));
    i++;
  }
  return out.join("");
}

const DEF_RES = [
  /^export\s+(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
  /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
  /^(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
  /^def\s+([A-Za-z_]\w*)/gm,
  /^class\s+([A-Za-z_]\w*)/gm,
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm,
];

export function extractDefinedNames(content: string, limit = 20): string[] {
  const names = new Set<string>();
  const masked = maskTemplateLiterals(content);
  for (const re of DEF_RES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null && names.size < limit) {
      if (m[1].length >= 3) names.add(m[1]);
    }
  }
  return [...names];
}

function isCommentLine(line: string): boolean {
  // Conservative: only unambiguous full-line comments. Prefixes like # -- %
  // are deliberately NOT treated as comments (C preprocessor, --count, 100%).
  // Missing a caller for precision is worse than an extra excerpt here, so
  // Python # comments may still match — acceptable noise.
  const t = line.trimStart();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*");
}

/** Char offset where each line begins. Computed once per file content;
 * every line lookup below is a binary search instead of a full split. */
function lineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineAtStarts(starts: number[], index: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Line text without the trailing newline (keeps \r, exactly like split("\n")). */
function lineText(content: string, starts: number[], line: number): string {
  const end = line + 1 < starts.length ? starts[line + 1] - 1 : content.length;
  return content.slice(starts[line], end);
}

/** Find up to `tries` code (non-comment) matches of word, returning char indices. */
function findCodeMatches(content: string, word: RegExp, tries = 6): number[] {
  const out: number[] = [];
  const starts = lineStarts(content);
  const g = new RegExp(word.source, "g");
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = g.exec(content)) !== null && out.length < tries && guard++ < 200) {
    const line = lineAtStarts(starts, m.index);
    if (line >= 0 && !isCommentLine(lineText(content, starts, line))) out.push(m.index);
    if (m.index === g.lastIndex) g.lastIndex++; // avoid zero-width stall
  }
  return out;
}

function excerptAround(content: string, index: number, radius = 5): string {
  const starts = lineStarts(content);
  const i = lineAtStarts(starts, index);
  const lineCount = starts.length;
  const from = Math.max(0, i - radius);
  const to = Math.min(lineCount, i + radius + 1);
  const out: string[] = [];
  for (let k = from; k < to; k++) out.push(`${k + 1}: ${lineText(content, starts, k)}`);
  return out.join("\n");
}

/**
 * Repo-wide file listing + read cache, built ONCE per run and shared by every
 * review's context builder (issue #55). The walk used to repeat per review
 * and every candidate file was re-read per review; now both happen once.
 *
 * The walk-time `ignore` is a floor: a later call may narrow with its own
 * `input.ignore`, but files excluded at walk time cannot come back.
 */
export type RepoIndex = {
  root: string;
  files: string[];
  /** readCapped results keyed `${rel}|${cap}` (string|null). */
  cache: Map<string, string | null>;
};

export function buildRepoIndex(repoRoot: string, ignore: string[]): RepoIndex {
  return { root: repoRoot, files: walkFiles(repoRoot, ignore), cache: new Map() };
}

function readCached(index: RepoIndex | undefined, root: string, rel: string, cap: number): string | null {
  if (!index) return readCapped(root, rel, cap);
  const key = `${rel}|${cap}`;
  if (!index.cache.has(key)) index.cache.set(key, readCapped(root, rel, cap));
  return index.cache.get(key) ?? null;
}

/** Total bytes the caller-excerpt scan may read per buildContextBlock call
 * (issue #55). The old code read up to 400 files × 60KB ≈ 24MB per review;
 * excerpt hunting is best-effort, so cap the scan and spend the char budget
 * on excerpts that were actually found. */
export const MAX_CALLER_SCAN_BYTES = 2_000_000;

/** First pass for the legacy task only: keep auto excerpts bounded. */
const MAX_EXCERPT_LINES = 160;
const EXCERPT_HEADER_LINES = 20;

function indentOf(line: string): number {
  const ws = /^[\t ]*/.exec(line)?.[0] ?? "";
  return ws.replace(/\t/g, "  ").length;
}

function isDefinitionLine(line: string): boolean {
  const t = line.trim();
  if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) return false;
  return (
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\b/.test(t) ||
    /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(t) ||
    /^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/.test(t) ||
    /^class\s+[A-Za-z_]\w*/.test(t) ||
    /^func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(/.test(t) ||
    /^(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)+(?:[\w<>\[\],.?]+\s+)+[A-Za-z_$][\w$]*\s*\(/.test(t)
  );
}

function braceDelta(line: string): number {
  let d = 0;
  for (const ch of line) {
    if (ch === "{") d++;
    else if (ch === "}") d--;
  }
  return d;
}

/** Expand a changed hunk to the function/class/block that encloses it. This is
 * heuristic (no parser dependency): nearest definition above with compatible
 * indentation, then brace matching or indentation to its end; fallback is a
 * small ±8-line window. Context only, never used for grounding findings. */
function enclosingRange(lines: string[], start: number, end: number): [number, number] {
  const s = Math.max(1, Math.min(start, lines.length));
  const e = Math.max(s, Math.min(end, lines.length));
  const targetIndent = indentOf(lines[s - 1] ?? "");
  let def = -1;
  let defIndent = 0;
  for (let i = s - 1; i >= 0 && i >= s - 1 - 80; i--) {
    if (!isDefinitionLine(lines[i])) continue;
    const ind = indentOf(lines[i]);
    // A container definition must be shallower than the changed body; the
    // changed line itself may be the declaration (e.g. editing a signature).
    if (i === s - 1 || ind < targetIndent) {
      def = i;
      defIndent = ind;
      break;
    }
  }
  let from: number;
  let to: number;
  if (def < 0) {
    from = Math.max(0, s - 1 - 8);
    to = Math.min(lines.length - 1, e - 1 + 8);
  } else {
    from = def;
    const pyLike = /^\s*(?:async\s+)?def\s|^\s*class\s+[A-Za-z_]\w*\s*:/.test(lines[def]);
    if (pyLike) {
      to = def;
      for (let i = def + 1; i < lines.length; i++) {
        if (!lines[i].trim()) {
          to = i;
          continue;
        }
        if (indentOf(lines[i]) <= defIndent) break;
        to = i;
      }
    } else {
      let depth = 0;
      let seen = false;
      to = def;
      for (let i = def; i < lines.length && i < def + MAX_EXCERPT_LINES; i++) {
        const d = braceDelta(lines[i]);
        if (d > 0) seen = true;
        depth = Math.max(0, depth + d);
        to = i;
        if (seen && depth === 0) break;
      }
      if (!seen) to = Math.min(lines.length - 1, Math.max(e - 1, def + 8));
    }
    to = Math.max(to, e - 1);
  }
  if (to - from + 1 > MAX_EXCERPT_LINES) {
    from = Math.max(from, Math.min(s - 1 - 20, to - MAX_EXCERPT_LINES + 1));
    to = Math.min(to, from + MAX_EXCERPT_LINES - 1);
  }
  return [from + 1, to + 1];
}

/** Render line-numbered context around changed ranges, excluding lines already
 * in the diff hunks (the diff is sent separately, so repeating them is waste).
 * Overlapping blocks are merged; a short file header (imports/types) is kept
 * when the first block starts well below it. Returns null when there are no
 * usable ranges, and "" when every enclosing line is already covered by a hunk. */
function renderChangeExcerpts(
  content: string,
  ranges: ReadonlyArray<readonly [number, number]> | undefined
): string | null {
  if (!ranges || ranges.length === 0) return null;
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return "";
  const valid = ranges
    .filter((r) => r.length === 2 && Number.isFinite(r[0]) && Number.isFinite(r[1]))
    .map(([a, b]) => [Math.max(1, Math.min(a, lines.length)), Math.max(1, Math.min(b, lines.length))] as [number, number])
    .filter(([a, b]) => a <= b)
    .sort((x, y) => x[0] - y[0]);
  if (valid.length === 0) return null;
  const covered: [number, number][] = [];
  for (const r of valid) {
    const last = covered[covered.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else covered.push([r[0], r[1]]);
  }
  const isCovered = (n: number) => covered.some(([a, b]) => n >= a && n <= b);
  const selected = valid
    .map(([a, b]) => enclosingRange(lines, a, b))
    .sort((x, y) => x[0] - y[0]);
  if (selected[0][0] > EXCERPT_HEADER_LINES + 2) {
    selected.unshift([1, Math.min(EXCERPT_HEADER_LINES, lines.length)] as [number, number]);
  }
  const merged: [number, number][] = [];
  for (const r of selected) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const out: string[] = [];
  for (const [a, b] of merged) {
    let start = -1;
    let end = -1;
    const flush = () => {
      if (start < 0) return;
      out.push(`--- lines ${start}-${end} ---`);
      for (let i = start; i <= end; i++) out.push(`${i}: ${lines[i - 1]}`);
      start = -1;
      end = -1;
    };
    for (let i = a; i <= b; i++) {
      if (isCovered(i)) {
        flush();
        continue;
      }
      if (start < 0) start = i;
      end = i;
    }
    flush();
  }
  return out.join("\n");
}

/**
 * Build a <context> block: changed-file evidence + extra globs + call-site
 * excerpts for top-level symbols defined in changed files. Bounded by budget.
 *
 * Pass a RepoIndex built once per run to share the walk + reads across
 * reviews; without one a private index is built for the call (same output,
 * repeated work — fine for tests and single-review runs).
 */
export function buildContextBlock(input: ContextInput, repoIndex?: RepoIndex): { block: string; stats: string } {
  const budget = input.maxContextChars;
  const mode = input.mode;
  if (mode === "off") {
    const stats = "context: disabled (context_mode=off)";
    logInfo(stats);
    return { block: "", stats };
  }
  if (budget <= 0) {
    const stats = "context: disabled (max_context_chars <= 0)";
    logInfo(stats);
    return { block: "", stats };
  }
  const parts: string[] = [];
  let used = 0;
  // Account for "\n\n" separators + "<context>\n" / "\n</context>" wrapper (21 chars
  // total) so the final prompt never exceeds the budget.
  const WRAPPER_OVERHEAD = 21;
  const push = (text: string): boolean => {
    const cost = text.length + 2; // part + separator
    if (used + cost + WRAPPER_OVERHEAD > budget) {
      // Truncate instead of dropping when a useful chunk would fit.
      const room = budget - used - WRAPPER_OVERHEAD - 2 - 24;
      if (room > 200) {
        const cut = text.slice(0, room) + "\n...[part truncated]";
        parts.push(cut);
        used += cut.length + 2;
        return true;
      }
      return false;
    }
    parts.push(text);
    used += cost;
    return true;
  };
  const pushed = new Set<string>(); // files actually in the prompt (differs from read set)
  if (input.extraEvidence) push(input.extraEvidence);

  const auto = mode === "auto";
  const full = mode === "full" || (mode === undefined && input.includeFullFiles);
  let fullCount = 0;
  let excerptCount = 0;
  let extraCount = 0;
  let callerCount = 0;
  const warnings: string[] = [];

  // 1. Changed in-scope files. A shared index built for another root must not
  // serve its cache here (both are exported): verify first, fall back to
  // direct reads on mismatch (dogfood on #74). Auto mode sends only excerpts
  // around changed hunks (plus a short header); full mode sends whole files.
  const indexUsable =
    !!repoIndex && path.resolve(repoIndex.root) === path.resolve(input.repoRoot);
  if (repoIndex && !indexUsable)
    logWarning("context: shared index root mismatch, rebuilt privately");
  const changedContents = new Map<string, string>();
  for (const f of input.scopedFiles) {
    const content = readCached(indexUsable ? repoIndex : undefined, input.repoRoot, f, 12000);
    if (content === null) continue;
    changedContents.set(f, content);
    if (!auto && !full) continue;
    if (auto) {
      const excerpts = renderChangeExcerpts(content, input.changedRanges?.get(f));
      const fullBlock = `--- full file: ${f} ---\n${content}`;
      const excerptBlock = excerpts === null ? null : `--- changed excerpts: ${f} ---\n${excerpts}`;
      // Auto never sends more than full mode would: when hunk ranges are
      // missing or the excerpt is not materially smaller (tiny files), send the
      // whole file instead of a line-numbered re-rendering of nearly all of it.
      if (excerpts === "") {
        // The diff already covers every enclosing line; nothing outside the
        // hunks to add. Still mark it pushed so not treated as a caller file.
        pushed.add(f);
      } else if (excerptBlock === null || excerptBlock.length >= fullBlock.length) {
        if (push(fullBlock)) {
          fullCount++;
          pushed.add(f);
        } else break;
      } else if (push(excerptBlock)) {
        excerptCount++;
        pushed.add(f);
      } else break;
    } else if (push(`--- full file: ${f} ---\n${content}`)) {
      fullCount++;
      pushed.add(f);
    } else break;
  }

  // Defined names across all changed files, computed once: the caller scan
  // below is per-name, not per-(file × name).
  const definedNames = [...new Set([...changedContents.values()].flatMap((c) => extractDefinedNames(c)))];

  // Single repo walk reused by extras + callers (was up to 3 walks before,
  // and one walk per review before the shared index). Skipped entirely when
  // there is nothing to trace: no context_files and no defined names.
  // The caller's own `ignore` always applies on top of the walk-time one, so
  // a shared index never smuggles ignored files into a review (dogfood #74).
  const needWalk = input.contextFiles.length > 0 || definedNames.length > 0;
  const index = indexUsable ? repoIndex : needWalk ? buildRepoIndex(input.repoRoot, input.ignore) : undefined;
  // Seed a privately built index with the step-1 reads so later steps hit
  // cache instead of re-reading the same files within this call.
  if (index && index !== repoIndex) {
    for (const [f, c] of changedContents) index.cache.set(`${f}|12000`, c);
  }
  const walked = index?.files ?? [];
  const all = input.ignore.length > 0 ? walked.filter((f) => !matchesAny(f, input.ignore)) : walked;

  // 2. Extra context_files: explicit paths read directly (never silently dropped
  // by walk filters); globs resolved through the walk.
  if (input.contextFiles.length > 0) {
    const matched = new Set<string>();
    for (const pattern of input.contextFiles) {
      const isGlob = /[*?[\]{}!]/.test(pattern);
      if (!isGlob) {
        const direct = readCached(index, input.repoRoot, pattern, 8000);
        if (direct !== null) {
          if (!pushed.has(pattern) && !matched.has(pattern)) {
            matched.add(pattern);
            if (push(`--- context file: ${pattern} ---\n${direct}`)) {
              extraCount++;
              pushed.add(pattern);
            }
          }
        } else {
          warnings.push(`context_files: '${pattern}' not found or unreadable`);
        }
        continue;
      }
      let addedForPattern = 0;
      let seenForPattern = 0;
      for (const f of all) {
        if (addedForPattern >= 10) break;
        if (!matchesAny(f, [pattern])) continue;
        seenForPattern++;
        if (!pushed.has(f) && !matched.has(f)) {
          const content = readCached(index, input.repoRoot, f, 8000);
          if (content === null) continue;
          matched.add(f);
          addedForPattern++;
          if (push(`--- context file: ${f} ---\n${content}`)) {
            extraCount++;
            pushed.add(f);
          } else break;
        }
      }
      if (seenForPattern === 0) {
        warnings.push(`context_files: pattern '${pattern}' matched no files`);
      }
    }
  }

  // 3. Call-site excerpts for defined symbols. Changed files are never caller
  // candidates (their content is already in the prompt or the diff); each file
  // is emitted at most once. Candidate reads go through the shared cache and
  // stop at MAX_CALLER_SCAN_BYTES — the scan is best-effort, not exhaustive.
  let scannedBytes = 0;
  if (definedNames.length > 0) {
    const candidates = all
      .filter((f) => !changedContents.has(f) && !pushed.has(f))
      .slice(0, 400);
    const emitted = new Set<string>();
    for (const name of definedNames) {
      const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      for (const other of candidates) {
        if (emitted.has(other)) continue;
        const remaining = MAX_CALLER_SCAN_BYTES - scannedBytes;
        if (remaining <= 0) break;
        // Clamp the read to what is left AND truncate the scan to it: the
        // cap alone is in chars, so a multibyte tail could otherwise overshoot
        // the byte budget by up to a whole file (dogfood on #74). A cut
        // multibyte char at the boundary is acceptable in best-effort excerpts.
        // Exact guarantee: SCANNED bytes never exceed the budget. Disk reads
        // per file are bounded by `remaining` chars (≤60k): for multibyte
        // sources that can be up to ~4x remaining in bytes, but only when the
        // remainder itself is small — negligible in absolute terms, and the
        // alternative (stat every candidate first) costs a syscall per file
        // to save microseconds of reads.
        const raw = readCached(index, input.repoRoot, other, Math.min(60000, remaining)) ?? "";
        const buf = Buffer.from(raw, "utf8").subarray(0, remaining);
        const otherContent = buf.toString("utf8");
        scannedBytes += buf.length;
        const hits = findCodeMatches(otherContent, word, 2);
        if (hits.length > 0) {
          const excerpt = excerptAround(otherContent, hits[0]);
          if (push(`--- callers of ${name} in ${other} ---\n${excerpt}`)) {
            callerCount++;
            emitted.add(other);
          } else break;
        }
        if (callerCount >= 12) break;
      }
      if (used >= budget || callerCount >= 12 || scannedBytes >= MAX_CALLER_SCAN_BYTES) break;
    }
  }

  let stats = auto
    ? `context(auto): ${excerptCount} excerpt(s), ${fullCount} full files, ${extraCount} extra files, ${callerCount} caller excerpts, ${used}/${budget} chars`
    : `context: ${fullCount} full files, ${extraCount} extra files, ${callerCount} caller excerpts, ${used}/${budget} chars`;
  if (definedNames.length > 0)
    stats += `; scanned ~${Math.round(scannedBytes / 1024)}KB/${Math.round(MAX_CALLER_SCAN_BYTES / 1024)}KB`;
  if (warnings.length > 0) {
    stats += `; warnings: ${warnings.join("; ")}`;
    for (const w of warnings) logWarning(`context: ${w}`);
  }
  logInfo(stats);
  if (parts.length === 0) return { block: "", stats };
  return { block: `<context>\n${parts.join("\n\n")}\n</context>`, stats };
}
