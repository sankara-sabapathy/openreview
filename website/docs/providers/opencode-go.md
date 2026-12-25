# OpenCode Go ($10/mo subscription)

Curated open coding models on a flat subscription. Official docs: [Go](https://opencode.ai/docs/go/) · [Console / usage](https://opencode.ai/auth). Model list and limits change — the Go page is authoritative.

## 1. Get a key

Sign in at [opencode.ai/auth](https://opencode.ai/auth), subscribe to **Go**, copy the
API key → repo secret `OPENCODE_API_KEY`.

## 2. Configure

```yaml
providers:
  go:
    protocol: openai-chat
    model: hy4-flash # see table
    base_url: https://opencode.ai/inference/go/openai/v1
    key_from: secrets.OPENCODE_API_KEY
    extra_body: { max_tokens: 64000, reasoning_effort: "none" } # see Recommended config
    fallback_models:
      - { model: muse-ember-1.1, extra_body: { max_tokens: 64000 } }
      - { model: kimi-k3.2-flash, extra_body: { max_tokens: 64000, temperature: 1, reasoning_effort: "low" } }
reviews:
  - id: general-quality
    main:
      provider: go
      instructions: "Synthesize findings. Strict on bugs, lenient on style."
    subagents:
      - { name: correctness, provider: go, instructions: "Bugs, races, missing tests." }
    verdict: { mode: comment, min_severity: medium }
```

OpenReview calls `POST https://opencode.ai/inference/go/openai/v1/chat/completions`
(the older `https://opencode.ai/zen/go/v1` alias serves the same models) and sends
`User-Agent: OpenReview/*` plus a stable per-run `x-opencode-session` header as the
Go API asks clients to do for routing/prompt-caching. Only `chat/completions`-listed models work
(GPT/Grok/Anthropic-protocol rows in the Go table use other endpoints).

## Go models on `chat/completions` (checked 2026-12-24, `GET /inference/go/openai/v1/models`)

| Model ID | Included monthly usage (Go) |
|---|---|
| `hy4-flash` | $100 — Hy4.1 Flash, cheapest paid chat model; this repo uses it for both agents (see below) |
| `muse-ember-1.1` | $60 — Meta's Muse Ember 1.1; fallback reviewer. $0.07 in / $0.35 out per 1M, requests retained 30 days, no training, limited regions |
| `glm-5.3-flash` | $60 — no longer a fallback here, to keep costs down |
| `kimi-k3.2-flash` | $15 — 1M output tokens; fallback reviewer, needs `temperature: 1` |
| `glm-5.3` | $200 — flagship GLM, higher per-token price |
| `kimi-k3.1-pro`, `kimi-k3` | $60 / $15 — 1M output tokens, higher per-token price |
| `deepseek-v4.1-flash`, `deepseek-v4.1-flash-fast` | $100 / $20 — not used by this repo |
| `mimo-v2.6-flash`, `qwen3.8-flash`, `minimax-m3.1-flash` | $60 / $30 / $20 |
| `beam-contributor`, `iceman-contributor-free` | Free — they train on prompts and completions; see below |
| `longcat-2.5` | $60 |

The full list changes often; `/inference/go/openai/v1/models` is authoritative.
Usage beyond limits blocks unless **Use balance** (Zen credits) is enabled in the console.

## Recommended config

Free and low-cost models can disappear without notice, so pair the primary model with a
[`fallback_models`](../configuration/budgets-and-caching#model-fallback) chain. When a model answers
"Model is unavailable" or is out of quota, the review moves to the next model in the
same run instead of failing.

Hy4.1 Flash (`hy4-flash`) costs $0.07 in / $0.281 out per 1M tokens, supports
structured output, and gives $100 included monthly usage. It is the current default
here, with paid fallbacks only: `muse-ember-1.1` then `kimi-k3.2-flash`. GLM 5.3
Flash is no longer a fallback here, to keep costs down. Free
contributor models train on prompts, so keep them commented out unless your
workspace has opted in:

```yaml
providers:
  go:
    protocol: openai-chat
    model: hy4-flash
    base_url: https://opencode.ai/inference/go/openai/v1
    key_from: secrets.OPENCODE_API_KEY
    extra_body: { max_tokens: 64000, reasoning_effort: "none" } # Hy4.1 caps output at 65536, reasoning included; 64000 leaves a safety margin, and high can spend all 64k thinking
    fallback_models:
      - { model: muse-ember-1.1, extra_body: { max_tokens: 64000 } }
      - { model: kimi-k3.2-flash, extra_body: { max_tokens: 64000, temperature: 1, reasoning_effort: "low" } }
      # - beam-contributor # free; trains on prompts/completions; opt in only with permission
```

Hy4.1 Flash accepts `reasoning_effort: "none"` or `"high"`. Use `"none"` for
reviews: `"high"` can spend the entire 64k output budget thinking and return no
JSON. The fallback steps above use no `reasoning_effort` for Muse and cap Kimi
thinking with `"low"`.

## Free and contributor models

`beam-contributor` (Beam Contributor) is an open-weights sparse MoE reasoning model
with 1M context. It is free because it trains on your prompts and completions
(30-day retention, not ZDR) and requires **Allow paid endpoints that train on
request data** in workspace privacy settings. It is unavailable in some regions.

`iceman-contributor-free` (Iceman Contributor Free) is a stealth model that is free
for a limited time, also in exchange for training on your data. Do not send private
code to either model without permission.

**Do not use `longcat-2.5-preview-free` for reviews.** Before it became
unavailable, `space-bunny-free` was compared against it. Both are
free and both reason, but on a full-size diff `longcat-2.5-preview-free` answers
7-8k characters of **markdown prose with no JSON at all**, so every agent ends as
`unusable response` and the run reports zero findings. It also ignores
`response_format: {type: json_object}`, so `json_mode` cannot fix it and neither
could a much harder prompt instruction. `space-bunny-free` honours the JSON
contract on real diffs. This repo reviewed itself with it until OpenCode began
answering it with `Upstream request failed: Model is unavailable` (2026-10-13).
It then used `cat-jam-free`, which reviewed 2/2 in a few seconds, until Go
dropped it in December 2026. A trial of
`deepseek-v4-flash` finished only 2 of 10 agent calls: it kept thinking until
it hit even a 16000-token output budget.

Earlier on 2026-12-24 this repo benchmarked a DeepSeek + GLM setup on one run
per setup over 12 past pull requests of a clinic app, with 14 bugs that were
later confirmed and fixed, judged by hand. The benchmark is kept as history;
the dogfood config now uses Hy4.1 Flash for both agents:

| Setup | Known bugs found |
|---|---|
| `deepseek-v4.1-flash` + `glm-5.3-flash` | 7 of 14 |
| `deepseek-v4.1-flash` for both | 6 of 14 |
| `glm-5.3-flash` for both | 5 of 14 |

On 2026-12-24, over five past pull requests of a clinic app (6 known bugs),
`muse-ember-1.1` found 4 and partly found 1, in one run, judged by hand.

One run each is a small sample, so read a difference of one bug as noise.
`glm-5.3` could not finish most cases within 32000 output tokens. DeepSeek also
needed a large `max_tokens` (the old config used 64000).

Verify before you trust a model on a real diff, not a toy prompt:

```bash
OPENCODE_API_KEY=sk-... npm run probe:model <model-id>
```

Keep `json_mode: true` (the default). Turning it off removes
`response_format: {type: json_object}`, and a model that ignores the "JSON only"
instruction then answers in markdown — which shows up as `unusable response` on
every agent. OpenReview's parser tolerates prose *around* JSON, not prose
*instead of* it. Only disable `json_mode` for a provider that actually rejects
`response_format` (the PR's error block names it).

> **Reasoning models cost more than they look — measure before you assume.**
> Most modern models think to some degree, including both free ones above, so
> "is it a reasoning model" is the wrong question; **how much does it think** is
> the right one. `npm run probe:model` answers it directly:
>
> ```
> {"model":"longcat-2.5-preview-free","reasoning":147,"content":5,"completion_tokens":38,"verdict":"REASONING"}
> {"model":"space-bunny-free","reasoning":0,"content":5,"completion_tokens":3,"verdict":"plain"}
> {"model":"deepseek-v4-flash","reasoning":151,"content":5,"completion_tokens":41,"verdict":"REASONING"}
> ```
>
> The tells, strongest first: a non-empty `reasoning_content` field; then
> `completion_tokens` far exceeding the visible answer length (thinking is billed
> inside `completion_tokens`, so the usage footer overstates real output for
> these models); then `finish_reason: "length"` with empty content, meaning the
> thinking ate the whole `max_tokens` budget.
>
> In practice `deepseek-v4-flash` billed **100k+ reasoning tokens** on a full PR
> diff and sometimes returned an *empty* `content` field, which OpenReview read
> as an empty response and retried — 10+ minute runs. The free models reason far
> more briefly (~300-1200 chars on a small diff) and returned valid findings JSON
> on 3/3 probe runs. If a reviewer is slow and expensive, probe it before you
> trust it. OpenReview reads `reasoning_content` as a fallback
> ([#26](https://github.com/sankara-sabapathy/openreview/issues/26)).
> Cap the thinking, not the answer: on an 80k-char diff `space-bunny-free`
> thinks ~9.5k chars, exhausts the 2000-token output budget, and returns empty
> content with `finish_reason=length` (0/5 parseable across both prompt styles;
> raising the cap to 8000 does not help — thinking expands to fill it, 0/2).
> With `extra_body: { reasoning_effort: "low" }` the same diff parses 2/2 with
> real findings. Try that first for a slow reasoning reviewer. (This repo's own
> DeepSeek V4.1 Flash reviewer was tested without it and instead gets a large
> `max_tokens`.)
> The output cap is 2000 tokens per agent, or 4000 for a synthesizing `main`
> (it also writes the summary and walkthrough); `extra_body: { max_tokens: N }`
> can request a different cap, clamped by `defaults.max_output_tokens` (default
> 16000; the self-review config raises it to 64000 for its reasoning fallback).
> `deepseek-v4-flash` with `reasoning_effort: "low"` writes its
> thinking as prose *before* the JSON and keeps going until the cap: on #82 it
> was cut off at both 2000 and 8000 tokens, so this repo switched its own
> reviews to `cat-jam-free`.

> **Known flake (2026-09-30, [issue #30](https://github.com/sankara-sabapathy/openreview/issues/30)):**
> `glm-5.3-flash` intermittently returns **empty content** (upstream thinking
> degeneration + gateway 500/503/524s — see [opencode#45533](https://github.com/anomalyco/opencode/issues/45533),
> [#36889](https://github.com/anomalyco/opencode/issues/36889)). OpenReview retries
> empties/5xx/429s (`retries:`, default 2) and surfaces total failure in the PR's
> error block instead of silently approving. For default reviewers we recommend
> `hy4-flash`; `kimi-k3.2-flash` is a fallback and needs `extra_body: {temperature: 1}`.

> **Model quirk found by dogfood:** Kimi models such as `kimi-k3.2-flash` require
> `temperature: 1` (OpenReview defaults to `0.2`). Override per provider or
> fallback step: `extra_body: { temperature: 1 }`. If a new model 400s on a
> parameter, the PR's error block names it — move that parameter into `extra_body`.
