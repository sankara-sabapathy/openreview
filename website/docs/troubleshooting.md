# Troubleshooting

- `No config found`: add `.github/openreview.yml`.
- Need more signal? Set `log-level: debug` on the action step: per-agent endpoint
  (keys redacted), prompt sizes, and resolved config. Default `info` already logs
  reviews, ballots, timings, and publish confirmations.
- `unknown provider`: check `providers{}` keys match `main.provider` / `subagents[].provider`.
- Empty review: check `if_paths` / `defaults.ignore` and diff size (`max_diff_chars`).
- `Inline review failed`: non-fatal; sticky comment is source of truth (commit SHA or permission issue).
- `No LLM output`: verify secrets exist for the providers you reference. Every agent's outcome is listed in the **agent results** table in the sticky comment (`✅ reviewed` / `⏭️ skipped (no key)` / `⚠️ unusable response` / `❌ failed`).
- Sticky says **REVIEW FAILED**: no agent produced a usable result, so the verdict is *not* a pass. Check the `review_status` action output (`ok` / `partial` / `error`) — a review whose agents were all skipped or errored never casts an approving ballot.
  The check run also fails, so a run that reviewed nothing does not show green. Set
  `global_verdict.fail_check_on_no_review: false` to keep the check green anyway.
  A PR where no review's `if_paths` match, or where every changed file is ignored,
  stays green: nothing was in scope, so path-scoped configs do not turn red on
  unrelated PRs.
- `N agent(s) skipped — no API key`: the named agents' provider has no secret. The message lists which agents; the provider block's `key_from` tells you the secret name to add.
- `FreeTierError` (OpenCode): free-tier keys only work inside OpenCode itself. Use a Go subscription or Zen balance key for API access (`zen/go/v1` vs `zen/v1` + matching model IDs).
- `requires_action` failure: the runner release is older than the config floor — bump the workflow `uses:` ref.
- `Diff coverage` in the sticky: the PR's scoped diff was split into batches (up to `defaults.max_diff_batches`, default 3, of `max_diff_chars` each), and the note names files left out or an oversized file cut inside. Raise `defaults.max_diff_batches` or `defaults.max_diff_chars`, or narrow `if_paths`, to review more.
- Inline comments arrive as a plain comment review on an `approve` or `request_changes` verdict: GitHub refused that review type for the Actions token (approving needs the repo setting "Allow GitHub Actions to create and approve pull requests"), so OpenReview posted the same comments as `COMMENT`. The verdict is still in the sticky and the `verdict` output.
- `Checkout is not the PR head` in the log: a `/review` comment run checks out the default branch, so changed files are left out of the full-file context instead of showing their old version. The diff itself is always the PR's.
