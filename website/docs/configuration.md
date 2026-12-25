# Configuration (`openreview.yml`)

Resolution order: `.github/openreview.yml` > `.github/openreview.yaml` > `openreview.yml`.

## Full annotated sample

```yaml
version: 1 # schema version (required). Additive-only in v1.x.
# requires_action: ">=0.3.0" # optional floor for the action release; the workflow uses: ref selects it.

defaults:
  # NOTE: event triggers live in the WORKFLOW (`on: pull_request: types:`),
  # not here — the action can only observe the event, never subscribe.
  command: "/review" # issue-comment trigger: must match EXACTLY (trimmed), and only an
                     # author_association in allowed-author-associations may send it
  lang: en
  ignore: ["**.lock", "dist/**"] # path globs skipped everywhere
  max_diff_chars: 80000          # diff truncation budget per agent
  max_diff_batches: 3            # batches of max_diff_chars per agent on big PRs; more = more coverage and tokens
  # Diff fetch: all PR files are paginated (up to 300 reviewed; the sticky
  # names any files skipped as binary/unrenderable or over the cap).
  max_runtime_s: 1200           # wall-clock budget for the whole run (default 1200)
  max_tokens_per_run: 1000000   # token budget for the whole run (0 disables; default 1M)
  max_tokens_per_agent: 250000  # token budget per agent across batches/attempts (0 disables; default 250k)
  max_output_tokens: 16000      # hard per-call output ceiling (default 16000)
  effort: auto                  # auto | frugal | standard | deep (default auto)
  analyzers: true               # built-in deterministic secret/pattern scan
  verify: auto                  # bounded read-only verification: auto (deep only) | always | off
  max_verify_findings: 5        # medium/high model findings checked per review (0 disables)
  # escalation:                 # opt-in model escalation router (cheap first pass -> stronger on triggers)
  #   to: go                    # stronger provider ref (plain or dotted, e.g. go.pro)
  #   triggers: [high-risk, low-confidence, verification-failed] # add analyzer-findings if desired
  #   min_confidence: 0.7       # low-confidence threshold for model findings
  max_concurrency: 4            # agents in flight per review (default 4)
  max_parallel_reviews: 2       # independent reviews in flight concurrently (1-8, default 2)
  latency_target_s: 300         # soft latency target (default 300s); warn + sticky note when exceeded
  max_cost_usd: 0               # USD run budget (0 disables); requires provider pricing
  max_context_chars: 20000       # context budget per review (0 = diff only)
  context_mode: auto             # auto (default): enclosing-function/hunk excerpts | full: whole changed files | off: no context block
  # include_full_files: false    # legacy alias: true => full, false => auto (when context_mode is not set)

providers:
  go: # any name; referenced by agents below
    protocol: openai-chat # openai-chat | anthropic-messages
    model: glm-5.3-flash
    base_url: https://opencode.ai/zen/go/v1
    key_from: secrets.OPENCODE_API_KEY # any $NAME
    # auth: { header: api-key, scheme: "" } # Azure style; default is Bearer
    # headers: { X-Extra: v }              # merged per request
    # endpoint_path: /chat/completions     # default per protocol
    # json_mode: false                     # drop response_format for strict APIs
    # extra_body: { temperature: 0.1 }     # merged into request JSON
    # retries: 2                           # retry budget for empty/5xx/429/network (0-5)
    # timeout_s: 420                       # per-attempt TOTAL cap, seconds (idle 90s + trickle 60s/1KB guards)
    # fallback_models: [kimi-k2.7-code]    # tried in order when this model fails (see Model fallback)
    # models:                              # named per-model overrides sharing this transport + credential
    #   flash: { model: deepseek-v4-flash }# agents address them as `go.flash`;
    #   strict:                            # entries merge over the base — only set keys win
    #     model: kimi-k2.7-code
    #     extra_body: { temperature: 1 }   # kimi rejects any other temperature

reviews:
  - id: general-quality
    if_paths: ["**"] # which files this review SEES (the diff is scoped to these, too)
    main_mode: synthesize # default: main runs after the subagents and merges their findings; `parallel` = main is one more reviewer
    # effort: auto # per-review override: auto | frugal | standard | deep
    # escalation: { to: go, triggers: [high-risk, low-confidence] } # per-review override (replaces defaults object)
    # incremental: false # default: on synchronize, review head-vs-last-reviewed-SHA and
    # carry prior findings for fix validation (see multi-review); /review always runs full
    # suggest_fixes: false # default true: agents attach full replacement lines, rendered
    # as appliable ```suggestion blocks inline and a Suggested fixes section on the sticky
    main: # synthesizer; name defaults to "<id>:main"
      provider: go # or go.flash for a models entry; unknown `go.typo` fails the run naming both
      instructions: "Synthesize sub-agent findings. Strict on bugs, lenient on style."
    subagents:
      - name: correctness
        provider: go
        instructions: "Bugs, race conditions, missing tests."
        # if_paths: ["src/**", "tests/**"] # specialist scope: skip + scope evidence by path
        # context_files: ["src/types.ts"]   # extra explicit context for this agent
    verdict:
      mode: comment # comment | approve | request_changes
      min_severity: medium # suggestion | medium | high
      post_inline: true
      deduplicate: true # merge near-duplicate findings (same file+line, ~same comment) into one row attributed to every reporting agent; model fields are validated (confidence clamped to 0-1, numeric strings coerced) and findings on files outside if_paths are dropped with a log line
      # consensus_escalation: true # escalate 2+-agent-confirmed findings one severity (opt-in; default false)

