# Conversation (`/ask` + reactions)

Reviews are one-shot; questions are a conversation. Anyone with write access
can ask the reviewer about the PR in a comment:

```text
/ask why is the retry loop flagged? I thought the backoff was capped.
```

The action answers in-thread, grounded in the PR diff plus the previous
round's recorded findings. Quote the finding you mean and it stays adjacent
to your question:

```text
/ask is this still true after my fix?
> src/auth.ts:42 session fixation — session id not rotated on login
```

What it can see: the current PR diff (truncated at `max_diff_chars`), the
recorded findings from the last review, and your quoted lines. What it
cannot see: inline review threads (only issue comments trigger the
workflow), or files outside the diff except through the recorded findings.
`/ask` answers with the first review's `main` provider and counts against
the run's `max_runtime_s` budget like any agent call. Manual `/review`
always runs a full fresh review.

```mermaid
flowchart TD
  subgraph AskGate ["1 - Authentication gate - before any spend"]
    COM["Issue comment on a PR<br/>body starts with /ask plus a question"]
    AUTH{"Author association allowed?<br/>OWNER, MEMBER, COLLABORATOR by default<br/>or the configured override list"}
    DENY["Warn only<br/>nothing answered or posted"]
    COM --> AUTH
    AUTH -->|"no - BASE-repo secrets are live here"| DENY
  end

  subgraph AskGround ["2 - Grounding - diff plus recorded state"]
    FETCH{"Fresh PR diff fetched?<br/>empty diff returns with no answer"}
    PRIOR["Prior findings from the sticky state<br/>up to 20, one line each"]
    RESOLVE{"First review main provider<br/>resolves, dotted refs included?"}
    PROMPT["Prompt: truncated diff, prior findings,<br/>quoted lines last, then the question"]
    FETCH -->|"non-empty"| PRIOR
    FETCH -->|"empty"| DENY
    PRIOR --> RESOLVE
    RESOLVE -->|"yes"| PROMPT
    RESOLVE -->|"no"| DENY2["Warn only - no answering provider"]
  end

  subgraph AskAnswer ["3 - Answer - budgeted like an agent call"]
    CALL["Provider call under max_runtime_s deadline<br/>plus run, per-agent, and USD token budgets"]
    OUTCOME{"Usable answer text?"}
    POST["Reply in-thread<br/>openreview:answer marker, model named"]
    FAILNOTE["In-thread could-not-answer note<br/>names no-key, spent budget, or empty reply"]
    FEED["Collect feedback signals<br/>reactions on sticky, answers, and inlines"]
    CALL --> OUTCOME
    OUTCOME -->|"yes"| POST --> FEED
    OUTCOME -->|"no, or the call failed"| FAILNOTE --> FEED
  end

  AUTH -->|"yes"| FETCH
  PROMPT --> CALL
```

In dry-run mode the would-be answer is logged instead of posted; the feedback
collection that follows a posted answer never changes any verdict.

Adoption note: `/ask` needs the workflow trigger extended to fire on
`/ask` comments (see the `contains(..., '/ask')` line in the reference
workflow). `issue_comment` workflows always run from the default branch,
so a consumer repo picks this up by copying the current workflow file —
and for the same reason `/ask` itself can only be dogfooded live after
its code reaches `main`, never from the PR branch.

## Feedback signal

Every published review also collects structured feedback from its own
comments: reactions on the sticky/answer comments, reactions on inline review
comments, and human reply counts. It logs a rollup, sets the compact
`feedback` action output, and appends a Markdown summary table to the Actions
step summary.

This is read-only signal collection: nothing about the verdict changes. Inline
comments with net-negative reactions produce advisory suppression regex
suggestions for `.github/openreview-memory.yml`; operators review and commit
accepted patterns themselves. For cross-run analysis, store the `feedback`
outputs as JSON artifacts and aggregate them with the feedback rollup CLI
(see [feedback and repo memory](configuration/feedback-and-memory)).
