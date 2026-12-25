import { z, ZodError } from "zod";

export const ProviderKind = z.enum([
  "anthropic",
  "openai",
  "opencode",
  "openai-compatible",
]);
export type ProviderKind = z.infer<typeof ProviderKind>;

export const ProviderProtocol = z.enum(["openai-chat", "anthropic-messages"]);
export type ProviderProtocol = z.infer<typeof ProviderProtocol>;

export const AuthConfig = z.object({
  // Header carrying the key. "Authorization" (default), "x-api-key", "api-key" (Azure).
  header: z.string().default("Authorization"),
  // Scheme prefix, e.g. "Bearer". "" sends the raw key (Azure api-key style).
  scheme: z.string().default("Bearer"),
});
export type AuthConfig = z.infer<typeof AuthConfig>;

// One step of a provider's fallback chain (issue #101): a bare model id, or a
// model plus the per-model knobs that differ between models (reasoning caps in
// extra_body, json_mode support, retry/timeout budget). Transport and
// credential always come from the entry that owns the chain: switching models
// is the point, switching keys is not.
// USD per 1M tokens (R6). Optional cache rates default to the input rate.
export const PricingConfig = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache_read: z.number().nonnegative().optional(),
  cache_write: z.number().nonnegative().optional(),
});
export type PricingConfig = z.infer<typeof PricingConfig>;

export const FallbackModel = z.union([
  z.string().min(1),
  z.object({
    model: z.string().min(1),
    retries: z.number().int().min(0).max(5).optional(),
    timeout_s: z.number().int().min(10).max(600).optional(),
    json_mode: z.boolean().optional(),
    extra_body: z.record(z.unknown()).optional(),
    pricing: PricingConfig.optional(),
  }),
]);
export type FallbackModel = z.infer<typeof FallbackModel>;

// Opt-in model escalation router (R6). `to` names the stronger provider
// (plain or dotted, e.g. `opencode.pro`); deterministic triggers decide when
// a cheap first pass is worth re-checking with it within the run budget.
// `verification-failed` retries only the bounded verifier call; the other
// triggers run one escalated main reviewer/synthesizer pass.
export const EscalationTrigger = z.enum([
  "high-risk",
  "low-confidence",
  "analyzer-findings",
  "verification-failed",
]);
export type EscalationTrigger = z.infer<typeof EscalationTrigger>;

export const EscalationConfig = z.object({
  to: z.string().min(1),
  triggers: z.array(EscalationTrigger).min(1).default([
    "high-risk",
    "low-confidence",
    "verification-failed",
  ]),
  // Escalate when any model finding carries confidence below this threshold.
  min_confidence: z.number().min(0).max(1).default(0.7),
});
export type EscalationConfig = z.infer<typeof EscalationConfig>;

// Opt-in Bounded Evidence Investigator (Phase 2): replaces verification for
// selected findings with a small read-only evidence loop. Off by default.
export const InvestigatorTrigger = z.enum([
  "high-risk",
  "low-confidence",
  "cross-file",
  "verification-failed",
]);
export type InvestigatorTrigger = z.infer<typeof InvestigatorTrigger>;

export const InvestigatorConfig = z.object({
  enabled: z.boolean().default(false),
  // Provider ref for the investigator loop; defaults to the review's main provider.
  provider: z.string().min(1).optional(),
  triggers: z.array(InvestigatorTrigger).min(1).default([
    "high-risk",
    "low-confidence",
    "cross-file",
  ]),
  // Escalate verification when any target finding has confidence below this.
  min_confidence: z.number().min(0).max(1).default(0.7),
  max_rounds: z.number().int().min(1).max(3).default(2),
  max_tool_calls: z.number().int().min(1).max(12).default(6),
  max_evidence_chars: z.number().int().min(200).max(50_000).default(20_000),
});
export type InvestigatorConfig = z.infer<typeof InvestigatorConfig>;

