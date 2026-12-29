// Run: node --experimental-strip-types --test test/*.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import { daemonEnvironment, ModelProxy } from "../hostproxy.ts";
import { resolveTarget, serverOnlyRefusal, SERVER_TAB_SUFFIX, type RoutingSdk } from "../routing.ts";
import { isUnknownGoalError } from "../server.ts";

function fakeSdk(machines: Record<string, string | null>, calls: string[] = []): RoutingSdk {
  return {
    async threadEnvironment(threadId) {
      calls.push(`thread ${threadId}`);
      if (threadId === "thr_gone") throw Object.assign(new Error("Thread not found"), { status: 404 });
      return `env_${threadId}`;
    },
    async environmentHost(environmentId) {
      calls.push(`env ${environmentId}`);
      return `host_${environmentId.slice(4)}`;
    },
    async hostProvider(hostId) {
      calls.push(`host ${hostId}`);
      return machines[hostId] ?? null;
    },
  };
}

const sdk = fakeSdk({ host_thr_box: "boat", host_thr_mac: null, host_thr_devbox: "boxes-dev" });

test("ai-browser.BOX.1 a selected thread on a boat box runs its browser on that box", async () => {
  const on = await resolveTarget(sdk, { boxBrowser: "on", boxBrowserThreads: "" }, "thr_box");
  assert.deepEqual([on.kind, on.kind === "box" && on.hostId], ["box", "host_thr_box"]);
  const listed = await resolveTarget(sdk, { boxBrowser: "threads", boxBrowserThreads: "thr_other, thr_box" }, "thr_box");
  assert.equal(listed.kind, "box");
});

test("ai-browser.BOX.2 every other thread uses the bb server's browser", async () => {
  const calls: string[] = [];
  const quiet = fakeSdk({ host_thr_box: "boat" }, calls);
  assert.equal((await resolveTarget(quiet, { boxBrowser: "off", boxBrowserThreads: "thr_box" }, "thr_box")).kind, "server");
  assert.deepEqual(calls, [], "off reads no machine");
  assert.equal((await resolveTarget(sdk, { boxBrowser: "threads", boxBrowserThreads: "thr_other" }, "thr_box")).kind, "server");
  assert.equal((await resolveTarget(sdk, { boxBrowser: "on", boxBrowserThreads: "" }, "thr_mac")).kind, "server");
  assert.equal((await resolveTarget(sdk, { boxBrowser: "on", boxBrowserThreads: "" }, "thr_devbox")).kind, "server");
  assert.equal((await resolveTarget(sdk, { boxBrowser: "on", boxBrowserThreads: "" }, undefined)).kind, "server");
  const unreadable = await resolveTarget(sdk, { boxBrowser: "on", boxBrowserThreads: "" }, "thr_gone");
  assert.equal(unreadable.kind, "server");
  assert.match(unreadable.reason, /could not be read: Thread not found/);
});

test("ai-browser.SERVER.1 a --where=server tab stays on the bb server, and arming a box tab is refused naming --where=server", async () => {
  const settings = { boxBrowser: "on" as const, boxBrowserThreads: "" };
  assert.equal((await resolveTarget(sdk, settings, "thr_box", { where: "server" })).kind, "server");
  assert.equal((await resolveTarget(sdk, settings, "thr_box", { tabId: `thr_box:tab-1${SERVER_TAB_SUFFIX}` })).kind, "server");
  assert.equal((await resolveTarget(sdk, settings, "thr_box", { tabId: "thr_box:tab-1" })).kind, "box");
  const box = await resolveTarget(sdk, settings, "thr_box");
  assert.match(serverOnlyRefusal("passkey", box) ?? "", /--where=server/);
  assert.match(serverOnlyRefusal("totp", box) ?? "", /--where=server/);
  assert.match(serverOnlyRefusal("secrets", box) ?? "", /vault secret.*--where=server/);
  assert.equal(serverOnlyRefusal("totp", { kind: "server", reason: "" }), null);
});
test("ai-browser.FIX.1 logs for a server goal fall back after a box reports Unknown goal", () => {
  assert.equal(isUnknownGoalError(new Error("Unknown goal")), true);
  assert.equal(isUnknownGoalError(new Error("Unknown or expired goal")), true);
  assert.equal(isUnknownGoalError(new Error("permission denied")), false);
});

