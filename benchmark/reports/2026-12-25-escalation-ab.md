# Benchmark report: DeepSeek baseline vs Muse Ember escalation (2026-12-25)

## Setup

- **Benchmark:** 12 fixed cases in `benchmark/cases/` (10 seeded-bug cases + 2 clean controls), scored at `min_severity: suggestion`, line tolerance ±3.
- **First pass:** `deepseek-v4.1-flash` on OpenCode Go (`https://opencode.ai/inference/go/openai/v1`), configured for both `main` and `correctness` subagent (`max_tokens: 64000`).
- **Escalation model:** `muse-ember-1.1` on the same OpenCode Go endpoint/key.
- **Pipeline:** one `general-quality` review, `main_mode: synthesize`, analyzers enabled, verification off, `effort: auto`, `max_output_tokens: 64000`.
- **Escalation trigger:** all triggers enabled (`high-risk`, `low-confidence`, `analyzer-findings`, `verification-failed`) with `min_confidence: 1.0` to force escalation coverage whenever a finding existed. Escalation fired on **12/12 cases**.
- **Reproducibility:** run the saved `benchmark` configs with `npm run bench -- --config <config> --out <run.json> --report <report.md>` and compare with `--replay <run.json> --compare <base.json>`. Raw run JSON stayed local; this report records the aggregate results.

## Results

| Metric | Baseline (DeepSeek only) | Escalated (+ Muse Ember) | Delta |
|---|---:|---:|---:|
| Seeded bugs found (TP) | 11 / 11 | 11 / 11 | 0 |
| Recall | 100.0% | 100.0% | 0 pp |
| Precision | 50.0% (11/22) | 45.8% (11/24) | **-4.2 pp** |
| F1 | 66.7% | 62.9% | **-3.8** |
| False positives on clean cases | 5 | 4 | -1 |
| Calls | 24 | 36 | +12 (all escalations) |
| Uncached input tokens | 19.6k | 35.3k | +80% |
| Cache-read tokens | 3.1k | 2.8k | -10% |
| Output tokens | 31.7k | 84.8k | **+168%** |
| Reasoning tokens (inside output) | 19.9k | 66.4k | +234% |
| Total wall time (12 cases) | 248.7s | 387.0s | **+56%** |
| Latency p50 / p95 | 18.8s / 33.7s | 27.4s / 64.2s | slower |

USD cost was not compared because pricing was not configured for both models; token deltas are the comparable usage proxy.

## Interpretation

On this benchmark, escalating every finding-bearing case to Muse Ember did **not** improve recall and slightly **reduced precision**, while adding 50% more calls, 2.7× output tokens, and ~56% more wall time.

## Decision

- Keep the escalation router **opt-in**; do not enable it in the default dogfood/reference config.
- Do **not** adopt `muse-ember-1.1` as the default escalation model.
- Re-test later with the default `min_confidence: 0.7` trigger mix and/or other stronger models before recommending it; this single forced-coverage run is a small sample and not evidence that escalation can never help, only that broad escalation did not pay off here.