export const ProviderConfig = z.object({
  // Deprecated alias kept for back-compat; maps to protocol + default base_url.
  // Prefer the generic fields below: any provider works with base_url + key_from + model.
  kind: ProviderKind.optional(),
  protocol: ProviderProtocol.optional(),
  model: z.string(),
  base_url: z.string().optional(),
  // Env var holding the key: "secrets.MY_KEY" or "env.MY_KEY" -> $MY_KEY.
  // Falls back to legacy fixed inputs (ANTHROPIC_API_KEY / OPENAI_API_KEY / OPENCODE_API_KEY).
  key_from: z.string().optional(),
  // Absent auth means "protocol defaults" (x-api-key for anthropic-messages,
  // Bearer Authorization otherwise). A present auth block is ALWAYS honored
  // literally — this is what allows subscription OAuth (Bearer) under the
  // anthropic protocol. Do not give this a zod default: presence detection
  // is the feature.
  auth: AuthConfig.optional(),
  // Extra headers merged into every request (e.g. custom gateway headers).
  headers: z.record(z.string()).default({}),
  // Endpoint path appended to base_url. Defaults: "/chat/completions" (openai-chat),
  // "/v1/messages" (anthropic-messages).
  endpoint_path: z.string().optional(),
  // Retry budget for transient failures (empty content, 5xx, 429, network).
  // Total failure throws into the PR's agent-error block instead of silent empty.
  retries: z.number().int().min(0).max(5).default(2),
  // Per-attempt HTTP timeout in seconds (default 420, max 600). This is a TOTAL
  // cap; an always-on 90s idle watchdog kills dead hangs fast, and a 60s/1KB
  // trickle guard kills slow-drip streams, while producing responses survive
  // to the cap. Worst case ≈ attempts × timeout_s.
  timeout_s: z.number().int().min(10).max(600).default(420),
  // Send response_format json_object (openai-chat). Disable for providers that reject it.
  json_mode: z.boolean().default(true),
  // Extra JSON body fields merged into the request (provider-specific params).
  extra_body: z.record(z.unknown()).default({}),
  // Optional USD per 1M tokens pricing for cost reporting/budgets (R6).
  pricing: PricingConfig.optional(),
  // Models tried in order when this one is unavailable or keeps failing
  // (issue #101). Absent = today's behavior: one model, fail after retries.
  fallback_models: z.array(FallbackModel).max(5).optional(),
  // Named per-model overrides sharing this entry's transport + credential
  // (issue #67): `provider: opencode.flash` merges `{...opencode,
  // ...opencode.models.flash}`. Every field optional with NO defaults, so an
  // entry carrying only `model:` cannot clobber the base's retries/timeout
  // with default values. Overrides replace wholesale per key (shallow merge:
  // an entry `headers` replaces the base `headers`, it does not extend it).
  models: z.record(z.string(), z.object({
    kind: ProviderKind.optional(),
    protocol: ProviderProtocol.optional(),
    model: z.string().optional(),
    base_url: z.string().optional(),
    key_from: z.string().optional(),
    auth: AuthConfig.optional(),
    headers: z.record(z.string()).optional(),
    endpoint_path: z.string().optional(),
    retries: z.number().int().min(0).max(5).optional(),
    timeout_s: z.number().int().min(10).max(600).optional(),
    json_mode: z.boolean().optional(),
    extra_body: z.record(z.unknown()).optional(),
    pricing: PricingConfig.optional(),
    fallback_models: z.array(FallbackModel).max(5).optional(),
  })).default({}),
});
export type ProviderConfig = z.infer<typeof ProviderConfig>;

export const AgentConfig = z.object({
  name: z.string().optional(),
  provider: z.string(),
  instructions: z.string(),
  // M5 evidence scope: when set, this agent only runs on matching changed
  // files and receives only that scoped diff/context. Empty/no matches = skip.
  if_paths: z.array(z.string()).optional(),
  // Extra explicit context files/globs for this agent (adds to review-level).
  context_files: z.array(z.string()).optional(),
  // NOTE: no max_files (issue #57 removed the reserved-but-unused key).
});
export type AgentConfig = z.infer<typeof AgentConfig>;

