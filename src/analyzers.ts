/**
 * Built-in deterministic analyzer layer (M5). No process execution and no
 * model calls: scans added diff lines for a few high-confidence patterns,
 * returns exact file:line findings, and renders a compact evidence block for
 * reviewers. Never echoes a matched secret value.
 */
import type { DiffFile } from "./reviewer.js";
import type { Finding } from "./providers.js";
import type { AnalyzerLevel } from "./routing.js";

export type AddedLine = { file: string; line: number; text: string };

/** Added lines with their new-file line numbers, parsed from unified hunks. */
export function addedDiffLines(parsed: DiffFile[]): AddedLine[] {
  const out: AddedLine[] = [];
  for (const p of parsed) {
    let nextNew = 0;
    for (const raw of p.patch.split(/\r?\n/)) {
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (h) {
        nextNew = Number(h[1]);
        continue;
      }
      if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("\\")) continue;
      if (raw.startsWith("+")) {
        const text = raw.slice(1);
        if (nextNew > 0) out.push({ file: p.file, line: nextNew, text });
        nextNew++;
      } else if (raw.startsWith(" ")) {
        nextNew++;
      }
    }
  }
  return out;
}

type Rule = {
  id: string;
  re: RegExp;
  severity: "high" | "medium";
  category: "security" | "correctness";
  message: string;
  accept?: (m: RegExpMatchArray, line: string) => boolean;
  extended?: boolean;
};

const SECRET_PLACEHOLDER =
  /(example|placeholder|changeme|change[_-]?me|your[_-]|dummy|sample|test[_-]?|xxxx|\$\{|\{\{|process\.env|os\.environ|import\.meta\.env)/i;

const RULES: Rule[] = [
  {
    id: "private-key",
    re: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/,
    severity: "high",
    category: "security",
    message: "Private key material was added to the repository.",
  },
  {
    id: "aws-access-key",
    re: /\bAKIA[0-9A-Z]{16}\b/,
    severity: "high",
    category: "security",
    message: "A hardcoded AWS access key ID was added.",
  },
  {
    id: "github-token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    severity: "high",
    category: "security",
    message: "A GitHub token literal was added; rotate it and use a secret store.",
  },
  {
    id: "slack-token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    severity: "high",
    category: "security",
    message: "A Slack token literal was added; rotate it and use a secret store.",
  },
  {
    id: "generic-secret-literal",
    re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["']([^"']{12,})["']/i,
    severity: "medium",
    category: "security",
    message: "A hardcoded credential literal was assigned; use a secret store or environment variable.",
    accept: (m) => !SECRET_PLACEHOLDER.test(m[1] ?? ""),
  },
  {
    id: "sql-template-interpolation",
    re: /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^`"']*\$\{[^}]+\}/i,
    severity: "high",
    category: "correctness",
    message: "SQL query uses template-string interpolation; use bound parameters instead.",
    extended: true,
  },
  {
    id: "tls-verification-disabled",
    re: /rejectUnauthorized\s*:\s*false\b/,
    severity: "medium",
    category: "security",
    message: "TLS certificate verification is disabled (rejectUnauthorized: false).",
    extended: true,
  },
];

export type AnalyzerOptions = { level?: AnalyzerLevel };

/** Run built-in rules over added lines in allowed files. */
export function analyzeDiff(parsed: DiffFile[], scopedFiles: string[], opts: AnalyzerOptions = {}): Finding[] {
  const level = opts.level ?? "secrets";
  const allowed = new Set(scopedFiles);
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const added of addedDiffLines(parsed)) {
    if (!allowed.has(added.file)) continue;
    for (const rule of RULES) {
      if (rule.extended && level !== "all") continue;
      const m = rule.re.exec(added.text);
      if (!m) continue;
      if (rule.accept && !rule.accept(m, added.text)) continue;
      const key = `${added.file}:${added.line}:${rule.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        file: added.file,
        line: added.line,
        severity: rule.severity,
        category: rule.category,
        comment: `${rule.message} [${rule.id}]`,
        confidence: 0.99,
        agent: "analyzer",
        provider: "analyzer",
        model: "builtin",
      });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.comment.localeCompare(b.comment));
}

/** Compact deterministic evidence for the prompt; never includes raw code. */
export function renderAnalyzerEvidence(findings: Finding[]): string {
  if (findings.length === 0) return "";
  const rows = findings.map(
    (f) => `- ${f.file}:${f.line ?? "?"} [${f.severity}] ${f.comment}`
  );
  return `<analyzer_evidence>\n${rows.join("\n")}\n</analyzer_evidence>`;
}

/** Deterministic findings win over model findings on the same file+line in the
 * same category; other model findings are kept. Returns analyzer findings first. */
export function mergeAnalyzerFindings(modelFindings: Finding[], analyzerFindings: Finding[]): Finding[] {
  if (analyzerFindings.length === 0) return modelFindings;
  const covered = new Set(analyzerFindings.map((a) => `${a.file}:${a.line ?? -1}:${a.category}`));
  const kept = modelFindings.filter(
    (m) => !(m.line !== undefined && covered.has(`${m.file}:${m.line}:${m.category}`))
  );
  return [...analyzerFindings, ...kept];
}
