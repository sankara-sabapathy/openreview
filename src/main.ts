import * as core from "@actions/core";
import * as github from "@actions/github";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as YAML from "yaml";
import { parseConfig, formatZodError, type OpenReviewConfig, type PricingConfig, type ProviderConfig, type InvestigatorTrigger } from "./config.js";
import { ZodError } from "zod";
import { templateContextFor, resolveExtends, mergeConfigs, parseConfigLoose } from "./templates.js";
import {
  resolveKeysFromEnv,
  runAgentWithFallback,
  ChainFailedError,
  type ModelLeg,
  formatTokens,
  countsAsReview,
  AgentFailedError,
  resolveDottedProvider,
  assertProviderRefs,
  runTextAgentWithFallback,
  type Finding,
  type AgentOutcome,
  type Usage,
  type TokenBudget,
  addUsage,
  cacheGroupKey,
  createTokenBudget,
  createCostBudget,
  costUsd,
  formatUsd,
} from "./providers.js";
import {
  matchesAny, filterIgnored, dedupeFindings, applySuppression, combineVerdicts, combineBallots,
  applyDegradedFloor, resolveNoise, applyNoiseControls, splitDiff, scopeDiff, planDiffBatches, parseHunkRanges, type Verdict,
  satisfiesActionVersion, runningActionVersion, builtActionVersion, renderPriorReview, matchCarriedFindings, validateFindingFiles,
  scanPromptInjection, groupByAgent, agentBallots, escalateConsensus,
} from "./reviewer.js";
import { parseAskComment, buildAskPrompt, collectFeedbackSignals, isAskAllowed, resolveAskProvider } from "./ask.js";
import { summarizeFeedback, renderFeedbackSummary, loadMemorySuppressions } from "./feedback.js";
import { renderStickyBody, upsertStickyComment, appendStickySection, renderAppendSection, createInlineReview, findStickyComment, parseStickyState, sanitizeErrorDetail, type RunStatus, type StickyFindingState } from "./github.js";
import { initLogger, logInfo, logWarning, logDebug } from "./logger.js";
import { buildContextBlock, buildRepoIndex, resolveContextMode } from "./context.js";
import { authorizeTrigger } from "./authorize.js";
import { labelFindings, renderPriorFindings, mergeSynthesis, type Synthesis } from "./synthesis.js";
import { planEffort, agentSignature, reviewSignature } from "./routing.js";
import { analyzeDiff, renderAnalyzerEvidence, mergeAnalyzerFindings } from "./analyzers.js";
import { collectFindingEvidence } from "./tools.js";
import { buildRepoMap } from "./repomap.js";
import { selectVerificationTargets, buildVerifierPrompt, parseVerifierVerdicts, applyVerifierVerdicts, type VerifyVerdict } from "./verify.js";
import { decideEscalation, mergeEscalation, shouldEscalateVerification } from "./escalation.js";
import { decideInvestigator, detectCrossFileReferences, runInvestigator } from "./investigator.js";

const CONFIG_CANDIDATES = [
  ".github/openreview.yml",
  ".github/openreview.yaml",
  "openreview.yml",
  "openreview.yaml",
];

export async function loadConfig(configPath: string, explicit = false) {
  // An explicit config-path that names nothing is a typo, not a default
  // (issue #58d): fail hard instead of silently reviewing another file.
  if (explicit && !existsSync(configPath)) {
    throw new Error(
      `Config file not found: ${configPath} (explicit config-path; not falling back to .github/openreview.yml). ` +
        `See website/docs/configuration.md.`
    );
  }
  const candidates = [configPath, ...CONFIG_CANDIDATES.filter((c) => c !== configPath)];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const raw = YAML.parse(await readFile(p, "utf8"));
    const loose = parseConfigLoose(raw);
    const extendsEntries = (loose.extends as string[] | undefined) ?? [];
    if (extendsEntries.length === 0) {
      try {
        return { config: parseConfig(raw), path: p };
      } catch (e) {
        if (e instanceof ZodError) throw new Error(formatZodError(e, p));
        throw e;
      }
    }
    // Templates resolve in order; this file overlays on top (child wins).
    const ctx = templateContextFor(p, process.env as any);
    const { merged, sources } = await resolveExtends(extendsEntries, ctx);
    const { extends: _ignored, ...top } = loose;
    let config: OpenReviewConfig;
    try {
      config = parseConfig(mergeConfigs(merged, top) as unknown);
    } catch (e) {
      if (e instanceof ZodError) throw new Error(formatZodError(e, p));
      throw e;
    }
    logInfo(
      `Resolved ${sources.length} template(s): ${sources
        .map((s) => (s.sha ? `${s.source} @${s.sha.slice(0, 7)}` : s.source))
        .join(", ")}`
    );
    return { config, path: p };
  }
  throw new Error(
    `No config found. Tried: ${candidates.join(", ")}. Add .github/openreview.yml (see openreview.example.yml).`
  );
}

/** How a review should run on this push (issue #18). Pure so the
 * orchestration branches (carry / fallback / incremental) are unit-tested;
 * run() only executes the decision. */
export type IncrementalMode =
  | { kind: "full"; reason: string }
  | { kind: "incremental"; baseShort: string }
  | { kind: "carry"; reason: "no-new-commits" | "no-new-in-scope-changes" };

export function decideIncremental(opts: {
  incremental: boolean;
  isSynchronize: boolean;
  prior: { sha: string; truncated: boolean } | null;
  headSha: string;
  incDiffOk: boolean;
  incScopedEmpty: boolean;
}): IncrementalMode {
  if (!opts.incremental) return { kind: "full", reason: "review not opted in" };
  if (!opts.isSynchronize) return { kind: "full", reason: "manual review always runs full" };
  if (!opts.prior) return { kind: "full", reason: "no prior run state" };
  if (opts.prior.truncated) return { kind: "full", reason: "prior state truncated" };
  if (opts.prior.sha === opts.headSha) return { kind: "carry", reason: "no-new-commits" };
  if (!opts.incDiffOk) return { kind: "full", reason: "incremental diff unavailable" };
  if (opts.incScopedEmpty) return { kind: "carry", reason: "no-new-in-scope-changes" };
  return { kind: "incremental", baseShort: opts.prior.sha.slice(0, 7) };
}

/** Cap for paginated file listing (issue #50). GitHub renders at most one page
 * of 100 files per listFiles call; a 150-file PR used to silently review only
 * the first 100. We paginate everything and review up to this many, reporting
 * the rest — an invisible skip is worse than a visible one. */
export const MAX_DIFF_FILES = 300;

export type PrDiff = {
  fileNames: string[];
  diff: string;
  headSha: string;
  /** Files with no renderable patch (binary or too large to render). */
  omitted: string[];
  /** True when the PR touched more than MAX_DIFF_FILES files. */
  truncated: boolean;
  /** Total files touched by the PR, before the MAX_DIFF_FILES cap. */
  totalFiles: number;
  /** True when the head moved mid-fetch (file list may mix two heads). */
  stale: boolean;
};

export async function getPrDiff(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string,
  repo: string,
  pr: number,
  payloadHeadSha?: string
): Promise<PrDiff> {
  // Baseline head BEFORE listing: the payload's when available, else one
  // pulls.get up front. The issue_comment path carries no payload sha, so
  // without this its mid-pagination pushes are undetectable (dogfood on #78).
  const baseline =
    payloadHeadSha ??
    (await octokit.rest.pulls.get({ owner, repo, pull_number: pr })).data.head.sha;
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner, repo, pull_number: pr, per_page: 100,
  });
  const truncated = files.length > MAX_DIFF_FILES;
  const capped = files.slice(0, MAX_DIFF_FILES);
  const parts: string[] = [];
  const names: string[] = [];
  const omitted: string[] = [];
  for (const f of capped) {
    names.push(f.filename);
    if (f.patch) parts.push(`--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}`);
    else omitted.push(f.filename);
  }
  if (truncated)
    logWarning(
      `Diff truncated: PR touches ${files.length} files, reviewing the first ${MAX_DIFF_FILES}.`
    );
  if (omitted.length > 0)
    logWarning(
      `${omitted.length} file(s) have no renderable patch (binary or too large) and were not sent to reviewers: ${omitted.slice(0, 10).join(", ")}${omitted.length > 10 ? ", …" : ""}`
    );
  // Revalidate the head AFTER listing (issue #71): a `synchronize` push
  // landing mid-pagination leaves the file list and the baseline sha from
  // different heads. pulls.get calls are worth it — on mismatch this run
  // aborts: the newer push always triggers a fresh review, so shipping a
  // possibly-mixed analysis is pure downside. Fail-closed per #46: error
  // outputs, nothing published, never a pass.
  const { data: pull } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr });
  const freshSha = pull.head.sha;
  const stale = baseline !== freshSha;
  if (stale)
    logWarning(
      `PR head moved during diff fetch (${baseline.slice(0, 7)} -> ${freshSha.slice(0, 7)}); ` +
        `file list may mix both heads, inline positions revalidated before posting.`
    );
  return { fileNames: names, diff: parts.join("\n\n"), headSha: freshSha, omitted, truncated, totalFiles: files.length, stale };
}

/**
 * Incremental diff for issue #18: what changed between the last-reviewed
 * SHA and the current head, via the compare API (one call, no pagination
 * race). Falls back to the full PR diff on any failure — a force-push that
 * rewrote history 404s the base, in which case re-reviewing everything is
 * the only honest option. Same shape and accounting as getPrDiff so the
 * review loop treats both uniformly.
 */
export async function getIncrementalDiff(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string,
  repo: string,
  pr: number,
  base: string,
  head: string
): Promise<PrDiff> {
  const { data } = await octokit.rest.repos.compareCommits({
    owner,
    repo,
    base,
    head,
  });
  const files = data.files ?? [];
  const truncated = files.length > MAX_DIFF_FILES;
  const capped = files.slice(0, MAX_DIFF_FILES);
  const parts: string[] = [];
  const names: string[] = [];
  const omitted: string[] = [];
  for (const f of capped) {
    names.push(f.filename);
    if (f.patch) parts.push(`--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}`);
    else omitted.push(f.filename);
  }
  if (truncated)
    logWarning(
      `Incremental diff truncated: ${files.length} files changed since ${base.slice(0, 7)}, reviewing the first ${MAX_DIFF_FILES}.`
    );
  if (omitted.length > 0)
    logWarning(
      `${omitted.length} file(s) have no renderable patch (binary or too large) and were not sent to reviewers: ${omitted.slice(0, 10).join(", ")}${omitted.length > 10 ? ", …" : ""}`
    );
  // Same mid-fetch guard as the full diff (issue #71): a push landing
  // during the compare leaves base...head stale. Fail closed, the new push
  // re-runs and aborts are never read as a pass (issue #46).
  const { data: pull } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr });
  const freshSha = pull.head.sha;
  const stale = head !== freshSha;
  if (stale)
    logWarning(
      `PR head moved during incremental diff fetch (${head.slice(0, 7)} -> ${freshSha.slice(0, 7)}); aborting - a fresh review runs on the new head.`
    );
  return { fileNames: names, diff: parts.join("\n\n"), headSha: freshSha, omitted, truncated, totalFiles: files.length, stale };
}

/** Sticky note for an agent that moved down its fallback chain (issue #101):
 * `a → b (why a failed)`. Undefined when the first model answered alone. */
export function describeFallback(legs: ModelLeg[] | undefined): string | undefined {
  if (!legs || legs.length < 2) return undefined;
  const why = legs[0].error ? ` (${firstLine(legs[0].error).slice(0, 80)})` : "";
  return `${legs.map((l) => l.model).join(" → ")}${why}`;
}

function firstLine(s: string): string {
  // Provider bodies are JSON; prefer the human message inside when present.
  const m = /"message"\s*:\s*"([^"]{1,200})"/.exec(s);
  return (m ? m[1] : s).split("\n")[0];
}

/** Whether the working tree holds the PR's code, so changed files can be
 * read from disk as "full file" context. `pull_request` checks out the merge
 * commit, which does. `issue_comment` (a `/review` comment) checks out the
 * default branch unless the workflow asks for the PR head, and the "full
 * file" context then showed the OLD version of every changed file beside a
 * diff of the new one. An unknown local HEAD keeps the old behavior. */
export function checkoutHasPrCode(eventName: string, localHead: string | null, headSha: string): boolean {
  if (eventName !== "issue_comment") return true;
  if (!localHead) return true;
  return localHead === headSha;
}

