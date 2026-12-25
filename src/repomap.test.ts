import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { buildRepoMap } from "./repomap.js";

describe("compact repo map (R5 slice)", () => {
  let root: string;
  let outside: string;
  before(() => {
    root = mkdtempSync(path.join(tmpdir(), "or-map-"));
    outside = mkdtempSync(path.join(tmpdir(), "or-map-out-"));
    mkdirSync(path.join(root, "src", "util"), { recursive: true });
    writeFileSync(path.join(root, "src", "feature.ts"), "import { formatName } from './util/format';\nexport function feature() { return formatName('x'); }\n");
    writeFileSync(path.join(root, "src", "util", "format.ts"), "export function formatName(s: string) { return s; }\nexport function helper() {}\n");
    writeFileSync(path.join(root, "src", "unrelated.ts"), "export function unrelatedThing() { return 1; }\n");
    writeFileSync(path.join(root, "src", "nearby.ts"), "export const nearbyConst = 1;\n");
    writeFileSync(path.join(outside, "secret.ts"), "export function secretOutside() {}\n");
    try {
      symlinkSync(path.join(outside, "secret.ts"), path.join(root, "src", "leak.ts"));
    } catch {
      // symlink optional
    }
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("ranks referenced files first and excludes focus files / symlink escapes", () => {
    const files = ["src/feature.ts", "src/util/format.ts", "src/unrelated.ts", "src/nearby.ts", "src/leak.ts"];
    const r = buildRepoMap(root, files, { focusFiles: ["src/feature.ts"], maxChars: 1500 });
    assert.match(r.text, /<repo_map>/);
    assert.match(r.text, /src\/util\/format\.ts: formatName, helper/);
    assert.ok(r.text.indexOf("src/util/format.ts") < r.text.indexOf("src/unrelated.ts"));
    assert.ok(!r.text.includes("src/feature.ts"));
    assert.ok(!r.text.includes("secretOutside"));
    assert.ok(!r.text.includes("leak.ts"));
    assert.equal(r.entries, 3);
  });

  it("respects the char budget and can be disabled with 0", () => {
    const files = ["src/feature.ts", "src/util/format.ts", "src/unrelated.ts", "src/nearby.ts"];
    assert.equal(buildRepoMap(root, files, { focusFiles: ["src/feature.ts"], maxChars: 0 }).text, "");
    const tiny = buildRepoMap(root, files, { focusFiles: ["src/feature.ts"], maxChars: 70 });
    assert.ok(tiny.text.length <= 70);
    assert.equal(tiny.truncated, true);
    assert.ok(tiny.entries < 3);
  });
});
