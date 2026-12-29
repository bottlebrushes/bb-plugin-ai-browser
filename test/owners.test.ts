// Run: node --experimental-strip-types --test test/owners.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ownerGoneReason } from "../routing.ts";

test("ai-browser.GOAL.1 a live thread's goals are never stopped by the owner check", () => {
  assert.equal(ownerGoneReason({ ok: true, thread: { archivedAt: null, deletedAt: null } }), null);
  assert.equal(ownerGoneReason({ ok: true, thread: {} }), null);
});

test("ai-browser.GOAL.1 a failed lookup, 404 included, is no evidence the thread is gone", () => {
  const notFound = Object.assign(new Error("Thread not found"), { status: 404, code: "NOT_FOUND" });
  assert.equal(ownerGoneReason({ ok: false, error: notFound }), null);
  assert.equal(ownerGoneReason({ ok: false, error: new DOMException("timed out", "TimeoutError") }), null);
});

test("ai-browser.GOAL.1 an archived or deleted thread's goals stop, naming why", () => {
  assert.equal(ownerGoneReason({ ok: true, thread: { archivedAt: 1, deletedAt: null } }), "thread archived");
  assert.equal(ownerGoneReason({ ok: true, thread: { archivedAt: 1, deletedAt: 2 } }), "thread deleted");
});