## Diff batching

When a review's scoped diff is longer than `defaults.max_diff_chars`, its files
are ranked (source first, docs next, lockfiles/build output last) and packed
into batches that each fit the budget. Each agent reviews up to
`defaults.max_diff_batches` batches (default 3), one sequential model call per
batch. More batches means more coverage, at the cost of more tokens and
wall-clock time; the sticky comment names any files still left out or cut
inside when a single file is oversized.

## File context (beyond the diff)

`context_mode` chooses the changed-file evidence sent to agents:

- `auto` (default): each changed hunk is expanded to its enclosing function or
  class (with line numbers), plus a short file header of imports/types when the
  first hunk sits well below it. Unrelated functions and the rest of the file stay
  out, and lines already present in diff hunks are omitted, which cuts the
  duplicate payload the diff already carries. Tiny files and patches without
  hunk ranges fall back to the whole file, so auto never sends more than full
  mode would.
- `full`: the whole content of changed in-scope files (each capped at 12KB),
  matching the pre-0.19 behavior.
- `off`: no context block at all (diff-only).

In every mode, explicit `context_files` globs and call-site excerpts are still
part of the `<context>` block (unless `off` or `max_context_chars: 0`). Call-site
excerpts trace top-level symbols defined in changed files (who imports/calls them
elsewhere — changed files themselves are never cited as callers), and the whole
block is bounded by `max_context_chars` (default 20KB). Evidence must still ground
in the diff; context is evidence only. The repo is walked once per run and shared
by all reviews; excerpt hunting stops at a 2MB scan budget. On large PRs, context
is built per diff batch from that batch's files, so each batch pays only for its
own evidence.

`include_full_files` is kept as a legacy alias: `true` maps to `full`, `false`
maps to `auto` when `context_mode` is not set.

```yaml
reviews:
  - id: general-quality
    context_files: ["src/types.ts", "db/schema.sql"] # always include these
    context_mode: auto         # auto | full | off (default auto)
    max_context_chars: 20000   # per-review budget override
```

### Optional compact repo map

