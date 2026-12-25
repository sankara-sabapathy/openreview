import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findingMatchesBug, scoreCase, totals, parseCase, mergeCaseUsage, renderReport, compareReport, type BenchCase, type ExpectedBug } from "./bench-score.js";
import { splitDiff, parseHunkRanges } from "./reviewer.js";

const bug = (over: Partial<ExpectedBug> = {}): ExpectedBug => ({
  id: "b1",
  file: "src/a.ts",
  lines: [10, 12],
  severity: "high",
  summary: "",
  keywords: ["injection"],
  ...over,
});
const f = (line: number | undefined, comment = "x", file = "src/a.ts", severity: "high" | "medium" | "suggestion" = "high") => ({
  file, line, comment, severity,
});
const opts = { tolerance: 3, minSeverity: "suggestion" as const };

describe("findingMatchesBug", () => {
  it("matches inside the range plus tolerance, not beyond", () => {
    assert.equal(findingMatchesBug(f(7), bug(), 3), true);
    assert.equal(findingMatchesBug(f(15), bug(), 3), true);
    assert.equal(findingMatchesBug(f(16), bug(), 3), false);
    assert.equal(findingMatchesBug(f(6), bug(), 3), false);
  });

  it("requires the same file, ignoring a/ b/ ./ prefixes", () => {
    assert.equal(findingMatchesBug(f(11, "x", "src/b.ts"), bug(), 3), false);
    assert.equal(findingMatchesBug(f(11, "x", "b/src/a.ts"), bug(), 3), true);
    assert.equal(findingMatchesBug(f(11, "x", "./src/a.ts"), bug(), 3), true);
    // A real top-level b/ directory must not be stripped from the expectation.
    assert.equal(findingMatchesBug(f(11, "x", "b/lib.ts"), bug({ file: "b/lib.ts" }), 3), true);
    assert.equal(findingMatchesBug(f(11, "x", "lib.ts"), bug({ file: "b/lib.ts" }), 3), false);
  });

  it("uses keywords only when the finding has no line", () => {
    assert.equal(findingMatchesBug(f(undefined, "SQL Injection here"), bug(), 3), true);
    assert.equal(findingMatchesBug(f(undefined, "style nit"), bug(), 3), false);
    // A line far away is a claim about other code, keywords do not rescue it.
    assert.equal(findingMatchesBug(f(40, "SQL injection"), bug(), 3), false);
  });
});

describe("scoreCase", () => {
  const twoBugs: BenchCase = {
    id: "c", language: "ts", description: "",
    bugs: [bug({ id: "a", lines: [10, 10] }), bug({ id: "b", lines: [14, 14] })],
  };

  it("counts TP, FP, FN and duplicates", () => {
    const s = scoreCase(twoBugs, [f(10), f(10, "again"), f(50)], opts);
    assert.deepEqual([s.tp, s.fp, s.fn, s.duplicates], [1, 1, 1, 1]);
    assert.deepEqual(s.found, ["a"]);
    assert.deepEqual(s.missed, ["b"]);
  });

  it("assigns by maximum matching, so an ambiguous finding cannot starve a precise one", () => {
    // Line 13 is within tolerance of both bugs, line 9 only of a. First-fit
    // would credit 13 -> a and call the precise line-9 finding a duplicate.
    const s = scoreCase(twoBugs, [f(13), f(9)], { tolerance: 3, minSeverity: "suggestion" });
    assert.equal(s.tp, 2);
    assert.equal(s.duplicates, 0);
  });

  it("drops findings below minSeverity before scoring", () => {
    const s = scoreCase(twoBugs, [f(10, "x", "src/a.ts", "suggestion"), f(14)], { tolerance: 0, minSeverity: "medium" });
    assert.deepEqual([s.findings, s.tp, s.fn], [1, 1, 1]);
  });

  it("every finding on a clean case is a false positive", () => {
    const clean: BenchCase = { id: "clean", language: "ts", description: "", bugs: [] };
    const s = scoreCase(clean, [f(1), f(2)], opts);
    assert.deepEqual([s.tp, s.fp, s.fn], [0, 2, 0]);
  });
});

