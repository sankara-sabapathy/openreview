import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderStickyBody, upsertStickyComment, createInlineReview, renderAppendSection, appendToSticky, appendStickySection, STICKY_MARKER, STICKY_LIMIT, renderStickyState, parseStickyState, STICKY_STATE_COMMENT_CAP, STICKY_STATE_FINDINGS_CAP, renderSuggestedFixes, sanitizeSuggestion, sanitizeErrorDetail, SUGGESTED_FIXES_SHOWN, findingPriority, findingSeverityLabel, findingBadge } from "./github.js";
import { countsAsReview, type AgentOutcome } from "./providers.js";

const base = { findings: [], runUrl: "https://example.test/run/1" };

describe("renderStickyBody (issue #46)", () => {
  it("a fully failed run says REVIEW FAILED, never approve or 'nice work'", () => {
    const body = renderStickyBody({
      ...base,
      verdict: "comment",
      status: "error",
      perReview: [{ id: "general-quality", verdict: "approve", count: 0, counted: false }],
      agents: [
        {
          review: "general-quality",
          agent: "general-quality:main",
          provider: "opencode",
          outcome: "error",
          seconds: 12,
        },
      ],
    });
    assert.match(body, /REVIEW FAILED/);
    assert.doesNotMatch(body, /APPROVE/);
    assert.doesNotMatch(body, /Nice work/);
    assert.match(body, /not reviewed/);
    assert.match(body, /No review completed/);
  });

  it("a partial run names the reviews that did not vote", () => {
    const body = renderStickyBody({
      ...base,
      verdict: "comment",
      status: "partial",
      perReview: [
        { id: "general-quality", verdict: "comment", count: 2, counted: true },
        { id: "security-strict", verdict: "approve", count: 0, counted: false },
      ],
      agents: [
        { review: "general-quality", agent: "main", provider: "opencode", outcome: "ok", seconds: 8 },
        {
          review: "security-strict",
          agent: "sec:main",
          provider: "codex",
          outcome: "skipped-no-key",
          seconds: 0,
        },
      ],
    });
    assert.match(body, /Partial review/);
    assert.match(body, /security-strict/);
    assert.match(body, /skipped \(no key\)/);
    assert.match(body, /APPROVE|REQUEST_CHANGES|COMMENT/);
  });

  it("a clean run still says nice work", () => {
    const body = renderStickyBody({
      ...base,
      verdict: "approve",
      status: "ok",
      perReview: [{ id: "general-quality", verdict: "approve", count: 0, counted: true }],
    });
    assert.match(body, /APPROVE/);
    assert.match(body, /Nice work/);
    assert.doesNotMatch(body, /REVIEW FAILED/);
  });

  it("always emits the sticky marker and the agent table", () => {
    const body = renderStickyBody({
      ...base,
      verdict: "comment",
      status: "ok",
      perReview: [{ id: "r", verdict: "comment", count: 0, counted: true }],
      agents: [{ review: "r", agent: "a", provider: "p", outcome: "ok", seconds: 1.25 }],
    });
    assert.ok(body.startsWith(STICKY_MARKER));
    assert.match(body, /<details><summary>🤖 1 agent\(s\)/);
    assert.match(body, /✅ reviewed/);
  });

  it("escapes pipes in comments and lists findings", () => {
    const body = renderStickyBody({
      ...base,
      verdict: "comment",
      status: "ok",
      perReview: [{ id: "r", verdict: "comment", count: 1, counted: true }],
      findings: [
        {
          file: "src/a.ts",
          line: 4,
          severity: "high",
          category: "bug",
          comment: "a | b | c",
          agent: "main",
          provider: "opencode",
          model: "space-bunny-free",
        },
      ],
    });
    assert.match(body, /a \\\| b \\\| c/);
    assert.match(body, /`src\/a\.ts:4`/);
    assert.match(body, /main\/opencode\/space-bunny-free/);
  });
});