`defaults.repo_map_chars` (default `0`, off; try `1500`) adds a bounded
`<repo_map>` evidence block: top-level symbols per file, ranked by symbol
references from the changed files plus same-directory proximity. The scan is
capped (150 files / 300KB / 8KB per file), realpath-contained, and has no
parser or process dependency. It is experimental until benchmarked; the
graphify/codegraph spike (#25/#132) can replace or improve it behind the same
evidence seam.

## Effort routing and specialist scopes

`effort` defaults to `auto`: a deterministic triage (no model call) looks at the
changed paths and diff size:

- **low risk** — only docs/assets/lockfiles changed → `frugal`: subagents are
  skipped and `main` reviews as a plain single agent.
- **medium risk** — ordinary code/config changes → `standard`: the review's
  configured agents run as written.
- **high risk** — sensitive paths (auth, security, crypto, sessions, payments,
  migrations, infra, workflows, manifests/env/key files) or >400 changed lines
  → `deep`: all configured agents run and the extended analyzer rules are on.

Set `effort` per review (or in `defaults`) to `frugal`, `standard`, or `deep` to
override triage. Non-standard routing decisions are logged and shown on the
sticky; duplicate review definitions and duplicate subagent definitions are
skipped with a warning.

Subagents can declare their own evidence scope:

```yaml
subagents:
  - name: correctness
    provider: go
    instructions: "Bugs, races, null handling."
    if_paths: ["src/**", "tests/**"]       # only matching changed files; no matches = no call
    context_files: ["src/types.ts"]        # adds to review context_files for this agent
  - name: performance
    provider: go
    instructions: "N+1 queries, hot loops."
    if_paths: ["src/**/*.ts", "src/**/*.tsx"]
```

`if_paths` on a subagent filters both the diff and the context built for that
agent; if nothing matches, the agent makes no provider call. `main` always gets
the review's own `if_paths` scope (its `if_paths` is not used; `context_files`
does apply to it). `context_files` on any agent adds explicit files/globs on top
of the review-level list.

## Built-in analyzers

When `defaults.analyzers` is true (default), a deterministic scan of added lines
runs before agents. It never executes code and never echoes a matched secret:

- always: private keys, AWS access keys, GitHub/Slack tokens, conservative
  hardcoded-credential assignments;
- deep effort only: SQL template-string interpolation and
  `rejectUnauthorized: false`.

Exact `file:line` findings are passed to agents as `<analyzer_evidence>` (inside
the normal context budget) and merged into the final review without a model
call; the same-category model finding on the same file/line is dropped in favor
of the deterministic one. Analyzer findings go through the same grounding,
suppression, dedupe, noise, and budget logic as any other finding.

## Bounded verification tools and safety

In `deep` effort (or `verify: always`), OpenReview runs one bounded verifier
call for up to `max_verify_findings` medium/high **model** findings that have a
concrete line. The verifier receives only read-only evidence collected locally:

- the changed file's numbered lines around the finding (radius capped, chars
  capped);
- up to a few caller excerpts for top-level symbols defined in that file
  (bounded file count and byte scan budget);
- related test file names.

It returns `keep`/`drop` verdicts with a one-line reason; only explicit `drop`
verdicts remove findings, and unmentioned/invalid ids keep the finding. Any
verifier failure, unusable reply, missing key, or budget stop keeps all
findings unchanged (fail-safe). Deterministic analyzer findings are never sent
to the verifier, incremental reviews skip verification, and a `/review`
checkout without the PR head skips it because local files would be stale.
Drops are logged and shown on the sticky.

Safety model:

- Tools only read regular files contained inside the repository by realpath
  (traversal and symlinked escapes are rejected); no shell, no network, no code
  execution, no child processes.
- Every read is size-capped and caller scanning has explicit file/byte caps;
  evidence is capped per finding and in count (`max_verify_findings`, max 20).
- Repository evidence is labeled untrusted data in the verifier system prompt,
  never instructions.
- The verifier call uses the same run/agent token ledgers, runtime deadline,
  fallback rules, and a 1200-token output ceiling; its spend appears in the
  Models/Agents usage footer.

Set `verify: off` to disable, `verify: always` to verify non-deep reviews too,
or `max_verify_findings: 0` to disable by cap.

## Feedback rollup and repo memory

