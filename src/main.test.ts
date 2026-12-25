import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPooled, runReviewBatch, getPrDiff, getIncrementalDiff, decideIncremental, loadConfig, MAX_DIFF_FILES, summarizeUsage, selectInlineFindings, checkoutHasPrCode, planPromptCache, planPromptCacheAcross, CachePlanCoordinator, CacheWarmGate } from "./main.js";

describe("runPooled (issue #51)", () => {
  it("preserves result order regardless of completion order", async () => {
    const slow = (ms: number, v: number) => () => new Promise<number>((r) => setTimeout(() => r(v), ms));
    const out = await runPooled([slow(30, 1), slow(1, 2), slow(15, 3)], 3);
    assert.deepEqual(out, [1, 2, 3]);
  });

  it("never exceeds the concurrency limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const task = () => () =>
      new Promise<number>((r) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        setTimeout(() => {
          inFlight--;
          r(1);
        }, 10);
      });
    const thunks = Array.from({ length: 12 }, task);
    const out = await runPooled(thunks, 3);
    assert.equal(out.length, 12);
    assert.ok(peak <= 3, `peak concurrency ${peak} exceeded the limit of 3`);
    assert.ok(peak > 1, "expected real concurrency, got a serial loop");
  });

  it("a limit of 1 serializes", async () => {
    let inFlight = 0;
    let peak = 0;
    const task = () => () =>
      new Promise<number>((r) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        setTimeout(() => {
          inFlight--;
          r(1);
        }, 5);
      });
    await runPooled(Array.from({ length: 5 }, task), 1);
    assert.equal(peak, 1);
  });

  it("limit above the task count is not a problem", async () => {
    const out = await runPooled([() => Promise.resolve("a"), () => Promise.resolve("b")], 99);
    assert.deepEqual(out, ["a", "b"]);
  });

  it("handles an empty task list", async () => {
    assert.deepEqual(await runPooled([], 4), []);
  });
});

describe("getPrDiff (issue #50)", () => {
  const fake = (files: { filename: string; patch?: string }[], headSha = "deadbee") => ({
    paginate: async () => files,
    rest: { pulls: { listFiles: () => {}, get: async () => ({ data: { head: { sha: headSha } } }) } },
  }) as any;

  it("paginates past 100 files instead of silently reviewing the first page", async () => {
    const files = Array.from({ length: 150 }, (_, i) => ({
      filename: `f${i}.ts`, patch: `@@ -1 +1 @@\n+x${i}`,
    }));
    const out = await getPrDiff(fake(files), "o", "r", 1, "deadbee");
    assert.equal(out.fileNames.length, 150);
    assert.equal(out.totalFiles, 150);
    assert.equal(out.truncated, false);
    assert.equal(out.headSha, "deadbee");
    assert.ok(out.diff.includes("f149.ts"));
  });

  it("reports binary/unrenderable files instead of silently dropping them", async () => {
    const out = await getPrDiff(
      fake([
        { filename: "a.ts", patch: "@@ -1 +1 @@\n+x" },
        { filename: "logo.png" },
        { filename: "huge.ts" },
      ]),
      "o", "r", 1, "deadbee"
    );
    assert.deepEqual(out.omitted, ["logo.png", "huge.ts"]);
    assert.ok(out.diff.includes("a.ts"));
    assert.ok(!out.diff.includes("logo.png"));
  });

  it("caps at MAX_DIFF_FILES and reports the truncation", async () => {
    const files = Array.from({ length: MAX_DIFF_FILES + 50 }, (_, i) => ({
      filename: `f${i}.ts`, patch: "@@ -1 +1 @@\n+x",
    }));
    const out = await getPrDiff(fake(files), "o", "r", 1, "deadbee");
    assert.equal(out.fileNames.length, MAX_DIFF_FILES);
    assert.equal(out.totalFiles, MAX_DIFF_FILES + 50);
    assert.equal(out.truncated, true);
  });

  it("revalidates the head after listing and reports a mid-fetch move", async () => {
    const listing = [{ filename: "a.ts", patch: "@@ -1 +1 @@\n+x" }];
    const mk = (shas: string[]) => {
      let n = 0;
      return {
        paginate: async () => listing,
        rest: {
          pulls: {
            listFiles: () => {},
            get: async () => ({ data: { head: { sha: shas[Math.min(n++, shas.length - 1)] } } }),
          },
        },
      } as any;
    };
    // Head steady: fresh sha used, not stale.
    const steady = await getPrDiff(mk(["same-sha"]), "o", "r", 1, "same-sha");
    assert.equal(steady.headSha, "same-sha");
    assert.equal(steady.stale, false);
    // Push landed mid-fetch: anchor to the fresh sha and say so.
    const moved = await getPrDiff(mk(["new-sha"]), "o", "r", 1, "old-sha");
    assert.equal(moved.headSha, "new-sha");
    assert.equal(moved.stale, true);
  });

  it("covers the issue_comment path: baseline fetched up front (dogfood on #78)", async () => {
    const listing = [{ filename: "a.ts", patch: "@@ -1 +1 @@\n+x" }];
    const mk = (shas: string[]) => {
      let n = 0;
      return {
        paginate: async () => listing,
        rest: {
          pulls: {
            listFiles: () => {},
            get: async () => ({ data: { head: { sha: shas[Math.min(n++, shas.length - 1)] } } }),
          },
        },
      } as any;
    };
    // No payload sha: steady across both calls, not stale.
    const steady = await getPrDiff(mk(["s", "s"]), "o", "r", 1, undefined);
    assert.equal(steady.headSha, "s");
    assert.equal(steady.stale, false);
    // Push between the two calls: detected.
    const moved = await getPrDiff(mk(["old", "new"]), "o", "r", 1, undefined);
    assert.equal(moved.headSha, "new");
    assert.equal(moved.stale, true);
  });
});

