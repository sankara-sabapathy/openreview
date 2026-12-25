---
sidebar_label: Intro
---
# OpenReview

Free, open-source, BYOK PR reviewer. Multi-review, any OpenAI/Anthropic-shaped provider, main + subagents, final verdict.

- Config: `.github/openreview.yml`
- Runner: GitHub Actions (your minutes, your keys)
- Start: [Quickstart](./quickstart)

## How a review runs

```mermaid
flowchart LR
  PR["Pull request event"] --> WF["GitHub Actions workflow"]
  WF --> Fetch["Fetch diff + metadata"]
  Fetch --> Triage["Risk triage + config scope"]
  Triage --> Ctx["Context + deterministic analyzers"]
  Ctx --> Agents["Reviews and agents"]
  Agents --> Verdict["Ballots + global verdict"]
  Verdict --> Post["Sticky + inline comments + checks"]
```

## Disclaimer

OpenReview is MIT-licensed software provided as-is. You bring your own API keys,
pay your providers directly, and own everything in your repositories: AI-generated
findings can be wrong, so a human must review before merging. The maintainers accept
no responsibility for provider charges, exposed secrets, or code merged on AI advice.
