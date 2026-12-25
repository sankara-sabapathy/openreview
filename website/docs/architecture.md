---
sidebar_label: Architecture
---
# Architecture

OpenReview is a single bundled Node 24 GitHub Action (`dist/index.js`, built from
`src/`). There is no OpenReview server, database, queue, or dashboard: GitHub
Actions runs the job, the repository checkout and GitHub comments hold the
state, and your provider keys are spent only on calls the action makes during
that run. This page maps the moving parts; the linked pages go deeper on each
one.

## System map

Four layers, top to bottom. GitHub supplies events, checkout files, and the API
the action publishes through. The action itself prepares everything
deterministically and reserves budget before any model is called. Provider
calls leave the runner only through your configured `base_url`s with your own
keys. Results land back on GitHub as comments, a check, action outputs, and —
when your workflow saves them — artifacts.

```mermaid
flowchart TD
  subgraph GH ["GitHub surfaces"]
    EV["PR events<br/>pull_request and synchronize"]
    CM["Issue comments<br/>exact /review command or /ask question"]
    CK["Checkout files<br/>PR head on PR events, default branch on comments"]
    API["GitHub API<br/>diff fetch, comments, checks"]
  end

  subgraph RT ["Action runtime - one Node process"]
    GATE["Entry and gates<br/>src/main.ts, src/authorize.ts, src/ask.ts<br/>load and validate config, check author association"]
    PREP["Deterministic prep - no tokens spent<br/>src/routing.ts, src/reviewer.ts, src/context.ts, src/analyzers.ts<br/>triage, scoping, batching, context, analyzers"]
    ORCH["Review orchestration<br/>src/main.ts, src/reviewer.ts, src/synthesis.ts<br/>src/escalation.ts, src/verify.ts - agents, ballots, verifier"]
    CLIENT["Provider client<br/>src/providers.ts<br/>reserve-before-call ledgers, retries, fallback chain, cache layout, usage and cost"]
    PUB["Publish and learn<br/>src/github.ts, src/feedback.ts<br/>sticky and inline rendering, feedback rollup, memory suppressions"]
  end

  subgraph PV ["Your providers - BYOK"]
    AN["Anthropic Messages<br/>Claude models"]
    OA["OpenAI-shaped chat<br/>OpenAI, OpenCode Go and Zen"]
    CU["Custom gateway<br/>any base_url with either protocol"]
  end

  subgraph ST ["State and outputs"]
    STK[("Sticky comment<br/>openreview:sticky plus hidden run state")]
    OUT[("Action outputs and step summary<br/>verdict, review_status, feedback")]
    MEM[("Reviewed memory file<br/>.github/openreview-memory.yml")]
    ART[("Workflow artifacts - optional<br/>saved feedback JSON per run")]
  end

  EV --> GATE
  CM --> GATE
  GATE --> PREP
  CK --> PREP
  PREP --> ORCH
  ORCH --> CLIENT
  CLIENT --> AN
  CLIENT --> OA
  CLIENT --> CU
  AN --> ORCH
  OA --> ORCH
  CU --> ORCH
  ORCH --> PUB
  PUB --> API
  PUB --> STK
  PUB --> OUT
  ART -. "feedback:rollup CLI" .-> PUB
  MEM -. "suppression regexes only, read at run start" .-> PREP
  STK -. "prior findings for incremental runs and /ask" .-> PREP
```

The dashed edges are the cross-run and offline paths, and all of them pass
through a durable GitHub or repo artifact rather than hidden server state. The sticky's
hidden state carries the previous round's open findings for incremental
re-review and `/ask` grounding; the memory file carries only regexes a human
committed.

## Review lifecycle

