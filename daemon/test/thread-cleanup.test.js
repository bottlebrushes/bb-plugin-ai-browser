import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

const chrome = process.env.AI_BROWSER_TEST_CHROME || path.join(os.homedir(), ".patchright-browser/google-chrome/opt/google/chrome/chrome");

test("thread shutdown, cap, read refresh and stale runner cleanup use real Chrome targets", { skip: !fs.existsSync(chrome) }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-test-"));
  const port = 48000 + Math.floor(Math.random() * 5000);
  Object.assign(process.env, { HOME: home, PATCHRIGHT_PORT: String(port), CHROME_BIN: chrome, AI_BROWSER_TZ: "UTC", AI_BROWSER_MAX_TABS: "2" });
  const { server } = await import("../server.js");
  if (!server.listening) await once(server, "listening");
  const token = fs.readFileSync(path.join(home, ".patchright-browser/token"), "utf8").trim();
  async function request(route, body) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body ? "POST" : "GET",
      headers: { "x-ai-browser-token": token },
      body: body && JSON.stringify(body),
    });
    return response.json();
  }
  const pages = async () => (await (await fetch(`http://127.0.0.1:${port + 1}/json/list`)).json())
    .filter(target => target.type === "page").map(target => target.id).sort();
  const create = (tabId, threadId) => request("/createTab", { tabId, threadId, url: "about:blank" });
  t.after(async () => {
    for (const threadId of ["A", "B"]) await request("/closeThread", { threadId });
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const [a, duplicate] = await Promise.all([create("one", "A"), create("one", "A")]);
  assert.ok(a.targetId, a.error);
  assert.equal(duplicate.targetId, a.targetId);
  const b = await create("two", "B");
  assert.ok(b.targetId, b.error);
  assert.deepEqual(await pages(), [a.targetId, b.targetId].sort());
  assert.equal((await request("/read", { tabId: "one", threadId: "A" })).ok, true);
  const c = await create("three", "B");
  assert.deepEqual(await pages(), [a.targetId, c.targetId].sort());
  assert.equal((await request("/shutdownIfIdle", {})).stopping, false);
  const stream = await fetch(`http://127.0.0.1:${port}/screencast?threadId=A&tabId=one`, {
    headers: { "x-ai-browser-token": token }, signal: AbortSignal.timeout(5000),
  });
  await request("/closeThread", { threadId: "A" });
  assert.match(await stream.text(), /event: closed\ndata: \{\}\n\n$/);
  assert.deepEqual(await pages(), [c.targetId]);
  assert.deepEqual((await request("/owners")).threadIds, ["B"]);
  const stale = { tabId: "one", threadId: "A" };
  assert.equal((await request("/goalStep", stale)).ok, false);
  await request("/close", stale);
  assert.deepEqual(await pages(), [c.targetId]);
  await request("/close", { tabId: "three", threadId: "B" });
  assert.equal((await request("/status")).active, false);
  await assert.rejects(pages(), error => error.cause?.code === "ECONNREFUSED");
});
