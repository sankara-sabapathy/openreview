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
flowchart TD
  subgraph T1 ["1 - Trigger and gates"]
    EV["PR opened, pushed, or synchronized<br/>or an exact /review comment"]
    GATE{"Config valid and trigger<br/>authorized?"}
    EV --> GATE
  end

  subgraph T2 ["2 - Deterministic prep - no tokens spent"]
    FETCH["Fetch diff, file list, and head SHA<br/>load memory file, sticky state when incremental"]
    TRIAGE["Ignore filter, if_paths scoping, diff batching<br/>risk triage picks frugal, standard, or deep"]
    CTX["Shared repo index: context blocks, call-site<br/>excerpts, and secret-pattern analyzers"]
    FETCH --> TRIAGE --> CTX
  end

  subgraph T3 ["3 - Model review - budgeted"]
    AGENTS["Per review: main plus scoped subagents<br/>parallel up to max_parallel_reviews"]
    LEDGER["Reserve tokens and USD before every call<br/>retries, fallback models, cache-aware layout"]
    AGENTS --> LEDGER
  end

  subgraph T4 ["4 - Deterministic publish"]
    POST["Ground in diff, dedupe, suppress, noise filter<br/>optional bounded verifier drops explicit rejects"]
    VOTE["Per-agent ballots, then the global verdict<br/>nothing-counted runs report error, never a pass"]
    OUT["Sticky summary, inline findings, check<br/>plus the feedback output for the next run"]
    POST --> VOTE --> OUT
  end

  GATE -->|"denied - warn, nothing posted"| STOP["Exit with no spend"]
  GATE -->|allowed| FETCH
  CTX --> AGENTS
  LEDGER --> POST
```

Denied triggers exit before any provider spend. For the layered version of
this picture — GitHub surfaces, runtime modules, provider calls, and the state
that carries between runs — see [Architecture](./architecture).

## Disclaimer

OpenReview is MIT-licensed software provided as-is. You bring your own API keys,
pay your providers directly, and own everything in your repositories: AI-generated
findings can be wrong, so a human must review before merging. The maintainers accept
no responsibility for provider charges, exposed secrets, or code merged on AI advice.
