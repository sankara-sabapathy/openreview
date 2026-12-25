---
sidebar_label: Budgets & caching
---
# Budgets, fallback, escalation, and caching

OpenReview bounds latency, tokens, and dollar spend before calls start, and
reduces repeated-call cost with prompt caching and fallback/escalation routing.

```mermaid
sequenceDiagram
  participant A as Agent attempt
  participant L as Ledgers - run, per-agent, USD, deadline
  participant P as Provider

  A->>L: Estimate input tokens and input cost
  Note over A,L: Retries, batches, fallback legs, and escalation share these ledgers
  alt Estimated input plus one output token fits
    L-->>A: Reserve input, clamp output to what remains
    A->>P: Request with the clamped output ceiling
    P-->>A: Response plus reported usage
    alt Usage reported
      A->>L: Release reservation, charge actual spend
    else Usage omitted or attempt failed
      A->>L: Release reservation, charge conservative estimate
    end
  else Runtime spent, or no budget left
    L-->>A: Skip call as budget-exhausted - agent casts no ballot
  end
  Note over A,L: A skipped call never becomes a pass - the run continues degraded
```

## Runtime and token budgets

A run's worst case is `reviews × agents × (1 + retries) × timeout_s`; the shipped
defaults bound that to tens of minutes. Use:

| Key | Range / default | Effect |
|---|---|---|
| `defaults.max_runtime_s` | 30–14400, default `1200` | Once spent, no new agent call starts; per-attempt timeouts clamp to remaining time; remaining agents report `budget-exhausted` and never cast a verdict. |
| `defaults.max_concurrency` | 1–32, default `4` | Caps agents in flight per review. |
| `defaults.max_parallel_reviews` | 1–8, default `2` | Independent reviews run concurrently; results/verdicts/footer rows keep configured review order. Shared token ledgers reserve before calls so parallel reviews cannot overspend. |
| `defaults.latency_target_s` | 30–14400, default `300` | Soft wall-clock target. Exceeding it logs and adds a sticky note; the hard stop remains `max_runtime_s`. |
| `defaults.max_tokens_per_run` | ≥0, default `1000000` | Shared run token ledger across reviews, batches, retries, and fallback legs; `0` disables. |
| `defaults.max_tokens_per_agent` | ≥0, default `250000` | Per-agent ledger across batches, retries, fallback legs, and an escalation pass; `0` disables. |
| `defaults.max_output_tokens` | ≥64, default `16000` | Hard per-call output ceiling. Role defaults are 2000 tokens for reviewers and 4000 for synthesizers; `extra_body.max_tokens` is clamped to this ceiling. |

Before each attempt, OpenReview estimates input tokens conservatively (~3
chars/token), reserves them against token ledgers, and clamps the output ceiling
to what remains. After the attempt it releases the reservation and charges the
provider's reported usage (or a conservative estimate when a gateway omits
usage). A call that cannot fit estimated input + 1 output token is not made: the
agent reports `budget-exhausted` (visible in the sticky and logs) and the run
continues unless nothing was reviewed.

The sticky footer shows `Token budget: spent/limit run · per-agent max · output max`
and names agents stopped by budget.

- **Stage timings:** logs include per-review analyzer, context, agents+synth,
  verification, and total seconds, plus diff-fetch, review-phase, inline
  publish, sticky publish, and total run timings. The sticky adds a compact
  `Latency:` line with elapsed time, target, diff fetch, review phase, and
  slowest review.
- **Empty replies:** an empty-but-successful response is retried once, not
  `retries` times; retries are for genuinely transient failures (5xx, 429,
  transport).

## Cost tracking and USD budgets

Pricing is optional and configured per provider/model as USD per 1M tokens:
`input`, `output`, and optional `cache_read` / `cache_write` (cache rates default
to the input rate).

```yaml
providers:
  claude:
    model: claude-sonnet-5
    key_from: secrets.ANTHROPIC_API_KEY
    pricing: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 }
defaults:
  max_cost_usd: 5 # 0 disables; requires pricing to enforce
```

- When pricing is present, the sticky Models/Agents footer and benchmark report
  add estimated USD cost. Unpriced calls stay unknown/partial, never `$0`.
- `defaults.max_cost_usd` uses the same reserve-before-call ledger as tokens: a
  call that cannot fit estimated input + one output token cost is skipped as
  `budget-exhausted`; output tokens are clamped to the remaining USD budget.
  Requests that fail without reported usage are charged at the conservative
  token estimate so budgets cannot be bypassed.