describe("runReviewBatch (R2)", () => {
  it("overlaps independent reviews up to the limit and preserves input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const task = (name: string) => async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, name === "slow" ? 30 : 5));
      inFlight--;
      return name;
    };
    const out = await runReviewBatch(["slow", "fast", "third"], (name) => task(name)(), 2);
    assert.equal(peak, 2, "two reviews should overlap, never exceed the limit");
    assert.deepEqual(out, ["slow", "fast", "third"]);
    assert.deepEqual(await runReviewBatch([], async () => 1, 2), []);
  });

  it("respects a limit of 1 and does not create extra workers", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await runReviewBatch([1, 2, 3], async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return n * 2;
    }, 1);
    assert.equal(peak, 1);
    assert.deepEqual(out, [2, 4, 6]);
  });
});

describe("planPromptCache (M3)", () => {
  it("marks diff and context only when another same-model call reuses them", () => {
    // Two same-model subs + main: diff shared by all, context by the two subs;
    // synth omits context; a no-findings main plain can read warmed context.
    const plan = planPromptCache({ mainGroup: "g", subGroups: ["g", "g"], parallel: false });
    assert.deepEqual(plan.subs, [
      { diff: true, context: true },
      { diff: true, context: true },
    ]);
    assert.deepEqual(plan.mainSynth, { diff: true, context: false });
    assert.deepEqual(plan.mainPlain, { diff: true, context: true });
  });

  it("one sub + main sharing only diff does not cache context used once", () => {
    const plan = planPromptCache({ mainGroup: "g", subGroups: ["g"], parallel: false });
    assert.deepEqual(plan.subs, [{ diff: true, context: false }]);
    assert.deepEqual(plan.mainSynth, { diff: true, context: false });
    assert.deepEqual(plan.mainPlain, { diff: true, context: false });
  });

  it("single agent or different models cache nothing", () => {
    assert.deepEqual(planPromptCache({ mainGroup: "g", subGroups: [], parallel: false }).mainPlain, {
      diff: false, context: false,
    });
    const diffModels = planPromptCache({ mainGroup: "a", subGroups: ["b", "b"], parallel: false });
    assert.deepEqual(diffModels.mainSynth, { diff: false, context: false });
    assert.deepEqual(diffModels.subs, [
      { diff: true, context: true }, // two subs on b share with each other
      { diff: true, context: true },
    ]);
  });

  it("parallel mode counts main as a context sharer for the sub group", () => {
    const plan = planPromptCache({ mainGroup: "g", subGroups: ["g"], parallel: true });
    assert.deepEqual(plan.subs, [{ diff: true, context: true }]);
    assert.deepEqual(plan.mainPlain, { diff: true, context: true });
  });
});

