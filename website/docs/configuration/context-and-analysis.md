---
sidebar_label: Context & analysis
---
# Context and analysis

OpenReview gives agents more than the raw diff without letting context or
retrieval costs run away. All of these features are deterministic pre/post
steps; only the reviewer/verifier calls use provider tokens.

```mermaid
flowchart LR
  Diff["PR diff"] --> Triage{"Effort triage"}
  Triage -->|"docs / lockfiles only"| Frugal["frugal: main only"]
  Triage -->|"ordinary code / config"| Standard["standard: configured agents"]
  Triage -->|"sensitive paths or large diff"| Deep["deep: all agents + extended analyzers"]
  Frugal --> Context["Context builder + analyzer evidence"]
  Standard --> Context
  Deep --> Context
  Context --> Agents["Agent calls"]
  Agents --> Verify{"Verification eligible?"}
  Verify -->|"deep or always + targets"| Verifier["Bounded read-only verifier"]
  Verify -->|"off / no targets"| Done["Findings"]
  Verifier --> Done
```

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

## Related pages

- [Defaults reference](./defaults)
- [Budgets, fallback, escalation, and caching](./budgets-and-caching)
- [Reviews and verdicts](./reviews)