Order matters here, so this one is a sequence diagram. Deterministic steps run
first and cost nothing; model calls happen only inside the budgeted core, and
every post-processing step is deterministic again.

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant A as Action src/main.ts
  participant Prep as Deterministic prep
  participant P as Your provider
  participant Human as Human reviewer

  GH->>A: pull_request or issue_comment event
  A->>A: Load and validate .github/openreview.yml
  A->>A: Authorize trigger - issue_comment needs the exact command plus write access
  alt Trigger denied
    A-->>GH: Warn and exit - nothing reviewed, posted, or spent
  else Allowed
    A->>GH: Fetch PR diff, file list, and head SHA
    alt Head moved during fetch
      A-->>GH: review_status error - abort, never a pass
    else Head stable
      A->>GH: Load reviewed memory file, read sticky state when incremental
      A->>Prep: Ignore filter, per-review if_paths scoping, diff batching
      A->>Prep: Risk triage and effort routing - frugal, standard, or deep
      A->>Prep: Repo index, context blocks, call-site excerpts, secret analyzers
      Note over Prep: All deterministic - no model tokens, no code execution
      A->>P: Agent calls per review and batch - ledger reserves tokens and USD first
      Note over A,P: Reviews run in parallel up to max_parallel_reviews, agents up to max_concurrency, same-model siblings share a cache warm-up
      P-->>A: Findings JSON plus usage, or a classified error
      A->>A: Ground findings in the diff, dedupe, suppress, apply noise profile
      opt Verification eligible - deep or verify always, with concrete model targets
        A->>P: One bounded verifier call with read-only local evidence
        P-->>A: keep or drop per finding - only an explicit drop removes one
      end
      opt Escalation trigger fires - high-risk, low-confidence, analyzer, or failed verify
        A->>P: One stronger-model pass, or a verifier-only retry
        P-->>A: First-pass findings survive any escalation failure
      end
      A->>A: Per-agent ballots, then the global verdict strategy
      alt Nothing usable was reviewed
        A-->>GH: Publish status, review_status error - no green on nothing
      else At least one review counted
        A->>GH: Inline review - pre-validated positions, capped at 20
        A->>GH: Sticky comment with findings, ballots, usage, and hidden state
        A->>GH: Collect reaction and reply feedback - best effort, read-only
      end
      Human->>GH: React, reply, apply suggestions, or edit the memory file
    end
  end
```

Two consequences are worth noticing. First, a failed or skipped agent degrades
the run (`partial`) instead of silently passing it: only reviews that actually
ran cast ballots, and a run where nothing counted reports `error`. Second,
feedback never changes a verdict by itself — it becomes the `feedback` output
and, after a human reviews suggested patterns, the memory file read at the top
of the next run.

## Execution model

- **Each agent invocation is one stateless model call** over one diff batch,
  returning structured findings JSON. Agents do not share a multi-turn
  conversation and do not run an autonomous tool loop.
- A review can run several agents; in the default `synthesize` mode `main` runs
  as a separate call after the subagents to merge/dismiss/add findings and write
  the summary and walkthrough.
- Additional provider calls are bounded and explicit: extra diff batches,
  retries, fallback legs, an optional escalated main pass, and an optional
  verifier call. See [Budgets, fallback, escalation, and caching](./configuration/budgets-and-caching).

## Design invariants

- **Single bundled action, no backend.** One Node 24 process in your runner;
  config, checkout, sticky state, and artifacts in your repo are the whole
  system. Deleting the workflow deletes the reviewer.
- **Fail-closed: no green on nothing.** Empty-scope, stale-head, and
  nothing-counted runs set `review_status: error` rather than `approve`, and
  a denied comment trigger exits without posting or spending.
- **Budgets are reserved before calls.** Token, USD, runtime, and output
  ceilings are estimated and reserved up front, then charged from reported
  usage (or a conservative estimate when usage is omitted). A call that cannot
  fit is skipped as `budget-exhausted`, never partially billed into existence.
- **Deterministic pre/post steps; models only in the middle.** Scoping,
  triage, batching, context building, secret analyzers, dedupe, suppression,
  noise filtering, ballots, and rendering are plain code. Triage and the
  analyzers never execute repo code and never send tokens to a provider.
- **Verifier evidence is read-only and local.** The bounded verifier sees
  numbered lines, caller excerpts, and test names collected inside the repo by
  realpath containment — no shell, network, or child processes — and any
  verifier failure keeps every finding.
- **Expensive features are explicit config choices.** Verification defaults to
  deep-effort only, while escalation, the repo map, and incremental re-review
  are opt-in; subagents and deep effort run only within your configured review
  scopes, and spend stays visible on the sticky either way.

## Where to read next

| Layer | Page |
|---|---|
| End-to-end shape | [Intro](./intro) |
| Agents, synthesis, and ballots | [Multi-review](./multi-review) |
| Triage, context, analyzers, verifier | [Context and analysis](./configuration/context-and-analysis) |
| Ledgers, fallback, escalation, caching | [Budgets and caching](./configuration/budgets-and-caching) |
| Reactions, rollups, and repo memory | [Feedback and memory](./configuration/feedback-and-memory) |
| `/ask` conversation | [Conversation](./conversation) |
| Runner trust boundary | [Self-hosted runners](./self-hosted) |