After publishing, OpenReview collects reactions on its own issue comments and
inline review comments (GitHub's embedded reaction counts) plus human reply
counts. It logs a rollup, sets a `feedback` action output (compact JSON:
reactions, positive/negative, byReaction, acceptanceRate, replies, inline count,
suggested suppressions) and appends a human-readable table to the Actions
**step summary**. Inline comments with net negative reactions produce advisory
suppression regex suggestions in that summary; nothing is applied automatically.

To aggregate feedback across runs, save each run's `feedback` output as JSON
(usually uploaded as a workflow artifact) and run the rollup CLI over the files
or a directory of them:

```yaml
# In the review workflow step that uses OpenReview:
#   id: review
#   uses: sankara-sabapathy/openreview@v1
# ...
- name: Save feedback signal
  if: always()
  run: echo '${{ steps.review.outputs.feedback }}' > feedback.json
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: openreview-feedback-${{ github.run_id }}
    path: feedback.json
```

```sh
npm run build
npm run feedback:rollup -- path/to/feedback-dir          # Markdown report
npm run feedback:rollup -- --json --out rollup.json dir/ # JSON artifact
```

The rollup reports total reactions, acceptance rate, replies, inline signals,
per-reaction counts, and repeatedly suggested suppression patterns (advisory).
Unreadable/invalid JSON files are skipped with a count; no files or no valid
records exits non-zero.

Optional reviewed memory lives in `defaults.memory_file` (default
`.github/openreview-memory.yml`, `""` disables):

```yaml
# .github/openreview-memory.yml — reviewed, not auto-written by the bot
suppress:
  - "^desktop/src/foo\\.ts .*known intentional fallback"
```

Only the `suppress` list is read (validated regexes merged after review/defaults
suppression); invalid patterns are ignored with a warning. No free-text memory
is injected into prompts, so a PR cannot add instructions through this file.

## Cost tracking and USD budgets

Pricing is optional and configured per provider/model as USD per 1M tokens
(`input`, `output`, optional `cache_read` / `cache_write`; cache rates default
to the input rate):

```yaml
providers:
  claude:
    model: claude-sonnet-5
    key_from: secrets.ANTHROPIC_API_KEY
    pricing: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 }
defaults:
  max_cost_usd: 5   # 0 disables; requires pricing to enforce
```

- When pricing is present, the sticky Models/Agents footer and benchmark report
  add estimated USD cost; unpriced calls stay unknown/partial, never $0.
- `defaults.max_cost_usd` uses the same reserve-before-call ledger as tokens:
  a call that cannot fit estimated input + one output token cost is skipped as
  `budget-exhausted`; output tokens are clamped to the remaining USD budget.
  Requests that fail without reported usage are charged at the conservative
  token estimate so budgets cannot be bypassed.
- Provider `pricing` can be overridden per `models.*` entry and per
  `fallback_models` step (fallback steps inherit the pricing of the model they
  replace unless they set their own).
- Optional model escalation routing is not enabled by default in this slice;
  pricing/budgets work with the configured agent models.

## Prompt caching

Every call is laid out for provider prefix caching: one shared system contract
first, then the diff block, then the optional context block, and finally the
role-specific instructions, schema, findings, and reminders. Sibling agents on
the same model/batch share the system/diff/context prefix byte-for-byte while
their instructions differ only in the tail.

- **Only reused blocks are explicitly cached.** The diff is marked cacheable
  when another same-model call consumes it (siblings, parallel main, or the
  synthesizer); context is marked only when at least two same-model calls on
  that batch use it. A lone frugal call sends no `cache_control` markers and
  does not pay a cache-write premium. OpenAI caching is provider-managed; the
  same stable layout enables automatic prefix hits without extra markers.
- **Warm once, then fan out.** For a same-model group sharing a prefix, one
  call runs first to write the provider cache and its siblings start after it
  finishes, so they read the prefix instead of all missing together. Ungrouped
  agents are not delayed behind another group's warm-up. In synthesize mode
  `main` already runs after the subagents, so it reads the warmed diff prefix.
- **Cross-review sharing.** When reviews run concurrently (`max_parallel_reviews`
  covers them), cache flags are planned across all reviews: identical
  scope/context views reuse the cached context build and analyzer results, and
  same-model/same-view agents in different reviews share one cache group and
  one warm-up gate. The view key includes files, context files, context mode,
  budget, analyzer level, and incremental phase, so scoped reviews never share
  out-of-scope bytes. If the review count exceeds the parallel limit, planning
  falls back to per-review groups to avoid a cross-review barrier.
- **Gateways that reject markers still work.** If an Anthropic-protocol gateway
  returns 400/422 mentioning `cache_control`, OpenReview warns and retries that
  call once without markers (the rejected request was not processed). A gateway
  that silently strips them reports no cache tokens instead of breaking.
- **Visibility:** cache reads/writes appear in usage parsing, the benchmark
  usage table, and the sticky Models footer when the provider reports them.

## Runtime and token budgets

A run's worst case is `reviews x agents x (1 + retries) x timeout_s`, which with
the shipped defaults is tens of minutes. These knobs bound it:

- `defaults.max_runtime_s` (30-14400, default 1200): once the budget is spent no
  further agent call is started, each per-attempt timeout is clamped to what is
  left, and the remaining agents report `budget-exhausted` — which never casts a
  verdict.
- `defaults.max_concurrency` (1-32, default 4): caps agents in flight per review,
  so a large fan-out is shaped instead of burst.
- `defaults.max_parallel_reviews` (1-8, default 2): independent reviews run
  concurrently up to this limit; results, findings, verdicts, and footer rows
  keep the configured review order. Shared token ledgers reserve before calls,
  so parallel reviews cannot overspend.
- `defaults.latency_target_s` (30-14400, default 300): soft wall-clock target.
  Exceeding it logs a warning and adds a sticky note; the hard stop remains
  `max_runtime_s`.
- **Stage timings**: logs now include per-review triage/analyzer, context,
  agents+synth, verification, and total seconds, plus diff-fetch, review-phase,
  inline-publish, sticky-publish, and total run timings. The sticky footer adds
  a compact `Latency:` line with elapsed time, target, diff fetch, review phase,
  and slowest review.
- `defaults.max_tokens_per_run` (default `1000000`, `0` disables): shared token
  ledger for the whole run, across reviews, batches, retries, and fallback legs.
- `defaults.max_tokens_per_agent` (default `250000`, `0` disables): per-agent
  ledger across batches, retries, and fallback legs.
- `defaults.max_output_tokens` (min 64, default `16000`): hard output ceiling per
  provider call. Role defaults stay 2000 tokens for reviewers and 4000 for a
  synthesizer; `extra_body.max_tokens` can request a different value but is
  clamped to this ceiling.

Before each attempt, OpenReview estimates the call's input tokens conservatively
(~3 chars/token), reserves them against both token ledgers so concurrent calls
cannot spend the same remaining budget, and clamps the call's output ceiling to
what remains. After the attempt it releases the reservation and charges the
provider's reported usage (or the conservative estimate when a gateway omits
usage). A call that cannot fit even its estimated input + 1 output token is not
made: the agent reports `budget-exhausted` (no ballot, visible in the sticky and
logs) and the run continues unless nothing was reviewed. The sticky shows
`Token budget: spent/limit run · per-agent max · output max` next to the usage
footer, and names any agents stopped by the budget.