describe("comment header layout", () => {
  const noRemoteImage = (body: string) => {
    assert.doesNotMatch(body, /<img/i, "headers must not embed images");
    assert.doesNotMatch(body, /raw\.githubusercontent\.com/);
    assert.doesNotMatch(body, /assets\/logo/);
  };

  it("sticky header keeps the marker first and uses a plain emoji h2", () => {
    const body = renderStickyBody({
      ...base,
      verdict: "comment",
      status: "ok",
      perReview: [{ id: "r", verdict: "comment", count: 0, counted: true }],
    });
    const lines = body.split("\n");
    assert.equal(lines[0], STICKY_MARKER, "sticky marker must stay on the first line");
    assert.equal(lines[1], "## 🤖 OpenReview AI — 💬 COMMENT");
    assert.equal(lines[2], "", "exactly one blank line between header and body");
    assert.ok(lines[3] && lines[3].length > 0, "body must start after the separator");
    noRemoteImage(body);
    assert.doesNotMatch(body, /align="left"/, "no float hack");
    assert.doesNotMatch(body, /<br \/>/, "no stray <br /> spacer");
  });

  it("append-mode fresh body brands the first heading with the emoji mark", async () => {
    const calls: any = {};
    const octokit = {
      paginate: async () => [],
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (p: any) => { calls.created = p; },
          updateComment: async () => {},
        },
      },
    } as any;
    await appendStickySection(octokit, "o", "r", 7, "### `abc1234` — COMMENT\nbody line");
    const lines = calls.created.body.split("\n");
    assert.equal(lines[0], STICKY_MARKER);
    assert.equal(lines[1], "### 🤖 `abc1234` — COMMENT");
    assert.equal(lines[2], "body line");
    noRemoteImage(calls.created.body);
    assert.doesNotMatch(calls.created.body, /align="left"/);
  });

  it("inline review summary has no image and keeps file-level notes intact", async () => {
    const ranges = new Map([["src/a.ts", [{ start: 1, end: 100 }]]]);
    let review: any;
    const octokit = {
      rest: { pulls: { createReview: async (p: any) => { review = p; } } },
    } as any;
    await createInlineReview(
      octokit, "o", "r", 1, "sha", "comment",
      [{ file: "src/a.ts", comment: "file-level note" }],
      ranges
    );
    const lines = review.body.split("\n");
    assert.equal(lines[0], "**🤖 OpenReview AI:** 💬 comment (1 finding)");
    assert.equal(lines[1], "");
    assert.equal(lines[2], "**File-level notes:**");
    assert.equal(lines[3], "- `src/a.ts`: file-level note");
    noRemoteImage(review.body);
    assert.doesNotMatch(review.body, /align="left"/);
  });
});