describe("cross-review cache sharing (R3)", () => {
  it("counts same-model/same-view consumers across independent reviews", () => {
    // Each review alone has one sub + main: within-review sharing would mark
    // only diff. Across both reviews they share both diff and context.
    const plans = planPromptCacheAcross([
      { mainGroup: "g", subGroups: ["g"], parallel: false },
      { mainGroup: "g", subGroups: ["g"], parallel: false },
    ]);
    assert.deepEqual(plans[0], {
      mainSynth: { diff: true, context: false },
      mainPlain: { diff: true, context: true },
      subs: [{ diff: true, context: true }],
    });
    assert.deepEqual(plans[0], plans[1]);
  });

  it("different view keys in the group string never share cache flags", () => {
    const plans = planPromptCacheAcross([
      { mainGroup: "g|viewA", subGroups: ["g|viewA"], parallel: false },
      { mainGroup: "g|viewB", subGroups: ["g|viewB"], parallel: false },
    ]);
    assert.deepEqual(plans[0].subs, [{ diff: true, context: false }]);
    assert.deepEqual(plans[1].subs, [{ diff: true, context: false }]);
    assert.deepEqual(plans[0].mainSynth, { diff: true, context: false });
    assert.deepEqual(plans[1].mainSynth, { diff: true, context: false });
  });

  it("coordinator settles plans only after every review submits (or skips)", async () => {
    const c = new CachePlanCoordinator(3);
    const p0 = c.request(0, { mainGroup: "g", subGroups: ["g"], parallel: false });
    c.skip(1); // e.g. incremental carry or no matching paths
    let settled = false;
    p0.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(settled, false, "must wait for review 2");
    const p2 = c.request(2, { mainGroup: "g", subGroups: ["g"], parallel: false });
    const [r0, r2] = await Promise.all([p0, p2]);
    assert.deepEqual(r0?.subs, [{ diff: true, context: true }]);
    assert.deepEqual(r2?.subs, [{ diff: true, context: true }]);
  });

  it("warm gate lets one caller run first and then releases siblings concurrently", async () => {
    const gate = new CacheWarmGate();
    const events: string[] = [];
    const call = (name: string) =>
      gate.run("prefix", async () => {
        events.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, 15));
        events.push(`${name}:end`);
      });
    await Promise.all([call("a"), call("b"), call("c")]);
    assert.equal(events[0], "a:start");
    assert.equal(events[1], "a:end");
    // b and c start only after a (the warmer) completed.
    assert.deepEqual(events.slice(2).sort(), ["b:end", "b:start", "c:end", "c:start"]);
    // Different prefix keys run independently.
    const events2: string[] = [];
    await Promise.all([
      gate.run("k1", async () => { events2.push("x:start"); await new Promise((r) => setTimeout(r, 10)); events2.push("x:end"); }),
      gate.run("k2", async () => { events2.push("y:start"); }),
    ]);
    assert.ok(events2.indexOf("y:start") < events2.indexOf("x:end"));
  });
});

