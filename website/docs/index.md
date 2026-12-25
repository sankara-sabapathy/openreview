# Documentation

Everything about configuring and running OpenReview AI.

## Start here

- [Intro](./intro) — what OpenReview is and isn't.
- [Architecture](./architecture) — layered system map, review lifecycle, and design invariants.
- [Quickstart](./quickstart) — first review in ~5 minutes.

## Guides

Task-oriented walkthroughs:

- [Multi-review, subagents, and verdicts](./multi-review) — parallel reviews, ballots, specialist scopes.
- [Conversation and reactions](./conversation) — `/ask`, reply threads, and feedback signals.
- [Self-hosted runners](./self-hosted) — labels, egress, sizing, and secrets hygiene.
- [Benchmarks & results](./benchmarks) — 12-case benchmark method and published numbers.
- [Troubleshooting](./troubleshooting) — common errors and fixes.

## Configuration reference

Lookup docs split by topic so you don't have to scan one giant file:

- [Configuration overview](./configuration) — file resolution, structure, validation.
- [Defaults](./configuration/defaults) — every run-wide setting and its default.
- [Reviews, agents, and verdicts](./configuration/reviews) — scopes, agents, global verdict, noise/suppression.
- [Context and analysis](./configuration/context-and-analysis) — batching, context, repo map, effort routing, analyzers, verification.
- [Budgets, fallback, escalation, and caching](./configuration/budgets-and-caching) — runtime/token/USD budgets, model chains, escalation, prompt caching.
- [Feedback and repo memory](./configuration/feedback-and-memory) — per-run feedback, cross-run rollup, reviewed suppressions.
- [Templates](./templates) — inherit shared config with `extends`.
- [Versioning](./versioning) — releases, tags, config compatibility.

## Providers

- [Providers overview](./providers/) — protocols, keys, and provider knobs.
- [Claude](./providers/claude) · [OpenAI](./providers/openai) · [OpenCode Go](./providers/opencode-go) · [OpenCode Zen](./providers/opencode-zen) · [Custom](./providers/custom)