describe("finding priority badges and emoji polish", () => {
  it("maps severities to Codex-style P-levels with a neutral fallback", () => {
    assert.deepEqual(findingPriority("high"), { level: "P1", emoji: "🔴", label: "high" });
    assert.deepEqual(findingPriority("medium"), { level: "P2", emoji: "🟠", label: "medium" });
    assert.deepEqual(findingPriority("suggestion"), { level: "P3", emoji: "🔵", label: "suggestion" });
    assert.deepEqual(findingPriority(undefined), { level: "P?", emoji: "⚪", label: "unknown" });
    assert.equal(findingSeverityLabel("medium"), "🟠 P2 (medium)");
    assert.equal(findingBadge("suggestion"), "🔵 **P3 · suggestion**");
  });

  it("inline comments lead with priority/severity, keep suggestions, and invite reactions", async () => {
    const ranges = new Map([["src/a.ts", [{ start: 1, end: 100 }]]]);
    let review: any;
    const octokit = {
      rest: { pulls: { createReview: async (p: any) => { review = p; } } },
    } as any;
    await createInlineReview(
      octokit, "o", "r", 1, "sha", "comment",
      [
        { file: "src/a.ts", line: 10, severity: "high", comment: "Null deref.", suggestion: "if (x) foo();" },
        { file: "src/a.ts", line: 20, severity: "medium", comment: "Budget leak." },
        { file: "src/a.ts", line: 30, severity: "suggestion", comment: "Add a test." },
        { file: "src/a.ts", severity: "medium", comment: "File-level budget note." },
      ],
      ranges
    );
    const [high, medium, suggestion] = review.comments.map((c: any) => c.body);
    assert.match(high, /^🔴 \*\*P1 · high\*\*\n\nNull deref\./);
    assert.match(high, /```suggestion\nif \(x\) foo\(\);\n```/);
    assert.match(high, /<sub>Useful\? React with 👍 \/ 👎\.<\/sub>$/);
    assert.match(medium, /^🟠 \*\*P2 · medium\*\*/);
    assert.match(medium, /<sub>Useful\? React with 👍 \/ 👎\.<\/sub>$/);
    assert.match(suggestion, /^🔵 \*\*P3 · suggestion\*\*/);
    assert.match(review.body, /\*\*🤖 OpenReview AI:\*\* 💬 comment \(4 findings\)/);
    assert.match(review.body, /- 🟠 \*\*P2 · medium\*\* · `src\/a\.ts`: File-level budget note\./);
  });

  it("sticky rows, tables, and headers use tasteful emoji and P-levels", () => {
    const body = renderStickyBody({
      verdict: "request_changes",
      status: "ok",
      perReview: [
        { id: "r", verdict: "request_changes", count: 1, counted: true },
        { id: "s", verdict: "approve", count: 0, counted: true },
      ],
      findings: [{
        file: "src/a.ts", line: 4, severity: "medium", category: "bug",
        comment: "Budget leak.", agent: "main", provider: "p", model: "m",
      }],
    });
    assert.match(body, /^## 🤖 OpenReview AI — 🛑 REQUEST CHANGES$/m);
    assert.match(body, /- `r`: 🛑 \*\*request_changes\*\* \(1 finding\)/);
    assert.match(body, /- `s`: ✅ \*\*approve\*\* \(0 findings\)/);
    assert.match(body, /^\| Priority \| File \| Finding \| Agent \|$/m);
    assert.match(body, /\| 🟠 P2 \(medium\) \| `src\/a\.ts:4` \| Budget leak\. \| main\/p\/m \|/);
  });
});

describe("countsAsReview", () => {
  it("only ok / no-findings may vote", () => {
    const voting: AgentOutcome[] = ["ok", "no-findings"];
    // budget-exhausted must be here too: the dogfood review on #63 flagged that
  // it was missing from this list (it was already excluded by the function).
  const nonVoting: AgentOutcome[] = ["skipped-no-key", "budget-exhausted", "unparseable", "error"];
    for (const o of voting) assert.equal(countsAsReview(o), true, `${o} should vote`);
    for (const o of nonVoting) assert.equal(countsAsReview(o), false, `${o} must not vote`);
  });
});
describe("upsertStickyComment (issue #53)", () => {
  const sticky = `${STICKY_MARKER}\nbody`;
  const mock = (comments: any[], calls: any) => ({
    paginate: async () => comments,
    rest: {
      issues: {
        listComments: () => {},
        updateComment: async (p: any) => { calls.updated = p; },
        createComment: async (p: any) => { calls.created = p; },
      },
      pulls: { createReview: async () => {} },
    },
  }) as any;

  it("updates the bot's first-line-marker comment", async () => {
    const calls: any = {};
    await upsertStickyComment(
      mock([{ id: 1, user: { type: "Bot" }, body: sticky }], calls),
      "o", "r", 7, sticky
    );
    assert.equal(calls.updated.comment_id, 1);
    assert.equal(calls.created, undefined);
  });

  it("ignores a marker buried mid-body and a non-bot marker", async () => {
    const calls: any = {};
    await upsertStickyComment(
      mock(
        [
          { id: 1, user: { type: "User" }, body: `${STICKY_MARKER}\nspoof` },
          { id: 2, user: { type: "Bot" }, body: `hello ${STICKY_MARKER} bye` },
        ],
        calls
      ),
      "o", "r", 7, sticky
    );
    assert.equal(calls.updated, undefined);
    assert.ok(calls.created, "must create, not hijack");
  });

  it("finds the sticky past the first page via pagination", async () => {
    const calls: any = {};
    const many = Array.from({ length: 150 }, (_, i) => ({
      id: 100 + i, user: { type: "User" }, body: `comment ${i}`,
    }));
    many.push({ id: 999, user: { type: "Bot" }, body: sticky });
    await upsertStickyComment(mock(many, calls), "o", "r", 7, sticky);
    assert.equal(calls.updated.comment_id, 999);
  });
});

describe("createInlineReview (issue #53)", () => {
  const ranges = new Map([
    ["src/a.ts", [{ start: 10, end: 14 }]],
    ["src/b.ts", [{ start: 1, end: 3 }]],
  ]);
  const mock = (calls: any) => ({
    rest: { pulls: { createReview: async (p: any) => { calls.review = p; } } },
  }) as any;

  it("falls back to a COMMENT review when GitHub refuses APPROVE", async () => {
    const events: string[] = [];
    const octo = {
      rest: {
        pulls: {
          createReview: async (p: any) => {
            events.push(p.event);
            if (p.event !== "COMMENT")
              throw Object.assign(new Error("GitHub Actions is not permitted to approve pull requests."), { status: 422 });
          },
        },
      },
    } as any;
    const res = await createInlineReview(octo, "o", "r", 1, "sha", "approve", [{ file: "src/a.ts", line: 12, comment: "nit" }], ranges);
    assert.deepEqual(events, ["APPROVE", "COMMENT"]);
    assert.equal(res.posted, 1);
  });

  it("does not retry a non-422 failure or a failed COMMENT", async () => {
    let calls = 0;
    const octo = {
      rest: { pulls: { createReview: async () => { calls++; throw Object.assign(new Error("boom"), { status: 422 }); } } },
    } as any;
    await assert.rejects(createInlineReview(octo, "o", "r", 1, "sha", "comment", [{ file: "src/a.ts", line: 12, comment: "x" }], ranges));
    assert.equal(calls, 1);
  });

  it("a bogus path/line never drops the good findings", async () => {
    const calls: any = {};
    const res = await createInlineReview(
      mock(calls), "o", "r", 1, "sha", "comment",
      [
        { file: "src/a.ts", line: 12, comment: "good" },
        { file: "nope.ts", line: 5, comment: "bogus path" },
        { file: "src/a.ts", line: 999, comment: "bogus line" },
      ],
      ranges
    );
    assert.deepEqual(res, { posted: 1, dropped: 2 });
    assert.equal(calls.review.comments.length, 1);
    assert.equal(calls.review.comments[0].path, "src/a.ts");
  });

  it("line-less findings ride in the body instead of vanishing", async () => {
    const calls: any = {};
    const res = await createInlineReview(
      mock(calls), "o", "r", 1, "sha", "comment",
      [{ file: "src/a.ts", comment: "file-level note" }],
      ranges
    );
    assert.deepEqual(res, { posted: 0, dropped: 0 });
    assert.match(calls.review.body, /File-level notes/);
    assert.match(calls.review.body, /src\/a\.ts/);
  });
});

describe("createInlineReview cap handling (dogfood on #73)", () => {
  const ranges = new Map([["src/a.ts", [{ start: 1, end: 100 }]]]);
  const mock = (calls: any) => ({
    rest: { pulls: { createReview: async (p: any) => { calls.review = p; } } },
  }) as any;

  it("scans past the 20-comment cap: later drops still counted, file notes kept", async () => {
    const calls: any = {};
    const findings: { file: string; line?: number; comment: string }[] = Array.from({ length: 22 }, (_, i) => ({ file: "src/a.ts", line: i + 1, comment: `c${i}` }));
    findings.push({ file: "src/a.ts", comment: "late file-level note" });
    findings.push({ file: "nope.ts", line: 1, comment: "late bogus" });
    const res = await createInlineReview(mock(calls), "o", "r", 1, "sha", "comment", findings, ranges);
    assert.equal(calls.review.comments.length, 20);
    assert.equal(res.posted, 20);
    assert.equal(res.dropped, 3); // 2 valid over cap + 1 bogus
    assert.match(calls.review.body, /late file-level note/);
  });
});

describe("createInlineReview file-level validation (dogfood on #73)", () => {
  const ranges = new Map([["src/a.ts", [{ start: 1, end: 100 }]]]);
  const mock = (calls: any) => ({
    rest: { pulls: { createReview: async (p: any) => { calls.review = p; } } },
  }) as any;

  it("a line-less finding with an invented path is dropped, not published", async () => {
    const calls: any = {};
    const res = await createInlineReview(
      mock(calls), "o", "r", 1, "sha", "comment",
      [
        { file: "nope.ts", comment: "invented file note" },
        { file: "src/a.ts", comment: "real file note" },
      ],
      ranges
    );
    assert.deepEqual(res, { posted: 0, dropped: 1 });
    assert.match(calls.review.body, /real file note/);
    assert.doesNotMatch(calls.review.body, /invented file note/);
  });
});

describe("append mode (issue #69)", () => {
  const sectionOpts = {
    verdict: "comment" as const,
    status: "ok" as const,
    perReview: [{ id: "r", verdict: "comment" as const, count: 1, counted: true }],
    findings: [{
      file: "a.ts", line: 2, severity: "high", category: "bug",
      comment: "x", agent: "m", provider: "p", model: "mm",
    }],
    headSha: "abc1234567890",
    runUrl: "https://example.test/run/9",
    extras: ["\n<sub>Models: m 1/2</sub>"],
  };

  it("sections are headed by short SHA, verdict and run link", () => {
    const s = renderAppendSection(sectionOpts);
    assert.match(s, /### `abc1234` — 💬 COMMENT \(\[run\]\(https:\/\/example\.test\/run\/9\)\)/);
    assert.match(s, /`r`: 💬 \*\*comment\*\* \(1 finding\)/);
    assert.match(s, /Models: m 1\/2/);
    assert.ok(!s.includes(STICKY_MARKER), "marker must appear once, at the top");
  });

  it("update bodies and sections share the same content core", () => {
    const body = renderStickyBody({ ...sectionOpts });
    const section = renderAppendSection(sectionOpts);
    for (const needle of ["`r`: 💬 **comment** (1 finding)", "| 🔴 P1 (high) | `a.ts:2` | x | m/p/mm |"]) {
      assert.ok(body.includes(needle) && section.includes(needle), `missing: ${needle}`);
    }
  });

  it("appendToSticky keeps the re-review line last", () => {
    const existing = `${STICKY_MARKER}\nlogo\n### \`aaa\` — COMMENT\nstuff\n\n<sub>Re-review with \`/review\`. Config: \`.github/openreview.yml\`.</sub>`;
    const { body, rotated } = appendToSticky(existing, "### `bbb` — APPROVE\nmore");
    assert.equal(rotated, false);
    assert.ok(body.endsWith("<sub>Re-review with `/review`. Config: `.github/openreview.yml`.</sub>"));
    assert.ok(body.includes("---"), "sections need a separator");
    assert.ok(body.indexOf("aaa") < body.indexOf("bbb"), "chronological order");
  });

  it("appendToSticky rotates past the limit", () => {
    const existing = `${STICKY_MARKER}\n` + "x".repeat(STICKY_LIMIT - 10);
    const { rotated } = appendToSticky(existing, "new section");
    assert.equal(rotated, true);
  });

  it("appendStickySection creates, appends, and rotates", async () => {
    const calls: any = {};
    const octokit = {
      paginate: async () => calls.comments,
      rest: {
        issues: {
          listComments: () => {},
          updateComment: async (p: any) => { calls.updated = p; },
          createComment: async (p: any) => { calls.created = p; },
        },
      },
    } as any;
    // No sticky yet -> create with marker on top.
    calls.comments = [];
    await appendStickySection(octokit, "o", "r", 7, "### `a` — COMMENT");
    assert.ok(calls.created.body.startsWith(STICKY_MARKER));
    // Existing -> update in place.
    calls.comments = [{ id: 3, user: { type: "Bot" }, body: `${STICKY_MARKER}\nold` }];
    calls.created = undefined;
    await appendStickySection(octokit, "o", "r", 7, "### `b` — APPROVE");
    assert.equal(calls.updated.comment_id, 3);
    assert.ok(calls.updated.body.includes("### `b` — APPROVE"));
    // Oversized -> fresh comment + superseded mark on the old one.
    calls.comments = [{ id: 4, user: { type: "Bot" }, body: `${STICKY_MARKER}\n` + "y".repeat(STICKY_LIMIT) }];
    calls.created = undefined;
    const r = await appendStickySection(octokit, "o", "r", 7, "### `c` — COMMENT");
    assert.equal(r.rotated, true);
    assert.ok(calls.created.body.startsWith(STICKY_MARKER));
    assert.match(calls.updated.body, /rotated/);
  });
});

describe("rotation bookkeeping (dogfood on #75)", () => {
  it("markSuperseded drops the marker and keeps the note", async () => {
    const { markSuperseded, GITHUB_COMMENT_LIMIT } = await import("./github.js");
    const body = markSuperseded(`${STICKY_MARKER}\nold content`);
    assert.ok(!body.includes(STICKY_MARKER), "marker must go or lookup reselects this comment");
    assert.match(body, /rotated/);
    assert.match(body, /old content/);
    const huge = markSuperseded(`${STICKY_MARKER}\n` + "z".repeat(GITHUB_COMMENT_LIMIT));
    assert.ok(huge.length <= GITHUB_COMMENT_LIMIT);
    assert.match(huge, /rotated/);
  });

  it("a rotated comment is never reselected", async () => {
    const calls: any = {};
    const octokit = {
      paginate: async () => calls.comments,
      rest: {
        issues: {
          listComments: () => {},
          updateComment: async (p: any) => { calls.updated = p; },
          createComment: async (p: any) => { calls.created = p; },
        },
      },
    } as any;
    calls.comments = [{ id: 4, user: { type: "Bot" }, body: `${STICKY_MARKER}\n` + "y".repeat(STICKY_LIMIT) }];
    await appendStickySection(octokit, "o", "r", 7, "### `c` — COMMENT");
    assert.ok(!calls.updated.body.includes(STICKY_MARKER));
    // Next run's lookup over [old, new] must select the new comment.
    const { findStickyComment } = await import("./github.js");
    calls.comments = [
      { id: 4, user: { type: "Bot" }, body: calls.updated.body },
      { id: 5, user: { type: "Bot" }, body: calls.created.body },
    ];
    const found = await findStickyComment(octokit, "o", "r", 7);
    assert.equal(found?.id, 5);
  });
});

describe("sticky run state (issue #18 slice 0)", () => {
  const reviews = [
    {
      id: "general-quality",
      verdict: "comment",
      findings: [
        { file: "src/a.ts", line: 12, severity: "high", category: "bugs", comment: "Null deref." },
        { file: "docs/b.md", severity: "suggestion", category: "docs", comment: "Typo." },
      ],
    },
  ];
  it("round-trips through render and parse", () => {
    const body = `header\n${renderStickyState("abc123", reviews)}\ntrailer`;
    const parsed = parseStickyState(body);
    assert.ok(parsed);
    assert.equal(parsed.sha, "abc123");
    assert.equal(parsed.v, 1);
    assert.deepEqual(parsed.reviews, [
      {
        id: "general-quality",
        verdict: "comment",
        findings: [
          { file: "src/a.ts", line: 12, severity: "high", category: "bugs", comment: "Null deref." },
          { file: "docs/b.md", severity: "suggestion", category: "docs", comment: "Typo." },
        ],
        truncated: false,
      },
    ]);
  });
  it("returns null when no block, on corrupt JSON, or on wrong version", () => {
    assert.equal(parseStickyState("no state here"), null);
    assert.equal(parseStickyState("<!-- openreview:state {oops -->"), null);
    assert.equal(parseStickyState('<!-- openreview:state {"v":99,"sha":"x","reviews":[]} -->'), null);
    assert.equal(parseStickyState('<!-- openreview:state {"v":1,"reviews":[]} -->'), null);
    assert.equal(
      parseStickyState('<!-- openreview:state {"v":1,"sha":"x","reviews":[{"id":"r"}]} -->'),
      null
    );
  });
  it("last valid block wins (append mode history)", () => {
    const body = [renderStickyState("old", []), "### run 2", renderStickyState("new", [])].join("\n");
    assert.equal(parseStickyState(body)?.sha, "new");
  });
  it("caps comment length and finding count, flagging truncation", () => {
    const many = Array.from({ length: STICKY_STATE_FINDINGS_CAP + 5 }, (_, i) => ({
      file: `f${i}.ts`,
      severity: "medium",
      category: "style",
      comment: "x".repeat(STICKY_STATE_COMMENT_CAP + 10),
    }));
    const parsed = parseStickyState(renderStickyState("s", [{ id: "r", verdict: "comment", findings: many }]));
    assert.ok(parsed);
    assert.equal(parsed.reviews[0].findings.length, STICKY_STATE_FINDINGS_CAP);
    assert.equal(parsed.reviews[0].truncated, true);
    assert.equal(parsed.reviews[0].findings[0].comment.length, STICKY_STATE_COMMENT_CAP);
  });
  it("renderStickyBody embeds state only when headSha and reviews are given", () => {
    const withState = renderStickyBody({
      ...base,
      verdict: "comment",
      perReview: [{ id: "general-quality", verdict: "comment", count: 1, counted: true }],
      headSha: "abc123",
      stateReviews: reviews,
    });
    assert.ok(withState.includes("openreview:state"));
    assert.equal(parseStickyState(withState)?.sha, "abc123");
    const without = renderStickyBody({
      ...base,
      verdict: "comment",
      perReview: [{ id: "general-quality", verdict: "comment", count: 1, counted: true }],
    });
    assert.ok(!without.includes("openreview:state"));
  });
  it("renderAppendSection embeds state that parses back", () => {
    const section = renderAppendSection({
      verdict: "comment",
      perReview: [{ id: "general-quality", verdict: "comment", count: 1, counted: true }],
      findings: [],
      headSha: "def456",
      stateReviews: reviews,
    });
    assert.ok(section.includes("openreview:state"));
    const parsed = parseStickyState(section);
    assert.ok(parsed);
    assert.equal(parsed.sha, "def456");
    assert.equal(parsed.reviews[0].id, "general-quality");
    const bare = renderAppendSection({
      verdict: "comment",
      perReview: [{ id: "general-quality", verdict: "comment", count: 1, counted: true }],
      findings: [],
      headSha: "def456",
    });
    assert.ok(!bare.includes("openreview:state"));
  });
  it("truncated:true round-trips through parse", () => {
    const body = renderStickyState("s", [
      { id: "r", verdict: "comment", findings: [{ file: "a.ts", severity: "high", category: "bugs", comment: "x" }] },
    ]);
    const withTrunc = body.replace('"truncated":false', '"truncated":true');
    const parsed = parseStickyState(withTrunc);
    assert.ok(parsed);
    assert.equal(parsed.reviews[0].truncated, true);
  });
  it("truncated fires on sliced comments as well as dropped findings", () => {
    const sliced = renderStickyState("s", [
      {
        id: "r",
        verdict: "comment",
        findings: [{ file: "a.ts", severity: "high", category: "bugs", comment: "x".repeat(STICKY_STATE_COMMENT_CAP + 1) }],
      },
    ]);
    assert.equal(parseStickyState(sliced)?.reviews[0].truncated, true);
    const intact = renderStickyState("s", [
      { id: "r", verdict: "comment", findings: [{ file: "a.ts", severity: "high", category: "bugs", comment: "short" }] },
    ]);
    assert.equal(parseStickyState(intact)?.reviews[0].truncated, false);
  });
  it("finding text containing --> or <!-- round-trips without breaking the comment", () => {
    const comment = "Fix `a --> b` and <!-- note --> then done.";
    const body = renderStickyState("s", [
      { id: "r", verdict: "comment", findings: [{ file: "a.ts", severity: "high", category: "bugs", comment }] },
    ]);
    // Only the block's own closer may contain -->.
    assert.equal(body.split("-->").length - 1, 1);
    const parsed = parseStickyState(body);
    assert.ok(parsed);
    assert.equal(parsed.reviews[0].findings[0].comment, comment);
  });
});

describe("renderSuggestedFixes (issue #22)", () => {
  const F = (over: Record<string, unknown> = {}) => ({
    file: "src/a.ts",
    line: 10,
    severity: "high",
    category: "bugs",
    comment: "Null deref.",
    ...over,
  });
  it("renders nothing without suggestions", () => {
    assert.deepEqual(renderSuggestedFixes([F(), F({ file: "b.ts" })]), []);
  });
  it("fences each fix with a language tag and location", () => {
    const lines = renderSuggestedFixes([F({ suggestion: "if (x) foo();" })]).join("\n");
    assert.match(lines, /Suggested fixes \(1\)/);
    assert.match(lines, /`src\/a\.ts:10`/);
    assert.match(lines, /```ts/);
    assert.match(lines, /if \(x\) foo\(\);/);
  });
  it("strips fences so model output cannot break the block", () => {
    assert.equal(sanitizeSuggestion("```js\nx();\n```"), "js\nx();");
    const lines = renderSuggestedFixes([F({ suggestion: "```\nevil();\n```" })]).join("\n");
    assert.equal(lines.split("```").length - 1, 2);
  });
  it("caps the section and notes the remainder", () => {
    const many = Array.from({ length: SUGGESTED_FIXES_SHOWN + 3 }, (_, i) =>
      F({ file: `f${i}.ts`, suggestion: `fix${i}();` })
    );
    const lines = renderSuggestedFixes(many).join("\n");
    assert.match(lines, new RegExp(`Suggested fixes \\(${SUGGESTED_FIXES_SHOWN + 3}\\)`));
    assert.match(lines, /and 3 more/);
  });
});

describe("createInlineReview suggestions (issue #22)", () => {
  const ranges = new Map([["src/a.ts", [{ start: 10, end: 14 }]]]);
  const mock = (calls: any) => ({
    rest: { pulls: { createReview: async (p: any) => { calls.review = p; } } },
  }) as any;

  it("appends an appliable suggestion block on a valid line", async () => {
    const calls: any = {};
    const res = await createInlineReview(
      mock(calls), "o", "r", 1, "sha", "comment",
      [{ file: "src/a.ts", line: 12, comment: "Null deref.", suggestion: "if (x) {\n  foo();\n}" }],
      ranges
    );
    assert.deepEqual(res, { posted: 1, dropped: 0 });
    assert.match(calls.review.comments[0].body, /Null deref\./);
    assert.match(calls.review.comments[0].body, /```suggestion/);
    assert.match(calls.review.comments[0].body, /if \(x\) \{/);
  });

  it("shows file-level suggestions fenced, not as appliable blocks", async () => {
    const calls: any = {};
    const res = await createInlineReview(
      mock(calls), "o", "r", 1, "sha", "comment",
      [{ file: "src/a.ts", comment: "Config issue.", suggestion: "key: value" }],
      ranges
    );
    assert.deepEqual(res, { posted: 0, dropped: 0 });
    assert.match(calls.review.body, /Suggested fix for `src\/a\.ts`/);
    assert.match(calls.review.body, /key: value/);
    assert.doesNotMatch(calls.review.body, /```suggestion/);
  });
});

describe("sanitizeErrorDetail (issue #58f)", () => {
  it("redacts key-shaped strings", () => {
    const out = sanitizeErrorDetail("llm 500: key=sk-ant-oat01-abcdef1234567890 rejected");
    assert.doesNotMatch(out, /sk-ant/);
    assert.match(out, /\[redacted\]/);
    assert.match(out, /rejected/);
  });
  it("truncates long bodies but keeps short ones intact", () => {
    assert.equal(sanitizeErrorDetail("boom", 300), "boom");
    const out = sanitizeErrorDetail("x".repeat(400));
    assert.ok(out.length <= 301);
  });
});

describe("sticky table escaping (issue #58g)", () => {
  it("neutralizes pipes and backticks in file cells", () => {
    const body = renderStickyBody({
      runUrl: "https://example.test/run/1",
      verdict: "comment",
      perReview: [{ id: "r", verdict: "comment", count: 1, counted: true }],
      findings: [{ file: "a`b|c.ts", line: 1, severity: "high", category: "x", comment: "c", agent: "a", provider: "p", model: "m" }],
    });
    assert.doesNotMatch(body, /`a`b/);
    assert.match(body, /a'b\\|c\.ts/);
  });
});
