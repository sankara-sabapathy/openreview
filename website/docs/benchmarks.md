---
sidebar_label: Benchmarks & results
---
# Benchmarks and published results

OpenReview ships a fixed 12-case benchmark in
[`benchmark/cases/`](https://github.com/sankara-sabapathy/openreview/tree/main/benchmark/cases)
(10 seeded-bug cases plus 2 clean false-positive controls). The runner scores
precision, recall, F1, token usage, cache behavior, and latency; see the
[benchmark README](https://github.com/sankara-sabapathy/openreview/blob/main/benchmark/README.md)
for methodology and how to run it.

## Published run: 2026-12-25

Full report:
[DeepSeek V4.1 Flash baseline vs Muse Ember escalation](https://github.com/sankara-sabapathy/openreview/blob/main/benchmark/reports/2026-12-25-escalation-ab.md).

- **First pass:** `deepseek-v4.1-flash` (OpenCode Go), `main` + `correctness` subagent.
- **Escalation:** `muse-ember-1.1`, all triggers enabled with
  `min_confidence: 1.0` to force escalation coverage on finding-bearing cases
  (12/12 cases escalated).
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
default escalation model. Re-test targeted trigger mixes or other models before
recommending broad escalation.

## How to read these numbers

- This is a small fixed synthetic suite, not a guarantee of production
  precision/recall. A finding that is real but not seeded counts as a false
  positive in the score; inspect the report's false-positive list before
  drawing strong conclusions.
- Each run is stored as JSON and can be re-scored offline with `--replay` and
  compared with `--compare` without extra API calls.
- Published reports are tracked under
  [`benchmark/reports/`](https://github.com/sankara-sabapathy/openreview/tree/main/benchmark/reports).