An empty-but-successful response is retried once, not `retries` times: a model
that keeps answering in a field we don't read will do so on attempt 3 too, and
each attempt costs real wall-clock. Raise `retries` for genuinely transient
failures (5xx, 429, transport).

## Model fallback

Free and preview models are retired without notice. `fallback_models` lists up
to 5 models to try, in order, on the same `base_url` and key:

```yaml
providers:
  go:
    protocol: openai-chat
    model: glm-5.3-flash
    base_url: https://opencode.ai/zen/go/v1
    key_from: secrets.OPENCODE_API_KEY
    extra_body: { reasoning_effort: "low" }
    fallback_models:
      - kimi-k3                                        # bare id: inherits everything else
      - { model: deepseek-v4.1-flash, json_mode: true, extra_body: { max_tokens: 8000 } }
```

- **When it moves on:** at once on a model-level error (model unavailable, not
  found or unsupported, HTTP 402, quota or usage limit), or after the model's
  `retries` are spent on a transient error (5xx, 429, timeout, network).
- **When it does not:** auth errors (401/403) fail as before, because the key is
  shared. A reply that came back but could not be parsed is not a failure and
  does not fall back.
- **Steps** override only `retries`, `timeout_s`, `json_mode` and `extra_body`;
  a step's `extra_body` replaces the base's instead of merging into it.
- **Budget:** `defaults.max_runtime_s` covers the whole chain; no model starts
  once it is spent. The last model in the chain keeps its full retries.
- **Visibility:** findings name the model that answered, the agents table shows
  `first → next (why first failed)`, and the Models footer lists every model
  that spent tokens.
- A `models.<name>` entry inherits the base chain; set `fallback_models: []` on
  it to turn the chain off for that entry.

