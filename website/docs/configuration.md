# Configuration overview

OpenReview is configured in one YAML file, normally
`.github/openreview.yml`.

Resolution order:

1. `.github/openreview.yml`
2. `.github/openreview.yaml`
3. `openreview.yml`
4. `openreview.yaml`

Workflow triggers (`on:`) and runner settings live in your GitHub Actions
workflow, not in this file. See the [Quickstart](./quickstart) for a complete
workflow example.

## Minimal configuration

```yaml
version: 1

providers:
  go:
    protocol: openai-chat
    model: hy4-flash
    base_url: https://opencode.ai/inference/go/openai/v1
    key_from: secrets.OPENCODE_API_KEY

reviews:
  - id: general-quality
    main:
      provider: go
      instructions: "Strict on bugs, lenient on style."
    subagents:
      - name: correctness
        provider: go
        instructions: "Bugs, races, missing tests."
    verdict:
      mode: comment
```

This gives you one review with a lead reviewer and a correctness specialist.
Add only the options you need; defaults cover the common path.

## How the file is organized

| Top-level key | Purpose | Reference |
|---|---|---|
| `version` | Schema version. Required; `1` for v1.x configs. | This page |
| `extends` | Reuse shared config via built-in, community, or local templates. | [Templates](./templates) |
| `requires_action` | Optional minimum action version floor. | This page |
| `defaults` | Run-wide defaults applied to every review. | [Defaults reference](./configuration/defaults) |
| `providers` | Provider endpoints, credentials, models, pricing, fallback. | [Providers](./providers/) |
| `reviews` | One or more review definitions, agents, scopes, verdict rules. | [Reviews and verdicts](./configuration/reviews) |
| `global_verdict` | How review verdicts combine into the final check result. | [Global verdict](./configuration/reviews#global-verdict) |

## Configuration reference

- **[Defaults](./configuration/defaults)** — every `defaults` key, defaults,
  limits, and workflow-related settings.
- **[Reviews, agents, and verdicts](./configuration/reviews)** — review scoping,
  main/subagents, ballots, noise profiles, suppression, and global verdict.
- **[Context and analysis](./configuration/context-and-analysis)** — diff
  batching, file context, repo map, effort routing, analyzers, and verification.
- **[Budgets, fallback, escalation, and caching](./configuration/budgets-and-caching)** —
  runtime/token/USD budgets, model fallback, escalation router, and prompt caching.
- **[Feedback and repo memory](./configuration/feedback-and-memory)** — reaction
  capture, per-run feedback output, cross-run rollup, and reviewed suppression
  memory.
- **[Providers](./providers/)** — provider protocols, credentials, models, and
  provider-specific notes.
- **[Templates](./templates)** — built-in, remote, and local `extends`.
- **[Versioning](./versioning)** — release tags and config compatibility.

## Version and release floor

`version: 1` is required. The schema is additive within v1.x.

`requires_action` is an optional minimum action release, for example:

```yaml
requires_action: ">=0.3.0"
```

The workflow's `uses:` ref selects which release runs. OpenReview reads the YAML
only after the action is downloaded, so `requires_action` fails fast if the
running release is too old; it cannot select or fetch a release. Pin the action,
not the YAML.

## Validate locally

After building the action in a checkout:

```sh
node dist-src/validate.js .github/openreview.yml
```

The canonical examples are [openreview.example.yml](https://github.com/sankara-sabapathy/openreview/blob/main/openreview.example.yml)
and the [JSON Schema](https://github.com/sankara-sabapathy/openreview/blob/main/schema/openreview.schema.json).
