import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSpec } from "../goal.js";

test("maxSubmits defaults to one and accepts positive integers", () => {
  assert.equal(normalizeSpec({ goal: "submit" }).maxSubmits, 1);
  assert.equal(normalizeSpec({ goal: "submit", maxSubmits: 2 }).maxSubmits, 2);
  assert.throws(() => normalizeSpec({ goal: "submit", maxSubmits: 0 }), /maxSubmits/);
  assert.throws(() => normalizeSpec({ goal: "submit", maxSubmits: 1.5 }), /maxSubmits/);
});