describe("totals", () => {
  it("reports null, not 0 or 1, when a ratio is undefined", () => {
    const clean: BenchCase = { id: "clean", language: "ts", description: "", bugs: [] };
    const t = totals([scoreCase(clean, [], opts)]);
    assert.equal(t.precision, null);
    assert.equal(t.recall, null);
    assert.equal(t.f1, null);
  });

  it("reports F1 = 0, not n/a, when every finding is wrong and every bug missed", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [bug()] };
    const t = totals([scoreCase(c, [f(50)], opts)]);
    assert.deepEqual([t.precision, t.recall, t.f1], [0, 0, 0]);
  });

  it("computes precision, recall and F1 across cases", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [bug({ id: "a" }), bug({ id: "b", lines: [40, 40] })] };
    const clean: BenchCase = { id: "clean", language: "ts", description: "", bugs: [] };
    const t = totals([scoreCase(c, [f(11)], opts), scoreCase(clean, [f(1)], opts)]);
    assert.equal(t.precision, 0.5);
    assert.equal(t.recall, 0.5);
    assert.equal(t.f1, 0.5);
    assert.equal(t.cleanCaseFalsePositives, 1);
    assert.equal(t.highBugs, 2);
    assert.equal(t.highTp, 1);
    assert.equal(t.highRecall, 0.5);
  });

  it("reports high-severity recall separately from medium bugs", () => {
    const c: BenchCase = {
      id: "c",
      language: "ts",
      description: "",
      bugs: [
        bug({ id: "high", severity: "high", lines: [10, 10] }),
        bug({ id: "medium", severity: "medium", lines: [30, 30] }),
      ],
    };
    const s = scoreCase(c, [f(30, "medium bug", "src/a.ts", "medium")], opts);
    assert.equal(s.tp, 1);
    assert.equal(s.highBugs, 1);
    assert.equal(s.highTp, 0);
    const t = totals([s]);
    assert.equal(t.recall, 0.5);
    assert.equal(t.highRecall, 0);
    assert.match(renderReport([s], t), /\*\*High-severity recall 0\.0%\*\* \(0\/1\)/);
    assert.match(compareReport({ label: "b", scores: [s], totals: t }, { label: "c", scores: [s], totals: t }), /\| High-sev recall \| 0\.0% \| 0\.0% \| \+0\.0pp \|/);
  });
});

describe("benchmark usage reporting", () => {
  it("aggregates usage and renders per-case tokens plus total tokens per matched bug", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [bug()] };
    const s = scoreCase(c, [f(11)], opts);
    s.usage = { calls: 2, known: 2, tokens: { in: 1000, out: 100, cacheRead: 400, cacheWrite: 100, reasoning: 20 } };
    const t = totals([s]);
    assert.deepEqual(t.usage, s.usage);
    const report = renderReport([s], t);
    assert.match(report, /## Usage \(tokens\)/);
    // uncached = 1000 - 400 - 100 = 500; total = 1100; one TP -> 1.1k tok/TP.
    assert.match(report, /\| c \| 2 \| 500 \| 400 \| 100 \| 100 \| 20 \| 1\.1k \|/);
    assert.match(report, /\*\*Total\*\* \| 2 \| 500 \| 400 \| 100 \| 100 \| 20 \| 1\.1k \|/);
    assert.match(report, /2\/2 call\(s\) reported usage\./);
  });

  it("does not treat an omitted-usage call as zero or hide it", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [] };
    const s = scoreCase(c, [], opts);
    s.usage = { calls: 2, known: 1, tokens: { in: 100, out: 10 } };
    const report = renderReport([s], totals([s]));
    assert.match(report, /\| c \| 2 \| 100 \| 0 \| 0 \| 10 \| 0 \| — \|/);
    assert.match(report, /1\/2 call\(s\) reported usage; calls that omitted usage are unknown, not zero\./);
    assert.deepEqual(mergeCaseUsage([s.usage, { calls: 1, known: 0, tokens: null }]), {
      calls: 3, known: 1, tokens: { in: 100, out: 10 },
    });
  });

  it("adds USD cost columns and comparison rows when pricing is configured", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [bug()] };
    const s = scoreCase(c, [f(11)], opts);
    s.usage = { calls: 2, known: 2, tokens: { in: 1000, out: 100 }, costUsd: 0.0123 };
    const t = totals([s]);
    const report = renderReport([s], t);
    assert.match(report, /\| case \| calls \| uncached in \| cache read \| cache write \| out \| reasoning \| tok\/TP \| cost \|/);
    assert.match(report, /\| c \| 2 \| 1\.0k \| 0 \| 0 \| 100 \| 0 \| 1\.1k \| \$0\.0123 \|/);
    const cmp = compareReport({ label: "base", scores: [s], totals: t }, { label: "cur", scores: [s], totals: t });
    assert.match(cmp, /\| Cost \(USD\) \| \$0\.0123 \| \$0\.0123 \| \$0 \|/);
  });

  it("omits the usage section for old runs with no usage data", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [] };
    const report = renderReport([scoreCase(c, [], opts)], totals([scoreCase(c, [], opts)]));
    assert.ok(!report.includes("Usage (tokens)"));
  });
});

