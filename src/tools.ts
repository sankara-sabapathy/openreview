/**
 * Bounded read-only verification tools (M6). Pure filesystem reads inside the
 * repository root: no shell, no network, no code execution. Every read is
 * contained by realpath, capped in size, and scans have explicit file/byte caps.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import type { Finding } from "./providers.js";
import { extractDefinedNames } from "./context.js";

export type ToolCaps = {
  readRadius?: number;
  maxReadChars?: number;
  maxScanFiles?: number;
  maxScanBytes?: number;
  maxCallers?: number;
  maxTests?: number;
};

const MAX_FILE_BYTES = 200_000;

function safeRead(root: string, rel: string): string | null {
  try {
    const realRoot = realpathSync(path.resolve(root));
    const real = realpathSync(path.resolve(root, rel));
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync(real, "utf8");
  } catch {
    return null;
  }
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "\n...[truncated]" : s;
}

function numbered(lines: string[], from: number, to: number): string {
  const out: string[] = [];
  for (let i = from; i < to && i < lines.length; i++) out.push(`${i + 1}: ${lines[i]}`);
  return out.join("\n");
}

/** Lines around a finding (or the file header when no line is known). */
export function readFileRange(
  root: string,
  file: string,
  line: number | undefined,
  caps: ToolCaps = {}
): string | null {
  const content = safeRead(root, file);
  if (content === null) return null;
  const lines = content.split(/\r?\n/);
  const radius = Math.max(0, Math.min(caps.readRadius ?? 12, 100));
  const from = line && line > 0 ? Math.max(0, line - 1 - radius) : 0;
  const to = line && line > 0 ? Math.min(lines.length, line + radius) : Math.min(lines.length, 30);
  return clip(numbered(lines, from, to), Math.max(200, caps.maxReadChars ?? 2200));
}

/** Bounded grep for call sites of symbols defined in the changed file. */
export function findCallers(
  root: string,
  repoFiles: string[],
  symbols: string[],
  skipFile: string,
  caps: ToolCaps = {}
): string[] {
  const maxFiles = Math.max(0, Math.min(caps.maxScanFiles ?? 120, 500));
  const maxBytes = Math.max(0, Math.min(caps.maxScanBytes ?? 300_000, 2_000_000));
  const maxCallers = Math.max(0, Math.min(caps.maxCallers ?? 3, 10));
  if (symbols.length === 0 || maxCallers === 0) return [];
  const out: string[] = [];
  let scannedBytes = 0;
  let scannedFiles = 0;
  for (const name of symbols.slice(0, 8)) {
    if (out.length >= maxCallers) break;
    const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    for (const f of repoFiles) {
      if (f === skipFile) continue;
      if (scannedFiles >= maxFiles || scannedBytes >= maxBytes || out.length >= maxCallers) return out;
      const content = safeRead(root, f);
      if (content === null) continue;
      scannedFiles++;
      scannedBytes += Buffer.byteLength(content, "utf8");
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trimStart();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("#")) continue;
        if (!word.test(lines[i])) continue;
        const from = Math.max(0, i - 3);
        const to = Math.min(lines.length, i + 4);
        out.push(`--- callers of ${name} in ${f} ---\n${clip(numbered(lines, from, to), 900)}`);
        break;
      }
    }
  }
  return out;
}

export function findTests(repoFiles: string[], file: string, caps: ToolCaps = {}): string[] {
  const max = Math.max(0, Math.min(caps.maxTests ?? 5, 20));
  if (max === 0) return [];
  const base = path.basename(file).replace(/\.[^.]+$/, "");
  if (!base) return [];
  const re = new RegExp(`(?:^|[/._-])${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[/._-]|$).*(?:test|spec)|(?:test|spec).*${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
  return repoFiles.filter((f) => f !== file && re.test(f)).slice(0, max);
}

export type FindingEvidence = {
  id: string;
  file: string;
  line?: number;
  severity: string;
  comment: string;
  excerpts: string[];
};

/** Collect bounded evidence for one finding using read/caller/test tools. */
export function collectFindingEvidence(
  root: string,
  repoFiles: string[],
  finding: Finding,
  id: string,
  caps: ToolCaps = {}
): FindingEvidence {
  const excerpts: string[] = [];
  const content = safeRead(root, finding.file);
  if (content !== null) {
    const range = readFileRange(root, finding.file, finding.line, caps);
    if (range) excerpts.push(`--- ${finding.file} around line ${finding.line ?? "?"} ---\n${range}`);
    const symbols = extractDefinedNames(content, 6);
    excerpts.push(...findCallers(root, repoFiles, symbols, finding.file, caps));
  }
  const tests = findTests(repoFiles, finding.file, caps);
  if (tests.length > 0) excerpts.push(`--- related test files ---\n${tests.map((t) => `- ${t}`).join("\n")}`);
  return {
    id,
    file: finding.file,
    line: finding.line,
    severity: finding.severity,
    comment: finding.comment,
    excerpts,
  };
}
