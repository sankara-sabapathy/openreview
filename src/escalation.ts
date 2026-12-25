/**
 * Opt-in model escalation router (R6): a cheap first pass runs as configured,
 * then deterministic triggers decide whether the review should escalate to a
 * stronger provider. Escalation is bounded to the review's main
 * reviewer/synthesizer and to a failed verifier retry, so it cannot fan out
 * into unbounded provider calls.
 */
import type { EscalationConfig, EscalationTrigger } from "./config.js";
import type { Finding } from "./providers.js";
import type { Risk } from "./routing.js";
import { dedupeFindings } from "./reviewer.js";
import { labelFindings, mergeSynthesis, type Synthesis } from "./synthesis.js";

export type EscalationDecision = {
  escalate: boolean;
  triggers: EscalationTrigger[];
  reasons: string[];
};

export type EscalationInput = {
  risk: Risk;
  findings: Finding[];
  /** Current deterministic analyzer findings considered for the trigger. */
  analyzerFindings: Finding[];
  /** True when the configured verifier failed to produce a usable verdict. */
  verificationFailed?: boolean;
};

/** Whether a failed verifier should be retried with the escalation provider.
 * `verification-failed` only escalates the bounded verifier retry; the main
 * reviewer/synthesizer pass is escalated by the other triggers. */
export function shouldEscalateVerification(cfg: EscalationConfig | undefined): boolean {
  return cfg?.triggers.includes("verification-failed") === true;
}

/** Decide whether the first-pass review should escalate. Pure and deterministic:
 * every trigger is evidence from the review itself, never a model opinion. */
export function decideEscalation(
  cfg: EscalationConfig | undefined,
  input: EscalationInput
): EscalationDecision {
  if (!cfg) return { escalate: false, triggers: [], reasons: [] };
  const enabled = new Set(cfg.triggers);
  const triggers: EscalationTrigger[] = [];
  const reasons: string[] = [];

  if (enabled.has("high-risk") && input.risk === "high") {
    triggers.push("high-risk");
    reasons.push("high-risk diff");
  }

  if (enabled.has("low-confidence")) {
    const low = input.findings.filter(
      (f) => f.agent !== "analyzer" && f.confidence < cfg.min_confidence
    );
    if (low.length > 0) {
      triggers.push("low-confidence");
      reasons.push(`${low.length} finding(s) below confidence ${cfg.min_confidence}`);
    }
  }

  if (enabled.has("analyzer-findings") && input.analyzerFindings.length > 0) {
    triggers.push("analyzer-findings");
    reasons.push(`${input.analyzerFindings.length} deterministic analyzer finding(s)`);
  }

  if (enabled.has("verification-failed") && input.verificationFailed === true) {
    triggers.push("verification-failed");
    reasons.push("first verifier failed");
  }

  return { escalate: triggers.length > 0, triggers, reasons };
}

/** Merge an escalated main pass back into the review. With a synthesis result
 * the strong model validates/merges prior model findings and may add new ones;
 * a plain escalated reviewer is unioned with the existing model findings.
 * Deterministic analyzer findings are always preserved unchanged. */
export function mergeEscalation(opts: {
  priorFindings: Finding[];
  analyzerFindings: Finding[];
  escalatedFindings: Finding[];
  escalatedSynthesis?: Synthesis;
}): { findings: Finding[]; dismissed: { finding: Finding; reason: string }[] } {
  const modelFindings = opts.priorFindings.filter((f) => f.agent !== "analyzer");
  if (opts.escalatedSynthesis) {
    const merged = mergeSynthesis(
      labelFindings(modelFindings),
      opts.escalatedFindings,
      opts.escalatedSynthesis
    );
    return {
      findings: dedupeFindings([...opts.analyzerFindings, ...merged.findings]),
      dismissed: merged.dismissed,
    };
  }
  return {
    findings: dedupeFindings([
      ...opts.analyzerFindings,
      ...modelFindings,
      ...opts.escalatedFindings,
    ]),
    dismissed: [],
  };
}