describe("summarizeUsage (issue #52)", () => {
  it("divides throughput by wall-clock elapsed, not summed durations", () => {
    // Two concurrent agents on one model: A runs 0-60s, B runs 30-90s.
    // True elapsed is 90s for 2000 out = 22t/s; summing durations gives 150s = 13t/s.
    const { modelsLine } = summarizeUsage([
      { agent: "a", model: "m", usage: { in: 1000, out: 1000 }, seconds: 60, attempts: 1, startedAt: 0, endedAt: 60000 },
      { agent: "b", model: "m", usage: { in: 2000, out: 1000 }, seconds: 60, attempts: 2, startedAt: 30000, endedAt: 90000 },
    ]);
    assert.equal(modelsLine, "m 3.0k/2.0k 22t/s");
  });

  it("names every agent's own spend and retry count", () => {
    const { agentsLine } = summarizeUsage([
      { agent: "a", model: "m", usage: { in: 8100, out: 2050 }, seconds: 62, attempts: 2, startedAt: 0, endedAt: 62000 },
      { agent: "b", model: "m", usage: { in: 0, out: 0 }, seconds: 0, attempts: 1, startedAt: 0, endedAt: 1000 },
    ]);
    assert.equal(agentsLine, "a 8.1k/2.0k · 33t/s · 62s · 2 attempts; b 0/0 · 0s · 1 attempt");
  });

  it("omits tok/s when nothing was produced", () => {
    const { modelsLine } = summarizeUsage([
      { agent: "a", model: "m", usage: { in: 100, out: 0 }, seconds: 5, attempts: 1, startedAt: 0, endedAt: 5000 },
    ]);
    assert.equal(modelsLine, "m 100/0");
  });

  it("reports unknown usage as ?/?, never 0/0 (dogfood on #72)", () => {
    const { modelsLine, agentsLine } = summarizeUsage([
      { agent: "a", model: "m", usage: null, seconds: 12, attempts: 1, startedAt: 0, endedAt: 12000 },
    ]);
    assert.equal(modelsLine, "m ?/?");
    assert.equal(agentsLine, "a ?/? · 12s · 1 attempt");
  });

  it("omits the pace badge on sub-second windows (dogfood on #72)", () => {
    const { modelsLine } = summarizeUsage([
      { agent: "a", model: "m", usage: { in: 10, out: 50 }, seconds: 0.01, attempts: 1, startedAt: 1000, endedAt: 1000 },
    ]);
    assert.equal(modelsLine, "m 10/50");
  });

  it("marks partial model sums when some agents omit usage (dogfood on #72)", () => {
    const { modelsLine, agentsLine } = summarizeUsage([
      { agent: "a", model: "m", usage: { in: 1000, out: 500 }, seconds: 10, attempts: 1, startedAt: 0, endedAt: 10000 },
      { agent: "b", model: "m", usage: null, seconds: 10, attempts: 1, startedAt: 0, endedAt: 10000 },
    ]);
    assert.equal(modelsLine, "m 1.0k/500+ 50t/s");
    assert.ok(agentsLine.includes("b ?/?"));
  });

  it("appends estimated USD cost when pricing is configured", () => {
    const { modelsLine } = summarizeUsage([
      {
        agent: "a", model: "m",
        usage: { in: 1000, out: 200 },
        pricing: { input: 2, output: 10 },
        seconds: 10, attempts: 1, startedAt: 0, endedAt: 10000,
      },
    ]);
    assert.equal(modelsLine, "m 1.0k/200 20t/s · ≈$0.0040");
  });

  it("shows cache and reasoning breakdowns only when providers report them", () => {
    const { modelsLine, agentsLine } = summarizeUsage([
      {
        agent: "a", model: "m",
        usage: { in: 1000, out: 200, cacheRead: 600, cacheWrite: 100, reasoning: 50 },
        seconds: 10, attempts: 1, startedAt: 0, endedAt: 10000,
      },
    ]);
    assert.equal(modelsLine, "m 1.0k/200 20t/s · cache 600 read/100 write · reasoning 50");
    assert.equal(agentsLine, "a 1.0k/200 · 20t/s · 10s · 1 attempt");
  });
});

describe("selectInlineFindings (issue #53)", () => {
  const f = (file: string) => ({ file, comment: "x" }) as any;
  it("excludes reviews that opted out via post_inline: false", () => {
    const out = selectInlineFindings([
      { postInline: true, findings: [f("a.ts")] },
      { postInline: false, findings: [f("b.ts")] },
    ]);
    assert.deepEqual(out.map((x) => x.file), ["a.ts"]);
  });
  it("empty when everything opts out", () => {
    assert.deepEqual(selectInlineFindings([{ postInline: false, findings: [f("a.ts")] }]), []);
  });
});

