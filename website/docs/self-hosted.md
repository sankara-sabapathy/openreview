# Self-hosted runners

OpenReview is runner-agnostic: it's a plain Node action, so `runs-on:` is entirely
your choice. No code changes needed — point the job at your machines.

## Minimal example (self-hosted label)

```yaml
jobs:
  review:
    runs-on: [self-hosted, linux] # your runner group / labels
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: sankara-sabapathy/openreview@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
```

Same job works on ARC (Actions Runner Controller) scale sets — use your
`scale-set` name as the label:

```yaml
runs-on: arc-openreview-x64
```

## What the runner needs

- **Egress** to your providers' `base_url`s plus `api.github.com` (diff, comments,
  checks) and `github.com` (checkout). Nothing else phones home.
- **Toolchain:** the action runs on `node24` (`action.yml`), so the runner just
  needs to be recent enough to execute `node24` actions — keep self-hosted
  runners updated. No Python, no Docker, no extra toolchain: context indexing is
  pure TypeScript in the bundle.
- **Sizing:** agents fan out per review bounded by `defaults.max_concurrency`
  (default 4); a 2-CPU runner is plenty. The billable cost driver is provider
  tokens, not compute.

```mermaid
flowchart TD
  subgraph Outside ["Outside the trust boundary - untrusted input"]
    FORK["Fork PR code and comments<br/>data to review, never code to execute"]
    PUB["Pull request event<br/>or /review and /ask comments"]
  end

  subgraph Runner ["Your runner - the trust boundary"]
    JOB["One job: checkout plus the bundled<br/>node24 action, dist/index.js"]
    PREF["Prefer ephemeral one-job runners<br/>persistent runners can carry leftover<br/>workspace state between jobs"]
    FORK -. "checked out as files only - analyzers<br/>and context read, they never run repo code" .-> JOB
    JOB --> PREF
  end

  subgraph Egress ["Egress to allow - nothing else phones home"]
    GHA["api.github.com<br/>diff, comments, checks"]
    GHW["github.com<br/>checkout"]
    PROV["Your providers base_urls<br/>plus BYOK secrets from the job env"]
  end

  subgraph Gates ["Gates that keep untrusted spend out"]
    GATE{"Your workflow gate passes?<br/>same-repo PR, maintainer label,<br/>or pinned pull_request_target checkout<br/>forks get no secrets by default"}
    SKIP["Job skipped, or agents skip<br/>with a no-key warning - zero spend"]
    RUN["Review runs inside the job<br/>and spends only your configured budgets"]
    GATE -->|"yes"| RUN
    GATE -->|"no"| SKIP
  end

  PUB --> GATE
  JOB --> GHA
  JOB --> GHW
  JOB --> PROV
```

The in-action association gate for `/review` and `/ask` stays as a second
layer inside the job, on top of whatever workflow `if:` you configure.

## Secrets hygiene (read this before fork PRs)

Secrets aren't exposed to fork PRs by default — that's GitHub protecting you. On
**persistent** self-hosted runners the risk is higher (a malicious PR could read
leftover workspace state), so:

- Never run untrusted fork diffs on persistent self-hosted runners.
- Prefer `pull_request_target` with an explicit pinned checkout, or gate reviews
  behind a maintainer-applied label, or use ephemeral (one-job) runners.

## Fork PRs and your provider budget (issue #58b)

`pull_request` events from forks run the workflow with your BYOK secrets
available to the job (same-repo PRs; forks get no secrets by default, in
which case agents skip with a no-key warning instead of spending). If you
want belt and suspenders — never run the reviewer on a fork's code, only on
maintainer branches — add an allowlist recipe to the job:

```yaml
if: >-
  github.event.pull_request.head.repo.full_name == github.repository
```

Combine it with the existing `&&` conditions in the reference workflow
(`.github/workflows/ai-review.yml`). Fork PRs then skip the job entirely:
no diff fetch, no provider spend. The in-action association gate stays as
the second layer (it cannot be misconfigured out of existence the way a
workflow `if:` can).

Verified matrix: `ubuntu-latest` ✅ (dogfood, every PR). Self-hosted/ARC: config
compatible, awaiting verification on a contributor runner — report yours in
[issue #24](https://github.com/sankara-sabapathy/openreview/issues/24).
