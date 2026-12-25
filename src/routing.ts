/**
 * Deterministic review routing (M5): cheap risk triage, effort selection, and
 * duplicate-coverage detection. Pure functions — no model calls, no I/O.
 */
import type { AgentConfig, OpenReviewConfig, ReviewConfig } from "./config.js";

export type Effort = "frugal" | "standard" | "deep";
export type ConfiguredEffort = "auto" | Effort;
export type Risk = "low" | "medium" | "high";
export type AnalyzerLevel = "secrets" | "all";

export type EffortPlan = {
  effort: Effort;
  risk: Risk;
  reasons: string[];
  /** frugal/standard run the high-precision secret rules; deep adds the
   * heuristic SAST-style rules. Every rule is still deterministic. */
  analyzerLevel: AnalyzerLevel;
};

const LOW_RISK_EXT = new Set([
  ".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc",
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".pdf",
  ".woff", ".woff2", ".ttf",
]);
const LOW_RISK_NAMES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
  "bun.lockb", "cargo.lock", "poetry.lock", "pipfile.lock", "go.sum", "composer.lock",
]);

export function isLowRiskFile(file: string): boolean {
  const lower = file.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  if (LOW_RISK_NAMES.has(base)) return true;
  const dot = base.lastIndexOf(".");
  return dot >= 0 && LOW_RISK_EXT.has(base.slice(dot));
}

/** Path segments / manifests where a bug has outsized security or release
 * impact. Docs/assets/lockfiles are excluded before this runs. */
const HIGH_RISK_RE =
  /(^|\/)(auth|authn|authz|security|crypto|secrets?|sessions?|payments?|billing|migrations?|infra|deploy|docker|\.github\/workflows)(\/|[._-]|$)|(^|\/)(package\.json|requirements\.txt|pyproject\.toml|go\.mod|gemfile|cargo\.toml|dockerfile|compose\.ya?ml)$|\.(env|pem|key)$/i;

export const LARGE_DIFF_LINES = 400;

export function classifyRisk(files: string[], diff: string): { risk: Risk; reasons: string[] } {
  const reasons: string[] = [];
  const codeLike = files.filter((f) => !isLowRiskFile(f));
  const sensitive = codeLike.filter((f) => HIGH_RISK_RE.test(f));
  if (sensitive.length > 0) {
    reasons.push(`sensitive path: ${sensitive.slice(0, 3).join(", ")}${sensitive.length > 3 ? ` +${sensitive.length - 3}` : ""}`);
  }
  let changedLines = 0;
  for (const line of diff.split(/\r?\n/)) {
    if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) changedLines++;
  }
  if (changedLines > LARGE_DIFF_LINES) reasons.push(`large diff: ${changedLines} changed lines`);
  if (reasons.length > 0) return { risk: "high", reasons };
  if (files.length > 0 && codeLike.length === 0) {
    return { risk: "low", reasons: ["docs/assets/lockfiles only"] };
  }
  return { risk: "medium", reasons: [`code/config changes: ${codeLike.length} file(s), ${changedLines} changed line(s)`] };
}

export function resolveEffort(configured: ConfiguredEffort, risk: Risk): Effort {
  if (configured !== "auto") return configured;
  if (risk === "high") return "deep";
  if (risk === "low") return "frugal";
  return "standard";
}

export function planEffort(files: string[], diff: string, configured: ConfiguredEffort = "auto"): EffortPlan {
  const { risk, reasons } = classifyRisk(files, diff);
  const effort = resolveEffort(configured, risk);
  return {
    effort,
    risk,
    reasons: [...reasons, `effort=${effort}`],
    analyzerLevel: effort === "deep" ? "all" : "secrets",
  };
}

/** Signature of an agent's effective work: provider + instructions + scope. */
export function agentSignature(a: Pick<AgentConfig, "provider" | "instructions" | "if_paths" | "context_files">): string {
  return JSON.stringify([
    a.provider,
    a.instructions,
    [...(a.if_paths ?? [])].sort(),
    [...(a.context_files ?? [])].sort(),
  ]);
}

/** Stable signature of a review definition. Two reviews with the same scope,
 * agents, strategy, verdict and prompt-affecting settings are duplicate work. */
export function reviewSignature(review: ReviewConfig, defaults: OpenReviewConfig["defaults"]): string {
  const agents = (a: AgentConfig) => [
    a.provider,
    a.instructions,
    [...(a.if_paths ?? [])].sort(),
    [...(a.context_files ?? [])].sort(),
  ];
  return JSON.stringify([
    [...review.if_paths].sort(),
    review.main_mode,
    agents(review.main),
    review.subagents.map(agents).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
    review.strategy,
    review.verdict,
    review.context_mode ?? defaults.context_mode ?? null,
    review.max_context_chars ?? defaults.max_context_chars ?? null,
    review.effort ?? defaults.effort ?? null,
    review.escalation ?? defaults.escalation ?? null,
    review.investigator ?? defaults.investigator ?? null,
    review.suppress ?? null,
    review.incremental,
  ]);
}
