import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { readFileRange, findCallers, findTests, collectFindingEvidence } from "./tools.js";
import type { Finding } from "./providers.js";

describe("bounded read-only verification tools (M6)", () => {
  let root: string;
  let outside: string;
  before(() => {
    root = mkdtempSync(path.join(tmpdir(), "or-tools-"));
    outside = mkdtempSync(path.join(tmpdir(), "or-tools-out-"));
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "tests"));
    writeFileSync(path.join(root, "src", "a.ts"), [
      "import { helper } from './b';",
      "export function risky(id: string) {",
      "  const sql = `SELECT * FROM users WHERE id = ${id}`;",
      "  return run(sql);",
      "}",
    ].join("\n"));
    writeFileSync(path.join(root, "src", "b.ts"), "import { risky } from './a';\nexport function helper() { return risky('1'); }\n");
    writeFileSync(path.join(root, "tests", "a.test.ts"), "import { risky } from '../src/a';\n");
    writeFileSync(path.join(outside, "secret.ts"), "TOP-SECRET-OUTSIDE\n");
    try {
      symlinkSync(path.join(outside, "secret.ts"), path.join(root, "src", "leak.ts"));
    } catch {
      // symlinks may be unavailable; safeRead still rejects via realpath when present
    }
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("reads numbered ranges around a line, capped in size", () => {
    const r = readFileRange(root, "src/a.ts", 3, { readRadius: 1, maxReadChars: 500 })!;
    assert.match(r, /^2: /);
    assert.match(r, /3:   const sql/);
    assert.match(r, /4: /);
    assert.ok(!r.includes("1: import"));
    const tiny = readFileRange(root, "src/a.ts", 3, { maxReadChars: 200 })!;
    assert.ok(tiny.length <= 220, `expected bounded read, got ${tiny.length} chars`);
  });

  it("refuses traversal and symlink escapes", () => {
    assert.equal(readFileRange(root, "../" + path.basename(outside) + "/secret.ts", 1), null);
    assert.equal(readFileRange(root, path.join(outside, "secret.ts"), 1), null);
    assert.equal(readFileRange(root, "src/leak.ts", 1), null);
  });

  it("finds bounded caller excerpts and tests, excluding the changed file", () => {
    const callers = findCallers(root, ["src/a.ts", "src/b.ts", "tests/a.test.ts"], ["helper"], "src/a.ts", { maxCallers: 1 });
    assert.equal(callers.length, 1);
    assert.match(callers[0], /callers of helper in tests\/a\.test\.ts|callers of helper in src\/b\.ts/);
    assert.equal(findCallers(root, ["src/a.ts"], ["helper"], "src/a.ts").length, 0);
    assert.deepEqual(findTests(["src/a.ts", "tests/a.test.ts", "tests/other.test.ts"], "src/a.ts", { maxTests: 3 }), ["tests/a.test.ts"]);
  });

  it("builds one bounded evidence bundle from file/caller/test tools", () => {
    const f: Finding = {
      file: "src/a.ts", line: 3, severity: "high", category: "security", comment: "SQL injection",
      confidence: 0.9, agent: "main", provider: "p", model: "m",
    };
    const e = collectFindingEvidence(root, ["src/a.ts", "src/b.ts", "tests/a.test.ts"], f, "V1", {
      maxReadChars: 600, maxCallers: 1, maxScanFiles: 10, maxScanBytes: 50_000, maxTests: 2,
    });
    assert.equal(e.id, "V1");
    assert.ok(e.excerpts.some((x) => x.includes("src/a.ts around line 3") && x.includes("SELECT * FROM users")));
    assert.ok(e.excerpts.some((x) => x.includes("callers of")));
    assert.ok(e.excerpts.some((x) => x.includes("related test files")));
    assert.ok(!e.excerpts.join("\n").includes("TOP-SECRET-OUTSIDE"));
  });
});
