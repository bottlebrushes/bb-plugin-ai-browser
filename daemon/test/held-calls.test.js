import assert from "node:assert/strict";
import { test } from "node:test";
import { ask } from "../claude.js";
import { HeldCalls } from "../held-calls.js";

const request = { model: "claude", content: [] };

test("ai-browser.FIX.4-1 an unanswered call goes to every server that doesn't have it, and only its first answer counts", async () => {
  const held = new HeldCalls();
  const reply = ask({ held }, request);
  const { call } = await held.collect([], 0);
  assert.deepEqual(call.request, request);
  assert.equal((await held.collect([call.callId], 0)).call, null, "the server running it isn't given it twice");
  assert.equal((await held.collect([], 0)).call.callId, call.callId, "a restarted server gets it again");
  assert.equal(held.answer(call.callId, { reply: { output: 1 } }), true);
  assert.equal(held.answer(call.callId, { reply: { output: 2 } }), false);
  assert.deepEqual(await reply, { output: 1 });
  assert.equal((await held.collect([], 0)).call, null);
});

test("ai-browser.SERVER.3 a waiting server gets a call as it is made, one at a time, and a failed call names its error", async () => {
  const held = new HeldCalls();
  const collecting = held.collect([], 60_000);
  const first = held.ask({ n: 1 });
  const second = held.ask({ n: 2 });
  const { call } = await collecting;
  assert.equal(call.request.n, 1);
  assert.equal((await held.collect([call.callId], 0)).call.request.n, 2);
  held.answer(call.callId, { error: "no account" });
  await assert.rejects(first, /no account/);
  held.end("cancelled");
  await assert.rejects(second, /the goal ended: cancelled/);
});

test("ai-browser.FIX.4-1 the end of a goal frees its waiting server and refuses further calls; a caller that stops waiting takes its call along", async () => {
  const held = new HeldCalls();
  const stopped = new AbortController();
  const dropped = held.ask(request, stopped.signal);
  stopped.abort(new Error("the budget is used up"));
  await assert.rejects(dropped, /budget is used up/);
  const collecting = held.collect([], 60_000);
  held.end("it has its result");
  assert.deepEqual(await collecting, { ended: true, call: null });
  await assert.rejects(held.ask(request), /the goal ended/);
  assert.deepEqual(await held.collect([], 60_000), { ended: true, call: null });
});

test("ai-browser.FIX.4-1 a server that goes away while it waits frees its place", async () => {
  const held = new HeldCalls();
  const gone = new AbortController();
  const collecting = held.collect([], 60_000, gone.signal);
  gone.abort();
  assert.deepEqual(await collecting, { ended: false, call: null });
});
