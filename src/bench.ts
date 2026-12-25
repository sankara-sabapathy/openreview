/**
 * Bug benchmark runner: reviews every case in benchmark/cases with a real
 * openreview.yml and scores the findings for precision and recall.
 *
 *   npm run build
 *   OPENCODE_API_KEY=... node dist-src/bench.js [--config .github/openreview.yml]
 *       [--cases benchmark/cases] [--only id1,id2] [--out run.json]
 *       [--report report.md] [--min-severity suggestion|medium|high] [--tolerance 3]
 *   node dist-src/bench.js --replay run.json     # re-score a saved run, no API calls
 *
 * Each case is reviewed the way main.ts reviews a PR (if_paths scoping, the
 * cross-file context block built from the case's after/ tree, dedupe and noise
 * controls), minus everything that talks to GitHub. Keys come from the env the
 * config's key_from names, exactly as in the action. Every run spends real
 * provider budget: one run per change worth measuring, not per commit.
 */
import { readFile, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type OpenReviewConfig, type PricingConfig, type ProviderConfig, type InvestigatorTrigger } from "./config.js";
import {
  resolveKeysFromEnv,
  runAgentWithFallback,
  runTextAgentWithFallback,
  resolveDottedProvider,
  assertProviderRefs,
  AgentFailedError,
  addUsage,
  cacheGroupKey,
  createTokenBudget,
  createCostBudget,
  costUsd,
  type Finding,
  type AgentOutcome,
  type Usage,
  type ModelLeg,
  type TokenBudget,
} from "./providers.js";
import { labelFindings, renderPriorFindings, type Synthesis } from "./synthesis.js";
import { matchesAny, filterIgnored, dedupeFindings, resolveNoise, applyNoiseControls, splitDiff, scopeDiff, parseHunkRanges, validateFindingFiles, applySuppression } from "./reviewer.js";
import { buildContextBlock, buildRepoIndex, resolveContextMode } from "./context.js";
import { loadConfig, planPromptCache, runReviewAgents } from "./main.js";
import { planEffort, agentSignature } from "./routing.js";
import { analyzeDiff, renderAnalyzerEvidence, mergeAnalyzerFindings } from "./analyzers.js";
import { collectFindingEvidence } from "./tools.js";
import { buildRepoMap } from "./repomap.js";
import { selectVerificationTargets, buildVerifierPrompt, parseVerifierVerdicts, applyVerifierVerdicts } from "./verify.js";
import { decideEscalation, mergeEscalation, shouldEscalateVerification } from "./escalation.js";
import { decideInvestigator, detectCrossFileReferences, runInvestigator } from "./investigator.js";
import {
  parseCase, scoreCase, totals, renderReport, compareReport, DEFAULT_SCORE_OPTIONS,
  type BenchCase, type CaseScore, type ScoreOptions, type Severity, type CaseUsage,
} from "./bench-score.js";

type AgentRecord = {
  review: string;
  agent: string;
  provider: string;
  model: string;
  /** "main" is the synthesizer in synthesize mode, or a peer in parallel mode. */
  role: "main" | "subagent" | "verifier" | "escalated" | "investigator";
  synthesis: boolean;
  outcome: AgentOutcome;
  seconds: number;
  attempts: number;
  usage: Usage;
  pricing?: PricingConfig;
  error?: string;
};
type CaseRun = { id: string; findings: Finding[]; agents: AgentRecord[]; usage: Usage; wallSeconds?: number };
type RunFile = { config: string; startedAt: string; cases: CaseRun[] };

