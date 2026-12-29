// Run: node --experimental-strip-types --test test/daemon-health.test.ts
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { isTerminalGoalResultError, probeDaemon, waitForDaemonReady, type DaemonProbeState } from "../daemon-health.ts";

test("probeDaemon distinguishes a busy listening daemon from ECONNREFUSED", async (t) => {
  let delayMs = 300;
  const server = http.createServer((_req, res) => {
    const timer = setTimeout(() => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
    }, delayMs);
    timer.unref();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  // Stalled listening daemon -> "busy" (NOT "down").
  assert.equal(await probeDaemon(url, { timeoutMs: 80 }), "busy");

  // Once it responds within timeout -> "up".
  delayMs = 10;
  assert.equal(await probeDaemon(url, { timeoutMs: 500 }), "up");

  // Closed port -> "down" (ECONNREFUSED).
  server.close();
  await once(server, "close");
  assert.equal(await probeDaemon(url, { timeoutMs: 500 }), "down");
});

test("waitForDaemonReady does not spawn a duplicate daemon while a live daemon is busy", async () => {
  const states: DaemonProbeState[] = ["busy", "busy", "busy", "up"];
  let spawns = 0;
  let clock = 0;
  await waitForDaemonReady(
    async () => states.shift() ?? "up",
    () => { spawns++; },
    { timeoutMs: 1000, pollMs: 100, sleepImpl: async (ms) => { clock += ms; }, now: () => clock },
  );
  assert.equal(spawns, 0, "busy daemon must not trigger duplicate spawn");
});

test("waitForDaemonReady spawns once when ECONNREFUSED, or if a busy daemon later crashes", async () => {
  const downThenUp: DaemonProbeState[] = ["down", "down", "up"];
  let spawns = 0;
  let clock = 0;
  await waitForDaemonReady(
    async () => downThenUp.shift() ?? "up",
    () => { spawns++; },
    { timeoutMs: 1000, pollMs: 100, sleepImpl: async (ms) => { clock += ms; }, now: () => clock },
  );
  assert.equal(spawns, 1);

  const busyThenCrashThenUp: DaemonProbeState[] = ["busy", "down", "up"];
  spawns = 0;
  clock = 0;
  await waitForDaemonReady(
    async () => busyThenCrashThenUp.shift() ?? "up",
    () => { spawns++; },
    { timeoutMs: 1000, pollMs: 100, sleepImpl: async (ms) => { clock += ms; }, now: () => clock },
  );
  assert.equal(spawns, 1);
});

test("isTerminalGoalResultError separates permanent 4xx errors from transient stalls", () => {
  assert.equal(isTerminalGoalResultError(new Error("Unknown or expired goal")), true);
  assert.equal(isTerminalGoalResultError(new Error("Tab foo belongs to another thread")), true);
  assert.equal(isTerminalGoalResultError(new Error("HTTP 404 Not Found")), true);
  assert.equal(isTerminalGoalResultError(new Error("Timed out waiting for busy AI Browser daemon to respond")), false);
  assert.equal(isTerminalGoalResultError(new Error("fetch failed")), false);
});
