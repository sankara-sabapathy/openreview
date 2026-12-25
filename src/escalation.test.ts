import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseConfig, type EscalationConfig } from "./config.js";
import { assertProviderRefs, type Finding } from "./providers.js";
import { decideEscalation, mergeEscalation, shouldEscalateVerification } from "./escalation.js";
import type { Synthesis } from "./synthesis.js";

const F = (over: Partial<Finding> = {}): Finding => ({
  file: "src/a.ts",
  line: 10,
  severity: "medium",
  category: "bug",
  comment: "A finding",
  confidence: 0.9,
  agent: "general-quality:sub",
  provider: "opencode.flash",
  model: "hy4-flash",
  ...over,
});

describe("escalation decision (R6)", () => {
  const cfg: EscalationConfig = {
    to: "opencode",
    triggers: ["high-risk", "low-confidence", "analyzer-findings", "verification-failed"],
    min_confidence: 0.7,
  };

  it("is off when no escalation config is set", () => {
    assert.deepEqual(decideEscalation(undefined, { risk: "high", findings: [], analyzerFindings: [] }), {
      escalate: false,
      triggers: [],
      reasons: [],
    });
  });

  it("escalates high-risk only when that trigger is enabled", () => {
    const risk = decideEscalation(cfg, { risk: "high", findings: [], analyzerFindings: [] });
    assert.equal(risk.escalate, true);
    assert.deepEqual(risk.triggers, ["high-risk"]);

    const noRisk = decideEscalation(
      { ...cfg, triggers: ["low-confidence"] },
      { risk: "high", findings: [], analyzerFindings: [] }
    );
    assert.equal(noRisk.escalate, false);
  });

  it("escalates low-confidence model findings and ignores deterministic analyzers", () => {
    const low = decideEscalation(cfg, {
      risk: "medium",
      findings: [
        F({ confidence: 0.4 }),
        F({ confidence: 0.9 }),
        F({ agent: "analyzer", provider: "analyzer", model: "rules", confidence: 0.1 }),
      ],
      analyzerFindings: [],
    });
    assert.equal(low.escalate, true);
    assert.deepEqual(low.triggers, ["low-confidence"]);
    assert.match(low.reasons[0], /1 finding\(s\) below confidence 0\.7/);

    const ok = decideEscalation(cfg, {
      risk: "medium",
      findings: [F({ confidence: 0.7 })],
      analyzerFindings: [],
    });
    assert.equal(ok.escalate, false);
  });

  it("has a shared predicate for failed-verifier retries", () => {
    assert.equal(shouldEscalateVerification(cfg), true);
    assert.equal(shouldEscalateVerification({ ...cfg, triggers: ["high-risk"] }), false);
    assert.equal(shouldEscalateVerification(undefined), false);
  });

  it("escalates analyzer findings when the trigger is enabled", () => {
    const res = decideEscalation(cfg, {
      risk: "medium",
      findings: [F({ agent: "analyzer", provider: "analyzer", model: "rules" })],
      analyzerFindings: [F({ agent: "analyzer", provider: "analyzer", model: "rules" })],
    });
    assert.equal(res.escalate, true);
    assert.deepEqual(res.triggers, ["analyzer-findings"]);
  });
});

describe("escalation merge (R6)", () => {
  it("keeps deterministic analyzer findings and lets strong synthesis dismiss/merge model findings", () => {
    const prior = [
      F({ agent: "correctness", comment: "cheap finding", confidence: 0.5 }),
      F({ agent: "analyzer", provider: "analyzer", model: "rules", comment: "hardcoded secret" }),
    ];
    const analyzer = [prior[1]];
    const strong = F({
      agent: "general-quality:main",
      comment: "strong additional finding",
      severity: "high",
    });
    const synthesis: Synthesis = {
      summary: "Strong second pass.",
      walkthrough: [],
      dismissed: [{ id: "F1", reason: "diff disproves it" }],
      sources: [[]],
    };
    const merged = mergeEscalation({
      priorFindings: prior,
      analyzerFindings: analyzer,
      escalatedFindings: [strong],
      escalatedSynthesis: synthesis,
    });
    assert.ok(merged.findings.some((f) => f.comment === "hardcoded secret"));
    assert.ok(merged.findings.some((f) => f.comment === "strong additional finding"));
    assert.ok(!merged.findings.some((f) => f.comment === "cheap finding"));
    assert.equal(merged.dismissed.length, 1);
    assert.equal(merged.dismissed[0].finding.comment, "cheap finding");
  });

  it("unions a plain escalated reviewer with prior model findings and dedupes", () => {
    const prior = [F({ comment: "existing bug" })];
    const strong = F({ comment: "existing bug", agent: "general-quality:main" });
    const merged = mergeEscalation({
      priorFindings: prior,
      analyzerFindings: [],
      escalatedFindings: [strong, F({ comment: "new bug", file: "src/b.ts" })],
    });
    assert.equal(merged.findings.length, 2);
    assert.ok(merged.findings.some((f) => f.comment === "new bug"));
  });
});

describe("escalation config validation (R6)", () => {
  it("parses defaults, applies default triggers, and validates dotted provider refs", () => {
    const cfg = parseConfig({
      version: 1,
      defaults: { escalation: { to: "opencode.pro" } },
      providers: {
        opencode: { model: "hy4-flash", models: { pro: { model: "strong-model", pricing: { input: 1, output: 2 } } } },
      },
      reviews: [{ id: "r", main: { provider: "opencode", instructions: "review" } }],
    });
    assert.equal(cfg.defaults.escalation?.to, "opencode.pro");
    assert.deepEqual(cfg.defaults.escalation?.triggers, [
      "high-risk",
      "low-confidence",
      "verification-failed",
    ]);
    assert.equal(cfg.defaults.escalation?.min_confidence, 0.7);
    assert.doesNotThrow(() => assertProviderRefs(cfg));
  });

  it("validates defaults.escalation even when every review overrides it", () => {
    const cfg = parseConfig({
      version: 1,
      defaults: { escalation: { to: "opencode.missing" } },
      providers: {
        opencode: { model: "hy4-flash", models: { pro: { model: "strong-model" } } },
      },
      reviews: [{
        id: "r",
        escalation: { to: "opencode.pro" },
        main: { provider: "opencode", instructions: "review" },
      }],
    });
    assert.throws(() => assertProviderRefs(cfg), /Unknown model entry 'missing'/);
  });

  it("rejects unknown plain escalation provider refs", () => {
    const cfg = parseConfig({
      version: 1,
      defaults: { escalation: { to: "typo-provider" } },
      providers: { open: { model: "m" } },
      reviews: [{ id: "r", main: { provider: "open", instructions: "review" } }],
    });
    assert.throws(() => assertProviderRefs(cfg), /Unknown provider 'typo-provider' in escalation\.to/);
  });

  it("rejects unknown trigger names", () => {
    assert.throws(() =>
      parseConfig({
        version: 1,
        defaults: { escalation: { to: "open", triggers: ["nope"] } },
        providers: { open: { model: "m" } },
        reviews: [{ id: "r", main: { provider: "open", instructions: "review" } }],
      })
    );
  });
});
