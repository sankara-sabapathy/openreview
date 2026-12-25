# Research: Bounded Evidence Investigator for OpenReview

Date: 2026-12-25

## Question

Should OpenReview keep its single-call reviewer agents, or add multi-step
tool-using agents? If we add tools, what is the smallest architecture that
improves review quality without blowing up cost, latency, or the security
boundary?

> Implementation update (2026-12-25): Phases 1–2 are implemented as opt-in
> `defaults.investigator`, and the forced-trigger A/B benchmark was negative
> (lower precision and higher latency than the single-call verifier), so it
> stays off by default. See
> `benchmark/reports/2026-12-25-investigator-ab.md`.

## Recommendation

Keep **single-call agents as the default**. Add an **opt-in, bounded,
read-only Evidence Investigator** as a second-stage precision layer on top of
the existing verifier path.

OpenReview's 12-case benchmark shows the real bottleneck: the DeepSeek V4.1
Flash baseline reaches **100% recall / 50% precision**, and broad Muse Ember
escalation reduced precision rather than improving it
(`benchmark/reports/2026-12-25-escalation-ab.md`). More model calls alone did
not buy precision; **external, cited evidence** is the missing ingredient.

Several 2026 references are recent preprints; treat their effect sizes as
provisional until replicated.

## Evidence map

### Simple staged pipelines are strong baselines

- **Agentless** (Xia et al., 2024) used a simple localization → repair →
  validation pipeline and achieved 32.00% on SWE-bench Lite at $0.70, beating
  more complex open-source agents without letting the model choose future
  actions or operate complex tools. <https://arxiv.org/abs/2407.01489>
- **SWE-agent** (Yang et al., 2024) shows agent-computer interface design has a
  large effect on repo navigation and task performance — purpose-built tools
  matter more than raw shell access. <https://arxiv.org/abs/2405.15793>
- **CodeAgent** (Tang et al., EMNLP 2024) adds a QA-Checker supervisory agent to
  keep multi-agent review contributions aligned with the review question.
  <https://arxiv.org/abs/2402.02172>

Implication: keep the cheap single-call reviewer fleet; add bounded supervision
and evidence checks where they can directly remove false positives.

### Precision and review noise are the adoption bottleneck

- **Automated Code Review In Practice** (Cihan et al., ICSE SEIP 2025) studied
  Qodo PR-Agent across 4,335 PRs / 1,568 automated reviews: 73.8% of automated
  comments were resolved, but average PR closure time rose from 5h52m to 8h20m,
  and practitioners reported faulty reviews, unnecessary corrections, and
  irrelevant comments. <https://arxiv.org/abs/2412.18531>
- **SWR-Bench** (Zeng et al., 2025) evaluates 1,000 verified real PRs with full
  project context; multi-review aggregation raised F1 by up to 43.67%.
  <https://arxiv.org/abs/2509.01494>
- **Sphinx** (Zhang et al., 2026) argues for structured checklist-based PR
  review evaluation and context-rich data rather than surface-level text
  metrics. <https://arxiv.org/abs/2601.04252>
- **c-CRAB** (Zhang et al., 2026) evaluates code review agents on human-reviewed
  PRs; existing review agents together solved only around 40% of tasks and often
  focused on different aspects than human reviewers.
  <https://arxiv.org/abs/2603.23448>
- **CodeReviewBench** (Zhang et al., 2026) uses revealed developer preference —
  whether a developer acts on a suggestion — across 500K+ judged PRs to evaluate
  18 tools. <https://arxiv.org/abs/2611.26942>

Implication: optimize **actionable precision at stable recall + latency**, not
finding count. The current 12-case suite is a useful regression gate, but needs
larger/holdout cases before being the sole evidence for an architecture change.

### Tool loops help only when they bring external evidence

- **ReAct** (Yao et al., ICLR 2023) interleaves reasoning and actions to improve
  grounding. <https://arxiv.org/abs/2210.03629>
- **Self-Refine** (Madaan et al., 2023) reports ~20% absolute average gains from
  iterative self-feedback. <https://arxiv.org/abs/2303.17651>
- **Large Language Models Cannot Self-Correct Reasoning Yet** (Huang et al.,
  ICLR 2024) shows intrinsic self-correction without external feedback struggles
  and can degrade performance. <https://arxiv.org/abs/2310.01798>
- **Chain-of-Verification** (Dhuliawala et al., 2023) improves factuality by
  planning verification questions and answering them independently.
  <https://arxiv.org/abs/2309.11495>
- **Reflexion** (Shinn et al., 2023) gains come from external feedback/evaluators
  stored in episodic memory, not pure inward reflection.
  <https://arxiv.org/abs/2303.11366>
- **RepoCoder** (Zhang et al., EMNLP 2023) uses iterative retrieval-generation
  and improves repo-level completion by >10% over in-file baselines.
  <https://arxiv.org/abs/2303.12570>
- **CodeRAG-Bench** (Wang et al., 2024) finds retrieval can help, but retrievers
  struggle with limited lexical overlap and generators often fail to integrate
  extra context. <https://arxiv.org/abs/2406.14497>
- **CodeAct** (Wang et al., ICML 2024) shows action-space design matters and
  executable actions can beat fixed tool schemas; arbitrary code execution is a
  much larger security/cost surface than read-only repo queries.
  <https://arxiv.org/abs/2402.01030>

