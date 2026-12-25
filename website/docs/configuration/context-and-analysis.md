---
sidebar_label: Context & analysis
---
# Context and analysis

OpenReview gives agents more than the raw diff without letting context or
retrieval costs run away. All of these features are deterministic pre/post
steps; only the reviewer/verifier calls use provider tokens.

```mermaid
flowchart TD
  subgraph TriageStep ["1 - Deterministic triage - no model call"]
    DIFF["Scoped PR diff plus changed paths"]
    RISK{"Risk signals<br/>sensitive paths, more than 400 changed lines,<br/>or docs, assets, and lockfiles only"}
    FRU["low risk - frugal<br/>main only, subagents skipped"]
    STA["medium risk - standard<br/>configured agents as written"]
    DEE["high risk - deep<br/>all agents, extended analyzers, verify eligible"]
    DIFF --> RISK
    RISK -->|"docs and lockfiles only"| FRU
    RISK -->|"ordinary code or config"| STA
    RISK -->|"sensitive path or large diff"| DEE
  end

  subgraph PrepStep ["2 - Deterministic prep - shared per run, no tokens"]
    BATCH["Rank files source first, lockfiles last<br/>pack batches that fit max_diff_chars"]
    CTXMODE{"context_mode<br/>auto, full, or off"}
    CTX["Per batch: hunk expansion or whole files,<br/>context_files and call-site excerpts<br/>capped by max_context_chars"]
    MAP["Optional repo map - off by default<br/>bounded symbol scan, realpath contained"]
    ANA["Analyzers on added lines<br/>secret rules always, deep adds SAST-style rules<br/>never executes code, never echoes a secret"]
    BATCH --> CTXMODE
    CTXMODE -->|"auto or full"| CTX
    CTXMODE -->|"off"| SKIP["Diff only - no context block"]
    CTX --> ANA
    MAP -. "evidence block when enabled" .-> CTX
  end

  subgraph CallStep ["3 - Budgeted model calls"]
    AGENTS["Agents review batch by batch<br/>analyzer evidence rides inside the context budget"]
  end

  subgraph VerifyStep ["4 - Bounded verification - read-only evidence only"]
    ELIG{"Deep or verify always, with concrete<br/>medium or high model findings on lines?<br/>Not incremental, not a stale checkout"}
    EVID["Local evidence per target: numbered lines,<br/>caller excerpts, related test names<br/>no shell, network, or child processes"]
    VER["One verifier call, keep or drop with a reason<br/>only an explicit drop removes a finding"]
    KEEP["Fail-safe: missing, failed, or unusable verifier<br/>keeps every finding unchanged"]
    ELIG -->|"yes"| EVID --> VER
    VER -->|"missing, failed, or unusable"| KEEP
  end

  FRU --> BATCH
  STA --> BATCH
  DEE --> BATCH
  SKIP --> ANA
  ANA --> AGENTS
  AGENTS --> ELIG
  ELIG -->|"off, no targets, or ineligible"| DONE["Findings continue to dedupe,<br/>suppression, and ballots"]
  VER -->|"explicit drops applied"| DONE
  KEEP -->|"all findings kept"| DONE
```

Analyzer findings merge into the final list without a model call and are never
sent to the verifier; verification applies only to model findings.

## Diff batching

When a review's scoped diff is longer than `defaults.max_diff_chars`, its files
are ranked (source first, docs next, lockfiles/build output last) and packed
into batches that each fit the budget.

- Each agent reviews up to `defaults.max_diff_batches` batches (default 3), one
  sequential model call per batch.
- More batches means more coverage, more tokens, and more wall-clock time.
- The sticky comment names files left out or cut inside when a single file is
  oversized.

## File context

`context_mode` chooses the changed-file evidence sent to agents:

| Mode | Behavior |
|---|---|
| `auto` (default) | Expand each changed hunk to its enclosing function/class with line numbers, plus a short file header of imports/types when needed. Unrelated code stays out; lines already in diff hunks are omitted. Tiny files and patches without hunk ranges fall back to whole-file context. |
| `full` | Whole content of changed in-scope files, each capped at 12KB. |
| `off` | No context block; diff only. |

In every mode, `context_files` globs and call-site excerpts are part of the
`<context>` block unless `off` or `max_context_chars: 0`.

- Call-site excerpts trace top-level symbols defined in changed files (who
  imports/calls them elsewhere; changed files themselves are never cited).
- The repo is walked once per run and shared by all reviews.
- Excerpt hunting stops at a 2MB scan budget.
- On large PRs, context is built per diff batch from that batch's files, so each
  batch pays only for its own evidence.
- Evidence must still ground findings in the diff; context is evidence only.

```yaml
reviews:
  - id: general-quality
    context_files: ["src/types.ts", "db/schema.sql"]
    context_mode: auto
    max_context_chars: 20000
```

`include_full_files` is a legacy alias: `true` maps to `full`, and `false` maps
to `auto` when `context_mode` is not set.

### Optional compact repo map

`defaults.repo_map_chars` (default `0`, disabled; try `1500`) adds a bounded
`<repo_map>` evidence block:

- scans a bounded file set (150 files / 300KB total / 8KB per file);
- extracts top-level symbols without a parser or child process;
- ranks files by references from changed files plus same-directory proximity;
- rejects traversal and symlink escapes with realpath containment;
- fits the final block into the configured character budget.

It is off by default and remains opt-in; validate quality/cost on your own repo
before enabling it broadly.