describe("decideIncremental (issue #18)", () => {
  const base = {
    incremental: true,
    isSynchronize: true,
    prior: { sha: "base0000", truncated: false },
    headSha: "head1234",
    incDiffOk: true,
    incScopedEmpty: false,
  };
  it("runs incremental when opted in with usable prior state and new changes", () => {
    const m = decideIncremental(base);
    assert.equal(m.kind, "incremental");
    if (m.kind === "incremental") assert.equal(m.baseShort, "base000");
  });
  it("falls back to full without opt-in, off synchronize, or without prior", () => {
    assert.equal(decideIncremental({ ...base, incremental: false }).kind, "full");
    assert.equal(decideIncremental({ ...base, isSynchronize: false }).kind, "full");
    assert.equal(decideIncremental({ ...base, prior: null }).kind, "full");
  });
  it("falls back to full on truncated state or missing diff", () => {
    assert.equal(decideIncremental({ ...base, prior: { sha: "base0000", truncated: true } }).kind, "full");
    assert.equal(decideIncremental({ ...base, incDiffOk: false }).kind, "full");
  });
  it("carries when nothing new landed or nothing new is in scope", () => {
    assert.deepEqual(decideIncremental({ ...base, headSha: "base0000" }), {
      kind: "carry",
      reason: "no-new-commits",
    });
    assert.deepEqual(decideIncremental({ ...base, incScopedEmpty: true }), {
      kind: "carry",
      reason: "no-new-in-scope-changes",
    });
  });
});

describe("getIncrementalDiff (issue #18)", () => {
  const fake = (files: { filename: string; patch?: string }[], headSha = "head1234") => ({
    rest: {
      repos: { compareCommits: async () => ({ data: { files } }) },
      pulls: { get: async () => ({ data: { head: { sha: headSha } } }) },
    },
  }) as any;

  it("returns base..head patches in DiffFile shape", async () => {
    const out = await getIncrementalDiff(
      fake([{ filename: "a.ts", patch: "@@ -1 +1 @@\n+x" }, { filename: "logo.png" }]),
      "o",
      "r",
      7,
      "base0000",
      "head1234"
    );
    assert.deepEqual(out.fileNames, ["a.ts", "logo.png"]);
    assert.deepEqual(out.omitted, ["logo.png"]);
    assert.equal(out.headSha, "head1234");
    assert.equal(out.truncated, false);
    assert.ok(out.diff.includes("+++ b/a.ts"));
  });

  it("flags a mid-fetch head move as stale", async () => {
    const octokit = fake([{ filename: "a.ts", patch: "@@ -1 +1 @@\n+x" }], "newhead99");
    const out = await getIncrementalDiff(octokit, "o", "r", 7, "base0000", "head1234");
    assert.equal(out.stale, true);
    assert.equal(out.headSha, "newhead99");
  });

  it("throws on an unresolvable base so the caller falls back to full diff", async () => {
    const octokit = {
      rest: {
        repos: {
          compareCommits: async () => {
            throw new Error("404 base not found (force-push rewrote history)");
          },
        },
        pulls: { get: async () => ({ data: { head: { sha: "head1234" } } }) },
      },
    } as any;
    await assert.rejects(() => getIncrementalDiff(octokit, "o", "r", 7, "gone0000", "head1234"), /404/);
  });
});

describe("loadConfig explicit path (issue #58d)", () => {
  it("fails hard when an explicit config-path names nothing", async () => {
    const missing = join(tmpdir(), "openreview-no-such-config-xyz.yml");
    await assert.rejects(() => loadConfig(missing, true), /not falling back/);
  });
});

describe("checkoutHasPrCode", () => {
  it("pull_request always reviews against its merge checkout", () => {
    assert.equal(checkoutHasPrCode("pull_request", "merge-sha", "head-sha"), true);
  });
  it("a /review comment on the default-branch checkout skips full files", () => {
    assert.equal(checkoutHasPrCode("issue_comment", "main-sha", "head-sha"), false);
  });
  it("a /review comment with the PR head checked out keeps them", () => {
    assert.equal(checkoutHasPrCode("issue_comment", "head-sha", "head-sha"), true);
  });
  it("an unknown local HEAD keeps the old behavior", () => {
    assert.equal(checkoutHasPrCode("issue_comment", null, "head-sha"), true);
  });
});