- Provider `pricing` can be overridden per `models.*` entry and per
  `fallback_models` step. Fallback steps inherit the pricing of the model they
  replace unless they set their own.

## Model fallback

```mermaid
flowchart TD
  subgraph ChainStep ["Model chain - same base_url and key, in order"]
    CALL["Call the current model<br/>attempts bounded by its retries setting"]
    RES{"Call result?"}
    USE["Use the response"]
    NEVER{"Auth error, or a reply that<br/>came back but would not parse?"}
    NEXT{"Another fallback_models<br/>step left?"}
    FAIL["Agent failed<br/>last model keeps its full retries"]
    CALL --> RES
    RES -->|"success"| USE
    RES -->|"any error"| NEVER
    NEVER -->|"yes - no fallback"| FAIL
    NEVER -->|"no"| NEXT
    NEXT -->|"yes"| CALL
    NEXT -->|"no"| FAIL
  end

  subgraph EscStep ["Why the chain moves on - and escalation after the first pass"]
    WHY1["Immediate: model unavailable, not found,<br/>HTTP 402, quota or usage limit"]
    WHY2["After retries: transient 5xx, 429, timeout, network<br/>Retry-After on 429 or 503 caps the wait at 60s"]
    TRIG{"Escalation trigger fired?<br/>high-risk, low-confidence, analyzer findings,<br/>or verification-failed"}
    MAINPASS["One stronger main pass<br/>synthesizer if findings exist, plain reviewer if none"]
    VERRETRY["Verifier-only retry<br/>same bounded evidence, stronger provider"]
    KEEPGO["First-pass findings stand<br/>failed or skipped escalation changes nothing"]
    TRIG -->|"high-risk, low-confidence,<br/>or analyzer-findings"| MAINPASS
    TRIG -->|"verification-failed"| VERRETRY
    MAINPASS --> KEEPGO
    VERRETRY --> KEEPGO
  end

  WHY1 -. "model-level error" .-> NEXT
  WHY2 -. "transient error, retries spent" .-> NEXT
  USE --> TRIG
  TRIG -->|"disabled or no trigger"| KEEPGO
```

Free and preview models are retired without notice. `fallback_models` lists up
to 5 models to try, in order, on the same `base_url` and key:

```yaml
defaults:
  max_output_tokens: 64000 # raise the per-call ceiling if extra_body asks for 64k
providers:
  go:
    protocol: openai-chat
    model: hy4-flash
    base_url: https://opencode.ai/inference/go/openai/v1
    key_from: secrets.OPENCODE_API_KEY
    extra_body: { max_tokens: 64000 }
    fallback_models:
      - { model: muse-ember-1.1, extra_body: { max_tokens: 64000 } }
      - { model: kimi-k3.2-flash, extra_body: { max_tokens: 64000, temperature: 1 } }
```

- **When it moves on:** immediately for a model-level error (unavailable, not
  found/unsupported, HTTP 402, quota/usage limit), or after the model's
  `retries` are spent on a transient error (5xx, 429, timeout, network).
- **When it does not:** auth errors (401/403) fail immediately because the key is
  shared. A reply that came back but could not be parsed does not fall back.
- **Steps** override only `retries`, `timeout_s`, `json_mode`, `extra_body`, and
  `pricing`; a step's `extra_body` replaces the base's instead of merging.
- **Budget:** `defaults.max_runtime_s` covers the whole chain; no model starts
  once it is spent. The last model keeps its full retries.
- **Visibility:** findings name the model that answered; the agents table shows
  `first → next (why first failed)`; the Models footer lists every model that
  spent tokens.
- A `models.<name>` entry inherits the base chain; set `fallback_models: []` on
  it to turn the chain off for that entry.

On a 429 or 503 with `Retry-After`, the retry waits that long (capped at 60s,
and never past the run budget) instead of fixed 2s backoff steps.

## Model escalation router

Opt in when configured agents are the cheap first pass and some reviews deserve
a stronger model. After the first pass, deterministic triggers decide whether to
run one additional main reviewer/synthesizer call on a stronger provider.

```yaml
defaults:
  escalation:
    to: opencode.pro # any provider ref; dotted models overrides work
    triggers: [high-risk, low-confidence, verification-failed]
    min_confidence: 0.7
```

Per-review `escalation` replaces the defaults object.

| Trigger | Fires when |
|---|---|
| `high-risk` | Risk triage marks the diff high-risk (sensitive paths, large diff). |
| `low-confidence` | Any model finding has confidence below `min_confidence`. |
| `analyzer-findings` | Deterministic analyzers found something in this review. |
| `verification-failed` | The first verifier failed or returned no usable verdict; retries **only** the bounded verifier with the stronger provider, not a second main pass. |

