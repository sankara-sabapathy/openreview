---
sidebar_label: Reviews & verdicts
---
# Reviews, agents, and verdicts

A review is an independent pass over the PR files matching its `if_paths` scope.
Each review has a `main` agent (the synthesizer by default), optional
`subagents`, and its own verdict rules.

```yaml
reviews:
  - id: general-quality
    if_paths: ["**"]
    main_mode: synthesize
    strategy: any
    main:
      provider: go
      instructions: "Synthesize findings. Strict on bugs, lenient on style."
    subagents:
      - name: correctness
        provider: go
        instructions: "Bugs, races, missing tests."
    verdict:
      mode: comment
      min_severity: medium
      post_inline: true
      deduplicate: true
```

## Review fields

| Field | Default | Description |
|---|---|---|
| `id` | required | Stable review identifier shown in comments and state. |
| `if_paths` | `["**"]` | Files this review sees; the diff and context are scoped to matches. |
| `providers` | unset | Informational list of provider refs used by this review. |
| `strategy` | `"any"` | How agent ballots combine: `any`, `all`, or `majority`. |
| `main_mode` | `"synthesize"` | `synthesize`: main runs after subagents and merges their findings; `parallel`: main is another independent reviewer. |
| `main` | required | Lead reviewer / synthesizer agent definition. |
| `subagents` | `[]` | Additional specialist agents. |
| `verdict` | see below | Posting and verdict rules for this review. |
| `context_files` | `[]` | Extra repository files/globs included in the context block. |
| `context_mode` | inherits `defaults` | `auto`, `full`, or `off`. |
| `include_full_files` | inherits `defaults` | Legacy alias for `context_mode`. |
| `max_context_chars` | inherits `defaults` | Per-review context budget. |
| `effort` | inherits `defaults` | `auto`, `frugal`, `standard`, or `deep`. |
| `escalation` | inherits `defaults` | Per-review model escalation override. Replaces the defaults object; it does not field-merge. |
| `profile` | inherits `defaults` | Noise preset: `quiet`, `balanced`, or `assertive`. |
| `min_confidence` | profile preset | Confidence floor override. |
| `max_findings` | profile preset | Finding cap override. |
| `suppress` | inherits `defaults` | Decided-item regexes (win over `defaults.suppress`). |
| `incremental` | `false` | On `synchronize`, review head-vs-last-reviewed-SHA and validate carried findings. |
| `suggest_fixes` | `true` | Ask agents for full replacement lines rendered as GitHub suggestion blocks. |

## Agent fields

`main` and each `subagents[]` entry share the same shape:

| Field | Description |
|---|---|
| `provider` | Provider ref, either a top-level name (`go`) or a dotted `models.*` entry (`go.flash`). |
| `instructions` | Role/task prompt for the agent. |
| `name` | Display name. Main defaults to `<review-id>:main`; subagents default to `<review-id>:subN`. |
| `if_paths` | Specialist evidence scope for subagents. Only matching changed files are sent; zero matches skips the call. Main always uses the review scope. |
| `context_files` | Extra context files/globs for this agent, added to the review-level list. |

Duplicate subagent definitions are skipped with a warning. Unknown dotted
provider refs (`go.typo`) fail config load; unknown plain provider names warn
and skip the agent at runtime.

## Verdict config

```yaml
verdict:
  mode: comment # comment | approve | request_changes
  min_severity: medium # suggestion | medium | high
  post_inline: true
  deduplicate: true
  # consensus_escalation: true # 2+ agent-confirmed findings rise one severity
```

| Key | Default | Description |
|---|---|---|
| `mode` | `"comment"` | Default verdict mode for this review. |
| `min_severity` | `"medium"` | Minimum severity that counts as blocking for verdict math. |
| `post_inline` | `true` | Post findings as inline review comments on valid diff lines. |
| `deduplicate` | `true` | Merge near-duplicate findings and attribute them to every reporting agent. |
| `consensus_escalation` | `false` | Escalate findings confirmed by 2+ independent agents one severity level before verdict math. |

Model output is validated: confidence is clamped to `0–1`, numeric strings are
coerced, and findings on files outside the review's `if_paths` are dropped with
a log line. See [Multi-review and verdicts](../multi-review) for ballot
semantics and specialist examples.

## Global verdict

`global_verdict` merges results from all reviews into the final status and check
run.

```yaml
global_verdict:
  strategy: any_blocking # any_blocking | max_severity | majority
  sticky_comment: true
  sticky_comment_mode: update # update | append
  fail_check_on_request_changes: false
  fail_check_on_no_review: true
```

| Key | Default | Description |
|---|---|---|
| `strategy` | `"any_blocking"` | How per-review verdicts merge. |
| `sticky_comment` | `true` | Maintain one sticky summary comment on the PR. |
| `sticky_comment_mode` | `"update"` | `update`: replace the sticky each run. `append`: keep per-run sections in one comment (rotates near 60KB). |
| `fail_check_on_request_changes` | `false` | Fail the GitHub check when the final verdict is `request_changes`. |
| `fail_check_on_no_review` | `true` | Fail the check when no model returned a usable review. |

A run where no model produced a usable review is never reported as a clean pass.

## Noise controls and suppression

`profile` presets how many findings survive; `min_confidence` and
`max_findings` override the preset.

| Profile | `min_confidence` | `max_findings` | Effect |
|---|---:|---:|---|
| `quiet` | 0.85 | 3 | High-confidence top 3 only. |
| `balanced` (default) | 0 | 50 | No effective filtering. |
| `assertive` | 0 | 100 | Everything the model returns. |

`verdict.min_severity` still owns severity thresholds; profiles add only a
confidence floor and a cap. Filtering happens before ballots and verdict math,
and dropped counts are logged so posted findings and decided findings stay in
sync.

`suppress` removes decided/rebutted items before verdict math. Patterns are
case-insensitive regexes matched against `"<file> <comment>"`. Invalid regexes
fail config load. Per-review patterns win over `defaults.suppress`. For
reviewed suppression shared across runs, see
[Feedback and repo memory](./feedback-and-memory#reviewed-repo-memory).

```yaml
reviews:
  - id: general-quality
    profile: quiet
    min_confidence: 0.6
    max_findings: 10
    suppress: ["backdate the config"]
```

## One-click fixes and incremental reviews

- **`suggest_fixes: true`** (default) asks agents for full replacement lines.
  Valid inline positions render as GitHub suggestion blocks; line-less
  findings show fenced fixes on the sticky.
- **`incremental: true`** reviews only commits since the last reviewed SHA on
  `synchronize`, carries prior findings, marks fixed items, and never reports a
  clean approve while carried findings are unverified. Manual `/review` always
  runs a full review.

## Related pages

- [Defaults reference](./defaults)
- [Context and analysis](./context-and-analysis)
- [Multi-review and verdicts](../multi-review)
- [Feedback and repo memory](./feedback-and-memory)