function localHeadSha(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/** One agent's accounted spend: totals across all its attempts (issue #52). */
export type AgentSpend = {
  agent: string;
  model: string;
  /** Null when the provider omitted usage: unknown spend, never zero. */
  usage: Usage;
  /** USD pricing for this model, when configured (R6). */
  pricing?: PricingConfig;
  seconds: number;
  attempts: number;
  startedAt: number;
  endedAt: number;
};

/**
 * Footer lines for the sticky (issue #52). Models line groups true spend by
 * model with wall-clock throughput; agents line shows each agent's own spend
 * so retried and failed attempts stay visible instead of vanishing.
 * Unknown usage (provider omitted it) renders as ?/?, never 0/0.
 * Cache and reasoning breakdowns appear only when a provider reported them,
 * so existing no-cache footers are unchanged.
 */
export function summarizeUsage(records: AgentSpend[]): { modelsLine: string; agentsLine: string } {
  const byModel = new Map<
    string,
    {
      In: number; Out: number; cacheRead: number; cacheWrite: number; reasoning: number;
      cost: number; costKnown: boolean; costUnknown: boolean;
      known: boolean; unknown: boolean; start: number; end: number;
    }
  >();
  for (const u of records) {
    const e = byModel.get(u.model) ?? {
      In: 0, Out: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      cost: 0, costKnown: false, costUnknown: false,
      known: false, unknown: false, start: u.startedAt, end: u.endedAt,
    };
    if (u.usage) {
      e.In += u.usage.in;
      e.Out += u.usage.out;
      e.cacheRead += u.usage.cacheRead ?? 0;
      e.cacheWrite += u.usage.cacheWrite ?? 0;
      e.reasoning += u.usage.reasoning ?? 0;
      e.known = true;
      const c = costUsd(u.usage, u.pricing);
      if (c !== null) {
        e.cost += c;
        e.costKnown = true;
      } else {
        e.costUnknown = true;
      }
    } else {
      e.unknown = true;
      if (u.pricing) e.costUnknown = true;
    }
    e.start = Math.min(e.start, u.startedAt);
    e.end = Math.max(e.end, u.endedAt);
    byModel.set(u.model, e);
  }
  const modelsLine = [...byModel.entries()]
    .map(([m, e]) => {
      if (!e.known) return `${m} ?/?`;
      // A "+" marks a partial sum: some agents on this model omitted usage,
      // so the total covers only the known records (dogfood on #72). The
      // agents line names the ?/? agents.
      const partial = e.unknown ? "+" : "";
      // No pace badge on sub-second windows: a 1ms floor turns any output
      // into an absurd rate (dogfood on #72). Fast runs just show totals.
      const elapsed = (e.end - e.start) / 1000;
      const cache = e.cacheRead > 0 || e.cacheWrite > 0
        ? ` · cache ${formatTokens(e.cacheRead)} read/${formatTokens(e.cacheWrite)} write`
        : "";
      const reasoning = e.reasoning > 0 ? ` · reasoning ${formatTokens(e.reasoning)}` : "";
      const cost = e.costKnown ? ` · ≈${formatUsd(e.cost)}${e.costUnknown ? "+" : ""}` : "";
      return (
        `${m} ${formatTokens(e.In)}/${formatTokens(e.Out)}${partial}` +
        (e.Out > 0 && elapsed >= 1 ? ` ${(e.Out / elapsed).toFixed(0)}t/s` : "") +
        cache +
        reasoning +
        cost
      );
    })
    .join(" · ");
  const agentsLine = records
    .map((u) => {
      const spend = u.usage ? `${formatTokens(u.usage.in)}/${formatTokens(u.usage.out)}` : "?/?";
      const pace = u.usage && u.usage.out > 0 && u.seconds > 0 ? ` · ${(u.usage.out / u.seconds).toFixed(0)}t/s` : "";
      const tries = u.attempts === 1 ? "1 attempt" : `${u.attempts} attempts`;
      return `${u.agent} ${spend}${pace} · ${u.seconds.toFixed(0)}s · ${tries}`;
    })
    .join("; ");
  return { modelsLine, agentsLine };
}

/** Findings eligible for inline comments: only reviews that did not opt out
 * via verdict.post_inline (issue #53). Pure helper, unit-tested. */
export function selectInlineFindings(
  reviews: { postInline: boolean; findings: Finding[] }[]
): Finding[] {
  return reviews.filter((r) => r.postInline).flatMap((r) => r.findings);
}

/**
 * Run one review's agents according to `main_mode`.
 * - synthesize: subagents in a bounded pool, then `main` over their findings;
 *   its merge/dismiss decisions apply via mergeSynthesis. A main that returns
 *   no usable synthesis (failed, unparseable, budget gone) falls back to the
 *   plain union of subagent findings — a bad synthesizer never erases them.
 * - parallel (or no runnable main): every agent in one pool, findings unioned.
 * `results` always lists main first, then subagents, matching declaration order.
 */
export type PromptCacheFlags = { diff: boolean; context: boolean };

/** Decide which shared evidence blocks are actually reused by another
 * same-model call. Caching only blocks with real reuse keeps a lone call (or
 * a block used once) from paying an explicit cache-write premium.
 * - subs: diff is shared with same-group siblings and with main; context is
 *   shared among same-group subs (and with main only in parallel mode).
 * - main plain (no findings): uses diff+context, reading what subs warmed.
 * - main synth: never gets context, so only the diff can hit. */
export type PromptCachePlanInput = {
  mainGroup?: string;
  subGroups: (string | undefined)[];
  parallel: boolean;
};
export type PromptCachePlan = {
  mainSynth: PromptCacheFlags;
  mainPlain: PromptCacheFlags;
  subs: PromptCacheFlags[];
};

/** Cross-review cache planning (R3): count diff/context consumers per cache
 * group across ALL reviews, so two independent reviews on the same model and
 * byte-identical scoped prefix share one warm-up/cache group. Group keys
 * already include the view/scope key, so different scopes never match. */
export function planPromptCacheAcross(plans: PromptCachePlanInput[]): PromptCachePlan[] {
  const diffCounts = new Map<string, number>();
  const contextCounts = new Map<string, number>();
  const bump = (m: Map<string, number>, g?: string) => {
    if (!g) return;
    m.set(g, (m.get(g) ?? 0) + 1);
  };
  for (const p of plans) {
    bump(diffCounts, p.mainGroup);
    if (p.parallel) bump(contextCounts, p.mainGroup);
    for (const g of p.subGroups) {
      bump(diffCounts, g);
      bump(contextCounts, g);
    }
  }
  const n = (m: Map<string, number>, g?: string) => (g ? m.get(g) ?? 0 : 0);
  return plans.map((p) => {
    const subFlags = p.subGroups.map((g): PromptCacheFlags =>
      g ? { diff: n(diffCounts, g) >= 2, context: n(contextCounts, g) >= 2 } : { diff: false, context: false }
    );
    const mainPlain: PromptCacheFlags = {
      diff: n(diffCounts, p.mainGroup) >= 2,
      context: n(contextCounts, p.mainGroup) >= 2,
    };
    return {
      mainSynth: { diff: mainPlain.diff, context: false },
      mainPlain,
      subs: subFlags,
    };
  });
}

export function planPromptCache(opts: PromptCachePlanInput): PromptCachePlan {
  return planPromptCacheAcross([opts])[0];
}

/** Synchronous planning barrier across concurrently running reviews: each task
 * submits its local cache-group plan (or skips), and once all have reported,
 * flags are resolved from the cross-review consumer counts. */
export class CachePlanCoordinator {
  private entries: ({ input: PromptCachePlanInput | null; resolve: (p: PromptCachePlan | null) => void } | undefined)[] = [];
  constructor(total: number) {
    this.entries = new Array(total).fill(undefined);
  }
  private settle() {
    if (this.entries.some((e) => e === undefined)) return;
    const active: { index: number; input: PromptCachePlanInput }[] = [];
    this.entries.forEach((e, i) => {
      if (e && e.input) active.push({ index: i, input: e.input });
    });
    const planned = planPromptCacheAcross(active.map((a) => a.input));
    active.forEach((a, k) => this.entries[a.index]!.resolve(planned[k]));
    this.entries.forEach((e) => {
      if (e && !e.input) e.resolve(null);
    });
  }
  request(index: number, input: PromptCachePlanInput): Promise<PromptCachePlan | null> {
    return new Promise((resolve) => {
      this.entries[index] = { input, resolve };
      this.settle();
    });
  }
  skip(index: number): void {
    if (this.entries[index]) return;
    this.entries[index] = { input: null, resolve: () => {} };
    this.settle();
  }
  abandon(index: number): void {
    if (this.entries[index]) return;
    this.entries[index] = { input: null, resolve: () => {} };
    this.settle();
  }
}

/** Cross-review warm-once gate: the first caller for a prefix key runs the
 * request (writing the provider cache); later callers wait for it to finish,
 * then run concurrently on the warm prefix. */
export class CacheWarmGate {
  private doors = new Map<string, Promise<void>>();
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.doors.get(key);
    if (prior) {
      await prior;
      return fn();
    }
    let open!: () => void;
    const done = new Promise<void>((resolve) => (open = resolve));
    this.doors.set(key, done);
    try {
      return await fn();
    } finally {
      open();
    }
  }
}

/** Bounded pool with one cache-warming call per same-group batch. Siblings in
 * a group wait for the first call to finish (writing the provider cache)
 * before starting, so they read the prefix instead of all missing together. */
async function runWithWarmup<T>(
  items: { run: () => Promise<T>; group?: string }[],
  limit: number
): Promise<T[]> {
  if (items.length === 0) return [];
  const counts = new Map<string, number>();
  for (const it of items) if (it.group) counts.set(it.group, (counts.get(it.group) ?? 0) + 1);
  const multi = new Set([...counts].filter(([, n]) => n > 1).map(([g]) => g));
  const firstOfGroup = new Set<number>();
  const seen = new Set<string>();
  items.forEach((it, i) => {
    if (it.group && multi.has(it.group) && !seen.has(it.group)) {
      seen.add(it.group);
      firstOfGroup.add(i);
    }
  });
  const out = new Array<T>(items.length);
  const indexed = items.map((it, i) => ({ it, i }));
  // Wave 1: one warmer per shared group + every task with no siblings (they
  // need no warm-up and must not wait behind another group's warmer).
  const wave1 = indexed.filter(
    ({ it, i }) => !it.group || !multi.has(it.group) || firstOfGroup.has(i)
  );
  // Wave 2: siblings that should read the prefix warmed by wave 1.
  const wave2 = indexed.filter(
    ({ it, i }) => it.group && multi.has(it.group) && !firstOfGroup.has(i)
  );
  for (const wave of [wave1, wave2]) {
    await runPooled(
      wave.map(({ it, i }) => async () => {
        out[i] = await it.run();
      }),
      limit
    );
  }
  return out;
}

export async function runReviewAgents<R extends { findings: Finding[]; synthesis?: Synthesis }>(opts: {
  main: ((priorFindings?: string) => Promise<R>) | null;
  subs: (() => Promise<R>)[];
  synthesize: boolean;
  maxConcurrency: number;
  /** Collapse duplicate subagent findings before handing them to the
   * synthesizer (the final dedupe still runs after synthesis). */
  dedupeSubFindings?: boolean;
  /** Same-model cache groups for warm-once fan-out (M3). Only groups with
   * real cache flags need a group id; omitted = no warm-up needed. */
  mainWarmGroup?: string;
  subWarmGroups?: (string | undefined)[];
}): Promise<{
  results: R[];
  findings: Finding[];
  dismissed: { finding: Finding; reason: string }[];
  synthesis?: Synthesis;
  /** Subagent findings handed to the synthesizer (0 when nothing was synthesized). */
  reported: number;
}> {
  const { main, subs, synthesize, maxConcurrency } = opts;
  if (!synthesize || !main) {
    const items = main
      ? [{ run: () => main(), group: opts.mainWarmGroup }, ...subs.map((run, i) => ({ run, group: opts.subWarmGroups?.[i] }))]
      : subs.map((run, i) => ({ run, group: opts.subWarmGroups?.[i] }));
    const results = await runWithWarmup(items, maxConcurrency);
    return { results, findings: results.flatMap((r) => r.findings), dismissed: [], reported: 0 };
  }
  const subItems = subs.map((run, i) => ({ run, group: opts.subWarmGroups?.[i] }));
  const subResults = await runWithWarmup(subItems, maxConcurrency);
  const subFindings = subResults.flatMap((r) => r.findings);
  const deduped = opts.dedupeSubFindings ? dedupeFindings(subFindings) : subFindings;
  const labeled = labelFindings(deduped);
  if (labeled.length === 0) {
    // Nothing to synthesize. Run main as a plain reviewer so a single-agent
    // frugal pass does not pay for the synthesis schema/summary/prose, and a
    // silent subagent pass still gets the lead's independent check. It keeps
    // its cross-file context on this path.
    const mainResult = await main();
    const results = [mainResult, ...subResults];
    return {
      results,
      findings: [...mainResult.findings, ...subFindings],
      dismissed: [],
      reported: 0,
    };
  }
  const mainResult = await main(renderPriorFindings(labeled));
  const results = [mainResult, ...subResults];
  if (!mainResult.synthesis) {
    return { results, findings: subFindings, dismissed: [], reported: labeled.length };
  }
  const merged = mergeSynthesis(labeled, mainResult.findings, mainResult.synthesis);
  return { results, ...merged, synthesis: mainResult.synthesis, reported: labeled.length };
}

/** Why the check run should be red, or undefined to leave it green. A run
 * where nothing was reviewed comes first: a green check there reads as
 * "reviewed, nothing found". */
export function checkFailure(
  verdict: Verdict,
  status: RunStatus,
  opts: { fail_check_on_request_changes: boolean; fail_check_on_no_review: boolean }
): string | undefined {
  if (status === "error" && opts.fail_check_on_no_review)
    return "OpenReview: nothing was reviewed. No agent returned a usable result; see the warnings above.";
  if (verdict === "request_changes" && opts.fail_check_on_request_changes)
    return "OpenReview verdict: request_changes";
  return undefined;
}

/** Run independent review tasks with at most `limit` in flight, preserving
 * input order. Shared token ledgers and repo caches are concurrency-safe. */
export async function runReviewBatch<T, R>(
  reviews: T[],
  task: (review: T) => Promise<R>,
  limit: number
): Promise<R[]> {
  if (reviews.length === 0) return [];
  return runPooled(
    reviews.map((review) => () => task(review)),
    Math.max(1, Math.min(Math.floor(limit) || 1, reviews.length))
  );
}

/** Run thunks with at most `limit` in flight, preserving result order.
 * Takes thunks, NOT promises: an already-started promise is in flight before
 * the pool can see it, so passing promises caps nothing. */
export async function runPooled<T>(thunks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  if (thunks.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, thunks.length));
  const out: T[] = new Array(thunks.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= thunks.length) return;
      out[i] = await thunks[i]();
    }
  };
  await Promise.all(Array.from({ length: cap }, worker));
  return out;
}

/** Roll up this run's reaction/reply signals, emit a compact `feedback` output
 * and append a human-readable rollup to the Actions step summary (R4). */
async function publishFeedbackSummary(signals: Awaited<ReturnType<typeof collectFeedbackSignals>>): Promise<void> {
  const summary = summarizeFeedback(signals.comments, signals.replies ?? 0);
  const compact = {
    reactions: summary.reactions,
    positive: summary.positive,
    negative: summary.negative,
    byReaction: summary.byReaction,
    acceptanceRate: summary.acceptanceRate,
    replies: summary.replies,
    inline: summary.inline.length,
    suggestedSuppress: summary.suggestedSuppress,
  };
  logInfo(
    `Feedback rollup: ${summary.reactions} reaction(s) (${summary.positive} positive, ${summary.negative} negative), ` +
      `acceptance ${summary.acceptanceRate === null ? "n/a" : (summary.acceptanceRate * 100).toFixed(1) + "%"}, ` +
      `replies ${summary.replies}, inline signals ${summary.inline.length}`
  );
  core.setOutput("feedback", JSON.stringify(compact));
  try {
    await core.summary.addRaw(renderFeedbackSummary(summary) + "\n\n").write();
  } catch {
    // Step summary is best-effort; never fail a review over it.
  }
}

