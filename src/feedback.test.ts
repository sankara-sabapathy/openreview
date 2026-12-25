import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { summarizeFeedback, renderFeedbackSummary, parseMemorySuppressions, rollupFeedback, renderFeedbackRollup, type FeedbackItem } from "./feedback.js";

describe("feedback rollup and repo memory (R4)", () => {
  const items: FeedbackItem[] = [
    { kind: "sticky", commentId: 1, url: "u1", counts: { "+1": 2, "-1": 1, heart: 1 } },
    {
      kind: "inline", commentId: 2, url: "u2", file: "src/a.ts", line: 12,
      excerpt: "[P2] Known intentional fallback in the retry loop", counts: { "-1": 2 },
    },
    {
      kind: "inline", commentId: 3, url: "u3", file: "src/b.ts", line: 4,
      excerpt: "[P1] Real null dereference on missing config", counts: { "+1": 1 },
    },
  ];

  it("rolls up reactions, acceptance rate, inline signals, and suppression suggestions", () => {
    const s = summarizeFeedback(items, 3);
    assert.equal(s.reactions, 7);
    assert.equal(s.positive, 4);
    assert.equal(s.negative, 3);
    assert.equal(s.acceptanceRate, 4 / 7);
    assert.equal(s.replies, 3);
    assert.deepEqual(s.inline.map((i) => [i.file, i.line, i.positive, i.negative]), [
      ["src/a.ts", 12, 0, 2],
      ["src/b.ts", 4, 1, 0],
    ]);
    assert.equal(s.suggestedSuppress.length, 1);
    assert.match(s.suggestedSuppress[0], /^\^src\/a\\\.ts /);
    assert.match(s.suggestedSuppress[0], /Known intentional fallback/);
  });

  it("renders a readable step summary with advisory suppressions", () => {
    const md = renderFeedbackSummary(summarizeFeedback(items, 3));
    assert.match(md, /### OpenReview feedback/);
    assert.match(md, /4 positive, 3 negative/);
    assert.match(md, /`src\/a\.ts` \| 12 \| 0 \| 2/);
    assert.match(md, /Suggested suppressions/);
    assert.match(md, /suppress:/);
  });

  it("handles no reactions safely (acceptance n/a)", () => {
    const s = summarizeFeedback([], 0);
    assert.equal(s.acceptanceRate, null);
    assert.deepEqual(s.suggestedSuppress, []);
    assert.match(renderFeedbackSummary(s), /acceptance n\/a/);
  });

  it("rolls up feedback outputs across runs/wrappers and counts suggestions once per run", () => {
    const rollup = rollupFeedback([
      { feedback: { reactions: 4, positive: 3, negative: 1, byReaction: { "+1": 3, "-1": 1 }, replies: 2, inline: 2, suggestedSuppress: ["^a.ts noise", "^a.ts noise"] } },
      [{ reactions: 2, positive: 1, negative: 1, byReaction: { confused: 1, "+1": 1 }, replies: 1, inline: 1, suggestedSuppress: ["^a.ts noise", "^b.ts other"] }],
      { notFeedback: true },
      "garbage",
      42,
    ]);
    assert.equal(rollup.runs, 2);
    assert.equal(rollup.runsWithSignals, 2);
    assert.equal(rollup.reactions, 6);
    assert.equal(rollup.positive, 4);
    assert.equal(rollup.negative, 2);
    assert.equal(rollup.acceptanceRate, 4 / 6);
    assert.equal(rollup.replies, 3);
    assert.equal(rollup.inline, 3);
    assert.deepEqual(rollup.byReaction, { "+1": 4, "-1": 1, confused: 1 });
    assert.deepEqual(rollup.suggestedSuppress, [
      { pattern: "^a.ts noise", runs: 2 },
      { pattern: "^b.ts other", runs: 1 },
    ]);
    const md = renderFeedbackRollup(rollup);
    assert.match(md, /### OpenReview feedback rollup/);
    assert.match(md, /Runs: 2 \(2 with signals\)/);
    assert.match(md, /acceptance 66\.7%/);
    assert.match(md, /\| \+1 \| 4 \|/);
    assert.match(md, /advisory/);
    assert.match(md, /\| `\^a\.ts noise` \| 2 \|/);
  });

  it("rolls up empty feedback safely and counts inline-only signals", () => {
    const r = rollupFeedback([]);
    assert.equal(r.runs, 0);
    assert.equal(r.acceptanceRate, null);
    assert.match(renderFeedbackRollup(r), /Runs: 0/);
    const inlineOnly = rollupFeedback([{ inline: 2, suggestedSuppress: ["^x noise"] }]);
    assert.equal(inlineOnly.runs, 1);
    assert.equal(inlineOnly.runsWithSignals, 1);
  });

  it("parses only valid suppress regexes from memory YAML", () => {
    const p = parseMemorySuppressions('suppress:\n  - "^src/a\\\\.ts .*noise"\n  - "[unterminated"\n  - 42\n');
    assert.deepEqual(p.suppress, ["^src/a\\.ts .*noise"]);
    assert.equal(p.invalid.length, 1);
    assert.deepEqual(parseMemorySuppressions("not yaml: [").invalid, ["<invalid YAML>"]);
    assert.deepEqual(parseMemorySuppressions("suppress: nope"), { suppress: [], invalid: [] });
  });
});
