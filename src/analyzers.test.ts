import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addedDiffLines, analyzeDiff, renderAnalyzerEvidence, mergeAnalyzerFindings } from "./analyzers.js";
import type { DiffFile } from "./reviewer.js";
import type { Finding } from "./providers.js";

const patch = (file: string, lines: string[]) => ({ file, patch: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,2 +1,3 @@\n context\n-old\n${lines.join("\n")}\n` });

describe("built-in analyzers (M5)", () => {
  it("maps added lines to exact new-file line numbers", () => {
    const parsed: DiffFile[] = [patch("a.ts", ["+first", "+second"])];
    assert.deepEqual(addedDiffLines(parsed), [
      { file: "a.ts", line: 2, text: "first" },
      { file: "a.ts", line: 3, text: "second" },
    ]);
  });

  it("finds high-confidence secrets without echoing their values", () => {
    const secret = "ghp_" + "A".repeat(36);
    const parsed = [patch("src/config.ts", [
      `+const token = "${secret}";`,
      `+const aws = "AKIAIOSFODNN7EXAMPLE";`,
      `+password = "hunter2hunter2";`,
      `+password = "example-placeholder-123";`,
    ])];
    const found = analyzeDiff(parsed, ["src/config.ts"]);
    assert.deepEqual(found.map((f) => f.comment.match(/\[(.*)\]/)?.[1]), [
      "github-token",
      "aws-access-key",
      "generic-secret-literal",
    ]);
    assert.deepEqual(found.map((f) => f.line), [2, 3, 4]);
    for (const f of found) {
      assert.equal(f.file, "src/config.ts");
      assert.ok(!f.comment.includes(secret));
      assert.ok(!f.comment.includes("hunter2"));
      assert.equal(f.agent, "analyzer");
    }
  });

  it("extended SAST-style rules only run at deep analyzer level", () => {
    const parsed = [patch("src/users.ts", [
      '+const q = `SELECT * FROM users WHERE name = ${name}`;',
      "+const opts = { rejectUnauthorized: false };",
    ])];
    const secrets = analyzeDiff(parsed, ["src/users.ts"], { level: "secrets" });
    assert.equal(secrets.length, 0);
    const all = analyzeDiff(parsed, ["src/users.ts"], { level: "all" });
    assert.deepEqual(all.map((f) => f.comment.match(/\[(.*)\]/)?.[1]), ["sql-template-interpolation", "tls-verification-disabled"]);
    assert.deepEqual(all.map((f) => f.line), [2, 3]);
  });

  it("respects scope and renders compact evidence", () => {
    const parsed = [patch("secret.ts", ['+const token = "' + "ghp_" + "B".repeat(36) + '";'])];
    const found = analyzeDiff(parsed, ["other.ts"]);
    assert.equal(found.length, 0);
    const inScope = analyzeDiff(parsed, ["secret.ts"]);
    const evidence = renderAnalyzerEvidence(inScope);
    assert.match(evidence, /<analyzer_evidence>/);
    assert.match(evidence, /secret\.ts:2 \[high\]/);
    assert.equal(renderAnalyzerEvidence([]), "");
  });

  it("deterministic finding wins over a model finding on the same file+line+category", () => {
    const mk = (agent: string, category: string, line: number, comment: string): Finding => ({
      file: "a.ts", line, severity: "high", category, comment, confidence: 0.9, agent, provider: agent, model: "m",
    });
    const analyzer = mk("analyzer", "security", 2, "hardcoded secret [github-token]");
    const merged = mergeAnalyzerFindings(
      [mk("main", "security", 2, "LLM also saw a token"), mk("main", "style", 2, "naming"), mk("main", "security", 9, "other line")],
      [analyzer]
    );
    assert.deepEqual(merged.map((f) => [f.agent, f.category, f.line]), [["analyzer", "security", 2], ["main", "style", 2], ["main", "security", 9]]);
  });
});