How it runs:

- On `high-risk`, `low-confidence`, or `analyzer-findings`, the main
  reviewer/synthesizer gets one escalation pass. With model findings already
  present, the escalated provider acts as a synthesizer (keeps/merges/drops and
  may add missed issues). With no findings, it runs as a plain reviewer. Its
  findings are re-ground-checked against scope and re-passed through suppression.
- On `verification-failed`, the same bounded verifier evidence is retried with
  the escalation provider.
- **Budget-aware:** escalation uses the same `max_runtime_s`, token ledgers, and
  `max_cost_usd`. The main agent's escalation pass shares
  `max_tokens_per_agent` with its first pass, and a verifier retry shares the
  verifier budget, so exhausted budgets skip escalation instead of doubling the
  allowance. Failed/skipped escalation keeps first-pass findings and notes the
  outcome on the sticky.
- **Benchmark:** the benchmark runner honors the same config, recording
  escalation calls separately for tokens/cost/latency so `--compare` can measure
  standard vs escalated paths.

## Prompt caching

```mermaid
flowchart TD
  subgraph LayoutStep ["Prompt layout - byte-identical shared prefix first"]
    SYS["System contract"]
    DIFF["Diff block<br/>marked cacheable only when reused"]
    CTX["Context block<br/>marked only when 2+ same-model calls use it"]
    TAIL["Per-agent tail<br/>instructions, schema, findings, reminders"]
    SYS --> DIFF --> CTX --> TAIL
  end

  subgraph WarmStep ["Warm once, then fan out"]
    GROUP{"Same-model group<br/>sharing one prefix?"}
    WARM["One call runs first<br/>writes the provider cache"]
    FAN["Siblings and synthesizer start after<br/>and read the cached prefix"]
    LONE["Lone frugal call<br/>no cache markers, no cache-write premium"]
    GROUP -->|"yes"| WARM --> FAN
    GROUP -->|"no - ungrouped agents are not delayed"| LONE
  end

  subgraph GateStep ["Gateway reality check"]
    REJ{"Gateway rejects cache_control<br/>with a 400 or 422 naming it?"}
    RETRY["Warn once, retry that call<br/>without cache markers"]
    OK["Cache reads and writes land in usage<br/>sticky Models footer and benchmark"]
    REJ -->|"yes"| RETRY --> OK
    REJ -->|"no, or markers silently stripped"| OK
  end

  TAIL --> GROUP
  FAN --> REJ
  LONE --> REJ
```

Every call is laid out for provider prefix caching: shared system contract,
diff block, optional context block, then role-specific instructions/schema/
findings/reminders. Sibling agents on the same model/batch share the
system/diff/context prefix byte-for-byte while their instructions differ only in
the tail.

- **Only reused blocks are explicitly cached.** The diff is marked cacheable when
  another same-model call consumes it (siblings, parallel main, synthesizer);
  context is marked only when at least two same-model calls on that batch use it.
  A lone frugal call sends no `cache_control` markers and avoids a cache-write
  premium. OpenAI caching is provider-managed; the stable layout enables
  automatic prefix hits without extra markers.
- **Warm once, then fan out.** For a same-model group sharing a prefix, one call
  runs first to write the provider cache and siblings start after it finishes.
  Ungrouped agents are not delayed behind another group's warm-up. In synthesize
  mode, `main` already runs after subagents and reads the warmed diff prefix.
- **Cross-review sharing.** When reviews run concurrently
  (`max_parallel_reviews` covers them), cache flags are planned across all
  reviews: identical scope/context views reuse cached context builds and analyzer
  results, and same-model/same-view agents across reviews share one cache group
  and warm-up gate. The view key includes files, context files, context mode,
  budget, analyzer level, and incremental phase, so scoped reviews never share
  out-of-scope bytes. If review count exceeds the parallel limit, planning falls
  back to per-review groups to avoid a cross-review barrier.
- **Gateways that reject markers still work.** If an Anthropic-protocol gateway
  returns 400/422 mentioning `cache_control`, OpenReview warns and retries that
  call once without markers (the rejected request was not processed). A gateway
  that silently strips them reports no cache tokens instead of breaking.
- **Visibility:** cache reads/writes appear in usage parsing, the benchmark
  usage table, and the sticky Models footer when reported.

## Related pages

- [Defaults reference](./defaults)
- [Context and analysis](./context-and-analysis)
- [Providers](../providers/)