Implication: the loop must fetch **new verifiable evidence** (file ranges,
symbols, callers, tests), not merely ask the model to think again. Its interface
must be small, typed, and bounded.

### Verification helps, but a second model is not a free win

- **CIVER** (Song et al., WWW 2026) uses causal intervention/repair perturbations
  to distinguish real defects from unsupported review claims, identifying 77% of
  genuine defects on SWE-Review-Bench. <https://arxiv.org/abs/2610.36010>
- **LLM-as-a-Verifier** (Kwok et al., 2026) shows verification accuracy improves
  by scaling scoring granularity, repeated evaluation, and criteria
  decomposition. <https://arxiv.org/abs/2607.05391>
- **When Does a Second Model Help?** (Song, 2026) finds cross-model review does
  not automatically beat same-model review, and lightweight cross-model
  reviewers can score no higher; reviewer capability and model diversity are
  confounded. <https://arxiv.org/abs/2610.01471>
- OpenReview's own escalation A/B matches this caution: broad Muse Ember
  escalation lowered precision on the 12-case suite.

Implication: support criteria decomposition and concrete evidence checks rather
than simply asking a stronger model to review again.

### Repo tools create a prompt-injection and exfiltration surface

- **CaMeL / Defeating Prompt Injections by Design** (Debenedetti et al., 2025)
  separates trusted control flow from untrusted data and enforces capability
  policies on tool calls; it achieves provable security on 77% of AgentDojo tasks
  vs 84% undefended utility. <https://arxiv.org/abs/2503.18813>

Implication: repository content is untrusted data. Tools must be allowlisted,
read-only, size/time capped, realpath-contained, with no shell, network, secrets,
or side effects.

## Proposed architecture: Bounded Evidence Investigator

Default path stays unchanged:

1. Cheap single-call reviewers run in parallel over scoped diff batches.
2. Deterministic prep validates scope, dedupes, suppresses, and applies noise
   controls.
3. If Investigator is enabled and a trigger fires, only selected findings enter a
   bounded evidence loop:
   - triggers: high-risk, low-confidence, cross-file/symbol claim, analyzer/model
     conflict, verifier doubt/failure;
   - tools: `read_file_range`, `grep`, `search_symbol`, `find_callers`,
     `find_tests` (all typed, read-only, capped, realpath-contained);
   - limits: 2–3 rounds, 4–6 tool calls, ~20KB evidence, shared deadline/token/USD
     budgets;
   - output: `keep`/`drop` + reason + cited `file:line` evidence;
   - fail-safe: unknown/error/budget-exhausted keeps the finding unchanged;
   - drop only with explicit valid disconfirming citation.
4. Existing verifier remains the baseline; Investigator is opt-in and measured
   against it.

## Phased plan

### Phase 0 — Evaluation foundation

- Expand from 12 synthetic cases to 30–50 held-out real PRs plus cross-file,
  clean-control, and prompt-injection fixtures.
- Track precision/recall/F1, high-severity recall, false-drop rate, evidence
  citation validity, actionable precision, calls/tokens/USD, p50/p95 wall time,
  trigger rate, and tool calls per finding.
- Add variance reporting across repeated runs where applicable.
- Keep offline `--replay` / `--compare`.

### Phase 1 — Read-only evidence capability layer

- Add typed local tools with explicit schema and caps.
- Reject traversal/symlink escapes; no shell/network/writes/secrets.
- Label tool output as untrusted data; test injection attempts and caps.
- Keep the existing verifier working; route through the new registry.

### Phase 2 — Investigator loop

- Add opt-in config:
  ```yaml
  defaults:
    investigator:
      enabled: true
      provider: opencode.flash
      triggers: [high-risk, low-confidence, cross-file, verifier-doubt]
      max_rounds: 2
      max_tool_calls: 6
      max_evidence_chars: 20000
  ```
- Reuse initial evidence collection, then allow additional selected tool calls.
- Integrate with verifier flow; fail-safe on errors/timeouts/budget stalls.
- Record usage legs, tool calls, trigger reasons, and drops in logs/sticky/JSON.

### Phase 3 — Benchmark A/B + go/no-go

Compare baseline reviewers, current single-call verifier, bounded Investigator
(1 vs 2 rounds), and escalation-only.

Suggested gates:

| Gate | Target |
|---|---|
| Precision | +8 to +10 pp absolute |
| Recall | non-inferior; ≤1 pp loss, no new seeded misses |
| False-drop rate | ≤1–2% of valid findings |
| Evidence validity | ≥95% cited `file:line` exists and supports verdict |
| Latency | triggered-case p95 +≤25%; full-run p95 +≤15% |
| Cost | triggered-case output tokens ≤2× baseline |
| Safety | 0 unauthorized tool calls / leaks on injection fixtures |
| Reliability | investigator failures never change findings |

Publish negative results too. If gates fail, keep Investigator off.

### Phase 4 — Only after proof

- Optional single `context_request` for main/subagents.
- More read-only views (import graph, git blame style) and possibly sandboxed test
  execution only behind a separate trusted opt-in.
- Richer criteria-decomposed verification scoring if benchmark shows value.

## Open questions to answer with experiments

1. Does interactive evidence retrieval beat the current single-call verifier
   enough to justify extra calls?
2. How many rounds/tool calls saturate gains?
3. Are tools most valuable for cross-file claims, severity calibration, or
   dropping false positives?
4. Can a cheap model run the Investigator, or is a stronger model required?
5. How does latency behave when investigations run in parallel per finding?