test("ai-browser.BOX.7 the box daemon gets no guardian proxy, placeholder or model credential", () => {
  const env = daemonEnvironment({
    PATH: "/usr/bin", HOME: "/home/user",
    HTTPS_PROXY: "http://guardian:3128", http_proxy: "http://guardian:3128", NO_PROXY: "localhost",
    GUARDIAN_BOX_TOKEN: "x", GH_TOKEN: "guardian-github", ANTHROPIC_API_KEY: "sk-ant", CLAUDE_CODE_OAUTH_TOKEN: "t",
  });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/user" });
});

async function post(url: string, token: string, body: string) {
  const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
  return { status: res.status, body: await res.text() };
}

test("ai-browser.SERVER.3 a box goal's model call reaches the server only through its goal token, and stops with it", async () => {
  const proxy = new ModelProxy();
  await proxy.start();
  try {
    const token = "a".repeat(64);
    proxy.register(token);
    const reply = post(`${proxy.baseUrl(token)}/ask`, token, '{"model":"claude"}');
    const pumped = await proxy.pump(token, 5000);
    assert.equal(pumped.known, true);
    assert.equal(pumped.calls.length, 1);
    const [call] = pumped.calls;
    assert.equal(call.body, '{"model":"claude"}');
    assert.deepEqual(Object.keys(call).sort(), ["body", "callId"], "the box's token is not forwarded");
    assert.equal(proxy.answer(token, call.callId, { status: 200, body: '{"id":"msg"}' }), true);
    assert.deepEqual(await reply, { status: 200, body: '{"id":"msg"}' });

    // Another goal's token, or none, is refused without reaching the server.
    assert.equal((await post(`${proxy.baseUrl(token)}/ask`, "b".repeat(64), "{}")).status, 401);
    assert.equal((await proxy.pump(token, 0)).calls.length, 0);

    // A revoked token ends the waiting call and refuses new ones.
    const waiting = post(`${proxy.baseUrl(token)}/ask`, token, "{}");
    await proxy.pump(token, 5000);
    assert.equal(proxy.revoke(token), true);
    assert.equal((await waiting).status, 401);
    assert.equal((await post(`${proxy.baseUrl(token)}/ask`, token, "{}")).status, 401);
    assert.deepEqual(await proxy.pump(token, 0), { known: false, calls: [] });
  } finally {
    await proxy.stop();
  }
});

test("ai-browser.SERVER.3 a pump waits for a call and returns as soon as one arrives", async () => {
  const proxy = new ModelProxy();
  await proxy.start();
  try {
    const token = "c".repeat(64);
    proxy.register(token);
    const started = Date.now();
    const pumping = proxy.pump(token, 10_000);
    const reply = post(`${proxy.baseUrl(token)}/ask`, token, "{}");
    const pumped = await pumping;
    assert.ok(Date.now() - started < 5000);
    proxy.answer(token, pumped.calls[0].callId, { status: 529, body: "{}" });
    assert.equal((await reply).status, 529);
    const empty = Date.now();
    assert.deepEqual((await proxy.pump(token, 200)).calls, []);
    assert.ok(Date.now() - empty >= 150);
  } finally {
    await proxy.stop();
  }
});

test("ai-browser.FIX.4 a running box goal survives a host proxy restart", async () => {
  const dir = await fs.mkdtemp(`${os.tmpdir()}/ai-browser-proxy-`);
  const token = "d".repeat(64);
  const first = new ModelProxy(dir);
  await first.start();
  first.register(token);
  await first.stop();

  const second = new ModelProxy(dir);
  await second.start();
  try {
    const reply = post(`${second.baseUrl(token)}/ask`, token, '{"model":"claude"}');
    const pumped = await second.pump(token, 5000);
    assert.equal(pumped.known, true);
    assert.equal(pumped.calls.length, 1);
    assert.equal(second.answer(token, pumped.calls[0].callId, { status: 200, body: '{"id":"msg"}' }), true);
    assert.deepEqual(await reply, { status: 200, body: '{"id":"msg"}' });
  } finally {
    await second.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
