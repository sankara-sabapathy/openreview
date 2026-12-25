/**
 * Compact repo-map context (R5 slice): scans a bounded set of repository files,
 * extracts top-level symbols, ranks files by references from the changed scope
 * + same-directory proximity, and renders a token-bounded map. No parser
 * dependency, no shell, no network; reads are realpath-contained and capped.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { extractDefinedNames } from "./context.js";

export type RepoMapOptions = {
  focusFiles?: string[];
  maxChars?: number;
  maxFiles?: number;
  maxScanBytes?: number;
};

export type RepoMapResult = {
  text: string;
  filesScanned: number;
  bytesScanned: number;
  entries: number;
  truncated: boolean;
};

const MAX_FILE_BYTES = 120_000;
const SCAN_READ_CAP = 8000;

function safeRead(root: string, rel: string, cap = MAX_FILE_BYTES): string | null {
  try {
    const realRoot = realpathSync(path.resolve(root));
    const real = realpathSync(path.resolve(root, rel));
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size > cap) return null;
    return readFileSync(real, "utf8").slice(0, SCAN_READ_CAP);
  } catch {
    return null;
  }
}

function dirOf(f: string): string {
  const d = path.dirname(f);
  return d === "." ? "" : d;
}

export function buildRepoMap(root: string, repoFiles: string[], opts: RepoMapOptions = {}): RepoMapResult {
  const maxChars = Math.max(0, opts.maxChars ?? 1500);
  const maxFiles = Math.max(0, Math.min(opts.maxFiles ?? 150, 1000));
  const maxBytes = Math.max(0, Math.min(opts.maxScanBytes ?? 300_000, 2_000_000));
  const focusFiles = (opts.focusFiles ?? []).filter(Boolean);
  if (maxChars === 0 || maxFiles === 0 || maxBytes === 0) {
    return { text: "", filesScanned: 0, bytesScanned: 0, entries: 0, truncated: false };
  }
  const focusText = focusFiles
    .map((f) => safeRead(root, f, 80_000) ?? "")
    .join("\n")
    .slice(0, 60_000);
  const focusDirs = new Set(focusFiles.map(dirOf));
  const focusSet = new Set(focusFiles);
  const ranked: { file: string; symbols: string[]; score: number }[] = [];
  let filesScanned = 0;
  let bytesScanned = 0;
  let truncated = false;
  for (const file of repoFiles) {
    if (focusSet.has(file)) continue;
    if (filesScanned >= maxFiles || bytesScanned >= maxBytes) {
      truncated = true;
      break;
    }
    const content = safeRead(root, file);
    if (content === null) continue;
    filesScanned++;
    bytesScanned += Buffer.byteLength(content, "utf8");
    const symbols = extractDefinedNames(content, 12);
    if (symbols.length === 0) continue;
    let refs = 0;
    for (const s of symbols) {
      if (new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(focusText)) refs++;
    }
    const sameDir = focusDirs.has(dirOf(file)) ? 2 : 0;
    const score = refs * 10 + sameDir + Math.min(symbols.length, 5) * 0.1;
    ranked.push({ file, symbols, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const lines: string[] = [];
  let used = 0;
  let entries = 0;
  for (const e of ranked) {
    const line = `- ${e.file}: ${e.symbols.join(", ")}`;
    if (used + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
    entries++;
  }
  const text = lines.length > 0 ? `<repo_map>\n${lines.join("\n")}\n</repo_map>` : "";
  return { text: text.length <= maxChars ? text : text.slice(0, maxChars), filesScanned, bytesScanned, entries, truncated };
}