type AskFlowOpts = {
  octokit: ReturnType<typeof github.getOctokit>;
  owner: string;
  repo: string;
  prNumber: number;
  config: ReturnType<typeof parseConfig>;
  keys: ReturnType<typeof resolveKeysFromEnv>;
  question: string;
  quoted: string;
  sessionId: string;
  deadlineAt: number;
  dryRun: boolean;
};

/**
 * In-thread Q&A (issue #23): answer `/ask` from the PR diff plus the
 * recorded prior findings, then log the sticky's reaction signal (the
 * learning half of issue #43; read-only, never changes behavior).
 */
async function runAskFlow(opts: AskFlowOpts): Promise<void> {
  const { octokit, owner, repo, prNumber, config, keys } = opts;
  const { fileNames, diff, stale } = await getPrDiff(
    octokit, owner, repo, prNumber, (github.context.payload as any).pull_request?.head?.sha
  );
  if (stale) {
    logWarning("Ask: PR head moved during diff fetch; answering from the fetched (slightly old) diff.");
  }
  if (!diff.trim() || fileNames.length === 0) {
    logWarning("Ask: empty diff, nothing to answer from.");
    return;
  }
  // Prior findings ground follow-ups ("what about the P1?") without
  // re-running any agent. Absent state just means a thinner prompt.
  let prior: { file: string; line?: number; comment: string }[] = [];
  try {
    const sticky = await findStickyComment(octokit, owner, repo, prNumber);
    const state = sticky?.body ? parseStickyState(sticky.body) : null;
    if (state) prior = state.reviews.flatMap((r) => r.findings);
  } catch {
    logWarning("Ask: prior run state unreadable; answering from the diff alone.");
  }
  const mainDef = config.reviews[0]?.main;
  const resolved = resolveAskProvider(config);
  if (!resolved.ok || !mainDef) {
    logWarning(`Ask: cannot pick an answering provider (${!mainDef ? "no reviews configured" : (resolved as { reason: string }).reason}).`);
    return;
  }
  const { provider } = resolved;
  const providerName = mainDef.provider;
  const { system, user } = buildAskPrompt({
    diff: diff.slice(0, config.defaults.max_diff_chars ?? 80000),
    priorFindings: prior,
    quoted: opts.quoted,
    question: opts.question,
  });
  let answer: string;
  let modelLine = "";
  let failNote = `model ${provider.model} returned nothing usable`;
  try {
    const r = await runTextAgentWithFallback({
      agentName: "ask",
      providerName,
      provider,
      system,
      user,
      keys,
      sessionId: opts.sessionId,
      deadlineAt: opts.deadlineAt,
      runBudget: createTokenBudget(config.defaults.max_tokens_per_run),
      agentBudget: createTokenBudget(config.defaults.max_tokens_per_agent),
      runCostBudget: createCostBudget(config.defaults.max_cost_usd),
      maxOutputTokens: config.defaults.max_output_tokens,
    });
    answer = r.text;
    // A missing key or a spent budget returns no text without throwing; say
    // which, instead of blaming the model.
    if (r.outcome === "skipped-no-key") {
      failNote = `no API key is set for provider \`${providerName}\``;
      logWarning(`Ask: ${failNote}.`);
    } else if (r.outcome === "budget-exhausted") {
      failNote = "the run budget ran out before the model was called";
    }
    modelLine = `${r.model}${r.usage ? ` · ${formatTokens(r.usage.in)}/${formatTokens(r.usage.out)} in/out` : ""}`;
  } catch (e) {
    logWarning(`Ask: answering failed (${e instanceof Error ? e.message : String(e)}).`);
    answer = "";
  }
  if (opts.dryRun) {
    logInfo(`DRY RUN ask answer (model ${provider.model}):\n${(answer || "(no answer)").slice(0, 2000)}`);
    return;
  }
  // The answer carries its own marker so reaction collection (which scans
  // bot comments by `<!-- openreview:` prefix) includes answers. It is NOT
  // the sticky marker, so sticky lookup (first-line match) never selects it.
  const body = answer
    ? `<!-- openreview:answer -->\n**OpenReview answer** (to \`${opts.question.slice(0, 120)}\`)\n\n${answer}\n\n<sub>Answered with \`${modelLine || provider.model}\` · react on this comment to teach future reviews · ask again with \`/ask\`</sub>`
    : `<!-- openreview:answer -->\nOpenReview could not answer that (${failNote}). Try rephrasing, or run a fresh review with \`/review\`.`;
  await octokit.rest.issues.createComment({ owner, repo, issue_number: prNumber, body });
  logInfo(`Ask: answered question (${opts.question.slice(0, 80)}).`);
  const signals = await collectFeedbackSignals(octokit, owner, repo, prNumber);
  logInfo(`Feedback signals: ${JSON.stringify(signals.totals)} across ${signals.comments.length} bot comment(s).`);
  await publishFeedbackSummary(signals);
}