describe("benchmark latency and comparison", () => {
  it("summarizes wall time percentiles and renders a latency section", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [bug()] };
    const a = scoreCase(c, [f(11)], opts);
    a.id = "a";
    a.latency = { wallSeconds: 10, calls: 2, slowestCallSeconds: 7 };
    a.usage = { calls: 2, known: 2, tokens: { in: 1000, out: 100 } };
    const b = scoreCase(c, [], opts);
    b.id = "b";
    b.latency = { wallSeconds: 30, calls: 3, slowestCallSeconds: 25 };
    const d = scoreCase(c, [], opts);
    d.id = "d";
    d.latency = { wallSeconds: 20, calls: 1, slowestCallSeconds: 19 };
    const t = totals([a, b, d]);
    assert.deepEqual(t.latency, {
      calls: 6,
      timedCases: 3,
      totalWallSeconds: 60,
      p50WallSeconds: 20,
      p95WallSeconds: 30,
      slowestCase: "b",
      slowestCaseSeconds: 30,
    });
    const report = renderReport([a, b, d], t);
    assert.match(report, /## Latency/);
    assert.match(report, /\| a \| 10\.0s \| 2 \| 7\.0s \|/);
    assert.match(report, /total wall 60\.0s · p50 20\.0s · p95 30\.0s · slowest b \(30\.0s\)/);
  });

  it("omits latency for old replay runs without timings", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [] };
    const s = scoreCase(c, [], opts);
    const report = renderReport([s], totals([s]));
    assert.ok(!report.includes("## Latency"));
  });

  it("compares baseline and current runs with metric and per-case deltas", () => {
    const c: BenchCase = { id: "c", language: "ts", description: "", bugs: [bug()] };
    const base = scoreCase(c, [f(11), f(50)], opts);
    base.usage = { calls: 2, known: 2, tokens: { in: 1000, out: 100, cacheRead: 100 } };
    base.latency = { wallSeconds: 20, calls: 2, slowestCallSeconds: 12 };
    const curr = scoreCase(c, [f(11)], opts);
    curr.usage = { calls: 2, known: 2, tokens: { in: 800, out: 80, cacheRead: 500 } };
    curr.latency = { wallSeconds: 8, calls: 2, slowestCallSeconds: 5 };
    const report = compareReport(
      { label: "base.json", scores: [base], totals: totals([base]) },
      { label: "curr.json", scores: [curr], totals: totals([curr]) }
    );
    assert.match(report, /Baseline: \*\*base\.json\*\* · Current: \*\*curr\.json\*\*/);
    assert.match(report, /\| FP \| 1 \| 0 \| -1 \|/);
    assert.match(report, /\| Tokens \| 1\.1k \| 880 \| -220 \|/);
    assert.match(report, /\| p95 wall \| 20\.0s \| 8\.0s \| -12\.0s \|/);
    assert.match(report, /\| c \| 1 → 1 \| 1 → 0 \| 1\.1k → 880 \| 20\.0s → 8\.0s \|/);
  });
});

describe("parseCase", () => {
  it("rejects malformed bugs with the case named", () => {
    assert.throws(() => parseCase({ id: "x", bugs: [{ ...bug(), lines: [5, 2] }] }, "x/case.json"), /x\/case\.json: b1: lines/);
    assert.throws(() => parseCase({ id: "x", bugs: [bug(), bug()] }, "x/case.json"), /duplicate bug id/);
    assert.throws(() => parseCase({ id: "x", bugs: [{ ...bug(), severity: "suggestion" }] }, "x/case.json"), /severity/);
    assert.throws(() => parseCase({ id: "x", bugs: [{ ...bug(), keywords: ["ok", 3] }] }, "x/case.json"), /keywords/);
  });
});

describe("benchmark fixtures", () => {
  it("every seeded bug sits on a line the patch actually changes or shows", (t) => {
    const here = dirname(fileURLToPath(import.meta.url));
    const casesDir = join(here, "../benchmark/cases");
    // Explicit skip, never a silent pass (same rule as the config guard test).
    if (!existsSync(casesDir)) {
      t.skip("no benchmark/cases next to the built tests");
      return;
    }
    const ids = readdirSync(casesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    assert.ok(ids.length >= 10, `expected a real benchmark, found ${ids.length} cases`);
    let clean = 0;
    for (const id of ids) {
      const dir = join(casesDir, id);
      const c = parseCase(JSON.parse(readFileSync(join(dir, "case.json"), "utf8")), `${id}/case.json`);
      assert.equal(c.id, id, `${id}: case.json id must match its directory`);
      if (c.bugs.length === 0) clean++;
      const patches = new Map(splitDiff(readFileSync(join(dir, "patch.diff"), "utf8")).map((p) => [p.file, p.patch]));
      assert.ok(patches.size > 0, `${id}: patch.diff has no file patches`);
      for (const b of c.bugs) {
        const patch = patches.get(b.file);
        assert.ok(patch, `${id}/${b.id}: ${b.file} is not in patch.diff`);
        const ranges = parseHunkRanges(patch);
        for (let line = b.lines[0]; line <= b.lines[1]; line++)
          assert.ok(
            ranges.some((r) => line >= r.start && line <= r.end),
            `${id}/${b.id}: line ${line} is outside every hunk of ${b.file}`
          );
        assert.ok(existsSync(join(dir, "after", b.file)), `${id}/${b.id}: after/${b.file} missing (context source)`);
      }
    }
    assert.ok(clean >= 1, "benchmark needs at least one clean case to measure false positives");
  });
});