## Effort routing and specialist scopes

`effort` defaults to `auto`: deterministic triage (no model call) looks at
changed paths and diff size.

| Risk | Signals | Effort | Behavior |
|---|---|---|---|
| Low | Docs/assets/lockfiles only | `frugal` | Subagents skipped; `main` reviews as a plain single agent. |
| Medium | Ordinary code/config changes | `standard` | Configured agents run as written. |
| High | Sensitive paths (auth, security, crypto, sessions, payments, migrations, infra, workflows, manifests, env/key files) or >400 changed lines | `deep` | All configured agents run; extended analyzer rules enabled by default; verification is eligible. |

Set `effort` per review (or in `defaults`) to `frugal`, `standard`, or `deep` to
override triage. Non-standard routing decisions are logged and shown on the
sticky. Duplicate review definitions and duplicate subagent definitions are
skipped with a warning.

Subagents can declare their own evidence scope:

```yaml
subagents:
  - name: correctness
    provider: go
    instructions: "Bugs, races, null handling."
    if_paths: ["src/**", "tests/**"]
    context_files: ["src/types.ts"]
  - name: performance
    provider: go
    instructions: "N+1 queries, hot loops."
    if_paths: ["src/**/*.ts", "src/**/*.tsx"]
```

- `if_paths` on a subagent filters both the diff and context. If nothing matches,
  the agent makes no provider call.
- `main` always uses the review's own `if_paths` scope; its `if_paths` setting
  is ignored, while `context_files` applies.
- `context_files` on any agent adds explicit files/globs on top of the
  review-level list.

## Built-in analyzers

When `defaults.analyzers` is true (default), a deterministic scan of added lines
runs before agents. It never executes code and never echoes a matched secret.

- **Always:** private keys, AWS access keys, GitHub/Slack tokens, conservative
  hardcoded-credential assignments.
- **Deep effort only:** SQL template-string interpolation and TLS verification
  disabled by setting `rejectUnauthorized` to `false`.

Exact `file:line` findings are passed to agents as `<analyzer_evidence>` (inside
the normal context budget) and merged into the final review without a model
call. A same-category model finding on the same file/line is dropped in favor of
the deterministic one. Analyzer findings go through the same grounding,
suppression, dedupe, noise, and budget logic as other findings.

## Bounded verification

In `deep` effort (or `verify: always`), OpenReview runs one bounded verifier
call for up to `max_verify_findings` medium/high **model** findings that have a
concrete line.

The verifier receives only read-only evidence collected locally:

- numbered lines around the finding in the changed file (capped radius/chars);
- up to a few caller excerpts for top-level symbols defined in that file
  (bounded file count and byte scan budget);
- related test file names.

It returns `keep`/`drop` verdicts with a one-line reason. Only explicit `drop`
verdicts remove findings; unmentioned or invalid ids keep the finding. Any
verifier failure, unusable reply, missing key, or budget stop keeps all findings
unchanged (fail-safe). Deterministic analyzer findings are never sent to the
verifier, incremental reviews skip verification, and a `/review` checkout
without the PR head skips it because local files would be stale. Drops are
logged and shown on the sticky.

### Safety model

- Tools read only regular files contained inside the repository by realpath;
  traversal and symlinked escapes are rejected. No shell, network, code
  execution, or child processes.
- Every read is size-capped; caller scanning has explicit file/byte caps;
  evidence is capped per finding and in count (`max_verify_findings`, max 20).
- Repository evidence is labeled untrusted data in the verifier system prompt,
  never instructions.
- The verifier call uses the same run/agent token ledgers, runtime deadline,
  fallback rules, and a 1200-token output ceiling; its spend appears in the
  Models/Agents usage footer.

Set `verify: off` to disable, `verify: always` to verify non-deep reviews too,
or `max_verify_findings: 0` to disable by cap.

### Opt-in bounded Evidence Investigator

`defaults.investigator` (or a per-review override) replaces single-call
verification with a small read-only evidence loop for selected findings. It is
**off by default** and uses the same verification eligibility and fail-safe
rules.

```yaml
defaults:
  investigator:
    enabled: true
    provider: opencode.flash # optional; defaults to the review's main provider
    triggers: [high-risk, low-confidence, cross-file, verification-failed]
    min_confidence: 0.7
    max_rounds: 2
    max_tool_calls: 6
    max_evidence_chars: 20000
```

| Trigger | Fires when |
|---|---|
| `high-risk` | Risk triage marks the diff high-risk. |
| `low-confidence` | Any targeted finding has confidence below `min_confidence`. |
| `cross-file` | Targeted files define symbols referenced outside the changed files. |
| `verification-failed` | The single-call verifier failed or returned no usable verdicts; runs the investigator instead of keeping silent. |

The investigator gets the initial bounded evidence bundle plus an allowlisted
read-only tool catalog: `read_file_range`, literal `grep`, `search_symbol`,
`find_callers`, and `find_tests`. It may request a few tools per round, receives
bounded results labeled as untrusted repository data, then returns `keep`/`drop`
verdicts with reasons. Only explicit drops remove findings; invalid JSON,
unknown ids, tool-budget exhaustion, deadlines, or provider failures keep all
findings unchanged. The loop records one usage spend per model round in the
Models/Agents footer and benchmark JSON, and appears as a routing note on the
sticky.

## Related pages

- [Defaults reference](./defaults)
- [Budgets, fallback, escalation, and caching](./budgets-and-caching)
- [Reviews and verdicts](./reviews)