async function loadCases(dir: string, only: string[]): Promise<{ c: BenchCase; dir: string }[]> {
  if (!existsSync(dir)) throw new Error(`No cases directory at ${dir}`);
  const ids = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const unknown = only.filter((id) => !ids.includes(id));
  if (unknown.length) throw new Error(`Unknown case(s): ${unknown.join(", ")}`);
  const out: { c: BenchCase; dir: string }[] = [];
  for (const id of ids) {
    if (only.length && !only.includes(id)) continue;
    const caseDir = join(dir, id);
    const c = parseCase(JSON.parse(await readFile(join(caseDir, "case.json"), "utf8")), `${id}/case.json`);
    out.push({ c, dir: caseDir });
  }
  return out;
}

type BenchTask = {
  findings: Finding[];
  usage: Usage;
  seconds: number;
  attempts: number;
  startedAt: number;
  endedAt: number;
  outcome: AgentOutcome;
  error?: string;
  synthesis?: Synthesis;
  model: string;
  pricing?: PricingConfig;
  legs?: ModelLeg[];
};

async function reviewCase(config: OpenReviewConfig, caseDir: string, id: string, sessionId: string): Promise<CaseRun> {
  const caseStartedAt = Date.now();
  const diff = await readFile(join(caseDir, "patch.diff"), "utf8");
  const parsed = splitDiff(diff);
  const ignore = config.defaults.ignore ?? [];
  const inScope = filterIgnored(parsed.map((p) => p.file), ignore);
  const repoRoot = join(caseDir, "after");
  const repoIndex = buildRepoIndex(repoRoot, ignore);
  const keys = resolveKeysFromEnv(process.env as any);
  const deadlineAt = Date.now() + (config.defaults.max_runtime_s ?? 1200) * 1000;
  // Fresh ledgers per benchmark case: each case is an independent review run.
  const runBudget = createTokenBudget(config.defaults.max_tokens_per_run);
  const runCostBudget = createCostBudget(config.defaults.max_cost_usd);
  const maxTokensPerAgent = config.defaults.max_tokens_per_agent ?? 250_000;
  const maxOutputTokens = config.defaults.max_output_tokens ?? 16000;
  const findings: Finding[] = [];
  const agents: AgentRecord[] = [];
  for (const review of config.reviews) {
    const scopedFiles = inScope.filter((f) => matchesAny(f, review.if_paths));
    if (scopedFiles.length === 0) continue;
    const scopedDiff = scopeDiff(scopedFiles, parsed, inScope.length);
    const effortPlan = planEffort(scopedFiles, scopedDiff, review.effort ?? config.defaults.effort ?? "auto");
    const contextMode = resolveContextMode(review, config.defaults);
    const changedRanges = new Map<string, [number, number][]>();
    for (const p of parsed) {
      changedRanges.set(p.file, parseHunkRanges(p.patch).map((r) => [r.start, r.end] as [number, number]));
    }
    const analyzerFindings = config.defaults.analyzers
      ? analyzeDiff(parsed, scopedFiles, { level: effortPlan.analyzerLevel })
      : [];
    const providerFor = (a: { provider: string }) =>
      config.providers[a.provider] ?? resolveDottedProvider(config.providers, a.provider).config;
    const providerByRef = (ref: string): ProviderConfig | undefined => {
      if (config.providers[ref]) return config.providers[ref];
      if (!ref.includes(".")) return undefined;
      try {
        return resolveDottedProvider(config.providers, ref).config;
      } catch {
        return undefined;
      }
    };
    const baseGroupOf = (a: { provider: string }) =>
      cacheGroupKey(providerFor(a), keys, process.env as any, sessionId);
    type BenchScope = {
      def: { name: string; provider: string; instructions: string; if_paths?: string[]; context_files?: string[] };
      files: string[];
      diff: string;
      contextBlock: string;
      group: string;
    };
    const buildScope = (
      def: BenchScope["def"],
      files: string[],
      contextFiles: string[]
    ): BenchScope => {
      const sameFiles =
        files.length === scopedFiles.length && files.every((f, i) => f === scopedFiles[i]);
      const diff = sameFiles ? scopedDiff : scopeDiff(files, parsed, inScope.length);
      const allowed = new Set(files);
      const repoMapChars = config.defaults.repo_map_chars ?? 0;
      const repoMap = repoMapChars > 0 ? buildRepoMap(repoRoot, repoIndex.files, { focusFiles: files, maxChars: repoMapChars }).text : "";
      const evidence = [renderAnalyzerEvidence(analyzerFindings.filter((f) => allowed.has(f.file))), repoMap]
        .filter(Boolean)
        .join("\n\n");
      const contextBlock = buildContextBlock({
        repoRoot,
        scopedFiles: files,
        contextFiles,
        includeFullFiles: contextMode === "full",
        mode: contextMode,
        changedRanges,
        extraEvidence: evidence || undefined,
        maxContextChars: review.max_context_chars ?? config.defaults.max_context_chars ?? 20000,
        ignore,
      }, repoIndex).block;
      const group = `${baseGroupOf(def)}|${JSON.stringify([files.slice().sort(), contextFiles.slice().sort()])}`;
      return { def, files, diff, contextBlock, group };
    };
    const mainDef = { ...review.main, name: review.main.name ?? `${review.id}:main` };
    const mainScope = buildScope(mainDef, scopedFiles, [...review.context_files, ...(mainDef.context_files ?? [])]);
    const rawSubDefs = review.subagents.map((s, i) => ({ ...s, name: s.name ?? `${review.id}:sub${i}` }));
    const seenSubSigs = new Set<string>();
    const uniqueSubDefs = rawSubDefs.filter((s) => {
      const sig = agentSignature(s);
      if (seenSubSigs.has(sig)) return false;
      seenSubSigs.add(sig);
      return true;
    });
    const subScopes: BenchScope[] = [];
    if (effortPlan.effort !== "frugal") {
      for (const s of uniqueSubDefs) {
        let files = scopedFiles;
        if (s.if_paths && s.if_paths.length > 0) {
          files = scopedFiles.filter((f) => matchesAny(f, s.if_paths!));
          if (files.length === 0) continue;
        }
        subScopes.push(buildScope(s, files, [...review.context_files, ...(s.context_files ?? [])]));
      }
    }
    const subDefs = subScopes.map((s) => s.def);
    const synthesize = review.main_mode !== "parallel";
    const mainGroup = mainScope.group;
    const subGroups = subScopes.map((s) => s.group);
    const cachePlan = planPromptCache({ mainGroup, subGroups, parallel: !synthesize });
    const makeTask = (
      scope: BenchScope,
      isMain: boolean,
      subFlags = { diff: false, context: false },
      override?: { providerName: string; provider: ProviderConfig },
      sharedAgentBudget?: TokenBudget
    ) => {
      const a = scope.def;
      const provider = override?.provider ?? providerFor(a);
      const providerName = override?.providerName ?? a.provider;
      const agentBudget = sharedAgentBudget ?? createTokenBudget(maxTokensPerAgent);
      return async (priorFindings?: string): Promise<BenchTask> => {
        const t0 = Date.now();
        const cacheFlags = override
          ? { diff: false, context: false }
          : isMain
            ? (priorFindings !== undefined ? cachePlan.mainSynth : cachePlan.mainPlain)
            : subFlags;
        try {
          const r = await runAgentWithFallback({
            agentName: a.name, providerName, provider, instructions: a.instructions,
            diff: scope.diff, lang: config.defaults.lang ?? "en", keys,
            maxDiffChars: config.defaults.max_diff_chars ?? 80000, sessionId,
            contextBlock: priorFindings !== undefined ? undefined : scope.contextBlock, deadlineAt,
            priorFindings, suggestFixes: review.suggest_fixes ?? true,
            cacheDiff: cacheFlags.diff, cacheContext: cacheFlags.context,
            runBudget, agentBudget, runCostBudget, maxOutputTokens,
          });
          return {
            findings: r.findings, usage: r.usage, seconds: r.seconds, attempts: r.attempts,
            startedAt: r.startedAt, endedAt: r.endedAt, outcome: r.outcome, synthesis: r.synthesis,
            model: r.model, pricing: provider.pricing, legs: r.legs,
          };
        } catch (e) {
          const failed = e instanceof AgentFailedError ? e : null;
          const now = Date.now();
          return {
            findings: [], usage: failed?.usageTotal ?? null,
            seconds: failed?.seconds ?? (now - t0) / 1000, attempts: failed?.attempts ?? 1,
            startedAt: failed?.startedAt ?? t0, endedAt: failed?.endedAt ?? now,
            outcome: "error", error: (e as Error).message, model: provider.model, pricing: provider.pricing,
          };
        }
      };
    };
    const mainAgentBudget = createTokenBudget(maxTokensPerAgent);
    const mainTask = makeTask(mainScope, true, undefined, undefined, mainAgentBudget);
    const subEntries = subScopes.map((scope, i) => {
      const f = cachePlan.subs[i];
      return { thunk: makeTask(scope, false, f), warm: f.diff || f.context ? subGroups[i] : undefined };
    });
    const subTasks = subEntries.map((e) => () => e.thunk());
    const mainWarmGroup =
      !synthesize && (cachePlan.mainPlain.diff || cachePlan.mainPlain.context) ? mainGroup : undefined;
    // Same orchestrator as production: subagents fan out, then `main` verifies
    // and synthesizes their findings when main_mode is synthesize (default).
    const { results, findings: merged, synthesis } = await runReviewAgents({
      main: mainTask,
      subs: subTasks,
      synthesize,
      maxConcurrency: config.defaults.max_concurrency ?? 4,
      dedupeSubFindings: review.verdict.deduplicate,
      subWarmGroups: subEntries.map((e) => e.warm),
      mainWarmGroup,
    });
    let fs = mergeAnalyzerFindings(merged, analyzerFindings);
    if (review.verdict.deduplicate) fs = dedupeFindings(fs);
    const escalationCfg = review.escalation ?? config.defaults.escalation;
    const escalationProvider = escalationCfg ? providerByRef(escalationCfg.to) : undefined;
    if (escalationCfg && !escalationProvider) {
      console.error(`${id}: escalation provider '${escalationCfg.to}' not found; escalation disabled.`);
    }
    const escalationRecords: AgentRecord[] = [];
    const noise = resolveNoise({
      profile: review.profile ?? config.defaults.profile,
      min_confidence: review.min_confidence ?? config.defaults.min_confidence,
      max_findings: review.max_findings ?? config.defaults.max_findings,
    });
    // Match production grounding/suppression before the escalation decision
    // (and before noise controls).
    fs = validateFindingFiles(fs, scopedFiles).visible;
    const suppressPatterns = review.suppress ?? config.defaults.suppress ?? [];
    if (suppressPatterns.length > 0) fs = applySuppression(fs, suppressPatterns).visible;
    if (escalationCfg && escalationProvider) {
      const currentAnalyzer = fs.filter((f) => f.agent === "analyzer");
      const noiseVisible = applyNoiseControls(fs, noise).visible;
      const decision = decideEscalation(escalationCfg, {
        risk: effortPlan.risk,
        findings: noiseVisible.filter((f) => f.agent !== "analyzer"),
        analyzerFindings: currentAnalyzer,
      });
      if (decision.escalate) {
        const modelFindings = fs.filter((f) => f.agent !== "analyzer");
        const useSynthesis = modelFindings.length > 0 || synthesis !== undefined;
        const priorBlock = useSynthesis
          ? renderPriorFindings(labelFindings(modelFindings))
          : undefined;
        const escTask = makeTask(
          mainScope,
          true,
          { diff: false, context: false },
          { providerName: escalationCfg.to, provider: escalationProvider },
          mainAgentBudget
        );
        const escResult = await escTask(priorBlock);
        const usable = escResult.outcome === "ok" || escResult.outcome === "no-findings";
        if (usable) {
          const mergedEsc = mergeEscalation({
            priorFindings: fs,
            analyzerFindings: currentAnalyzer,
            escalatedFindings: escResult.findings,
            escalatedSynthesis: escResult.synthesis,
          });
          fs = mergedEsc.findings;
        }
        // Benchmark accounting: record the escalation call(s) separately so
        // calls/tokens/cost/latency are measured even when the pass fails.
        if (usable || escResult.attempts > 0 || escResult.usage || escResult.legs?.length) {
          const legs = escResult.legs && escResult.legs.length > 0
            ? escResult.legs
            : [{
                model: escResult.model,
                usage: escResult.usage,
                seconds: escResult.seconds,
                attempts: escResult.attempts,
                startedAt: escResult.startedAt,
                endedAt: escResult.endedAt,
                pricing: escResult.pricing,
              }];
          for (const leg of legs) {
            if (leg.attempts <= 0 && !leg.usage) continue;
            escalationRecords.push({
              review: review.id,
              agent: `${mainDef.name}:escalated`,
              provider: escalationCfg.to,
              model: leg.model,
              role: "escalated",
              synthesis: escResult.synthesis !== undefined,
              outcome: leg.error ? "error" : escResult.outcome,
              seconds: leg.seconds,
              attempts: leg.attempts,
              usage: leg.usage,
              pricing: leg.pricing ?? escalationProvider.pricing,
              ...(leg.error ? { error: leg.error } : {}),
            });
          }
        }
      }
    }
    // Revalidate/suppress findings added or merged by an escalated pass, then
    // apply noise controls.
    fs = validateFindingFiles(fs, scopedFiles).visible;
    if (suppressPatterns.length > 0) fs = applySuppression(fs, suppressPatterns).visible;
    fs = applyNoiseControls(fs, noise).visible;
    // Same bounded verification as production (auto = deep effort only).
    const verifyMode = config.defaults.verify ?? "auto";
    const maxVerify = config.defaults.max_verify_findings ?? 5;
    const shouldVerify =
      verifyMode !== "off" &&
      (verifyMode === "always" || effortPlan.effort === "deep") &&
      maxVerify > 0;
    if (shouldVerify) {
      const targets = selectVerificationTargets(fs, maxVerify);
      if (targets.length > 0) {
        const evidence = targets.map((t) =>
          collectFindingEvidence(repoRoot, repoIndex.files, t.finding, t.id, {
            readRadius: 10, maxReadChars: 1200, maxScanFiles: 80, maxScanBytes: 120_000, maxCallers: 2, maxTests: 3,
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
        const recordVerifier = (
          r: Awaited<ReturnType<typeof runTextAgentWithFallback>>,
          providerName: string,
          provider: ProviderConfig,
          escalated = false
        ) => {
          if (r.attempts > 0 || r.usage) {
            agents.push({
              review: review.id,
              agent: `${review.id}:verifier${escalated ? ":escalated" : ""}`,
              provider: providerName,
              model: r.model,
              role: escalated ? "escalated" : "verifier",
              synthesis: false,
              outcome: r.outcome,
              seconds: r.seconds,
              attempts: r.attempts,
              usage: r.usage,
              pricing: r.legs?.[r.legs.length - 1]?.pricing ?? provider.pricing,
            });
          }
        };
        const recordFailedVerifier = (
          e: unknown,
          providerName: string,
          provider: ProviderConfig,
          escalated = false
        ) => {
          const failed = e instanceof AgentFailedError ? e : null;
          if (!failed || (failed.attempts <= 0 && !failed.usageTotal)) return;
          agents.push({
            review: review.id,
            agent: `${review.id}:verifier${escalated ? ":escalated" : ""}`,
            provider: providerName,
            model: provider.model,
            role: escalated ? "escalated" : "verifier",
            synthesis: false,
            outcome: "error",
            seconds: failed.seconds,
            attempts: failed.attempts,
            usage: failed.usageTotal ?? null,
            pricing: provider.pricing,
            error: (e as Error).message,
          });
        };
        const applyVerdicts = (verdicts: ReturnType<typeof parseVerifierVerdicts>): boolean => {
          if (verdicts.length === 0) return false;
          fs = applyVerifierVerdicts(fs, targets, verdicts).findings;
          return true;
        };
        const applyVerifier = (text: string): boolean => applyVerdicts(parseVerifierVerdicts(text));

        const investigatorCfg = review.investigator ?? config.defaults.investigator;
        const invProviderName = investigatorCfg?.provider ?? review.main.provider;
        const invProviderDef = investigatorCfg?.enabled ? providerByRef(invProviderName) : undefined;
        if (investigatorCfg?.enabled && !invProviderDef) {
          console.error(`${id}: investigator provider '${invProviderName}' not found; using single-call verifier.`);
        }
        const runInvestigatorFlow = async (
          triggers: InvestigatorTrigger[],
          reasons: string[]
        ): Promise<void> => {
          if (!investigatorCfg || !invProviderDef) return;
          const inv = await runInvestigator({
            agentName: `${review.id}:investigator`,
            providerName: invProviderName,
            provider: invProviderDef,
            targets,
            evidence,
            root: repoRoot,
            repoFiles: repoIndex.files,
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
          for (const spend of inv.spends) {
            agents.push({
              review: review.id,
              agent: spend.agent,
              provider: invProviderName,
              model: spend.model,
              role: "investigator",
              synthesis: false,
              outcome:
                inv.outcome === "ok"
                  ? "ok"
                  : inv.outcome === "budget-exhausted"
                    ? "budget-exhausted"
                    : inv.outcome === "skipped-no-key"
                      ? "skipped-no-key"
                      : "error",
              seconds: spend.seconds,
              attempts: spend.attempts,
              usage: spend.usage,
              pricing: spend.pricing,
              ...(inv.outcome !== "ok" && inv.error ? { error: inv.error } : {}),
            });
          }
          if (inv.outcome === "ok") applyVerdicts(inv.verdicts);
        };

        let investigatorHandled = false;
        if (investigatorCfg?.enabled && invProviderDef) {
          const crossFile = detectCrossFileReferences(
            repoRoot,
            repoIndex.files,
            targets.map((t) => t.finding.file)
          );
          const decision = decideInvestigator(investigatorCfg, {
            risk: effortPlan.risk,
            findings: targets.map((t) => t.finding),
            crossFile,
          });
          if (decision.run) {
            investigatorHandled = true;
            await runInvestigatorFlow(decision.triggers, decision.reasons);
          }
        }
        if (!investigatorHandled) {
          let verificationFailed = false;
          try {
            const provider = providerFor(review.main);
            const r = await runTextAgentWithFallback({
              ...verifierOpts,
              providerName: review.main.provider,
              provider,
              agentBudget: verifierAgentBudget,
            });
            recordVerifier(r, review.main.provider, provider);
            if (r.outcome === "ok" && r.text.trim()) {
              if (!applyVerifier(r.text)) verificationFailed = true;
            } else {
              verificationFailed = true;
            }
          } catch (e) {
            // Fail-safe: keep every finding when verification fails.
            verificationFailed = true;
            recordFailedVerifier(e, review.main.provider, providerFor(review.main));
          }
          if (
            verificationFailed &&
            investigatorCfg?.enabled &&
            investigatorCfg.triggers.includes("verification-failed") &&
            invProviderDef
          ) {
            investigatorHandled = true;
            await runInvestigatorFlow(["verification-failed"], ["verification failed"]);
          }
          if (
            verificationFailed &&
            !investigatorHandled &&
            escalationCfg &&
            shouldEscalateVerification(escalationCfg) &&
            escalationProvider
          ) {
            try {
              const r2 = await runTextAgentWithFallback({
                ...verifierOpts,
                providerName: escalationCfg.to,
                provider: escalationProvider,
                agentBudget: verifierAgentBudget,
              });
              recordVerifier(r2, escalationCfg.to, escalationProvider, true);
              if (r2.outcome === "ok" && r2.text.trim()) applyVerifier(r2.text);
            } catch (e) {
              // Keep first-pass findings; escalation is fail-safe.
              recordFailedVerifier(e, escalationCfg.to, escalationProvider, true);
            }
          }
        }
      }
    }
    findings.push(...fs);
    const defs = [mainDef, ...subDefs];
    agents.push(...defs.map((a, i) => {
      const r = results[i];
      return {
        review: review.id, agent: a.name, provider: a.provider, model: r.model,
        role: i === 0 ? "main" as const : "subagent" as const,
        synthesis: synthesize && i === 0 && results[0]?.synthesis !== undefined,
        outcome: r.outcome, seconds: r.seconds, attempts: r.attempts, usage: r.usage,
        pricing: r.pricing ?? providerFor(a).pricing,
        ...(r.error ? { error: r.error } : {}),
      };
    }));
    agents.push(...escalationRecords);
  }
  const ok = agents.filter((a) => a.outcome === "ok" || a.outcome === "no-findings").length;
  const usage = agents.reduce<Usage>((sum, a) => addUsage(sum, a.usage), null);
  const tokens = usage ? `${usage.in}/${usage.out}` : "?/?";
  const wallSeconds = (Date.now() - caseStartedAt) / 1000;
  console.error(`${id}: ${findings.length} finding(s), ${ok}/${agents.length} agent(s) reviewed, tokens ${tokens}, wall ${wallSeconds.toFixed(1)}s`);
  return { id, findings, agents, usage, wallSeconds };
}

function score(
  run: RunFile,
  cases: BenchCase[],
  opts: ScoreOptions
): { report: string; incomplete: string[]; scores: CaseScore[]; totals: ReturnType<typeof totals> } {
  const byId = new Map(run.cases.map((r) => [r.id, r]));
  const scores: CaseScore[] = [];
  const incomplete: string[] = [];
  for (const c of cases) {
    const r = byId.get(c.id);
    if (!r) continue;
    // A case where an agent failed was not fully reviewed: its misses say
    // nothing about the reviewer, so it is named instead of hidden in recall.
    // Optional escalation failures are accounted in cost/usage but do not
    // invalidate the completed first pass.
    const failed = r.agents.filter(
      (a) =>
        a.role !== "escalated" &&
        a.role !== "investigator" &&
        a.outcome !== "ok" &&
        a.outcome !== "no-findings"
    );
    if (failed.length) incomplete.push(`${c.id} (${failed.map((a) => `${a.agent}: ${a.outcome}`).join(", ")})`);
    const sc = scoreCase(c, r.findings, opts);
    const usages = r.agents.map((a) => (a as AgentRecord).usage ?? null);
    const tokens = usages.reduce<Usage>((sum, u) => addUsage(sum, u), null);
    const priced = r.agents
      .map((a) => costUsd((a as AgentRecord).usage ?? null, (a as AgentRecord).pricing))
      .filter((c): c is number => c !== null);
    const usage: CaseUsage = {
      calls: r.agents.length,
      known: usages.filter((u) => u !== null).length,
      tokens,
      ...(priced.length > 0 ? { costUsd: priced.reduce((a, b) => a + b, 0) } : {}),
    };
    sc.usage = usage;
    const callTimes = r.agents
      .map((a) => (a as AgentRecord).seconds)
      .filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    sc.latency = {
      wallSeconds: typeof r.wallSeconds === "number" && Number.isFinite(r.wallSeconds) ? r.wallSeconds : null,
      calls: r.agents.length,
      slowestCallSeconds: callTimes.length > 0 ? Math.max(...callTimes) : null,
    };
    scores.push(sc);
  }
  const t = totals(scores);
  const notes = [
    `config ${run.config}, run ${run.startedAt}, min severity ${opts.minSeverity}, line tolerance ±${opts.tolerance}`,
    ...(incomplete.length ? [`⚠️ ${incomplete.length} case(s) not fully reviewed, so their misses may be agent failures: ${incomplete.join("; ")}`] : []),
  ];
  const fpDetail = scores.flatMap((s) => s.falsePositives.map((f) => `- \`${s.id}\` ${f.file}:${f.line ?? "?"} [${f.severity}] ${f.comment.replace(/\s+/g, " ").slice(0, 160)}`));
  const report = renderReport(scores, t, notes) + (fpDetail.length ? `\n\n<details><summary>False positives</summary>\n\n${fpDetail.join("\n")}\n</details>` : "");
  return { report, incomplete, scores, totals: t };
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: ".github/openreview.yml" },
      cases: { type: "string", default: "benchmark/cases" },
      only: { type: "string" },
      out: { type: "string" },
      report: { type: "string" },
      replay: { type: "string" },
      compare: { type: "string" },
      "min-severity": { type: "string", default: DEFAULT_SCORE_OPTIONS.minSeverity },
      tolerance: { type: "string", default: String(DEFAULT_SCORE_OPTIONS.tolerance) },
    },
  });
  const minSeverity = values["min-severity"] as Severity;
  if (!["high", "medium", "suggestion"].includes(minSeverity)) throw new Error(`--min-severity must be high, medium or suggestion`);
  const tolerance = Number(values.tolerance);
  if (!Number.isInteger(tolerance) || tolerance < 0) throw new Error(`--tolerance must be a non-negative integer`);
  const only = values.only ? values.only.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const cases = await loadCases(resolve(values.cases!), only);

  let run: RunFile;
  if (values.replay) {
    run = JSON.parse(await readFile(values.replay, "utf8"));
  } else {
    const { config } = await loadConfig(values.config!, true);
    assertProviderRefs(config);
    const sessionId = `bench-${Date.now()}`;
    run = { config: values.config!, startedAt: new Date().toISOString(), cases: [] };
    // Cases run one after another: each already fans out to max_concurrency
    // agents, and a parallel sweep would rate-limit small providers.
    for (const { c, dir } of cases) run.cases.push(await reviewCase(config, dir, c.id, sessionId));
    if (values.out) await writeFile(values.out, JSON.stringify(run, null, 2) + "\n");
    const reviewed = run.cases.some((r) => r.agents.some((a) => a.outcome === "ok" || a.outcome === "no-findings"));
    if (!reviewed) {
      const skipped = [...new Set(run.cases.flatMap((r) => r.agents.map((a) => `${a.provider}: ${a.outcome}`)))];
      throw new Error(`No agent reviewed any case (${skipped.join(", ") || "no agents ran"}). Set the env var each provider's key_from names.`);
    }
  }
  const scored = score(run, cases.map((x) => x.c), { minSeverity, tolerance });
  let report = scored.report;
  if (values.compare) {
    const baseRun = JSON.parse(await readFile(values.compare, "utf8")) as RunFile;
    const base = score(baseRun, cases.map((x) => x.c), { minSeverity, tolerance });
    report +=
      "\n\n" +
      compareReport(
        { label: values.compare, scores: base.scores, totals: base.totals },
        { label: values.replay ?? values.out ?? values.config ?? "current", scores: scored.scores, totals: scored.totals }
      );
  }
  if (values.report) await writeFile(values.report, report + "\n");
  console.log(report);
}

main().catch((e) => {
  console.error(`bench: ${(e as Error).message}`);
  process.exit(1);
});
