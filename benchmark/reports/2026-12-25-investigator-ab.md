# Benchmark report: single-call verifier vs Bounded Evidence Investigator (2026-12-25)

## Setup

- **Benchmark:** 15 fixed cases in `benchmark/cases/` (12 seeded-bug cases + 3 clean controls), scored at `min_severity: suggestion`, line tolerance ±3.
- **Model:** `deepseek-v4.1-flash` on OpenCode Go for all calls.
- **Baseline:** configured agents + single-call read-only verifier (`verify: always`, `max_verify_findings: 5`).
- **Investigator run:** same config + opt-in `investigator`:
  - triggers `[low-confidence]`, `min_confidence: 1.0` to force the path on finding-bearing cases;
  - `max_rounds: 2`, `max_tool_calls: 6`, `max_evidence_chars: 20000`;
  - default provider (same `deepseek-v4.1-flash`).
- **Pipeline:** one `general-quality` review (`main` + `correctness` subagent), analyzers enabled, `effort: auto`, `max_output_tokens: 64000`.
- **Runs:** one run each; main/subagent sampling also varies between runs, so read aggregate deltas with care.

## Results

| Metric | Baseline verifier | + Investigator (forced) | Delta |
|---|---:|---:|---:|
| Seeded bugs found (TP) | 13 / 13 | 13 / 13 | 0 |
| Recall | 100.0% | 100.0% | 0 pp |
| High-severity recall | 100.0% (9/9) | 100.0% (9/9) | 0 pp |
| Precision | 61.9% (13/21) | 48.1% (13/27) | **-13.8 pp** |
| F1 | 76.5% | 65.0% | **-11.5** |
| Calls | 43 | 55 | +12 |
| Uncached input tokens | 34.1k | 41.7k | +22% |
| Cache-read tokens | 3.8k | 9.7k | +5.9k |
| Output tokens | 36.2k | 35.9k | ~flat |
| Reasoning tokens | 21.8k | 20.8k | ~flat |
| Total wall time (15 cases) | 295.5s | 587.2s | **+99%** |
| Latency p50 / p95 | 20.4s / 31.6s | 23.1s / 150.3s | slower tail |

Coverage: investigator ran in **14/15 cases** (21 model rounds); 4 cases fell back to the single-call verifier after the investigator returned no final verdicts. One case had no verifier/investigator target.

## Interpretation

Forcing the investigator on every low-confidence finding **did not improve recall or high-severity recall**, and it **lowered precision** while roughly doubling wall time and tripling p95 latency. The tool loop also sometimes spent its round budget requesting evidence and fell back to the verifier, adding cost without changing findings.

This is a negative result for **broad forced escalation**. It does not rule out narrow triggers (`cross-file` only, high-risk only, or a stronger investigator model), but it does not justify enabling the investigator by default.

## Decision

- Keep the Bounded Evidence Investigator **opt-in and off by default**.
- Keep the existing single-call verifier as the default verification path.
- Do not enable forced low-confidence investigator triggers in the reference/dogfood config.
- Next experiments should target narrow triggers (cross-file/high-risk) and/or a stronger model, with the same A/B harness; publish either result.
