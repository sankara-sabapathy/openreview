---
sidebar_label: Defaults
---
# Defaults reference

`defaults` sets run-wide behavior. Any value can be overridden per review where
the review schema supports that key.

## Core settings

| Key | Default | Description |
|---|---|---|
| `command` | `"/review"` | Issue-comment command to trigger a review. Must match the comment exactly (trimmed). |
| `lang` | `"en"` | Language passed to reviewer prompts. |
| `ignore` | `[]` | Path globs skipped when fetching, reviewing, and building context. |
| `max_diff_chars` | `80000` | Per-agent diff budget; larger diffs are batched or truncated. |
| `max_diff_batches` | `3` | Maximum sequential diff batches per agent on large PRs (1–20); each batch is bounded by `max_diff_chars`. |
| `max_context_chars` | `20000` | Context budget per review; `0` means diff only. |
| `context_mode` | `auto` | Changed-file context: `auto` (enclosing function/hunk excerpts), `full`, or `off`. |
| `include_full_files` | unset | Legacy alias for `context_mode`: `true` → `full`, `false` → `auto` when `context_mode` is unset. |
| `repo_map_chars` | `0` | Optional compact repo-map evidence budget in characters; `0` disables it. |

## Execution and budgets

| Key | Default | Description |
|---|---|---|
| `max_runtime_s` | `1200` | Wall-clock budget for the run (30–14400). No new call starts after it expires. |
| `max_tokens_per_run` | `1000000` | Shared token ledger for the run; `0` disables. |
| `max_tokens_per_agent` | `250000` | Per-agent token ledger; `0` disables. Also shared by the agent's escalation pass. |
| `max_output_tokens` | `16000` | Hard per-call output ceiling. Clamps role defaults and `extra_body.max_tokens`. |
| `max_concurrency` | `4` | Agents in flight per review (1–32). |
| `max_parallel_reviews` | `2` | Independent reviews in flight concurrently (1–8). |
| `latency_target_s` | `300` | Soft wall-clock target. Exceeding it logs and adds a sticky note; the hard stop is `max_runtime_s`. |
| `max_cost_usd` | `0` | Run-wide USD budget; `0` disables. Requires provider/model pricing to enforce. |

## Analysis and routing

| Key | Default | Description |
|---|---|---|
| `effort` | `auto` | Effort routing: `auto`, `frugal` (main only), `standard`, or `deep`. |
| `analyzers` | `true` | Run deterministic secret/pattern analyzers and merge exact findings. |
| `verify` | `auto` | Bounded verification: `auto` (deep effort only), `always`, or `off`. |
| `max_verify_findings` | `5` | Max medium/high model findings checked by the verifier per review (`0` disables). |
| `escalation` | unset | Optional model escalation router; see [Budgets and escalation](./budgets-and-caching#model-escalation-router). |
| `investigator` | unset (disabled) | Optional bounded read-only evidence loop replacing single-call verification when triggers fire; see [Context and analysis](./context-and-analysis#opt-in-bounded-evidence-investigator). |

## Noise and feedback

| Key | Default | Description |
|---|---|---|
| `profile` | `"balanced"` | Noise preset: `quiet`, `balanced`, or `assertive`. |
| `min_confidence` | profile preset | Explicit confidence floor; overrides the profile preset. |
| `max_findings` | profile preset | Explicit per-review finding cap; overrides the profile preset. |
| `suppress` | unset | Decided-item regexes tested against `"<file> <comment>"` before verdict math. |
| `memory_file` | `".github/openreview-memory.yml"` | Optional reviewed suppression file; `""` disables. Only `suppress` entries are read. |

## Related pages

- [Context and analysis](./context-and-analysis)
- [Budgets, fallback, escalation, and caching](./budgets-and-caching)
- [Reviews and verdicts](./reviews)
- [Feedback and repo memory](./feedback-and-memory)
