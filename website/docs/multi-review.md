# Multi-review + subagents + verdict

Define parallel `reviews[]`, each with `if_paths`, `main`, `subagents[]`, `verdict{mode,min_severity}`.

```mermaid
flowchart TD
  subgraph ScopeStep ["Scope the review"]
    DIFF["Full PR diff, parsed once"]
    PATHS{"Files match this review<br/>if_paths?"}
    NOTE["Scope note: withheld file count<br/>is named in the prompt"]
    DIFF --> PATHS
    PATHS -->|"yes - scoped diff only"| NOTE
    PATHS -->|"no files in scope"| NOSCOPE["Review does not run<br/>and casts no ballot"]
  end

  subgraph AgentStep ["Agents run in parallel - budgeted per agent"]
    FRUGAL{"Frugal effort or<br/>no subagents?"}
    SUBS["Subagents: correctness, performance, ...<br/>each on its own if_paths subset"]
    MAINP["main as a plain reviewer<br/>parallel mode, frugal, or no subagent findings"]
    WARM["Same-model siblings share one<br/>cache warm-up call, then fan out"]
    FRUGAL -->|"no"| SUBS
    FRUGAL -->|"yes"| MAINP
    SUBS --> WARM
  end

  subgraph SynthStep ["Synthesize - main_mode synthesize, the default"]
    DEDUPE["Collapse duplicate subagent findings<br/>before main sees them"]
    MAIN["main synthesizer<br/>keep, merge, dismiss with reason, or add misses<br/>writes the PR summary and per-file walkthrough"]
    FALL["Synthesizer failed, unusable, or out of budget<br/>plain union of subagent findings, kept as reported"]
    DEDUPE --> MAIN
    MAIN -. "no usable synthesis" .-> FALL
  end

  subgraph VoteStep ["Ballots and verdicts"]
    BALLOT["One ballot per agent that ran<br/>strategy any, all, or majority<br/>merged findings vote under every contributor"]
    CONS["Optional consensus escalation<br/>findings confirmed by 2+ agents rise one severity"]
    GLOBAL{"global_verdict strategy<br/>any_blocking or majority"}
    BALLOT --> CONS --> GLOBAL
  end

  OUT["Sticky summary and walkthrough<br/>inline findings, suggested fixes, check"]

  NOTE --> FRUGAL
  WARM --> DEDUPE
  MAINP --> BALLOT
  MAIN -->|"final finding list"| BALLOT
  FALL --> BALLOT
  GLOBAL --> OUT
```

Skipped or failed agents cast no ballot, and an agent that reviewed and found
nothing votes `approve` — which is why the same three findings can approve
under `all` or `majority` yet request changes under `any`.

```yaml
reviews:
  - id: security-strict # runs only on sensitive paths…
    if_paths: ["auth/**", "payments/**"]
    main:
      provider: codex
      instructions: "Staff security reviewer. OWASP, authz, injection. High-confidence only."
    verdict: { mode: request_changes, min_severity: high } # …and can block
  - id: general-quality # …while everything gets the general pass
    if_paths: ["**"]
    main:
      provider: go
      instructions: "Synthesize sub-agent findings."
    subagents:
      - { name: correctness, provider: go, instructions: "Bugs, races, missing tests." }
      - { name: perf, provider: go, instructions: "N+1 queries, hot loops." }
    verdict: { mode: comment, min_severity: medium }
global_verdict:
  strategy: any_blocking # one request_changes verdict decides the run
```