/**
 * Decided-item suppression patterns (rebutted findings that must not
 * resurrect). Each entry is a case-insensitive regex tested against
 * "<file> <comment>". Invalid regex fails config parsing naming the entry —
 * a silently non-matching pattern would be the exact bug class this kills.
 * Catastrophically slow patterns (nested quantifiers like `(a+)+$`, which
 * would stall the synchronous filter) fail the same way.
 */
export const SuppressPatterns = z.array(z.string()).superRefine((arr, ctx) => {
  arr.forEach((s, i) => {
    try {
      new RegExp(s, "i");
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `suppress[${i}] is not a valid regex: ${s}`,
        path: [i],
      });
      return;
    }
    if (hasNestedQuantifier(s)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `suppress[${i}] looks catastrophically slow (nested quantifiers): ${s} — ` +
          `simplify the pattern; it runs synchronously against every finding`,
        path: [i],
      });
    }
  });
});

/**
 * True when a regex risks catastrophic backtracking and would stall the
 * synchronous suppress filter (dogfood on #81). Three shapes, checked
 * recursively at every level (new RegExp has already validated the input):
 * 1. nested unbounded quantifiers — `(a+)+$`, `((a+){2})+$`;
 * 2. quantified alternation with overlapping starts — `(a|ab)+$`
 *    (compared case-insensitively, since patterns compile with `i`);
 * 3. adjacent quantified atoms with overlapping starts — `a*a*b*$`.
 * Provably-linear shapes pass: disjoint branches (`(foo|bar)+$`),
 * disjoint sequences (`a+b+$`, `\\s+\\S+$`), bounded repetition
 * (`(ab){2}`, `x{2}`, `(a?)+`). Anything unprovable flags with a message
 * telling the author to simplify.
 */
export function hasCatastrophicPattern(src: string): boolean {
  for (const branch of splitTop(src)) if (checkBranch(branch)) return true;
  return false;
}

/** Alias kept for the earlier name; prefer hasCatastrophicPattern. */
export const hasNestedQuantifier = hasCatastrophicPattern;

type Atom = { first: First; unbounded: boolean; inner?: string; quant?: string };

/** Split on top-level `|` (depth 0), respecting escapes, classes, groups. */
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let depth = 0;
  let esc = false;
  let inClass = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (esc) {
      cur += ch;
      esc = false;
      continue;
    }
    if (ch === "\\") {
      cur += ch;
      esc = true;
      continue;
    }
    if (ch === "[") inClass = true;
    if (ch === "]") inClass = false;
    if (!inClass && ch === "(") depth++;
    if (!inClass && ch === ")") depth--;
    if (!inClass && ch === "|" && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/** First-char match sets. `any` matches anything; `not` matches anything
 * outside `chars` (for `\\D`-style complements). Chars are case-folded —
 * suppress patterns compile case-insensitively (dogfood on #81). */
type First = { kind: "any" } | { kind: "set"; chars: Set<string> } | { kind: "not"; chars: Set<string> };
const ANY: First = { kind: "any" };

const DIGITS = new Set("0123456789".split(""));
const SPACES = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);
const WORDS = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_".split(""));
const fold = (c: string): string => c.toLowerCase();

function union(a: First, b: First): First {
  if (a.kind === "any" || b.kind === "any") return ANY;
  if (a.kind === "set" && b.kind === "set")
    return { kind: "set", chars: new Set([...a.chars, ...b.chars]) };
  if (a.kind === "not" && b.kind === "not") {
    const shared = new Set<string>();
    for (const c of a.chars) if (b.chars.has(c)) shared.add(c);
    return { kind: "not", chars: shared };
  }
  // Everything outside N, plus S: still a complement, excluding N minus S.
  const [not, set] = a.kind === "not" ? [a, b] : [b, a];
  const excluded = new Set<string>();
  for (const c of (not as { chars: Set<string> }).chars)
    if (!(set as { chars: Set<string> }).chars.has(c)) excluded.add(c);
  return { kind: "not", chars: excluded };
}