On a 429 or 503 that sends `Retry-After`, the retry waits that long (capped at
60s, and never past the run budget) instead of the fixed 2s steps.

## Model escalation router

Opt in when the configured agents are the cheap first pass and some reviews
deserve a stronger model. After the first pass, deterministic triggers decide
whether to run one additional main reviewer/synthesizer call on a stronger
provider:

```yaml
defaults:
  escalation:
    to: opencode.pro          # any provider ref; dotted models overrides work
    triggers: [high-risk, low-confidence, verification-failed]
    min_confidence: 0.7
```

Per-review `escalation` replaces the defaults object.

| Trigger | Fires when |
|---|---|
| `high-risk` | risk triage marks the diff high-risk (sensitive paths, large diff) |
| `low-confidence` | any model finding has confidence below `min_confidence` |
| `analyzer-findings` | the deterministic analyzers found something in this review |
| `verification-failed` | the first verifier call failed or returned no usable verdict; retries **only** the bounded verifier with the stronger provider (not a second main pass) |

How it runs:

- On `high-risk`, `low-confidence`, or `analyzer-findings`, the main
  reviewer/synthesizer gets one escalation pass. If the first pass already has
  model findings, the escalated provider reviews them as a synthesizer
  (keeps/merges/drops, may add missed issues). With no findings it runs as a
  plain reviewer. Its findings are re-ground-checked against the review scope
  and re-passed through suppression.
- On `verification-failed`, the same bounded verifier evidence is retried with
  the escalation provider instead of skipping verification.
- **Budget-aware:** escalation uses the same `max_runtime_s`, token ledgers, and
  `max_cost_usd` as every other call. The main agent's escalation pass shares
  `max_tokens_per_agent` with its first pass, and a verifier retry shares it
  with the first verifier attempt, so an exhausted per-agent budget skips
  escalation rather than doubling the allowance. If it is skipped or fails, the
  first-pass findings are kept (never erased) and the sticky notes the outcome.
- **Measured:** the benchmark runner honors the same config, recording
  escalation calls separately for tokens/cost/latency, so standard vs escalated
  paths can be compared with `--compare`.

## Noise controls (profiles)

`profile` presets how much the bot says; explicit `min_confidence` /
`max_findings` override the preset. Set per review or under `defaults`.

```yaml
reviews:
  - id: general-quality
    profile: balanced # quiet | balanced | assertive
    min_confidence: 0.6 # explicit knobs override the profile preset
    max_findings: 10
    # suppress: ["backdate the config"] # decided items: case-insensitive regexes
    # matched against "<file> <comment>", dropped before verdict math (never vote).
    # Per-review wins over defaults.suppress. Invalid regex fails load naming the entry.
```

| Profile | `min_confidence` | `max_findings` | Effect |
|---|---|---|---|
| `quiet` | 0.85 | 3 | high-confidence top-3 only |
| `balanced` (default) | 0 | 50 | historical behavior (no effective filtering) |
| `assertive` | 0 | 100 | everything the model returns |

Severity stays owned by `verdict.min_severity`; profiles only add confidence +
cap. Filtering applies before verdict/ballots, and dropped counts are logged —
one pipeline, no divergence between what's posted and what's decided.

global_verdict: # merges per-review verdicts
  strategy: any_blocking # any_blocking | max_severity | majority
  sticky_comment: true
  # sticky_comment_mode: update # update (default): sticky always shows the latest run | append: every run adds a headed section, history kept in one comment (rotates past ~60KB)
  fail_check_on_request_changes: false # fail CI when verdict is request_changes?
  fail_check_on_no_review: true        # fail CI when no model returned a usable review
```

Top-level keys: `version`, `extends` (optional template inheritance — see
[Templates](./templates)), `requires_action` (optional release floor, e.g.
`">=0.3.0"` — the workflow `uses:` ref selects the release, the yaml only guards
it), `defaults`, `providers{}`, `reviews[]`, `global_verdict`.

Do NOT pin the action release in the yaml — it is read after the release is
downloaded and can only validate, not select.

Validate locally after `npm run build`: `node dist-src/validate.js .github/openreview.yml`.

See root `openreview.example.yml` and `schema/openreview.schema.json` as source of truth.
