import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isLowRiskFile, classifyRisk, resolveEffort, planEffort, agentSignature, reviewSignature } from "./routing.js";
import { parseConfig } from "./config.js";

const smallDiff = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1,2 @@\n+const x = 1;\n";
const bigDiff = Array.from({ length: 401 }, (_, i) => `+const v${i} = ${i};`).join("\n");

describe("deterministic effort routing (M5)", () => {
  it("low-risk docs/assets/lockfiles triage to frugal", () => {
    assert.equal(isLowRiskFile("README.md"), true);
    assert.equal(isLowRiskFile("docs/auth.png"), true);
    assert.equal(isLowRiskFile("package-lock.json"), true);
    assert.equal(isLowRiskFile("src/auth.ts"), false);
    const p = planEffort(["README.md", "assets/logo.svg"], "+docs", "auto");
    assert.equal(p.risk, "low");
    assert.equal(p.effort, "frugal");
    assert.equal(p.analyzerLevel, "secrets");
  });

  it("ordinary code triages to standard; sensitive paths or large diffs to deep", () => {
    const normal = planEffort(["src/utils.ts"], smallDiff, "auto");
    assert.equal(normal.risk, "medium");
    assert.equal(normal.effort, "standard");
    assert.equal(normal.analyzerLevel, "secrets");

    const sensitive = planEffort(["src/utils.ts", "src/auth/session.ts"], smallDiff, "auto");
    assert.equal(sensitive.risk, "high");
    assert.equal(sensitive.effort, "deep");
    assert.equal(sensitive.analyzerLevel, "all");
    assert.match(sensitive.reasons.join(" "), /sensitive path/);

    const big = planEffort(["src/utils.ts"], bigDiff, "auto");
    assert.equal(big.risk, "high");
    assert.equal(big.effort, "deep");
    assert.match(big.reasons.join(" "), /large diff/);
  });

  it("low-risk docs under a sensitive-sounding name are not treated as auth code", () => {
    const r = classifyRisk(["docs/auth.md"], "+docs");
    assert.equal(r.risk, "low");
  });

  it("explicit effort overrides triage", () => {
    assert.equal(resolveEffort("frugal", "high"), "frugal");
    assert.equal(resolveEffort("deep", "low"), "deep");
    const p = planEffort(["src/a.ts"], smallDiff, "deep");
    assert.equal(p.effort, "deep");
    assert.equal(p.analyzerLevel, "all");
  });

  it("agent signatures ignore path order but catch provider/instruction/scope changes", () => {
    const a = { provider: "p", instructions: "i", if_paths: ["b/**", "a/**"], context_files: ["x"] };
    assert.equal(
      agentSignature(a),
      agentSignature({ ...a, if_paths: ["a/**", "b/**"] })
    );
    assert.notEqual(agentSignature(a), agentSignature({ ...a, if_paths: ["a/**"] }));
    assert.notEqual(agentSignature(a), agentSignature({ ...a, instructions: "other" }));
  });

  it("review signatures catch duplicate definitions and allow real differences", () => {
    const cfg = parseConfig({
      version: 1,
      providers: { p: { model: "m" } },
      reviews: [
        { id: "a", if_paths: ["src/**", "tests/**"], main: { provider: "p", instructions: "i" }, subagents: [{ provider: "p", instructions: "s" }] },
        { id: "b", if_paths: ["tests/**", "src/**"], main: { provider: "p", instructions: "i" }, subagents: [{ provider: "p", instructions: "s" }] },
        { id: "c", if_paths: ["src/**"], main: { provider: "p", instructions: "i" }, subagents: [{ provider: "p", instructions: "s" }] },
      ],
    });
    const [a, b, c] = cfg.reviews;
    assert.equal(reviewSignature(a, cfg.defaults), reviewSignature(b, cfg.defaults));
    assert.notEqual(reviewSignature(a, cfg.defaults), reviewSignature(c, cfg.defaults));
  });
});