export async function run(): Promise<void> {
  try {
    initLogger();
    const token = process.env["INPUT_GITHUB-TOKEN"] || process.env.GITHUB_TOKEN || "";
    if (!token) throw new Error("Missing github-token (GITHUB_TOKEN).");
    const octokit = github.getOctokit(token);
    const ctx = github.context;
    const issue = (ctx.payload as any).issue;
    const prNumber =
      ctx.payload.pull_request?.number ??
      (issue?.pull_request ? issue.number : undefined) ??
      Number(process.env.PR_NUMBER ?? 0);
    if (!prNumber) {
      logWarning("No pull_request context; nothing to review. (Supports pull_request + issue_comment /review)");
      return;
    }
    const { owner, repo } = ctx.repo;
    const configPath = core.getInput("config-path") || ".github/openreview.yml";
    const dryRun = (core.getInput("dry-run") || "false").toLowerCase() === "true";

    const { config, path } = await loadConfig(configPath, core.getInput("config-path") !== "");
    logInfo(`Loaded config: ${path} (${config.reviews.length} reviews)`);
    // Fail fast on dotted provider refs that resolve to nothing (issue #67):
    // a typo'd `opencode.flah` errors here naming both halves, before any
    // budget is spent. Legacy plain-unknown names keep warn-and-skip per agent.
    assertProviderRefs(config);
    if (config.requires_action) {
      // Prefer the action's own package.json (issue #58c): the workflow
      // usually pins a floating ref (@v1) that GITHUB_ACTION_REF cannot
      // resolve, which used to skip the check.
      const running =
        runningActionVersion(process.env as any) ??
        builtActionVersion({ actionPath: process.env.GITHUB_ACTION_PATH, distDir: import.meta.dirname });
      if (running && !satisfiesActionVersion(config.requires_action, running)) {
        throw new Error(
          `This openreview.yml needs action ${config.requires_action} but the runner is ${running}. ` +
            `Bump the workflow ref (e.g. uses: sankara-sabapathy/openreview@v1) to a release satisfying the constraint.`
        );
      }
    }
    const keys = resolveKeysFromEnv(process.env as any);
    // In-thread Q&A (issue #23): `/ask <question>` on a PR is answered from
    // the diff, before the review gate below (which would reject any body
    // that is not exactly the review command). Same write-access rule as
    // /review: BASE-repo secrets are live here too (issue #59).
    const askParsed =
      (ctx.payload as any).issue?.pull_request != null
        ? parseAskComment((ctx.payload as any).comment?.body)
        : null;
    if (askParsed) {
      if (
        !isAskAllowed(
          (ctx.payload as any).comment?.author_association,
          core.getInput("allowed-author-associations")
        )
      ) {
        logWarning(
          `Ask denied: sender association '${(ctx.payload as any).comment?.author_association ?? "NONE"}' may not spend provider budget. Nothing was answered or posted.`
        );
        return;
      }
      const askDeadline = Date.now() + (config.defaults.max_runtime_s ?? 1200) * 1000;
      await runAskFlow({
        octokit,
        owner,
        repo,
        prNumber,
        config,
        keys,
        question: askParsed.question,
        quoted: askParsed.quoted,
        sessionId: process.env.GITHUB_RUN_ID ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        deadlineAt: askDeadline,
        dryRun,
      });
      return;
    }
    // Authorization gate (issue #59): `issue_comment` runs in the BASE repo
    // context, so the secrets are live. Without this, anyone on the internet
    // could comment the command on any PR and spend the maintainer's keys.
    // Runs before the diff fetch, the key resolution and every agent call.
    const gate = authorizeTrigger({
      eventName: process.env.GITHUB_EVENT_NAME ?? "",
      commentBody: (ctx.payload as any).comment?.body,
      authorAssociation: (ctx.payload as any).comment?.author_association,
      command: config.defaults.command,
      allowedAssociations: core.getInput("allowed-author-associations"),
    });
    if (!gate.allowed) {
      // Exit 0: an unauthorized trigger must not paint a red X on a PR.
      logWarning(`Trigger denied: ${gate.reason}. Nothing was reviewed or posted.`);
      return;
    }
    // Run-wide wall-clock budget (issue #51). Every agent call clamps its own
    // timeout to what is left, and `runAgent` refuses to start once it is gone.
    const maxRuntimeS = config.defaults.max_runtime_s ?? 1200;
    const maxConcurrency = config.defaults.max_concurrency ?? 4;
    const maxParallelReviews = config.defaults.max_parallel_reviews ?? 2;
    const latencyTargetS = config.defaults.latency_target_s ?? 300;
    const maxTokensPerRun = config.defaults.max_tokens_per_run ?? 1_000_000;
    const maxTokensPerAgent = config.defaults.max_tokens_per_agent ?? 250_000;
    const maxOutputTokens = config.defaults.max_output_tokens ?? 16000;
    const maxCostUsd = config.defaults.max_cost_usd ?? 0;
    const runBudget = createTokenBudget(maxTokensPerRun);
    const runCostBudget = createCostBudget(maxCostUsd);
    const memory = loadMemorySuppressions(config.defaults.memory_file ?? ".github/openreview-memory.yml");
    const memorySuppress = memory.suppress;
    if (memory.found) {
      if (memory.invalid.length > 0) logWarning(`Memory file: ignored ${memory.invalid.length} invalid suppression pattern(s).`);
      if (memorySuppress.length > 0) logInfo(`Memory file: loaded ${memorySuppress.length} reviewed suppression pattern(s).`);
    }
    const deadlineAt = Date.now() + maxRuntimeS * 1000;
    logInfo(
      `Run budget: ${maxRuntimeS}s total (soft target ${latencyTargetS}s), ${maxConcurrency} agent(s) in flight per review, ` +
        `${maxParallelReviews} review(s) in parallel; ` +
        `tokens ${maxTokensPerRun > 0 ? formatTokens(maxTokensPerRun) + " run" : "unlimited run"} / ` +
        `${maxTokensPerAgent > 0 ? formatTokens(maxTokensPerAgent) + " per agent" : "unlimited per agent"}, ` +
        `max output ${formatTokens(maxOutputTokens)}/call` +
        (maxCostUsd > 0 ? `, USD budget $${maxCostUsd}` : "") +
        (config.reviews.length > 1
          ? `; projected worst case ~${Math.ceil(
              (config.reviews.length *
                config.reviews.reduce((n, r) => n + 1 + r.subagents.length, 0) *
                ((config.reviews[0].main ? 3 : 0) + 1)) /
                60
            )} min without the budget kicking in`
          : "")
    );
    // Stable session per workflow run (required by OpenCode Go/Zen routing).
    const sessionId =
      process.env.GITHUB_RUN_ID ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    logInfo(`Reviewing PR #${prNumber} in ${owner}/${repo}`);
    const runStartedAt = Date.now();
    const diffStartedAt = Date.now();
    const { fileNames, diff, headSha, omitted, truncated, totalFiles, stale } = await getPrDiff(
      octokit, owner, repo, prNumber, (ctx.payload as any).pull_request?.head?.sha
    );
    const diffFetchSeconds = (Date.now() - diffStartedAt) / 1000;
    if (stale) {
      // Head moved mid-fetch: the file list may mix two pushes. Abort — the
      // newer push triggers its own run. Outputs mirror the no-review path
      // below so consumers never read this as a pass (issue #46).
      core.setOutput("verdict", "comment");
      core.setOutput("review_status", "error");
      logWarning("Head moved during diff fetch; aborting — a fresh review runs on the new head.");
      return;
    }
    logInfo(`Diff: ${fileNames.length} files, ${diff.length} chars (head ${headSha.slice(0, 7)})`);
    logDebug(`Diff files: ${fileNames.join(", ")}`);
    // Prompt-injection tripwire (issue #58a): the diff is untrusted
    // PR-author text. Flagged lines are still reviewed as code; the note
    // tells a human where to look harder.
    const injectionHits = scanPromptInjection(diff);
    let injectionNote: string | null = null;
    if (injectionHits.length > 0) {
      injectionNote =
        `${injectionHits.length} instruction-shaped line(s) in the diff ` +
        `(treating the diff as untrusted data): ${injectionHits.slice(0, 3).join(" | ")}`;
      logWarning(`Prompt-injection scan: ${injectionNote}`);
    }
    // Incremental re-review (issue #18): recover the last-reviewed SHA and
    // open findings from the sticky's machine-readable state (slice 0).
    // Only `synchronize` pushes qualify — a manual /review is an explicit
    // ask for a fresh full review. One sticky lookup per run, not per review.
    const isSynchronize = (ctx.payload as any).action === "synchronize";
    type PriorCarry = { sha: string; verdict: Verdict; truncated: boolean; findings: StickyFindingState[] };
    const priorByReview = new Map<string, PriorCarry>();
    if (isSynchronize && config.reviews.some((r) => r.incremental)) {
      try {
        const sticky = await findStickyComment(octokit, owner, repo, prNumber);
        const state = sticky?.body ? parseStickyState(sticky.body) : null;
        if (state) {
          for (const r of state.reviews) {
            priorByReview.set(r.id, {
              sha: state.sha,
              verdict: r.verdict === "approve" || r.verdict === "request_changes" ? r.verdict : "comment",
              truncated: r.truncated,
              findings: r.findings,
            });
          }
          logInfo(
            `Incremental carry: prior run at ${state.sha.slice(0, 7)} recorded ${state.reviews.length} review(s) with state.`
          );
        } else {
          logInfo("Incremental: no prior run state in sticky; reviews fall back to full diff.");
        }
      } catch (e) {
        logWarning(`Incremental: sticky lookup failed (${(e as Error).message}); falling back to full diff.`);
      }
    }
    // One incremental diff per run (all reviews share the prior run's SHA).
    // A base that no longer resolves (force-push rewrote history) 404s the
    // compare call — then re-reviewing everything is the honest fallback.
    const incBase = [...priorByReview.values()].map((p) => p.sha)[0];
    let incDiff: PrDiff | null = null;
    if (incBase && incBase !== headSha) {
      try {
        incDiff = await getIncrementalDiff(octokit, owner, repo, prNumber, incBase, headSha);
        if (incDiff.stale) {
          core.setOutput("verdict", "comment");
          core.setOutput("review_status", "error");
          logWarning("Head moved during incremental diff fetch; aborting - a fresh review runs on the new head.");
          return;
        }
        logInfo(
          `Incremental diff: ${incDiff.fileNames.length} files, ${incDiff.diff.length} chars (${incBase.slice(0, 7)}..${headSha.slice(0, 7)})`
        );
      } catch (e) {
        logWarning(`Incremental diff failed (${(e as Error).message}); falling back to full diff.`);
        incDiff = null;
      }
    }
    if (truncated)
      logWarning(`PR touches more than ${MAX_DIFF_FILES} files; only the first ${MAX_DIFF_FILES} were reviewed.`);
    if (omitted.length > 0)
      logWarning(`${omitted.length} changed file(s) skipped (binary or patch too large): ${omitted.slice(0, 10).join(", ")}${omitted.length > 10 ? ", …" : ""}`);
    const inScope = filterIgnored(fileNames, config.defaults.ignore ?? []);
    if (!diff.trim() || inScope.length === 0) {
      logInfo("Empty diff or all files ignored.");
      return;
    }
    // Parse the multi-file diff once; every review scopes from this (#47).
    const parsedDiff = splitDiff(diff);
    if (parsedDiff.length === 0)
      logWarning(`Diff parser found no per-file patches for ${fileNames.length} changed file(s).`);
    // Repo index built ONCE per run and shared by every review's context
    // builder (issue #55): the walk + candidate reads used to repeat per review.
    const repoIndex = buildRepoIndex(process.cwd(), config.defaults.ignore ?? []);
    const prCodeOnDisk = checkoutHasPrCode(process.env.GITHUB_EVENT_NAME ?? "", localHeadSha(), headSha);
    if (!prCodeOnDisk)
      logWarning(
        "Checkout is not the PR head (a /review comment checks out the default branch), so changed files " +
          "are not sent as full-file context; they would show the old code. Callers and context_files still are."
      );

    type AgentRun = {
      agent: string;
      providerName: string;
      outcome: AgentOutcome;
      seconds: number;
      error?: string;
      /** e.g. "cat-jam-free → glm-5.3-flash (Model is unavailable)" */
      fallback?: string;
    };
    const perReview: {
      id: string;
      verdict: Verdict;
      findings: Finding[];
      /** Summary + walkthrough from the synthesizer, when it produced one. */
      synthesis?: Synthesis;
      /** Subagent findings the synthesizer dismissed, with its reasons. */
      dismissed: { finding: Finding; reason: string }[];
      errors: string[];
      /** Agents that actually reviewed (issue #46: only these may vote). */
      counted: boolean;
      /** verdict.post_inline honored per review (issue #53). */
      postInline: boolean;
      agents: AgentRun[];
      usage: AgentSpend[];
      /** Unmatched prior findings re-entering next run's state (issue #18). */
      carried?: StickyFindingState[];
      /** Pre-rendered incremental ledger lines for the sticky footer. */
      ledger?: string[];
    }[] = [];
    // Incremental parsed diff, shared by every incremental review in the run.
    const parsedInc = incDiff ? splitDiff(incDiff.diff) : [];
    /** Reviews whose diff was batched or partly left out, for the sticky. */
    const diffCoverage: string[] = [];
    const incIgnore = config.defaults.ignore ?? [];
    const seenReviewSignatures = new Set<string>();
    const routingNotes: string[] = [];
    const verificationNotes: string[] = [];
    const uniqueReviews = config.reviews.filter((review) => {
      const reviewSig = reviewSignature(review, config.defaults);
      if (seenReviewSignatures.has(reviewSig)) {
        logWarning(`Review ${review.id}: identical to an earlier review; skipped duplicate coverage.`);
        return false;
      }
      seenReviewSignatures.add(reviewSig);
      return true;
    });
    type ReviewView = {
      files: string[];
      batches: { diff: string; files: string[] }[];
      contexts: string[];
      key: string;
    };
    type ReviewTaskResult = {
      entry?: (typeof perReview)[number];
      coverage: string[];
      routing: string[];
      verification: string[];
      timings?: { review: string; analyzers: number; context: number; agents: number; verify: number; total: number };
    };
    // Shared across reviews (R3): identical evidence views/analyzer results are
    // built once, cache flags are settled across all reviews, and one warm-up
    // call writes each shared prefix before siblings read it.
    const sharedViews = new Map<string, ReviewView>();
    const sharedRepoMaps = new Map<string, string>();
    const sharedAnalyzers = new Map<string, Finding[]>();
    const cacheWarmGate = new CacheWarmGate();
    const cacheCoordinator = new CachePlanCoordinator(uniqueReviews.length);
    // Cross-review cache planning needs every review to report before any call
    // starts, which is safe only when all reviews can be in flight together;
    // with a smaller concurrency limit fall back to per-review planning.
    const crossReviewCache = maxParallelReviews >= uniqueReviews.length;
    const runReviewTask = async (review: (typeof config.reviews)[number], taskIndex: number): Promise<ReviewTaskResult> => {
      const diffCoverage: string[] = [];
      const routingNotes: string[] = [];
      const verificationNotes: string[] = [];
      const taskStartedAt = Date.now();
      const prior = priorByReview.get(review.id) ?? null;
      const fullScoped = inScope.filter((f) => matchesAny(f, review.if_paths));
      const incFiles = incDiff ? filterIgnored(incDiff.fileNames, incIgnore) : null;
      const incScoped = incFiles ? incFiles.filter((f) => matchesAny(f, review.if_paths)) : null;
      // One decision point for all three paths (issue #18): full review,
      // incremental review of the additive diff, or carry without agents.
      const mode = decideIncremental({
        incremental: review.incremental,
        isSynchronize,
        prior: prior ? { sha: prior.sha, truncated: prior.truncated } : null,
        headSha,
        incDiffOk: incDiff !== null,
        incScopedEmpty: incScoped !== null && incScoped.length === 0,
      });
      if (mode.kind === "carry") {
        // No new commits, or no new in-scope changes: carry the previous
        // verdict forward without spending provider budget. Fixes cannot
        // have landed where nothing changed, so priors stay open by
        // construction, never silently dropped. Carry implies prior state
        // by decideIncremental's construction.
        const p = prior!;
        const why =
          mode.reason === "no-new-commits"
            ? "no new commits since the last review"
            : "no new in-scope changes";
        logInfo(`Review ${review.id}: incremental carry (${why}); ${p.findings.length} prior finding(s) stand.`);
        cacheCoordinator.skip(taskIndex);
        return {
          entry: {
            id: review.id,
            verdict: p.verdict,
            findings: [],
            dismissed: [],
            errors: [],
            counted: true,
            postInline: review.verdict.post_inline !== false,
            agents: [],
            usage: [],
            carried: p.findings,
            ledger: [
              `\n> 🔁 Incremental since \`${p.sha.slice(0, 7)}\`: ${why}; ` +
                `${p.findings.length} prior finding(s) carried, verdict stands at ${p.verdict}.`,
            ],
          },
          coverage: diffCoverage,
          routing: routingNotes,
          verification: verificationNotes,
        };
      }
      const incActive = mode.kind === "incremental";
      const baseFiles = incActive ? incFiles! : inScope;
      const scopedFiles = incActive ? incScoped! : fullScoped;
      if (scopedFiles.length === 0) {
        logInfo(`Review ${review.id}: no matching paths, skipped.`);
        cacheCoordinator.skip(taskIndex);
        return { coverage: diffCoverage, routing: routingNotes, verification: verificationNotes };
      }
      // Scoped diff (issue #47). `if_paths` used to decide only *whether* a
      // review ran — agents always got the whole PR diff, so a src/-only review
      // still paid for (and could comment on) website/ and dist/. Parsed once per
      // run, reused by every review and agent. Incremental reviews scope the
      // additive diff instead (issue #18).
      const useParsed = incActive ? parsedInc : parsedDiff;
      const scopedDiff = scopeDiff(scopedFiles, useParsed, baseFiles.length);
      // M5: cheap deterministic triage decides effort before any model call.
      const configuredEffort = review.effort ?? config.defaults.effort ?? "auto";
      const effortPlan = planEffort(scopedFiles, scopedDiff, configuredEffort);
      logInfo(
        `Review ${review.id}: triage risk=${effortPlan.risk} (${effortPlan.reasons.join("; ")}), effort=${effortPlan.effort}`
      );
      if (effortPlan.effort !== "standard") {
        routingNotes.push(
          `> 🧭 \`${review.id}\`: effort \`${effortPlan.effort}\` (risk ${effortPlan.risk}: ${effortPlan.reasons.join("; ")})`
        );
      }
      // Cross-file context (issue #20): selected evidence per batch, budgeted.
      // A /review checkout without the PR head keeps the old no-full-files path
      // (callers/context_files still allowed; stale changed files are not sent).
      const contextMode = prCodeOnDisk ? resolveContextMode(review, config.defaults) : undefined;
      const includeFullFiles = prCodeOnDisk && contextMode === "full";
      const changedRanges = new Map<string, [number, number][]>();
      for (const p of useParsed) {
        changedRanges.set(p.file, parseHunkRanges(p.patch).map((r) => [r.start, r.end] as [number, number]));
      }
      // Built-in analyzers run once per review on this review's scoped files;
      // their exact findings are evidence for agents and also merged into the
      // final review deterministically (no model call).
      const analyzerStartedAt = Date.now();
      const analyzerKey = `${incActive ? "inc" : "full"}|${effortPlan.analyzerLevel}|${scopedFiles.slice().sort().join("\n")}`;
      let analyzerFindings = sharedAnalyzers.get(analyzerKey);
      if (!analyzerFindings) {
        analyzerFindings = config.defaults.analyzers
          ? analyzeDiff(useParsed, scopedFiles, { level: effortPlan.analyzerLevel })
          : [];
        if (config.defaults.analyzers) sharedAnalyzers.set(analyzerKey, analyzerFindings);
      }
      const analyzersSeconds = (Date.now() - analyzerStartedAt) / 1000;
      if (analyzerFindings.length > 0) {
        logInfo(`Review ${review.id}: built-in analyzers found ${analyzerFindings.length} deterministic finding(s).`);
      }
      // Build a diff/context view for one evidence scope (whole review or a
      // specialist's if_paths slice). Big diffs are batched per view; context
      // is built per batch and includes only analyzer evidence for that batch.
      const buildView = (files: string[], label: string, contextFiles: string[]): ReviewView => {
        const maxDiffChars = config.defaults.max_diff_chars ?? 80000;
        const maxContextChars = review.max_context_chars ?? config.defaults.max_context_chars ?? 20000;
        const viewKey = JSON.stringify([
          files.slice().sort(),
          contextFiles.slice().sort(),
          contextMode ?? null,
          includeFullFiles,
          maxContextChars,
          effortPlan.analyzerLevel,
          config.defaults.analyzers ? "analyzers" : "no-analyzers",
          incActive ? "inc" : "full",
        ]);
        const cachedView = sharedViews.get(viewKey);
        if (cachedView) return cachedView;
        const repoMapChars = config.defaults.repo_map_chars ?? 0;
        let repoMap = "";
        if (repoMapChars > 0) {
          const mapKey = `${repoMapChars}|${files.slice().sort().join("\n")}`;
          const cachedMap = sharedRepoMaps.get(mapKey);
          if (cachedMap !== undefined) repoMap = cachedMap;
          else {
            const res = buildRepoMap(process.cwd(), repoIndex.files, { focusFiles: files, maxChars: repoMapChars });
            repoMap = res.text;
            sharedRepoMaps.set(mapKey, repoMap);
            if (repoMap)
              logDebug(
                `Review ${label}: repo map ${repoMap.length} chars from ${res.filesScanned} file(s), ${res.bytesScanned} bytes scanned`
              );
          }
        }
        const viewDiff = scopeDiff(files, useParsed, baseFiles.length);
        let batches: { diff: string; files: string[] }[];
        if (viewDiff.length <= maxDiffChars) {
          batches = [{ diff: viewDiff, files }];
        } else {
          // Leaves room for the batch note so the agent's cut never lands in a patch.
          const plan = planDiffBatches(
            files,
            useParsed,
            maxDiffChars - 300,
            config.defaults.max_diff_batches ?? 3
          );
          const n = plan.batches.length;
          batches = plan.batches.map((batchFiles, i) => ({
            files: batchFiles,
            diff:
              `# OpenReview batch note: batch ${i + 1} of ${n}. The PR's other changed files are reviewed in separate batches; judge only the files below.\n\n` +
              scopeDiff(batchFiles, useParsed, 0),
          }));
          if (batches.length === 0) batches = [{ diff: viewDiff, files }];
          const reviewed = plan.batches.reduce((sum, b) => sum + b.length, 0);
          if (n > 1 || plan.leftOut.length > 0 || plan.oversized.length > 0) {
            const names = (list: string[]) =>
              list.slice(0, 10).map((f) => `\`${f}\``).join(", ") +
              (list.length > 10 ? `, and ${list.length - 10} more` : "");
            let facts = `reviewed ${reviewed} of ${files.length} files in ${n} batch(es)`;
            if (plan.leftOut.length > 0) facts += `; left out: ${names(plan.leftOut)}`;
            if (plan.oversized.length > 0) facts += `; cut inside: ${names(plan.oversized)}`;
            diffCoverage.push(`\`${label}\` ${facts}`);
            logWarning(`Review ${label}: ${facts}.`);
          }
        }
        logDebug(`Review ${label}: ${files.length}/${baseFiles.length} scoped file(s) sent (${viewDiff.length} chars)`);
        const contexts = batches.map((batch) => {
          const allowed = new Set(batch.files);
          const evidence = [renderAnalyzerEvidence(analyzerFindings.filter((f) => allowed.has(f.file))), repoMap]
            .filter(Boolean)
            .join("\n\n");
          return buildContextBlock({
            repoRoot: process.cwd(),
            scopedFiles: batch.files,
            contextFiles,
            includeFullFiles,
            mode: contextMode,
            changedRanges,
            extraEvidence: evidence || undefined,
            maxContextChars,
            ignore: config.defaults.ignore ?? [],
          }, repoIndex).block;
        });
        const view: ReviewView = { files, batches, contexts, key: viewKey };
        sharedViews.set(viewKey, view);
        return view;
      };
      type TaskResult = {
        findings: Finding[];
        usage: Usage;
        pricing?: PricingConfig;
        seconds: number;
        attempts: number;
        startedAt: number;
        endedAt: number;
        error?: string;
        outcome: AgentOutcome;
        agent: string;
        providerName: string;
        model: string;
        synthesis?: Synthesis;
        /** Models tried along the fallback chain (issue #101), in order. */
        legs?: ModelLeg[];
      };
      // Prior-round carry for incremental reviews (issue #18). Rendered once
      // per review; subagents validate each entry, the synthesizer inherits
      // through its cited sources (see mergeSynthesis).
      const priorRender =
        incActive && prior && prior.findings.length > 0 ? renderPriorReview(prior.findings) : null;
      const priorReview = priorRender
        ? {
            baseShort: prior!.sha.slice(0, 7),
            headShort: headSha.slice(0, 7),
            block: priorRender.block,
          }
        : undefined;
      const mainDef = { ...review.main, name: review.main.name ?? `${review.id}:main` };
      const rawSubDefs = review.subagents.map((s, i) => ({ ...s, name: s.name ?? `${review.id}:sub${i}` }));
      const synthesize = review.main_mode !== "parallel";
      // Identical subagent definitions are duplicate coverage: run once.
      const seenSubSigs = new Set<string>();
      const uniqueSubDefs = rawSubDefs.filter((s) => {
        const sig = agentSignature(s);
        if (seenSubSigs.has(sig)) {
          logWarning(`Review ${review.id}: subagent ${s.name} duplicates earlier coverage; skipped.`);
          return false;
        }
        seenSubSigs.add(sig);
        return true;
      });
      const routedSubDefs = effortPlan.effort === "frugal" ? [] : uniqueSubDefs;
      if (effortPlan.effort === "frugal" && uniqueSubDefs.length > 0) {
        logInfo(`Review ${review.id}: frugal effort — skipping ${uniqueSubDefs.length} subagent(s); main runs as a plain reviewer.`);
      }
      const contextStartedAt = Date.now();
      const mainContextFiles = [...review.context_files, ...(mainDef.context_files ?? [])];
      const mainView = buildView(scopedFiles, review.id, mainContextFiles);
      // Specialist evidence scopes: resolve each subagent's if_paths to a
      // scoped view; zero matching files = no call for that specialist.
      const subDefs: typeof rawSubDefs = [];
      const subViews: ReviewView[] = [];
      for (const s of routedSubDefs) {
        let files = scopedFiles;
        if (s.if_paths && s.if_paths.length > 0) {
          files = scopedFiles.filter((f) => matchesAny(f, s.if_paths!));
          if (files.length === 0) {
            logInfo(`Review ${review.id}: subagent ${s.name} skipped — no changed files match its if_paths.`);
            continue;
          }
        }
        const ctxFiles = [...review.context_files, ...(s.context_files ?? [])];
        const sameScope =
          files.length === scopedFiles.length &&
          files.every((f, i) => f === scopedFiles[i]) &&
          JSON.stringify(ctxFiles) === JSON.stringify(mainContextFiles);
        subDefs.push(s);
        subViews.push(sameScope ? mainView : buildView(files, `${review.id}/${s.name}`, ctxFiles));
      }
      const contextSeconds = (Date.now() - contextStartedAt) / 1000;
      const groupOf = (a: { provider: string }): string | undefined => {
        let prov = config.providers[a.provider];
        if (!prov) {
          if (!a.provider.includes(".")) return undefined;
          prov = resolveDottedProvider(config.providers, a.provider).config;
        }
        return cacheGroupKey(prov, keys, process.env as any, sessionId);
      };
      const scopedGroup = (base: string | undefined, view: ReviewView) => (base ? `${base}|${view.key}` : undefined);
      const mainGroup = scopedGroup(groupOf(mainDef), mainView);
      const subGroups = subDefs.map((d, i) => scopedGroup(groupOf(d), subViews[i]));
      // Wait for every active review to submit its local groups, then count
      // consumers across reviews (R3). Early-skipped reviews call skip().
      const localCacheInput = { mainGroup, subGroups, parallel: !synthesize };
      const cachePlan = crossReviewCache
        ? (await cacheCoordinator.request(taskIndex, localCacheInput)) ?? {
            mainSynth: { diff: false, context: false },
            mainPlain: { diff: false, context: false },
            subs: subGroups.map(() => ({ diff: false, context: false })),
          }
        : planPromptCache(localCacheInput);
      const sharing = cachePlan.subs.filter((f) => f.diff || f.context).length;
      logInfo(
        `Review ${review.id}: launching ${1 + subDefs.length} agent(s) [${[mainDef, ...subDefs]
          .map((a) => `${a.name}/${a.provider}`)
          .join(", ")}] on ${scopedFiles.length} file(s), strategy=${review.strategy}, ` +
          `main_mode=${synthesize ? "synthesize" : "parallel"}` +
          (sharing > 0 ? `, cache-sharing subagents=${sharing}` : "") +
          (analyzerFindings.length > 0 ? `, analyzer findings=${analyzerFindings.length}` : "") +
          (priorReview ? `, incremental carry (${priorRender!.shown}/${priorRender!.total} prior findings)` : "")
      );
      const resolveRef = (ref: string): ProviderConfig | undefined => {
        if (config.providers[ref]) return config.providers[ref];
        if (!ref.includes(".")) return undefined;
        try {
          return resolveDottedProvider(config.providers, ref).config;
        } catch {
          return undefined;
        }
      };
      const escalationCfg = review.escalation ?? config.defaults.escalation;
      const escalationProvider = escalationCfg ? resolveRef(escalationCfg.to) : undefined;
      if (escalationCfg && !escalationProvider) {
        logWarning(`Review ${review.id}: escalation provider '${escalationCfg.to}' not found; escalation disabled.`);
      }
      // Thunks, not promises: runAgent must not start until the pool allows it
      // (an eager promise is already in flight, so the cap would be a no-op).
      // The optional argument is the synthesizer's <prior_findings> block,
      // known only once the subagents have finished.
      const makeTask = (
        a: { name: string; provider: string; instructions: string },
        isMain: boolean,
        view: ReviewView,
        subFlags: PromptCacheFlags = { diff: false, context: false },
        gateGroup?: string,
        override?: { providerName: string; provider: ProviderConfig },
        sharedAgentBudget?: TokenBudget
      ): ((priorFindings?: string) => Promise<TaskResult>) | null => {
        let provider = override?.provider ?? config.providers[a.provider];
        if (!provider) {
          if (a.provider.includes(".")) {
            // Validated at load; throws naming both halves as a backstop.
            provider = resolveDottedProvider(config.providers, a.provider).config;
          } else {
            logWarning(`Review ${review.id}: unknown provider '${a.provider}', skipped agent ${a.name}.`);
            return null;
          }
        }
        const p = provider;
        const providerName = override?.providerName ?? a.provider;
        // Per-agent ledger survives batches, retries, fallback legs, and an
        // escalation pass sharing the same agent's allowance.
        const agentBudget = sharedAgentBudget ?? createTokenBudget(maxTokensPerAgent);
        const failedTask = (e: unknown): TaskResult => {
          const msg = (e as Error).message;
          logWarning(`Agent ${a.name} failed: ${msg}`);
          // A failed agent still spent tokens on its attempts (issue #52):
          // AgentFailedError carries the totals so the footer can account
          // for them instead of the agent vanishing as "no usage".
          // usageTotal stays null when nothing reported usage — unknown,
          // never zero — so the footer renders ?/? (dogfood on #72).
          const failed = e instanceof AgentFailedError ? e : null;
          const now = Date.now();
          return {
            findings: [] as Finding[],
            usage: failed?.usageTotal ?? null,
            pricing: p.pricing,
            seconds: failed?.seconds ?? 0,
            attempts: failed?.attempts ?? 1,
            startedAt: failed?.startedAt ?? now,
            endedAt: failed?.endedAt ?? now,
            error: msg,
            outcome: "error" as const,
            agent: a.name,
            providerName,
            model: p.model,
            legs: e instanceof ChainFailedError ? e.legs : undefined,
          };
        };
        const mergeSynthesisBatches = (parts: TaskResult[]): Synthesis | undefined => {
          const synths = parts
            .map((part) => part.synthesis)
            .filter((s): s is Synthesis => s !== undefined);
          if (synths.length === 0) return undefined;
          if (synths.length === 1 && parts.length === 1) return synths[0];
          const sourceIds = new Set(synths.flatMap((s) => s.sources.flat()));
          const dismissed = new Map<string, Synthesis["dismissed"][number]>();
          for (const s of synths) {
            for (const d of s.dismissed) {
              if (!dismissed.has(d.id) && !sourceIds.has(d.id)) dismissed.set(d.id, d);
            }
          }
          return {
            summary: synths.map((s) => s.summary.trim()).filter(Boolean).join(" "),
            walkthrough: synths.flatMap((s) => s.walkthrough),
            dismissed: [...dismissed.values()],
            sources: synths.flatMap((s) => s.sources),
          };
        };
        const mergeResults = (parts: TaskResult[]): TaskResult => {
          const first = parts[0];
          const last = parts[parts.length - 1];
          const usage = parts.reduce<Usage>((sum, part) => addUsage(sum, part.usage), null);
          const outcome: AgentOutcome = parts.some((part) => part.outcome === "ok")
            ? "ok"
            : parts.some((part) => part.outcome === "no-findings")
              ? "no-findings"
              : first.outcome;
          const legs = parts.some((part) => part.legs !== undefined)
            ? parts.flatMap((part) => part.legs ?? [])
            : undefined;
          return {
            findings: parts.flatMap((part) => part.findings),
            usage,
            seconds: parts.reduce((sum, part) => sum + part.seconds, 0),
            attempts: parts.reduce((sum, part) => sum + part.attempts, 0),
            startedAt: first.startedAt,
            endedAt: last.endedAt,
            outcome,
            agent: a.name,
            providerName,
            model: last.model,
            pricing: last.pricing,
            synthesis: isMain ? mergeSynthesisBatches(parts) : undefined,
            legs,
          };
        };
        return async (priorFindings?: string) => {
          // Cache flags only mark prompt blocks cacheable; diff/context are
          // still sent below according to priorFindings. Escalation is a
          // different model, so it does not advertise shared cache blocks.
          const cacheFlags = override
            ? { diff: false, context: false }
            : isMain
              ? (priorFindings !== undefined ? cachePlan.mainSynth : cachePlan.mainPlain)
              : subFlags;
          const callBatch = (i: number) => {
            const run = () =>
              runAgentWithFallback({
                agentName: a.name,
                providerName,
                provider: p,
                instructions: a.instructions,
                diff: view.batches[i].diff,
                lang: config.defaults.lang ?? "en",
                keys,
                maxDiffChars: config.defaults.max_diff_chars ?? 80000,
                sessionId,
                // The synthesizer already gets the diff + findings; skipping the
                // cross-file context keeps that second full pass slimmer.
                contextBlock: priorFindings !== undefined ? undefined : view.contexts[i],
                deadlineAt,
                priorFindings,
                // Validation duty sits with the subagents; the synthesizer
                // inherits each finding's status through its cited sources.
                priorReview: !isMain ? priorReview : undefined,
                suggestFixes: review.suggest_fixes ?? true,
                cacheDiff: cacheFlags.diff,
                cacheContext: cacheFlags.context,
                runBudget,
                agentBudget,
                runCostBudget,
                maxOutputTokens,
              });
            // Cross-review warm-once: first call for a shared prefix writes the
            // provider cache; same-key calls from other reviews wait for it.
            const gateKey =
              cacheFlags.diff || cacheFlags.context
                ? `${gateGroup ?? a.name}|${view.key}|b${i}|${cacheFlags.context ? "ctx" : "diff"}`
                : "";
            return gateKey ? cacheWarmGate.run(gateKey, run) : run();
          };
          const toTask = (result: Awaited<ReturnType<typeof callBatch>>): TaskResult => ({
            findings: result.findings,
            usage: result.usage,
            pricing: result.legs?.[result.legs.length - 1]?.pricing ?? p.pricing,
            seconds: result.seconds,
            attempts: result.attempts,
            startedAt: result.startedAt,
            endedAt: result.endedAt,
            outcome: result.outcome,
            agent: a.name,
            providerName,
            model: result.model,
            synthesis: result.synthesis,
            legs: result.legs,
          });
          if (view.batches.length === 1) {
            return callBatch(0).then(toTask).catch(failedTask);
          }
          const parts: TaskResult[] = [];
          for (let i = 0; i < view.batches.length; i++) {
            if (i > 0 && Date.now() >= deadlineAt) {
              logWarning(
                `Agent ${a.name}: run budget exhausted after batch ${i}/${view.batches.length}; keeping earlier batches.`
              );
              diffCoverage.push(
                `\`${review.id}\` agent \`${a.name}\` reviewed only ${parts.length} of ${view.batches.length} batches (run budget ran out)`
              );
              break;
            }
            try {
              parts.push(toTask(await callBatch(i)));
            } catch (e) {
              if (parts.length === 0) return failedTask(e);
              logWarning(
                `Agent ${a.name} failed on batch ${i + 1}/${view.batches.length}: ${(e as Error).message}`
              );
              diffCoverage.push(
                `\`${review.id}\` agent \`${a.name}\` reviewed only ${parts.length} of ${view.batches.length} batches (batch ${i + 1} failed)`
              );
              break;
            }
          }
          if (parts.length === 0) return failedTask(new Error("no diff batches to review"));
          return mergeResults(parts);
        };
      };
      const subEntries: { thunk: (p?: string) => Promise<TaskResult>; warm?: string }[] = [];
      subDefs.forEach((a, i) => {
        const thunk = makeTask(a, false, subViews[i], cachePlan.subs[i], subGroups[i]);
        if (!thunk) return;
        const f = cachePlan.subs[i];
        subEntries.push({ thunk, warm: f.diff || f.context ? subGroups[i] : undefined });
      });
      const subTasks = subEntries.map((e) => () => e.thunk());
      const subWarmGroups = subEntries.map((e) => e.warm);
      const mainAgentBudget = createTokenBudget(maxTokensPerAgent);
      const mainTask = makeTask(mainDef, true, mainView, undefined, mainGroup, undefined, mainAgentBudget);
      const mainWarmGroup =
        !synthesize && (cachePlan.mainPlain.diff || cachePlan.mainPlain.context) ? mainGroup : undefined;
      // Bounded fan-out (issue #51), with one warm-up call per same-model
      // group (M3) so siblings read the cached prefix instead of all missing.
      const agentsStartedAt = Date.now();
      const {
        results,
        findings: merged,
        dismissed,
        synthesis: initialSynthesis,
        reported,
      } = await runReviewAgents({
        main: mainTask,
        subs: subTasks,
        synthesize,
        maxConcurrency,
        dedupeSubFindings: review.verdict.deduplicate,
        subWarmGroups,
        mainWarmGroup,
      });
      let synthesis = initialSynthesis;
      const agentsSeconds = (Date.now() - agentsStartedAt) / 1000;
      // Deterministic analyzer findings are exact file:line evidence; merge
      // them before dedupe/grounding so they render and vote like any finding.
      let findings = mergeAnalyzerFindings(merged, analyzerFindings);
      if (synthesis) {
        logInfo(
          `Review ${review.id}: synthesizer kept ${findings.length} finding(s) from ${reported} reported, ` +
            `dismissed ${dismissed.length}.`
        );
      } else if (synthesize && mainTask && reported > 0) {
        logWarning(
          `Review ${review.id}: synthesizer produced no usable result; keeping all ${reported} subagent finding(s).`
        );
      }
      if (review.verdict.deduplicate) findings = dedupeFindings(findings);
      // Grounding (issue #56): a finding on a file this review never saw is
      // model drift, not signal — it neither shows nor votes. Dropped files
      // are named in the logs, never silently lost.
      const fileCheck = validateFindingFiles(findings, scopedFiles);
      if (fileCheck.dropped.length > 0) {
        logWarning(
          `Review ${review.id}: dropped ${fileCheck.dropped.length} finding(s) on files outside the review scope: ` +
            fileCheck.dropped.slice(0, 3).map((f) => `\`${f.file}\``).join(", ") +
            (fileCheck.dropped.length > 3 ? ", ..." : "")
        );
        findings = fileCheck.visible;
      }
      // Decided items: rebutted patterns suppressed before verdict math —
      // they neither show nor vote. Per-review wins over defaults.suppress.
      const suppress = [...(review.suppress ?? config.defaults.suppress ?? []), ...memorySuppress];
      if (suppress.length > 0) {
        const preSuppress = findings.length;
        findings = applySuppression(findings, suppress).visible;
        if (findings.length < preSuppress) {
          logInfo(
            `Review ${review.id}: suppression dropped ${preSuppress - findings.length} decided finding(s) ` +
              `(${suppress.length} pattern(s))`
          );
        }
      }
      // R6 model escalation router (opt-in): the cheap first pass already
      // produced findings; deterministic triggers decide whether one stronger
      // main reviewer/synthesizer pass is worth its cost. Budgets/deadline are
      // the same shared ledgers, so escalation cannot overspend or overrun.
      const noise = resolveNoise({
        profile: review.profile ?? config.defaults.profile,
        min_confidence: review.min_confidence ?? config.defaults.min_confidence,
        max_findings: review.max_findings ?? config.defaults.max_findings,
      });
      if (escalationCfg && escalationProvider) {
        const currentAnalyzer = findings.filter((f) => f.agent === "analyzer");
        const noiseVisible = applyNoiseControls(findings, noise).visible;
        const decision = decideEscalation(escalationCfg, {
          risk: effortPlan.risk,
          findings: noiseVisible.filter((f) => f.agent !== "analyzer"),
          analyzerFindings: currentAnalyzer,
        });
        if (decision.escalate) {
          const modelFindings = findings.filter((f) => f.agent !== "analyzer");
          const useSynthesis = modelFindings.length > 0 || synthesis !== undefined;
          const priorBlock = useSynthesis ? renderPriorFindings(labelFindings(modelFindings)) : undefined;
          const escalationTask = makeTask(
            mainDef,
            true,
            mainView,
            { diff: false, context: false },
            undefined,
            { providerName: escalationCfg.to, provider: escalationProvider },
            mainAgentBudget
          );
          logInfo(
            `Review ${review.id}: escalating to ${escalationCfg.to} (${decision.reasons.join("; ")})`
          );
          const escalated = escalationTask ? await escalationTask(priorBlock) : null;
          const usable = escalated && (escalated.outcome === "ok" || escalated.outcome === "no-findings");
          const legOf = (r: TaskResult): ModelLeg => ({
            model: r.model,
            usage: r.usage,
            seconds: r.seconds,
            attempts: r.attempts,
            startedAt: r.startedAt,
            endedAt: r.endedAt,
            pricing: r.pricing,
            ...(r.error ? { error: r.error } : {}),
          });
          const legsOf = (r: TaskResult): ModelLeg[] =>
            r.legs && r.legs.length > 0 ? r.legs : [legOf(r)];
          const mainIdx = results.findIndex((r) => r.agent === mainDef.name);
          if (usable && escalated) {
            const mergedEsc = mergeEscalation({
              priorFindings: findings,
              analyzerFindings: currentAnalyzer,
              escalatedFindings: escalated.findings,
              escalatedSynthesis: escalated.synthesis,
            });
            findings = mergedEsc.findings;
            if (mergedEsc.dismissed.length > 0) dismissed.push(...mergedEsc.dismissed);
            if (
              escalated.synthesis &&
              (escalated.synthesis.summary || escalated.synthesis.walkthrough.length > 0)
            ) {
              synthesis = escalated.synthesis;
            }
            // Ground and suppress the escalated findings again: the stronger
            // model is still untrusted output and may invent files or mention
            // a decided item.
            const escCheck = validateFindingFiles(findings, scopedFiles);
            if (escCheck.dropped.length > 0) {
              logWarning(
                `Review ${review.id}: escalation dropped ${escCheck.dropped.length} finding(s) on files outside scope.`
              );
              findings = escCheck.visible;
            }
            if (suppress.length > 0) {
              const before = findings.length;
              findings = applySuppression(findings, suppress).visible;
              if (findings.length < before) {
                logInfo(
                  `Review ${review.id}: suppression dropped ${before - findings.length} escalated finding(s)`
                );
              }
            }
            if (mainIdx >= 0) {
              const prev = results[mainIdx];
              const mergedError = escalated.error ?? prev.error;
              results[mainIdx] = {
                findings,
                usage: addUsage(prev.usage, escalated.usage),
                pricing: escalated.pricing ?? prev.pricing,
                seconds: prev.seconds + escalated.seconds,
                attempts: prev.attempts + escalated.attempts,
                startedAt: prev.startedAt,
                endedAt: Math.max(prev.endedAt, escalated.endedAt),
                outcome:
                  findings.length > 0 && escalated.outcome !== "ok"
                    ? "ok"
                    : escalated.outcome,
                agent: prev.agent,
                providerName:
                  prev.providerName === escalated.providerName
                    ? escalated.providerName
                    : `${prev.providerName} → ${escalated.providerName}`,
                model: prev.model === escalated.model ? escalated.model : `${prev.model} → ${escalated.model}`,
                synthesis: escalated.synthesis,
                legs: [...legsOf(prev), ...legsOf(escalated)],
                ...(mergedError ? { error: mergedError } : {}),
              };
            }
            routingNotes.push(
              `> 🚀 \`${review.id}\`: escalated to \`${escalationCfg.to}\` (${decision.reasons.join("; ")})`
            );
          } else if (escalated) {
            // Fail-safe: a failed/skipped escalation never erases the first
            // pass, but any spend it made is still accounted for on the main
            // agent's usage legs.
            if (
              mainIdx >= 0 &&
              (escalated.attempts > 0 || escalated.usage !== null || legsOf(escalated).some((l) => l.attempts > 0))
            ) {
              const prev = results[mainIdx];
              const escLegs = legsOf(escalated).map((l) => ({
                ...l,
                ...(escalated.error && !l.error ? { error: escalated.error } : {}),
              }));
              results[mainIdx] = {
                ...prev,
                usage: addUsage(prev.usage, escalated.usage),
                legs: [...legsOf(prev), ...escLegs],
                seconds: prev.seconds + escalated.seconds,
                attempts: prev.attempts + escalated.attempts,
                endedAt: Math.max(prev.endedAt, escalated.endedAt),
              };
            }
            const why = escalated.error ?? escalated.outcome;
            logWarning(
              `Review ${review.id}: escalation to ${escalationCfg.to} failed/skipped (${why}); keeping first-pass findings.`
            );
            routingNotes.push(
              `> ⏭️ \`${review.id}\`: escalation to \`${escalationCfg.to}\` did not complete (${sanitizeErrorDetail(why, 120)}); kept first pass`
            );
          }
        }
      }
      const agentErrors = results
        .filter((r) => r.error)
        // Sanitized for the sticky (issue #58f): provider error bodies may
        // echo request material. Full text stays in the Actions log above.
        .map((r) => `- \`${r.agent}\`: ${sanitizeErrorDetail(r.error!)}`);
      // Consensus escalation (issue #56c, opt-in): findings confirmed by
      // >=2 independent agents escalate one severity before verdict math.
      if (review.verdict.consensus_escalation) {
        const esc = escalateConsensus(findings);
        if (esc.escalated > 0) {
          logInfo(`Review ${review.id}: consensus escalation raised ${esc.escalated} finding(s) one severity.`);
        }
        findings = esc.findings;
      }
      // Noise controls (issue #21): confidence floor + cap, then verdict on survivors.
      const preNoise = findings.length;
      findings = applyNoiseControls(findings, noise).visible;
      if (findings.length < preNoise) {
        logInfo(
          `Review ${review.id}: noise controls dropped ${preNoise - findings.length} finding(s) ` +
            `(profile=${review.profile ?? config.defaults.profile}, min_confidence=${noise.min_confidence}, max_findings=${noise.max_findings})`
        );
      }
      // M6 bounded verification: one read-only-evidence verifier call for a
      // capped set of medium/high model findings (auto = deep effort only).
      // Never verifies deterministic analyzer findings, incremental runs, or
      // a checkout without the PR head. Any failure keeps every finding.
      const verifyStartedAt = Date.now();
      const verificationSpends: AgentSpend[] = [];
      const verifyMode = config.defaults.verify ?? "auto";
      const maxVerify = config.defaults.max_verify_findings ?? 5;
      const shouldVerify =
        prCodeOnDisk &&
        !incActive &&
        verifyMode !== "off" &&
        (verifyMode === "always" || effortPlan.effort === "deep") &&
        maxVerify > 0;
      if (shouldVerify) {
        const targets = selectVerificationTargets(findings, maxVerify);
        if (targets.length > 0) {
          let providerDef = config.providers[review.main.provider];
          if (!providerDef && review.main.provider.includes(".")) {
            providerDef = resolveDottedProvider(config.providers, review.main.provider).config;
          }
          if (providerDef) {
            const repoFiles = repoIndex.files;
            const evidence = targets.map((t) =>
              collectFindingEvidence(process.cwd(), repoFiles, t.finding, t.id, {
                readRadius: 10,
                maxReadChars: 1200,
                maxScanFiles: 80,
                maxScanBytes: 120_000,
                maxCallers: 2,
                maxTests: 3,
              })
            );
            const prompt = buildVerifierPrompt(evidence);
            const verifierOpts = {
              agentName: `${review.id}:verifier`,
              system: prompt.system,
              user: prompt.user,
              keys,
              sessionId,
              deadlineAt,
              runBudget,
              runCostBudget,
              maxOutputTokens: Math.min(maxOutputTokens, 1200),
            };
            const verifierAgentBudget = createTokenBudget(maxTokensPerAgent);
            const recordVerifierSpend = (
              r: Awaited<ReturnType<typeof runTextAgentWithFallback>>,
              provider: ProviderConfig,
              agentLabel = `${review.id}:verifier`
            ) => {
              if (r.attempts > 0 || r.usage) {
                verificationSpends.push({
                  agent: agentLabel,
                  model: r.model,
                  usage: r.usage,
                  pricing: r.legs?.[r.legs.length - 1]?.pricing ?? provider.pricing,
                  seconds: r.seconds,
                  attempts: r.attempts,
                  startedAt: r.startedAt,
                  endedAt: r.endedAt,
                });
              }
            };
            const recordFailedVerifierSpend = (
              e: unknown,
              provider: ProviderConfig,
              agentLabel: string
            ) => {
              const failed = e instanceof AgentFailedError ? e : null;
              if (!failed || (failed.attempts <= 0 && !failed.usageTotal)) return;
              const legs = e instanceof ChainFailedError ? e.legs : [];
              const last = legs[legs.length - 1];
              verificationSpends.push({
                agent: agentLabel,
                model: last?.model ?? provider.model,
                usage: failed.usageTotal ?? null,
                pricing: last?.pricing ?? provider.pricing,
                seconds: failed.seconds,
                attempts: failed.attempts,
                startedAt: failed.startedAt,
                endedAt: failed.endedAt,
              });
            };
            const applyVerdicts = (
              verdicts: VerifyVerdict[],
              label: string,
              droppedNotePrefix: string
            ): boolean => {
              if (verdicts.length === 0) {
                logWarning(`Review ${review.id}: ${label} returned no valid verdicts; keeping all findings.`);
                return false;
              }
              const applied = applyVerifierVerdicts(findings, targets, verdicts);
              if (applied.dropped.length > 0) {
                findings = applied.findings;
                logInfo(
                  `Review ${review.id}: ${label} dropped ${applied.dropped.length} finding(s): ` +
                    applied.dropped
                      .map((d) => `${d.finding.file}:${d.finding.line ?? "?"} — ${d.reason}`)
                      .join("; ")
                );
                verificationNotes.push(
                  `${droppedNotePrefix} dropped ${applied.dropped.length} finding(s): ` +
                    applied.dropped
                      .map((d) => `\`${d.finding.file}:${d.finding.line ?? "?"}\` (${d.reason})`)
                      .join("; ")
                );
              } else {
                logInfo(`Review ${review.id}: ${label} kept all ${targets.length} checked finding(s).`);
              }
              return true;
            };
            const applyVerifierResult = (
              text: string,
              label: string,
              droppedNotePrefix: string
            ): boolean => {
              const verdicts = parseVerifierVerdicts(text);
              if (verdicts.length === 0) {
                logWarning(`Review ${review.id}: ${label} returned no parseable verdicts; keeping all findings.`);
                return false;
              }
              return applyVerdicts(verdicts, label, droppedNotePrefix);
            };

            const investigatorCfg = review.investigator ?? config.defaults.investigator;
            const invProviderName = investigatorCfg?.provider ?? review.main.provider;
            let invProviderDef: ProviderConfig | undefined;
            if (investigatorCfg?.enabled) {
              invProviderDef = config.providers[invProviderName];
              if (!invProviderDef && invProviderName.includes(".")) {
                try {
                  invProviderDef = resolveDottedProvider(config.providers, invProviderName).config;
                } catch {
                  invProviderDef = undefined;
                }
              }
              if (!invProviderDef) {
                logWarning(`Review ${review.id}: investigator provider '${invProviderName}' not found; using single-call verifier.`);
              }
            }
            const runInvestigatorFlow = async (
              triggers: InvestigatorTrigger[],
              reasons: string[]
            ): Promise<boolean> => {
              if (!investigatorCfg || !invProviderDef) return false;
              logInfo(`Review ${review.id}: investigator (${reasons.join("; ")})`);
              const inv = await runInvestigator({
                agentName: `${review.id}:investigator`,
                providerName: invProviderName,
                provider: invProviderDef,
                targets,
                evidence,
                root: process.cwd(),
                repoFiles,
                config: investigatorCfg,
                triggers,
                reasons,
                keys,
                sessionId,
                deadlineAt,
                runBudget,
                agentBudget: createTokenBudget(maxTokensPerAgent),
                runCostBudget,
                maxOutputTokens,
              });
              verificationSpends.push(...inv.spends);
              if (inv.outcome === "ok") {
                if (applyVerdicts(inv.verdicts, "investigator", `> 🕵️ \`${review.id}\`: investigator`)) {
                  routingNotes.push(
                    `> 🕵️ \`${review.id}\`: investigator (${reasons.join("; ")}) — ${inv.rounds} round(s), ${inv.toolCalls} tool call(s)`
                  );
                  return true;
                }
              }
              logWarning(
                `Review ${review.id}: investigator did not produce verdicts (${inv.outcome}${inv.error ? `: ${sanitizeErrorDetail(inv.error, 120)}` : ""}); falling back to verifier.`
              );
              verificationNotes.push(
                `> 🕵️ \`${review.id}\`: investigator did not complete (${inv.outcome}); falling back to verifier`
              );
              return false;
            };

            let investigatorHandled = false;
            if (investigatorCfg?.enabled && invProviderDef) {
              const crossFile = detectCrossFileReferences(
                process.cwd(),
                repoFiles,
                targets.map((t) => t.finding.file)
              );
              const decision = decideInvestigator(investigatorCfg, {
                risk: effortPlan.risk,
                findings: targets.map((t) => t.finding),
                crossFile,
              });
              if (decision.run) {
                investigatorHandled = await runInvestigatorFlow(decision.triggers, decision.reasons);
              }
            }
            if (!investigatorHandled) {
              let verificationFailed = false;
              try {
                const r = await runTextAgentWithFallback({
                  ...verifierOpts,
                  providerName: review.main.provider,
                  provider: providerDef,
                  agentBudget: verifierAgentBudget,
                });
                recordVerifierSpend(r, providerDef);
                if (r.outcome === "ok" && r.text.trim()) {
                  if (!applyVerifierResult(r.text, "verifier", `> 🔎 \`${review.id}\`: verifier`)) {
                    verificationFailed = true;
                  }
                } else {
                  verificationFailed = true;
                  logWarning(`Review ${review.id}: verifier returned no usable verdict; keeping all findings.`);
                }
              } catch (e) {
                verificationFailed = true;
                recordFailedVerifierSpend(e, providerDef, `${review.id}:verifier`);
                logWarning(
                  `Review ${review.id}: verifier failed (${(e as Error).message.slice(0, 160)}); keeping all findings.`
                );
              }
              if (
                verificationFailed &&
                investigatorCfg?.enabled &&
                investigatorCfg.triggers.includes("verification-failed") &&
                invProviderDef
              ) {
                investigatorHandled = await runInvestigatorFlow(["verification-failed"], ["verification failed"]);
              }
              // R6 escalation on failed verification: retry the same bounded
              // verifier evidence with the stronger provider, within budget.
              if (
                verificationFailed &&
                !investigatorHandled &&
                escalationCfg &&
                shouldEscalateVerification(escalationCfg) &&
                escalationProvider
              ) {
                logWarning(
                  `Review ${review.id}: first verifier failed; retrying with escalation provider ${escalationCfg.to}`
                );
                try {
                  const r2 = await runTextAgentWithFallback({
                    ...verifierOpts,
                    providerName: escalationCfg.to,
                    provider: escalationProvider,
                    agentBudget: verifierAgentBudget,
                  });
                  recordVerifierSpend(r2, escalationProvider, `${review.id}:verifier:escalated`);
                  if (
                    r2.outcome === "ok" &&
                    r2.text.trim() &&
                    applyVerifierResult(
                      r2.text,
                      "escalated verifier",
                      `> 🔎 \`${review.id}\`: escalated verifier`
                    )
                  ) {
                    routingNotes.push(
                      `> 🚀 \`${review.id}\`: verifier escalated to \`${escalationCfg.to}\` after first verifier failed`
                    );
                  } else if (r2.outcome !== "ok" || !r2.text.trim()) {
                    logWarning(
                      `Review ${review.id}: escalated verifier returned ${r2.outcome}; keeping all findings.`
                    );
                  }
                } catch (e) {
                  recordFailedVerifierSpend(e, escalationProvider, `${review.id}:verifier:escalated`);
                  logWarning(
                    `Review ${review.id}: escalated verifier failed (${(e as Error).message.slice(0, 160)}); keeping all findings.`
                  );
                }
              }
            }
          }
        }
      }
      const verifySeconds = (Date.now() - verifyStartedAt) / 1000;
      // Incremental validation (issue #18): link this round's findings back
      // to the carried priors. Fixed findings neither show nor vote;
      // still-open and new findings vote as usual. Unmatched priors stay
      // open (fail-safe) and re-enter next run's state; if any exist the
      // review cannot report a clean approve.
      let carried: StickyFindingState[] = [];
      let ledger: string[] | undefined;
      let incFloor = false;
      if (incActive && prior && priorRender && priorRender.total > 0) {
        const m = matchCarriedFindings(prior.findings, findings);
        const voteSet = [...m.confirmed, ...m.fresh];
        const unverified = m.unverified;
        carried = unverified;
        findings = voteSet;
        const baseShort = prior.sha.slice(0, 7);
        const openCount = m.open.length;
        ledger = [
          `\n> 🔁 Incremental since \`${baseShort}\`: ${m.fixed.length} fixed, ` +
            `${openCount} still open${unverified.length > 0 ? ` (${unverified.length} carried unverified)` : ""}, ${m.fresh.length} new.`,
        ];
        if (m.fixed.length > 0) {
          ledger.push(
            `<details><summary>Fixed since ${baseShort} (${m.fixed.length})</summary>\n\n` +
              m.fixed
                .map((f) => `- \`${f.file}${f.line !== undefined ? `:${f.line}` : ""}\` — ${f.comment.replace(/\s+/g, " ").slice(0, 120)}`)
                .join("\n") +
              `\n\n</details>`
          );
        }
        logInfo(
          `Review ${review.id}: incremental match — ${m.fixed.length} fixed, ${openCount} still open, ${m.fresh.length} new, ${unverified.length} unverified.`
        );
        if (unverified.length > 0) {
          // Unvalidated carry means no clean approve: the next run (or a
          // human) still has to look. Applied after the verdict math below.
          incFloor = true;
        }
      }
      findings.sort((a, b) =>
        ({ high: 0, medium: 1, suggestion: 2 } as const)[a.severity] -
        ({ high: 0, medium: 1, suggestion: 2 } as const)[b.severity]
      );
      // Fail closed (issue #46): a review whose every agent was skipped or
      // errored contributed NO usable signal, so it must not cast an approving
      // ballot — "no findings because nothing ran" is not "no findings found".
      const counted = results.filter((r) => countsAsReview(r.outcome)).length;
      // A partially-failed review DID get a look, but not the whole picture, so
      // it may not report a clean pass either: floor it at `comment` rather
      // than dropping its findings or claiming everything was checked.
      const degraded = counted > 0 && counted < results.length;
      let verdict = (() => {
        if (counted === 0) return "approve" as Verdict; // placeholder, excluded below
        // One ballot per agent (issue #56a). `any` reproduces the old pooled
        // behavior exactly (max of maxes); `all`/`majority` now resolve real
        // multi-agent disagreement instead of degenerating to a single voter
        // when every agent shares one provider (issue #12's per-provider
        // ballots did that). A merged finding votes in each contributing
        // agent's ballot.
        // Every agent that reviewed votes, including the ones that found
        // nothing: leaving them out made `all`/`majority` count only the
        // agents with findings.
        const voters = results.filter((r) => countsAsReview(r.outcome)).map((r) => r.agent);
        const byAgent = groupByAgent(findings);
        const ballots = [
          ...agentBallots(voters, findings, review.verdict.mode, review.verdict.min_severity).entries(),
        ].map(([name, v]) => {
          logInfo(`Review ${review.id}: ballot ${name} -> ${v} (${byAgent.get(name)?.length ?? 0} findings)`);
          return v;
        });
        const base = combineBallots(ballots, review.strategy);
        if (degraded) {
          logWarning(
            `Review ${review.id}: only ${counted}/${results.length} agents reviewed — ` +
              `flooring the verdict instead of reporting a clean approve.`
          );
        }
        return applyDegradedFloor(base, counted, results.length);
      })();
      if (incFloor && verdict === "approve") {
        verdict = "comment";
        logWarning(
          `Review ${review.id}: ${carried.length} prior finding(s) carried unverified - flooring to comment instead of a clean approve.`
        );
      }
      if (counted === 0) {
        logWarning(
          `Review ${review.id}: ${results.length} agent(s), none reviewed (no usable result) — ` +
            `excluded from the verdict.`
        );
      }
      logInfo(`Review ${review.id}: ${findings.length} findings -> ${verdict}${counted > 0 ? "" : " (excluded)"}`);
      const totalSeconds = (Date.now() - taskStartedAt) / 1000;
      return {
        entry: {
          id: review.id,
          verdict,
          findings,
        synthesis,
        dismissed,
        errors: agentErrors,
        counted: counted > 0,
        // verdict.post_inline finally honored (issue #53): a review that opts
        // out contributes no inline comments, only sticky rows.
        postInline: review.verdict.post_inline !== false,
        agents: results.map((r) => ({
          agent: r.agent,
          providerName: r.providerName,
          outcome: r.outcome,
          seconds: r.seconds,
          fallback: describeFallback(r.legs),
        })),
        usage: [
          ...results
            // Every agent that started an attempt is accounted for (issue #52):
            // failed agents carry their spend on the error, so only agents that
            // never started (no key, no budget left) are absent — and those are
            // named separately in the skipped-key warning below.
            .filter((r) => r.attempts > 0)
            .flatMap((r) => {
              // A fallback chain spent on every model it tried (issue #101):
              // one record per leg so the Models footer names each of them.
              return r.legs && r.legs.length > 1
                ? r.legs
                    .filter((l) => l.attempts > 0)
                    .map((l) => ({
                      agent: r.agent,
                      model: l.model,
                      usage: l.usage,
                      pricing: l.pricing,
                      seconds: l.seconds,
                      attempts: l.attempts,
                      startedAt: l.startedAt,
                      endedAt: l.endedAt,
                    }))
                : [{
                    agent: r.agent,
                    // Resolved model travels with the result: dotted refs
                    // (`opencode.flash`) have no top-level entry to look up (issue #67).
                    model: r.model,
                    usage: r.usage,
                    pricing: r.pricing,
                    seconds: r.seconds,
                    attempts: r.attempts,
                    startedAt: r.startedAt,
                    endedAt: r.endedAt,
                  }];
            }),
          ...verificationSpends,
        ],
          carried: carried.length > 0 ? carried : undefined,
          ledger,
        },
        coverage: diffCoverage,
        routing: routingNotes,
        verification: verificationNotes,
        timings: {
          review: review.id,
          analyzers: analyzersSeconds,
          context: contextSeconds,
          agents: agentsSeconds,
          verify: verifySeconds,
          total: totalSeconds,
        },
      };
    };
    const reviewStartedAt = Date.now();
    const reviewResults = await runReviewBatch(
      uniqueReviews,
      async (review) => {
        const idx = uniqueReviews.indexOf(review);
        try {
          return await runReviewTask(review, idx);
        } catch (e) {
          cacheCoordinator.abandon(idx);
          throw e;
        }
      },
      maxParallelReviews
    );
    const stageTimings: NonNullable<ReviewTaskResult["timings"]>[] = [];
    for (const res of reviewResults) {
      if (res.entry) perReview.push(res.entry);
      diffCoverage.push(...res.coverage);
      routingNotes.push(...res.routing);
      verificationNotes.push(...res.verification);
      if (res.timings) stageTimings.push(res.timings);
    }
    const reviewPhaseSeconds = (Date.now() - reviewStartedAt) / 1000;
    for (const t of stageTimings) {
      logInfo(
        `Timing ${t.review}: total ${t.total.toFixed(1)}s ` +
          `(analyzers ${t.analyzers.toFixed(2)}s, context ${t.context.toFixed(2)}s, ` +
          `agents+synth ${t.agents.toFixed(2)}s, verify ${t.verify.toFixed(2)}s)`
      );
    }
    logInfo(
      `Timing: diff fetch ${diffFetchSeconds.toFixed(2)}s, review phase ${reviewPhaseSeconds.toFixed(2)}s ` +
        `(${uniqueReviews.length} review(s), parallelism ${maxParallelReviews})`
    );

    // Deliberately no checkFailure here: nothing was in scope, and a config
    // whose reviews are path-scoped must not go red on every unrelated PR.
    if (perReview.length === 0) {
      // Still publish both outputs: a consumer branching on
      // steps.review.outputs.verdict must not see an empty string here (the
      // dogfood review on #62 caught this regression).
      core.setOutput("verdict", "comment");
      core.setOutput("review_status", "error");
      logWarning(
        "No review matched any path in the diff (check if_paths / defaults.ignore) — " +
          "nothing was reviewed. review_status=error."
      );
      return;
    }

    // Only reviews that actually ran vote; a run where nothing did is reported
    // as `error` and can never come out as approve (issue #46).
    const countedReviews = perReview.filter((r) => r.counted);
    const global = combineVerdicts(
      countedReviews.map((r) => r.verdict),
      config.global_verdict.strategy
    );
    const status: RunStatus =
      countedReviews.length === 0
        ? "error"
        : countedReviews.length < perReview.length
        ? "partial"
        : "ok";
    const all = perReview.flatMap((r) => r.findings);
    core.setOutput("verdict", global);
    core.setOutput("review_status", status);

    const runUrl = `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`;
    const reviewRows = perReview.map((r) => ({
      id: r.id,
      verdict: r.verdict,
      count: r.findings.length,
      counted: r.counted,
      synthesis: r.synthesis,
      dismissed: r.dismissed.map((d) => ({ ...d.finding, reason: d.reason })),
    }));
    const agentRows = perReview.flatMap((r) =>
      r.agents.map((a) => ({
        ...a,
        provider: a.providerName,
        review: r.id,
      }))
    );
    const stickyBase = renderStickyBody({
      verdict: global,
      status,
      perReview: reviewRows,
      agents: agentRows,
      findings: all,
      runUrl,
      headSha,
      stateReviews: perReview.map((r) => ({
        id: r.id,
        verdict: r.verdict,
        findings: [
          ...r.findings.map((f) => ({
            file: f.file,
            ...(f.line !== undefined ? { line: f.line } : {}),
            severity: f.severity,
            category: f.category,
            comment: f.comment,
          })),
          ...(r.carried ?? []),
        ],
      })),
    });
    // Derived from actual agent outcomes, not from a hardcoded list of three
    // env var names — a config using key_from: env.GROQ_API_KEY used to be told
    // "No provider API keys configured" on a fully successful run (issue #49).
    const skippedNoKey = perReview.flatMap((r) => r.agents).filter((a) => a.outcome === "skipped-no-key");
    const allErrors = perReview.flatMap((r) => r.errors);
    // True spend, grouped by model (issue #52): "model 12.3k/1.1k 38t/s".
    // Throughput divides by the group's WALL-CLOCK elapsed
    // (max(end) - min(start)), not the sum of per-call durations — with
    // concurrent agents the sum understates tok/s (two 60s calls of 1k tokens
    // each used to report 500 tok/s for 1k tokens in 60s).
    const spendRecords = perReview.flatMap((r) => r.usage);
    const { modelsLine, agentsLine } = summarizeUsage(spendRecords);
    // Per-run footer extras: shared by update mode (appended to the sticky)
    // and append mode (inside the run's section) — issue #69.
    const extras: string[] = [];
    if (injectionNote) {
      extras.push(`\n\n> ⚠️ ${injectionNote}.`);
    }
    if (routingNotes.length > 0) {
      extras.push(`\n\n${routingNotes.join("\n>\n")}`);
    }
    if (verificationNotes.length > 0) {
      extras.push(`\n\n${verificationNotes.join("\n>\n")}`);
    }
    const elapsedSeconds = (Date.now() - runStartedAt) / 1000;
    const slowestTiming = stageTimings.reduce<NonNullable<ReviewTaskResult["timings"]> | null>(
      (max, t) => (max === null || t.total > max.total ? t : max),
      null
    );
    extras.push(
      `\n<sub>Latency: ${elapsedSeconds.toFixed(1)}s so far (target ${latencyTargetS}s) · diff fetch ${diffFetchSeconds.toFixed(1)}s · ` +
        `review phase ${reviewPhaseSeconds.toFixed(1)}s` +
        (slowestTiming ? ` · slowest ${slowestTiming.review} ${slowestTiming.total.toFixed(1)}s` : "") +
        `</sub>`
    );
    if (elapsedSeconds > latencyTargetS) {
      logWarning(`Latency: ${elapsedSeconds.toFixed(1)}s exceeded the ${latencyTargetS}s target.`);
      extras.push(
        `\n\n> ⚠️ Soft latency target ${latencyTargetS}s exceeded (${elapsedSeconds.toFixed(1)}s so far). ` +
          `See stage timings in the run log.`
      );
    }
    if (diffCoverage.length > 0) {
      extras.push(
        `\n\n> ⚠️ Diff coverage: ${diffCoverage.join("; ")}. ` +
          `Raise \`defaults.max_diff_batches\` or \`defaults.max_diff_chars\`, or narrow \`if_paths\`, to review more.`
      );
    }
    if (truncated || omitted.length > 0) {
      const bits: string[] = [];
      if (truncated) bits.push(`only the first ${MAX_DIFF_FILES} of ${totalFiles} changed files were reviewed`);
      if (omitted.length > 0)
        bits.push(
          `${omitted.length} file(s) not reviewable (binary or diff too large): ${omitted.slice(0, 8).map((f) => `\`${f}\``).join(", ")}${omitted.length > 8 ? ", …" : ""}`
        );
      extras.push(`\n\n> ⚠️ ${bits.join(". ")}.`);
    }
    if (modelsLine) {
      extras.push(`\n<sub>Models: ${modelsLine}</sub>`);
      logInfo(`Usage: ${modelsLine}`);
    }
    if (agentsLine) {
      extras.push(`\n<sub>Agents: ${agentsLine}</sub>`);
      logInfo(`Per-agent usage: ${agentsLine}`);
    }
    if (runBudget) {
      extras.push(
        `\n<sub>Token budget: ${formatTokens(runBudget.spent)}/${formatTokens(runBudget.limit)} run` +
          (maxTokensPerAgent > 0 ? ` · ${formatTokens(maxTokensPerAgent)}/agent max` : "") +
          ` · ${formatTokens(maxOutputTokens)}/call output max</sub>`
      );
    }
    const pricedCosts = spendRecords
      .map((r) => costUsd(r.usage, r.pricing))
      .filter((c): c is number => c !== null);
    if (pricedCosts.length > 0) {
      const totalCost = pricedCosts.reduce((a, b) => a + b, 0);
      const partial = spendRecords.some((r) => r.usage !== null && !r.pricing);
      const costLine =
        `\n<sub>Cost: ≈${formatUsd(totalCost)}${partial ? "+" : ""} estimated` +
        (runCostBudget ? ` / $${runCostBudget.limit} max` : "") +
        `</sub>`;
      extras.push(costLine);
      logInfo(`Cost: ≈${formatUsd(totalCost)}${partial ? "+" : ""} estimated (priced calls)`);
    }
    const budgetExhausted = perReview.flatMap((r) => r.agents).filter((a) => a.outcome === "budget-exhausted");
    if (budgetExhausted.length > 0) {
      const names = [...new Set(budgetExhausted.map((a) => a.agent))].map((a) => `\`${a}\``).join(", ");
      extras.push(
        `\n\n> ⚠️ ${budgetExhausted.length} agent(s) stopped by the token budget: ${names}. ` +
          `Raise \`defaults.max_tokens_per_run\` / \`defaults.max_tokens_per_agent\`, or narrow \`if_paths\`.`
      );
      logWarning(`${budgetExhausted.length} agent(s) stopped by the token budget: ${names}`);
    }
    // Incremental ledgers ride the same footer path in both sticky modes
    // (issue #18): fixed/still-open/new counts plus the fixed list.
    for (const r of perReview) {
      if (r.ledger) extras.push(...r.ledger);
    }
    if (skippedNoKey.length > 0) {
      const names = [...new Set(skippedNoKey.map((a) => a.agent))].map((a) => `\`${a}\``).join(", ");
      extras.push(
        `\n\n> ⚠️ ${skippedNoKey.length} agent(s) skipped — no API key for their provider: ${names}. ` +
        `Add the secret each provider's \`key_from\` names (see \`.github/openreview.yml\`).`
      );
      logWarning(`${skippedNoKey.length} agent(s) skipped for a missing API key: ${names}`);
    }
    if (allErrors.length > 0) {
      const scope =
        status === "error"
          ? "⚠️ All agents failed — no review completed"
          : `⚠️ ${allErrors.length} agent error(s)`;
      extras.push(`\n\n<details><summary>${scope} — details</summary>\n\n${allErrors.join("\n")}\n\nCheck model IDs and base URLs against the provider docs. Secrets are never logged.</details>`);
    }
    // Inline review runs BEFORE the single sticky publish so a dropped-count
    // note can ride along in the sticky (issue #53). Skipped entirely on dry
    // runs — like the sticky publish below, it must never touch the API.
    const inlineStartedAt = Date.now();
    if (!dryRun && selectInlineFindings(perReview).length > 0) {
      try {
        // Commentable ranges from the full parsed diff (issue #53): a finding
        // with a bogus path/line is dropped before posting so one bad position
        // can never 422 the whole batch.
        const validLines = new Map(
          parsedDiff.map((p) => [p.file, parseHunkRanges(p.patch)] as const)
        );
        const inline = selectInlineFindings(perReview);
        const res = await createInlineReview(
          octokit, owner, repo, prNumber, headSha, global, inline, validLines
        );
        if (res.dropped > 0)
          extras.push(`\n<sub>ℹ️ ${res.dropped} finding(s) could not be placed inline (invalid position or over the 20-comment cap).</sub>`);
        logInfo(`Published inline review (${global}): ${res.posted} posted, ${res.dropped} dropped.`);
      } catch (e) {
        logWarning(`Inline review failed (non-fatal): ${(e as Error).message}`);
      }
    }
    const inlineSeconds = (Date.now() - inlineStartedAt) / 1000;
    const mode = config.global_verdict.sticky_comment_mode ?? "update";
    if (dryRun) {
      const preview = mode === "append" ? "(append section preview)" : stickyBase + extras.join("");
      logInfo(`DRY RUN verdict=${global} status=${status} mode=${mode}\n${preview.slice(0, 2000)}`);
      return;
    }
    const stickyStartedAt = Date.now();
    if (config.global_verdict.sticky_comment) {
      if (mode === "append") {
        const section = renderAppendSection({
          verdict: global,
          status,
          perReview: reviewRows,
          agents: agentRows,
          findings: all,
          headSha,
          runUrl,
          extras,
          stateReviews: perReview.map((r) => ({
        id: r.id,
        verdict: r.verdict,
        findings: [
          ...r.findings.map((f) => ({
            file: f.file,
            ...(f.line !== undefined ? { line: f.line } : {}),
            severity: f.severity,
            category: f.category,
            comment: f.comment,
          })),
          ...(r.carried ?? []),
        ],
      })),
        });
        const { rotated } = await appendStickySection(octokit, owner, repo, prNumber, section);
        logInfo(`Appended sticky section (verdict ${global}, ${all.length} findings${rotated ? ", rotated" : ""}).`);
      } else {
        await upsertStickyComment(octokit, owner, repo, prNumber, stickyBase + extras.join(""));
        logInfo(`Published sticky comment (verdict ${global}, ${all.length} findings).`);
      }
      // Feedback signal (issue #23, learning half of #43): reactions on the
      // bot's own comments, logged as structured output. Read-only; a
      // failure here must never fail the run.
      const signals = await collectFeedbackSignals(octokit, owner, repo, prNumber);
      logInfo(`Feedback signals: ${JSON.stringify(signals.totals)} across ${signals.comments.length} bot comment(s).`);
  await publishFeedbackSummary(signals);
    }
    const stickySeconds = (Date.now() - stickyStartedAt) / 1000;
    logInfo(
      `Timing: publish inline ${inlineSeconds.toFixed(2)}s, sticky+feedback ${stickySeconds.toFixed(2)}s, ` +
        `total run ${((Date.now() - runStartedAt) / 1000).toFixed(2)}s`
    );
    const failure = checkFailure(global, status, config.global_verdict);
    if (failure) core.setFailed(failure);
  } catch (e) {
    core.setFailed((e as Error).message);
  }
}