function intersects(a: First, b: First): boolean {
  if (a.kind === "any" || b.kind === "any") return true;
  if (a.kind === "set" && b.kind === "set") {
    for (const c of a.chars) if (b.chars.has(c)) return true;
    return false;
  }
  if (a.kind === "not" && b.kind === "not") return true;
  const [not, set] = a.kind === "not" ? [a, b] : [b, a];
  for (const c of (set as { chars: Set<string> }).chars)
    if (!(not as { chars: Set<string> }).chars.has(c)) return true;
  return false;
}

/** First-char set of one branch, honouring group modifiers and zero-width. */
function firstOf(branch: string): First | null {
  let i = 0;
  const n = branch.length;
  // Group modifiers: transparent ones (`?:`, `?<name>`) are skipped so the
  // content decides; lookarounds (`?=`, `?!`, `?<=`, `?<!`) match empty and
  // their content must not count as a first char — treat as anything.
  const mod = /^\(\?(?:[:=!]|<[=!]|<[^>]+>)/.exec(branch);
  if (mod) {
    const m = mod[0];
    if (m === "(?:" || (m.startsWith("(?<") && !m.endsWith("=") && !m.endsWith("!"))) i = m.length;
    else return ANY;
  }
  for (;;) {
    if (i >= n) return null;
    const ch = branch[i];
    if (ch === "^" || ch === "$") {
      i++;
      continue;
    }
    if (ch === "\\" && branch[i + 1] === "b") {
      i += 2;
      continue;
    }
    if (ch === ".") return ANY;
    if (ch === "[") {
      let j = i + 1;
      let neg = false;
      if (branch[j] === "^") {
        neg = true;
        j++;
      }
      if (branch[j] === "]") j++;
      const set = new Set<string>();
      // In-class complements (`[\S]`, `[a\D]`) union in as `not` sets.
      let cls: First = { kind: "set", chars: set };
      while (j < n && branch[j] !== "]") {
        if (branch[j] === "\\") {
          const e = branch[j + 1];
          if (e === undefined) break;
          if (e === "d") for (const c of DIGITS) set.add(c);
          else if (e === "s") for (const c of SPACES) set.add(c);
          else if (e === "w") for (const c of WORDS) set.add(c);
          else if (e === "D") cls = union(cls, { kind: "not", chars: new Set(DIGITS) });
          else if (e === "S") cls = union(cls, { kind: "not", chars: new Set(SPACES) });
          else if (e === "W") cls = union(cls, { kind: "not", chars: new Set(WORDS) });
          else set.add(fold(e));
          j += 2;
          continue;
        }
        if (branch[j + 1] === "-" && branch[j + 2] !== undefined && branch[j + 2] !== "]") {
          const a = branch.charCodeAt(j);
          const b = branch.charCodeAt(j + 2);
          for (let c = Math.min(a, b); c <= Math.max(a, b); c++) set.add(fold(String.fromCharCode(c)));
          j += 3;
          continue;
        }
        set.add(fold(branch[j]));
        j++;
      }
      cls = union(cls, { kind: "set", chars: set });
      if (!neg) return cls;
      if (cls.kind === "any") return { kind: "set", chars: new Set() };
      return cls.kind === "set" ? { kind: "not", chars: cls.chars } : { kind: "set", chars: cls.chars };
    }
    if (ch === "\\") {
      const e = branch[i + 1];
      if (e === undefined) return null;
      if (e === "d") return { kind: "set", chars: new Set(DIGITS) };
      if (e === "s") return { kind: "set", chars: new Set(SPACES) };
      if (e === "w") return { kind: "set", chars: new Set(WORDS) };
      if (e === "D") return { kind: "not", chars: new Set(DIGITS) };
      if (e === "S") return { kind: "not", chars: new Set(SPACES) };
      if (e === "W") return { kind: "not", chars: new Set(WORDS) };
      return { kind: "set", chars: new Set([fold(e)]) };
    }
    if (ch === "(") {
      const close = matchParen(branch, i);
      const inner = branch.slice(i + 1, close);
      let out: First = { kind: "set", chars: new Set() };
      for (const alt of splitTop(inner)) {
        const f = firstOf(alt);
        if (f === null) return null;
        out = union(out, f);
      }
      return out;
    }
    return { kind: "set", chars: new Set([fold(ch)]) };
  }
}

/** Index of the `)` matching the `(` at pos (nest- and class-aware). */
function matchParen(text: string, pos: number): number {
  let depth = 0;
  let esc = false;
  let inClass = false;
  for (let i = pos; i < text.length; i++) {
    const ch = text[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === "[") inClass = true;
    if (ch === "]") inClass = false;
    if (inClass) continue;
    if (ch === "(") depth++;
    if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

/** Quantifier starting at pos: exact `{n}` is bounded, everything else open. */
function readQuant(text: string, pos: number): { unbounded: boolean; end: number; text: string } | null {
  const ch = text[pos];
  if (ch === "+" || ch === "*") return { unbounded: true, end: pos + 1, text: ch };
  if (ch === "?") return { unbounded: false, end: pos + 1, text: ch };
  if (ch === "{") {
    const m = /^\{(\d+)(,(\d*)?)?\}/.exec(text.slice(pos));
    if (!m) return null;
    const openEnded = m[2] !== undefined && (m[3] ?? "") === "";
    return { unbounded: openEnded, end: pos + m[0].length, text: m[0] };
  }
  return null;
}

/** Top-level atoms of a branch; groups carry inner source + quantifier text. */
function tokenize(branch: string): Atom[] {
  const atoms: Atom[] = [];
  let i = 0;
  const n = branch.length;
  const skipZeroWidth = () => {
    for (;;) {
      if (i < n && (branch[i] === "^" || branch[i] === "$")) {
        i++;
        continue;
      }
      if (branch[i] === "\\" && branch[i + 1] === "b") {
        i += 2;
        continue;
      }
      break;
    }
  };
  while (i < n) {
    skipZeroWidth();
    if (i >= n) break;
    if (branch[i] === "|") {
      i++;
      continue; // nested-level pipes belong to splitTop callers
    }
    let first: First;
    let inner: string | undefined;
    if (branch[i] === "(") {
      const close = matchParen(branch, i);
      inner = branch.slice(i + 1, close);
      let out: First = { kind: "set", chars: new Set() };
      for (const alt of splitTop(inner)) {
        const f = firstOf(alt);
        if (f === null) {
          out = ANY;
          break;
        }
        out = union(out, f);
      }
      first = out;
      i = close + 1;
    } else {
      const f = firstOf(branch.slice(i));
      first = f ?? ANY;
      if (branch[i] === "[") {
        let j = i + 1;
        let esc2 = false;
        while (j < n) {
          if (esc2) {
            esc2 = false;
            j++;
            continue;
          }
          if (branch[j] === "\\") {
            esc2 = true;
            j++;
            continue;
          }
          j++;
          if (branch[j - 1] === "]" && j > i + 2) break;
        }
        i = j;
      } else if (branch[i] === "\\") {
        i += 2;
      } else {
        i++;
      }
    }
    const q = readQuant(branch, i);
    atoms.push({ first, unbounded: q !== null && q.unbounded, inner, quant: q?.text });
    if (q) i = q.end;
  }
  return atoms;
}

/** `?`, `*`, `{0}`, `{0,}`, `{0,m}` match empty; `+`, `{n}`, `{n,m}` do not. */
function nullableQuant(q: string | undefined): boolean {
  if (q === undefined) return false;
  if (q === "?" || q === "*") return true;
  const m = /^\{(\d+)(,(\d*)?)?\}$/.exec(q);
  return !!m && m[1] === "0";
}

/** A branch is nullable when every atom can match empty. */
function nullableBranch(branch: string): boolean {
  return tokenize(branch).every(
    (a) => nullableQuant(a.quant) || (a.inner !== undefined && splitTop(a.inner).some(nullableBranch))
  );
}

function checkBranch(branch: string): boolean {
  const atoms = tokenize(branch);
  for (let k = 0; k + 1 < atoms.length; k++) {
    if (atoms[k].unbounded && atoms[k + 1].unbounded && intersects(atoms[k].first, atoms[k + 1].first))
      return true;
  }
  for (const a of atoms) {
    if (a.inner !== undefined && checkGroup(a.inner, a.quant)) return true;
  }
  return false;
}

function checkGroup(inner: string, quant?: string): boolean {
  const branches = splitTop(inner);
  const unbounded = quant !== undefined && isUnboundedQuant(quant);
  if (branches.length > 1 && unbounded) {
    const firsts = branches.map((b) => firstOf(b));
    for (let i = 0; i < firsts.length; i++)
      for (let j = i + 1; j < firsts.length; j++) {
        const [x, y] = [firsts[i], firsts[j]];
        if (x === null || y === null || intersects(x, y)) return true;
      }
    if (branches.some((b) => nullableBranch(b))) return true;
  }
  if (unbounded && subtreeUnbounded(inner)) return true;
  for (const b of branches) if (checkBranch(b)) return true;
  return false;
}

/** `+`, `*`, `{n,}` repeat without bound; `?`, `{n}`, `{n,m}` do not. */
function isUnboundedQuant(q: string): boolean {
  if (q === "+" || q === "*") return true;
  if (q === "?") return false;
  const m = /^\{(\d+)(,(\d*)?)?\}$/.exec(q);
  if (!m) return true; // malformed (validated earlier) — stay conservative
  return m[2] !== undefined && (m[3] ?? "") === "";
}

/** Any unbounded quantifier anywhere in the (sub)pattern. */
function subtreeUnbounded(text: string): boolean {
  for (const branch of splitTop(text)) {
    for (const a of tokenize(branch)) {
      if (a.unbounded) return true;
      if (a.inner !== undefined && subtreeUnbounded(a.inner)) return true;
    }
  }
  return false;
}

export const VerdictConfig = z.object({
  mode: z.enum(["comment", "approve", "request_changes"]).default("comment"),
  min_severity: z.enum(["suggestion", "medium", "high"]).default("medium"),
  post_inline: z.boolean().default(true),
  deduplicate: z.boolean().default(true),
  // Consensus escalation (issue #56): a finding confirmed by >=2 independent
  // agents (merged attribution) escalates one severity level before verdict
  // math. Off by default: it makes verdicts stricter.
  consensus_escalation: z.boolean().default(false),
});
export type VerdictConfig = z.infer<typeof VerdictConfig>;

export const ReviewConfig = z.object({
  id: z.string(),
  if_paths: z.array(z.string()).default(["**"]),
  providers: z.array(z.string()).optional(), // informative; agents pick providers
  strategy: z.enum(["any", "all", "majority"]).default("any"),
  // Extra full files to include as context (globs, repo-relative).
  context_files: z.array(z.string()).default([]),
  // How changed files are supplied as cross-file context:
  // auto (default) = enclosing-function/hunk excerpts; full = whole changed
  // files (pre-0.19 behavior); off = no context block at all.
  context_mode: z.enum(["auto", "full", "off"]).optional(),
  // Legacy alias for context_mode: true => full, false => auto (when context_mode
  // is not set). Kept working for existing configs; new configs use context_mode.
  include_full_files: z.boolean().optional(),
  // Per-review context budget override (defaults to defaults.max_context_chars).
  max_context_chars: z.number().int().nonnegative().optional(),
  // M5 effort routing: auto triages risk from changed paths/diff size;
  // frugal = main-only reviewer, standard = configured agents, deep = all
  // agents + extended deterministic analyzer rules.
  effort: z.enum(["auto", "frugal", "standard", "deep"]).optional(),
  // Per-review escalation override; wins over defaults.escalation.
  escalation: EscalationConfig.optional(),
  // Per-review Investigator override; replaces defaults.investigator object.
  investigator: InvestigatorConfig.optional(),
  // Noise controls (issue #21): profile preset + explicit overrides (win).
  profile: z.enum(["quiet", "balanced", "assertive"]).optional(),
  min_confidence: z.number().min(0).max(1).optional(),
  max_findings: z.number().int().positive().optional(),
  // synthesize (default): subagents run first, then `main` sees the diff plus
  // their findings, merges/dismisses them and writes the PR summary and
  // walkthrough. parallel: the pre-0.13 behavior, main is one more reviewer.
  main_mode: z.enum(["synthesize", "parallel"]).default("synthesize"),
  // Decided items: rebutted patterns suppressed before verdict math (win over
  // defaults.suppress when set).
  suppress: SuppressPatterns.optional(),
  // Incremental re-review (issue #18): on `synchronize`, review only
  // head-vs-last-reviewed-SHA (compare API, full-diff fallback) and carry
  // the previous round's open findings for fix validation, instead of
  // re-reviewing base..head from scratch. Manual `/review` always runs full.
  incremental: z.boolean().default(false),
  // One-click fixes (issue #22): agents attach full replacement lines as
  // `suggestion`, rendered as GitHub ```suggestion blocks when the finding
  // is line-mappable and fenced code otherwise. Off saves output tokens.
  suggest_fixes: z.boolean().default(true),
  main: AgentConfig,
  subagents: z.array(AgentConfig).default([]),
  verdict: VerdictConfig.default({}),
});
export type ReviewConfig = z.infer<typeof ReviewConfig>;

export const OpenReviewConfig = z.object({
  version: z.literal(1),
  // Optional floor for the running action (see above) + template inheritance.
  // extends entries resolve in order, then this file overlays on top:
  // - "openreview/<name>@<version>" — built-in drop-in from templates/ (version informational)
  // - "github:<owner>/<repo>[/<path>][@sha:<hex>|@<40-hex>]" — community template (immutable pin REQUIRED)
  // - "./relative.yml" — local file next to this config
  requires_action: z.string().optional(),
  extends: z.array(z.string()).default([]),
  defaults: z
    .object({
      // NOTE: event triggers (`on:`) and draft-PR handling live in the
      // WORKFLOW file, not here — the action observes events, never subscribes
      // (issue #57 removed the dead `on`/`draft` keys outright).
      command: z.string().default("/review"),
      lang: z.string().default("en"),
      ignore: z.array(z.string()).default([]),
      max_diff_chars: z.number().int().positive().default(80000),
      // Each extra batch is one more model call per agent.
      max_diff_batches: z.number().int().min(1).max(20).default(3),
      // Wall-clock budget for the whole run (issue #51). Once exhausted, no new
      // agent call starts and remaining agents report `budget-exhausted`.
      // Worst case was reviews x agents x (1+retries) x timeout_s (~42 min).
      max_runtime_s: z.number().int().min(30).max(14400).default(1200),
      // Token/spend budgets (M4). 0 disables the run/agent cap. The run ledger
      // accumulates actual and estimated tokens across attempts and fallback
      // legs; no call starts once its estimated input no longer fits.
      max_tokens_per_run: z.number().int().nonnegative().default(1_000_000),
      max_tokens_per_agent: z.number().int().nonnegative().default(250_000),
      // Hard ceiling per provider call (reviewer default 2000, synthesizer
      // 4000, extra_body.max_tokens can lower it but not exceed this).
      max_output_tokens: z.number().int().min(64).default(16000),
      // Routing + deterministic analyzer layer (M5).
      effort: z.enum(["auto", "frugal", "standard", "deep"]).default("auto"),
      // Built-in deterministic secret/pattern scan; findings are exact
      // file:line evidence and also merged into the review (no model call).
      analyzers: z.boolean().default(true),
      // M6 bounded verification: auto = deep effort only, always = any effort
      // with findings, off = never. Max medium/high model findings verified.
      verify: z.enum(["auto", "always", "off"]).default("auto"),
      max_verify_findings: z.number().int().min(0).max(20).default(5),
      // Opt-in bounded Investigator: typed read-only evidence loop replacing
      // single-call verification when its triggers fire.
      investigator: InvestigatorConfig.optional(),
      // R6 opt-in escalation router: cheap first pass, stronger model second
      // pass when deterministic triggers fire, within the same budgets.
      escalation: EscalationConfig.optional(),
      // Max agents in flight per review. Unbounded fan-out rate-limits small
      // providers and turns retries into a 429 storm.
      max_concurrency: z.number().int().min(1).max(32).default(4),
      // Independent reviews in flight (1-8, default 2). Shared token ledgers
      // reserve input before calls, so parallel reviews cannot overspend.
      max_parallel_reviews: z.number().int().min(1).max(8).default(2),
      // Soft warning target in seconds (default 300 = 5 min). Exceeding it
      // logs and adds a sticky note but does not cut the hard deadline.
      latency_target_s: z.number().int().min(30).max(14400).default(300),
      // USD budget for the whole run (0 disables). Requires provider pricing
      // to enforce; unpriced calls still run and report cost as unknown.
      max_cost_usd: z.number().nonnegative().default(0),
      // Optional repo memory file with reviewed suppression regexes (R4).
      // Empty string disables. Only `suppress` entries are read.
      memory_file: z.string().default(".github/openreview-memory.yml"),
      // Optional compact repo-map evidence in context (R5): max chars, 0 = off.
      // Bounded scan/ranking by references from changed files; experimental.
      repo_map_chars: z.number().int().nonnegative().default(0),
      max_context_chars: z.number().int().nonnegative().default(20000),
      context_mode: z.enum(["auto", "full", "off"]).optional(),
      // Legacy alias; when unset, context_mode defaults to auto.
      include_full_files: z.boolean().optional(),
      // Noise defaults (issue #21). Severity stays owned by verdict.min_severity.
      profile: z.enum(["quiet", "balanced", "assertive"]).default("balanced"),
      min_confidence: z.number().min(0).max(1).optional(),
      max_findings: z.number().int().positive().optional(),
      // Suppression defaults; per-review `suppress` wins when set.
      suppress: SuppressPatterns.optional(),
    })
    .default({}),
  providers: z.record(z.string(), ProviderConfig),
  reviews: z.array(ReviewConfig).min(1),
  global_verdict: z
    .object({
      strategy: z.enum(["any_blocking", "max_severity", "majority"]).default("any_blocking"),
      sticky_comment: z.boolean().default(true),
      // update: one mutable status slot (history replaced). append: each run
      // adds a headed section to the same comment (history kept, see #69).
      sticky_comment_mode: z.enum(["update", "append"]).default("update"),
      fail_check_on_request_changes: z.boolean().default(false),
      // A run where no model returned a usable review is not a pass, so the
      // check fails unless a repo opts out.
      fail_check_on_no_review: z.boolean().default(true),
    })
    .default({}),
});
export type OpenReviewConfig = z.infer<typeof OpenReviewConfig>;

export function parseConfig(raw: unknown): OpenReviewConfig {
  return OpenReviewConfig.parse(raw);
}

/**
 * Human-readable Zod failures (issue #58e). The raw `e.message` is a JSON
 * array dump — the first thing every new user hits deserves field paths
 * and a docs pointer instead.
 */
export function formatZodError(e: ZodError, where: string): string {
  const bits = e.issues.map((i) => {
    const at = i.path.length > 0 ? i.path.map(String).join(".") : "(root)";
    return `${at}: expected ${expectedOf(i)}, received ${receivedOf(i)}`;
  });
  return `Invalid config in ${where}:\n- ${bits.join("\n- ")}\nSee website/docs/configuration.md for the full reference.`;
}

function expectedOf(i: { code: string; options?: readonly unknown[]; expected?: unknown }): string {
  if (i.code === "invalid_enum_value" && Array.isArray(i.options)) return i.options.map(String).join("|");
  if (i.expected !== undefined) return String(i.expected);
  return i.code;
}

function receivedOf(i: unknown): string {
  const received = (i as { received?: unknown } | null | undefined)?.received;
  // Zod reports a missing value as the string "undefined" (its parsed-type
  // name); collapse both spellings to "missing" for humans.
  if (received === undefined || received === "undefined") return "missing";
  const t = typeof received;
  return t === "string" ? JSON.stringify(received) : t;
}
