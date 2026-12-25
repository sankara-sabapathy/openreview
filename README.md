# OpenReview AI

[![Docs](https://img.shields.io/badge/docs-openreview-blue)](https://sankara-sabapathy.github.io/openreview/)
[![Marketplace](https://img.shields.io/badge/marketplace-openreview_ai-green)](https://github.com/marketplace/actions/openreview-ai)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

Free, open-source, BYOK multi-provider multi-agent PR reviewer for GitHub.
([Marketplace listing](https://github.com/marketplace/actions/openreview-ai) ·
[Docs site](https://sankara-sabapathy.github.io/openreview/))

Configure with `.github/openreview.yml`. Runs as a GitHub Action in your repo — your
minutes, your keys. You pay your LLM provider directly, no per-seat SaaS.

- **Multi-review**: parallel `reviews[]`, each scoped by `if_paths` with its own verdict.
- **Any provider**: `protocol: openai-chat` (OpenAI, Groq, Ollama, OpenRouter, OpenCode
  Zen/Go, …) or `protocol: anthropic-messages`, with `base_url` + `key_from` + `model`.
  No restricted provider list; legacy `kind:` still works as a shorthand.
- **Main + subagents**: each review has custom `subagents[]` plus a `main` synthesizer that runs after them, merges and verifies their findings, and writes a PR summary + per-file walkthrough
  with their own instructions and providers.
- **Verdict**: `comment|approve|request_changes` per review, merged by
  `global_verdict` into a sticky PR comment + inline findings + `verdict` output.

## Quickstart (60s)

1. Copy the workflow:

```yaml
# .github/workflows/ai-review.yml
# (named ai-review.yml — not openreview.yml — so it can't be confused with
# the .github/openreview.yml config file)
name: OpenReview
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]
permissions:
  pull-requests: write
  issues: write
  contents: read
# One review per PR at a time.
concurrency:
  group: openreview-${{ github.event.pull_request.number || github.event.issue.number || github.run_id }}
  cancel-in-progress: false
jobs:
  review:
    # issue_comment runs in the BASE repo, so your secrets are live. Gate the
    # sender on write access so no random commenter can spend your provider
    # budget. The command match is a cheap pre-filter: `trim()` does not exist
    # in the Actions expression language, and the action itself enforces the
    # EXACT command (defaults.command), `/ask`, plus this same association check.
    if: >-
      github.event_name == 'pull_request' ||
      (github.event_name == 'issue_comment' &&
      github.event.issue.pull_request &&
      github.event.sender.type != 'Bot' &&
      (github.event.comment.author_association == 'OWNER' ||
      github.event.comment.author_association == 'MEMBER' ||
      github.event.comment.author_association == 'COLLABORATOR') &&
      (contains(github.event.comment.body, '/review') ||
      contains(github.event.comment.body, '/ask')))
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: sankara-sabapathy/openreview@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
          opencode-api-key: ${{ secrets.OPENCODE_API_KEY }}
```

2. Add secrets for the providers your config uses (any names work via `key_from`),
   e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`.
3. Add `.github/openreview.yml` — copy [`openreview.example.yml`](./openreview.example.yml).
4. Open a PR. Re-review with a `/review` comment.

## Config

Full reference: [`openreview.example.yml`](./openreview.example.yml) + JSON Schema
[`schema/openreview.schema.json`](./schema/openreview.schema.json) + the
[docs site](https://sankara-sabapathy.github.io/openreview/).

Minimal (OpenCode Go subscription):

```yaml
version: 1
defaults:
  max_output_tokens: 64000
providers:
  go:
    protocol: openai-chat
    model: hy4-flash
    base_url: https://opencode.ai/inference/go/openai/v1
    key_from: secrets.OPENCODE_API_KEY
reviews:
  - id: general
    main: { provider: go, instructions: "Be strict on bugs, lenient on style." }
    subagents:
      - { name: correctness, provider: go, instructions: "Find bugs and races." }
    verdict: { mode: comment }
```

Top-level keys: `version: 1` (schema version, required), optional
`requires_action: ">=0.3.0"` (fails fast when the runner release is older than the
config needs — the workflow `uses:` ref selects the release, the yaml only sets a
floor), `defaults`, `providers{}`, `reviews[]`, `global_verdict`. Per-review
`strategy` (`any|all|majority`) resolves multi-provider disagreement by ballot —
see [Multi-review](./multi-review).

## Benchmarks

OpenReview ships a fixed 12-case benchmark (10 seeded-bug cases + 2 clean
controls) scoring precision, recall, F1, tokens, and latency. Published results
live in [`benchmark/reports/`](./benchmark/reports):

- [2026-12-25 — DeepSeek V4.1 Flash baseline vs Muse Ember escalation](./benchmark/reports/2026-12-25-escalation-ab.md):
  baseline **100% recall** (11/11), **50.0% precision**, **66.7% F1**; forced
  escalation added calls/tokens and lowered precision, so escalation stays opt-in/off
  by default.
- Method + how to reproduce: [`benchmark/README.md`](./benchmark/README.md) and
  [docs: Benchmarks & results](https://sankara-sabapathy.github.io/openreview/docs/benchmarks).
- Research notes: [`docs/research/2026-12-25-bounded-evidence-investigator.md`](./docs/research/2026-12-25-bounded-evidence-investigator.md).

## BYOK

Any provider with an OpenAI- or Anthropic-shaped HTTP API works via `protocol` +
`base_url` + `key_from` + `model`. Provider-specific knobs: `auth:` (e.g. Azure's
`{header: api-key, scheme: ""}`), `headers:`, `extra_body:`, `json_mode:`,
`endpoint_path:`. See the [providers doc](https://sankara-sabapathy.github.io/openreview/docs/providers).

Missing key → that agent is skipped (warned in logs and, if all fail, in the PR
comment); other providers still run.

## Versioning

- Action: SemVer (`v0.4.0`, mutable `v0` + `v1` tags). Pin `@v1` for latest or
  `@v0.4.0` to freeze.
- Config: `version: 1`. Additive-only in v1.x. Breaking → `version: 2` with migration guide.
- Releases via `release-please` (Conventional Commits).

## Docs site

Docusaurus v3 in [`website/`](./website), deployed to GitHub Pages on every push
to `main`. See [website/README](./website/README.md).

## Disclaimer

OpenReview is MIT-licensed software provided as-is. You bring your own API keys,
pay your providers directly, and own everything in your repositories: AI-generated
findings can be wrong, so a human must review before merging. The maintainers accept
no responsibility for provider charges, exposed secrets, or code merged on AI advice.

## License

MIT. See [LICENSE](./LICENSE).
