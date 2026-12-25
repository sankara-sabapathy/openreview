#!/usr/bin/env node
/**
 * Aggregate OpenReview feedback outputs across runs/artifacts.
 *
 *   node dist-src/feedback-cli.js feedback-dir/ [more.json ...]
 *   node dist-src/feedback-cli.js --json --out rollup.json feedback-dir/
 *
 * Inputs may be action `feedback` output JSON objects, `{feedback: ...}`
 * wrappers, or arrays of either. Directories are scanned recursively for
 * `.json` files, sorted for deterministic output.
 */
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { renderFeedbackRollup, rollupFeedback } from "./feedback.js";

async function listJson(path: string): Promise<string[]> {
  const info = await lstat(path);
  // Never follow symlinks: artifact dirs can contain link loops or point
  // outside the downloaded bundle.
  if (info.isSymbolicLink()) return [];
  if (info.isFile()) return path.endsWith(".json") ? [path] : [];
  if (!info.isDirectory()) return [];
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((e) => listJson(join(path, e.name)))
  );
  return nested.flat();
}

async function main() {
  const args = process.argv.slice(2);
  let json = false;
  let out = "";
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") json = true;
    else if (arg === "--out") {
      out = args[++i] ?? "";
      if (!out) throw new Error("--out requires a path");
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else paths.push(arg);
  }
  if (paths.length === 0) {
    throw new Error("Usage: feedback-cli.js [--json] [--out file] <file-or-directory> [...]");
  }
  const files = (await Promise.all(paths.map((p) => listJson(resolve(p))))).flat();
  if (files.length === 0) throw new Error("No .json feedback files found.");
  const inputs: unknown[] = [];
  let skipped = 0;
  for (const file of files) {
    try {
      inputs.push(JSON.parse(await readFile(file, "utf8")));
    } catch {
      skipped++;
    }
  }
  const rollup = rollupFeedback(inputs);
  if (rollup.runs === 0) throw new Error(`No valid feedback records found (${skipped} file(s) skipped).`);
  if (skipped > 0) console.error(`Skipped ${skipped} unreadable/invalid JSON file(s).`);
  const text = json ? JSON.stringify(rollup, null, 2) + "\n" : renderFeedbackRollup(rollup) + "\n";
  if (out) await writeFile(out, text);
  else process.stdout.write(text);
}

main().catch((e) => {
  console.error(`feedback-rollup: ${(e as Error).message}`);
  process.exit(1);
});