- **`main` synthesizes** (`main_mode: synthesize`, the default). Subagents
  review first; duplicate subagent findings are collapsed before they reach
  `main`, which then gets the batch diff plus the remaining findings (each with
  an id) and returns the final list: false positives dismissed with a reason,
  issues the others missed added. It also writes a **PR summary** and a
  per-file **walkthrough**, both shown on the sticky under the verdict, with a
  collapsed list of what it dismissed and why. The synthesizer skips cross-file
  context (the diff and findings are its evidence), keeping that second full
  pass slimmer. It is fail-safe: a subagent finding the synthesizer never
  mentions is kept as reported, and if the synthesizer fails (error, unusable
  reply, run budget spent) the review falls back to the plain union of subagent
  findings and is floored like any partial review. If subagents found nothing
  (or there are none), `main` runs as a plain reviewer with no synthesizer prose
  or summary; the lead still gets an independent look. The cost is latency:
  `main` waits for the slowest subagent, and same-model siblings share a
  prompt-cache warm-up call (one runs first so the others read its cached
  prefix). Set `main_mode: parallel` to run `main` alongside the subagents as
  one more reviewer (the behavior before 0.13), with no summary or
  walkthrough.
- Each agent in a review casts one **ballot**: its own verdict over its own findings (`mode` + `min_severity`). `strategy` combines them:
  `any` = most severe ballot wins (identical to the old pooled behavior), `all` = unanimous to escalate, `majority` =
  median ballot (even-count ties break toward more severe). A finding the synthesizer merged from
  several agents counts in each contributing agent's ballot; one it added itself
  counts under `main`; a dismissed one counts nowhere. Every agent that reviewed votes, including one that found nothing (an `approve` ballot), so with three agents and one high finding `all` and `majority` approve while `any` requests changes. Skipped or failed agents cast no ballot. Opt-in `verdict.consensus_escalation` escalates a finding confirmed by 2+ agents one severity before the ballots are counted.
- **`if_paths` scopes the diff, not just the trigger.** A review only receives
  patches for files matching its own `if_paths`, and its prompt ends with a note
  saying how many of the in-scope files were withheld:

  ```
  # OpenReview scope note: 2 of 9 in-scope changed file(s) are included,
  # matched against if_paths. 7 omitted. Judge only the files above.
  ```

  So in the example above the `security-strict` review never sees (and never
  spends tokens on) `website/` changes, and cannot file a finding about them.
  Cross-file context (`context_files`, call-site excerpts) is still built from the
  whole repo — that is what makes a finding on `auth/**` able to cite a caller in
  `lib/`.
- `global_verdict.strategy: any_blocking|majority` merges per-review verdicts.
- **Incremental re-review** (per-review `incremental: true`, off by default).
  On `synchronize`, the review diffs head-vs-last-reviewed-SHA (compare API,
  full-diff fallback) instead of base..head, and carries the previous round's
  open findings so agents validate each as `fixed`/`open` and report only
  genuinely new issues. Fixed findings neither show nor vote; unmatched priors
  stay open (fail-safe) and re-enter next run's state, flooring a clean
  approve to `comment`. A `/review` comment always runs a full review. Only
  works when the sticky holds the previous run's state (written automatically
  since 0.14.0); truncated state or an unresolvable base falls back to full.
- Output: sticky comment (marker `openreview:sticky`), inline `pulls.createReview` (max 20, pre-validated against the diff — bogus paths/lines are dropped and counted on the sticky instead of 422ing the batch; file-level notes ride in the review body), `verdict` output. `verdict.post_inline: false` opts a review out of inline comments. `global_verdict.sticky_comment_mode: append` keeps a per-run history in the sticky (head SHA + verdict + run link per section, rotates past ~60KB) instead of replacing it.
- One-click fixes (per-review `suggest_fixes`, default true). Agents attach full replacement lines as `suggestion`; line-mappable findings render as appliable ```suggestion blocks inline, line-less ones as fenced code in the review body, and the sticky gains a collapsed Suggested fixes section. No auto-commit - a human applies.
- Every run appends usage footers to the sticky (`Models: <model> <in>/<out> <tok/s> …`, summed per model, plus an `Agents:` line with each agent's own spend and attempt count). Token counts accumulate across all attempts — a retried attempt still billed — and model throughput divides by wall-clock elapsed, not summed durations. Providers that omit `usage` render as `?/?` (unknown, never zero); a model total covering only some agents carries a `+` partial marker.
