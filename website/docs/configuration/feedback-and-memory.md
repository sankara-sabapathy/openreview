---
sidebar_label: Feedback & memory
---
# Feedback and repo memory

OpenReview captures reaction/reply signals from each run, can aggregate them
across runs, and supports a small reviewed memory file for suppressing decided
pattern classes.

```mermaid
flowchart TD
  subgraph CollectStep ["1 - Collect after publishing - best effort, never fails the run"]
    STICKY["Reactions on sticky and /ask answers"]
    INLINE["Reactions on inline review comments<br/>with file, line, and excerpt"]
    REPLIES["Human reply counts on the PR"]
    STICKY --> SIG
    INLINE --> SIG
    REPLIES --> SIG
    SIG["Summarize per run<br/>positive, negative, acceptance rate"]
  end

  subgraph RunStep ["2 - Per-run outputs - read-only signal, verdict unchanged"]
    OUT["feedback action output<br/>compact JSON rollup"]
    SUM["Step summary table<br/>plus the run log"]
    NEG{"Inline finding with<br/>net-negative reactions?"}
    SUGG["Advisory suppression regex suggestion<br/>built from file and excerpt, nothing auto-applied"]
    SIG --> OUT --> SUM
    SIG --> NEG
    NEG -->|"yes"| SUGG
    NEG -->|"no"| NONE["Nothing suggested"]
  end

  subgraph CrossStep ["3 - Across runs - only if your workflow saves the JSON"]
    SAVE["Workflow step writes feedback.json<br/>and uploads it as an artifact"]
    CLI["feedback:rollup CLI<br/>valid records only, invalid files counted"]
    REPORT["Cross-run report<br/>totals, acceptance, repeated patterns"]
    SAVE --> CLI --> REPORT
  end

  subgraph HumanStep ["4 - Human gate - a person commits the pattern"]
    REVIEW{"Maintainer reviews the<br/>suggested pattern?"}
    MEM[("Reviewed memory file<br/>.github/openreview-memory.yml<br/>suppress regexes only, validated at load")]
    FUT["Future runs merge memory<br/>suppressions after config patterns"]
    NEXT["Next run: matching findings are<br/>suppressed before publishing"]
    REVIEW -->|"approved and committed"| MEM --> FUT
    REVIEW -->|"rejected"| DROP["Pattern is dropped<br/>no free text ever enters a prompt"]
  end

  OUT -. "when the workflow saves it" .-> SAVE
  SUGG -. "human review" .-> REVIEW
  REPORT -. "human review" .-> REVIEW
  FUT --> NEXT
```

## Per-run feedback signal

After publishing, OpenReview collects:

- reactions on its own issue comments (sticky and `/ask` answers);
- reactions on its own inline review comments (GitHub's embedded reaction
  counts);
- human reply counts on the PR.

It logs a rollup and:

- sets a compact `feedback` action output: `reactions`, `positive`, `negative`,
  `byReaction`, `acceptanceRate`, `replies`, `inline`, `suggestedSuppress`;
- appends a human-readable table to the Actions **step summary**;
- produces advisory suppression regex suggestions for inline comments with net
  negative reactions.

Nothing about the verdict changes automatically, and nothing is written back to
the repository. Suggest suppression patterns only after human review.

## Cross-run feedback rollup

Save each run's `feedback` output as JSON (usually uploaded as a workflow
artifact) and aggregate it over the files or a directory:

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
npm run feedback:rollup -- path/to/feedback-dir           # Markdown report
npm run feedback:rollup -- --json --out rollup.json dir/  # JSON artifact
```

Inputs may be compact `feedback` objects, `{feedback: ...}` wrappers, or arrays
of either. Directories are scanned recursively for `.json` files; symlinks are
not followed. Unreadable/invalid JSON files are skipped with a count; no files
or no valid records exits non-zero.

The rollup reports total reactions, acceptance rate, replies, inline signals,
per-reaction counts, and repeatedly suggested suppression patterns (advisory).
Example output:

```md
### OpenReview feedback rollup

Runs: 2 (2 with signals) · reactions: 5 (3 positive, 2 negative) · acceptance 60.0% · replies 1 · inline signals 2

| Reaction | Count |
|---|---:|
| +1 | 3 |
| -1 | 2 |

Suggested suppressions (advisory — review before adding to `.github/openreview-memory.yml`):

| Pattern | Runs |
|---|---:|
| `^x.ts noise` | 1 |
```

## Reviewed repo memory

Optional reviewed memory lives in `defaults.memory_file` (default
`.github/openreview-memory.yml`, `""` disables):

```yaml
# .github/openreview-memory.yml — reviewed, not auto-written by the bot
suppress:
  - "^desktop/src/foo\\.ts .*known intentional fallback"
```

Only the `suppress` list is read. Patterns are validated regexes merged after
per-review/default `suppress` patterns; invalid patterns are ignored with a
warning. No free-text memory is injected into prompts, so a PR cannot add
instructions through this file.

## Related pages

- [Conversation and reactions](../conversation)
- [Reviews and verdicts](./reviews)
- [Defaults reference](./defaults)
