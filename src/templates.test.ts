import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigLoose, mergeConfigs, resolveExtends } from "./templates.js";
import { parseConfig } from "./config.js";

describe("extends keeps template defaults the child did not set", () => {
  it("a child key in defaults/global_verdict does not reset the template's others", () => {
    const tpl = parseConfigLoose({ defaults: { max_diff_chars: 40000, profile: "quiet" }, global_verdict: { strategy: "majority" } });
    const child = parseConfigLoose({ defaults: { lang: "fr" }, global_verdict: { sticky_comment: false } });
    const merged = mergeConfigs(tpl, child) as any;
    assert.equal(merged.defaults.max_diff_chars, 40000);
    assert.equal(merged.defaults.profile, "quiet");
    assert.equal(merged.defaults.lang, "fr");
    assert.equal(merged.global_verdict.strategy, "majority");
    assert.equal(merged.global_verdict.sticky_comment, false);
  });

  it("end to end: extending a local template, schema defaults still fill the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "or-tpl-"));
    writeFileSync(
      join(dir, "base.yml"),
      "version: 1\ndefaults:\n  max_diff_chars: 40000\nreviews:\n  - id: r\n    main: { provider: p, instructions: i }\n"
    );
    const { merged } = await resolveExtends(["./base.yml"], { actionDir: dir, configDir: dir, env: {} });
    const child = parseConfigLoose({ version: 1, defaults: { ignore: ["*.lock"] }, providers: { p: { model: "m" } } });
    const cfg = parseConfig(mergeConfigs(merged, child));
    assert.equal(cfg.defaults.max_diff_chars, 40000);
    assert.deepEqual(cfg.defaults.ignore, ["*.lock"]);
    assert.equal(cfg.defaults.max_runtime_s, 1200);
  });

  it("still rejects a template with a wrongly typed field", () => {
    assert.throws(() => parseConfigLoose({ defaults: { max_diff_chars: "lots" } }));
  });
});
