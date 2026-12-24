import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFailure } from "./main.js";
import { parseConfig } from "./config.js";

const defaults = { fail_check_on_request_changes: false, fail_check_on_no_review: true };

test("a run that reviewed nothing fails the check", () => {
  assert.match(checkFailure("comment", "error", defaults)!, /nothing was reviewed/);
});

test("a repo can keep the check green when nothing was reviewed", () => {
  assert.equal(checkFailure("comment", "error", { ...defaults, fail_check_on_no_review: false }), undefined);
});

test("reviewed and partial runs stay green by default", () => {
  assert.equal(checkFailure("request_changes", "ok", defaults), undefined);
  assert.equal(checkFailure("comment", "partial", defaults), undefined);
});

test("request_changes still fails the check when opted in", () => {
  const opts = { ...defaults, fail_check_on_request_changes: true };
  assert.match(checkFailure("request_changes", "ok", opts)!, /request_changes/);
});

test("opting out of the no-review failure still honours request_changes", () => {
  const opts = { fail_check_on_request_changes: true, fail_check_on_no_review: false };
  assert.match(checkFailure("request_changes", "error", opts)!, /request_changes/);
});

test("fail_check_on_no_review is on unless a config turns it off", () => {
  const config = parseConfig({
    version: 1,
    providers: { p: { kind: "opencode", model: "m", key_from: "secrets.K" } },
    reviews: [{ id: "r", if_paths: ["**"], main: { provider: "p", instructions: "x" } }],
  });
  assert.equal(config.global_verdict.fail_check_on_no_review, true);
});
