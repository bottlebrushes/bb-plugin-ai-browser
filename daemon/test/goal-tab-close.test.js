// Tabs and popups closing around a goal's end, over real CDP sockets: a throw in
// a socket's close handler is an uncaught exception that kills the daemon.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { scopedGoal } from "../lifecycle.js";

process.env.PATCHRIGHT_PORT = String(39900 + Math.floor(Math.random() * 90));
const { BrowserSession, server } = await import("../server.js");

let cdp;
const pages = new Map();
before(async () => {
  cdp = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cdp.on("connection", (socket, req) => {
    pages.set(req.url.slice(1), socket);
    socket.on("message", (raw) => socket.send(JSON.stringify({ id: JSON.parse(raw).id, result: {} })));
  });
  await once(cdp, "listening");
});
after(() => {
  for (const socket of cdp.clients) socket.terminate();
  cdp.close();
  server.close();
});

const browser = {
  createdTargetIds: new Set(),
  async cdp(method, { targetId }) {
    if (method === "Target.closeTarget") pages.get(targetId)?.terminate();
    return {};
  },
  async cleanTargets() { await sleep(50); },
  async stopIfEmpty() {},
};

async function openTab(id, opener) {
  const tab = new BrowserSession({
    browser, tabId: id, threadId: "thr_test", targetId: id,
    wsUrl: `ws://127.0.0.1:${cdp.address().port}/${id}`,
    initialUrl: "about:blank", adopt: true, preservePage: true,
  });
  if (opener) {
    tab.scope = opener.scope;
    tab.scope.popups.add(tab);
    tab.goal = opener.goal;
    tab.goal.sessions.add(tab);
  }
  await tab.connect();
  return tab;
}

function startGoal(tab) {
  tab.goal = { abortCause: null, sessions: new Set([tab]) };
  return tab.goal;
}
// What runGoal does when the runner exits.
function endRunner(goal) {
  for (const owned of goal.sessions) owned.goal = null;
  goal.sessions.clear();
}
async function dropSocket(tab) {
  const closed = once(tab.ws, "close");
  pages.get(tab.targetId).terminate();
  await closed;
}

test("ai-browser.GOAL.6 cleaning up a popup after the runner exits keeps the daemon and the result", async () => {
  const tab = await openTab("cleanup");
  const abort = new AbortController();
  const result = await scopedGoal(tab, false, abort, async () => {
    const goal = startGoal(tab);
    await openTab("cleanup-popup", tab);
    endRunner(goal);
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(abort.signal.aborted, false);
  assert.equal(tab.closed, false);
  await tab.close();
});

test("ai-browser.GOAL.6 a popup that closes itself does not stop the running goal", async () => {
  const tab = await openTab("oauth");
  const abort = new AbortController();
  await scopedGoal(tab, false, abort, async () => {
    const goal = startGoal(tab);
    const popup = await openTab("oauth-popup", tab);
    await dropSocket(popup);
    await popup.close(); // Target.targetDestroyed
    assert.equal(abort.signal.aborted, false);
    assert.equal(goal.abortCause, null);
    assert.deepEqual([...goal.sessions], [tab]);
    assert.equal(tab.scope.popups.size, 0);
    endRunner(goal);
  });
  await tab.close();
});

test("ai-browser.GOAL.3 losing the goal's own tab aborts it with a cause, also during extraction", async () => {
  for (const extracting of [false, true]) {
    const tab = await openTab(`own-${extracting}`);
    const abort = new AbortController();
    await scopedGoal(tab, false, abort, async () => {
      const goal = startGoal(tab);
      if (extracting) endRunner(goal);
      await dropSocket(tab);
      assert.equal(abort.signal.reason, "tab closed");
      if (!extracting) assert.equal(goal.abortCause, "tab closed");
    });
    await tab.close();
  }
});

test("ai-browser.GOAL.10 a goal ending keeps its tab, and a tab close is logged with its cause", async () => {
  const tab = await openTab("logged-close");
  await scopedGoal(tab, false, new AbortController(), async () => endRunner(startGoal(tab)));
  assert.equal(tab.closed, false, "the goal's end leaves the tab open");
  await tab.close("idle for 10 minutes");
  const log = fs.readFileSync(path.join(os.homedir(), ".patchright-browser", "daemon.log"), "utf8").trim().split("\n");
  const entry = log.map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .reverse().find((e) => e?.event === "tab.close" && e.tabId === "logged-close");
  assert.equal(entry?.reason, "idle for 10 minutes");
  assert.equal(entry?.threadId, "thr_test");
});
