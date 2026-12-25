---
sidebar_label: Benchmarks & results
---
# Benchmarks and published results

OpenReview ships a fixed 16-case benchmark in
[`benchmark/cases/`](https://github.com/sankara-sabapathy/openreview/tree/main/benchmark/cases)
(13 seeded-bug cases plus 3 clean false-positive controls, including cross-file
and prompt-injection fixtures). The runner scores precision, recall,
high-severity recall, F1, token usage, cache behavior, and latency; see the
[benchmark README](https://github.com/sankara-sabapathy/openreview/blob/main/benchmark/README.md)
for methodology and how to run it.

## Published runs: 2026-12-25

### Escalation: DeepSeek V4.1 Flash vs Muse Ember

Full report:
[DeepSeek V4.1 Flash baseline vs Muse Ember escalation](https://github.com/sankara-sabapathy/openreview/blob/main/benchmark/reports/2026-12-25-escalation-ab.md).

- **First pass:** `deepseek-v4.1-flash` (OpenCode Go), `main` + `correctness` subagent.
- **Escalation:** `muse-ember-1.1`, all triggers enabled with
  `min_confidence: 1.0` to force escalation coverage on finding-bearing cases
  (12/12 cases escalated on the 12-case suite used for that run).
- **Scoring:** `min_severity: suggestion`, line tolerance ±3.

| Metric | Baseline | + Muse Ember escalation |
|---|---:|---:|
| Seeded bugs found (TP) | 11 / 11 | 11 / 11 |
| Recall | 100.0% | 100.0% |
| Precision | 50.0% (11/22) | 45.8% (11/24) |
| F1 | 66.7% | 62.9% |
| Calls | 24 | 36 |
| Output tokens | 31.7k | 84.8k |
| Total wall time (12 cases) | 248.7s | 387.0s |

**Decision:** escalation stays opt-in/off by default; Muse Ember is not the
default escalation model.

### Verification: single-call verifier vs Bounded Evidence Investigator

Full report:
[single-call verifier vs Bounded Evidence Investigator](https://github.com/sankara-sabapathy/openreview/blob/main/benchmark/reports/2026-12-25-investigator-ab.md).

- **Model:** `deepseek-v4.1-flash`; `verify: always`; investigator forced with
  `triggers: [low-confidence]`, `min_confidence: 1.0` on the 15-case suite.
- **Scoring:** `min_severity: suggestion`, line tolerance ±3.

| Metric | Baseline verifier | + Investigator (forced) |
|---|---:|---:|
| Seeded bugs found (TP) | 13 / 13 | 13 / 13 |
| Recall / high-severity recall | 100% / 100% | 100% / 100% |
| Precision | 61.9% (13/21) | 48.1% (13/27) |
| F1 | 76.5% | 65.0% |
| Calls | 43 | 55 |
| Output tokens | 36.2k | 35.9k |
| Total wall time (15 cases) | 295.5s | 587.2s |
| p95 wall time | 31.6s | 150.3s |

**Decision:** keep the Investigator opt-in and off by default; keep the
single-call verifier as the default verification path. Narrow trigger/model
experiments remain future work.

## How to read these numbers

- This is a small fixed synthetic suite, not a guarantee of production
  precision/recall. A finding that is real but not seeded counts as a false
  positive in the score; inspect the report's false-positive list before
  drawing strong conclusions.
- Each run is stored as JSON and can be re-scored offline with `--replay` and
  compared with `--compare` without extra API calls.
- Published reports are tracked under
  [`benchmark/reports/`](https://github.com/sankara-sabapathy/openreview/tree/main/benchmark/reports).
