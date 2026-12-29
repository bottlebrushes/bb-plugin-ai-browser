// window.prompt() answers against a real Chrome: a goal allowed irreversible
// actions answers a prompt from its promptAnswers; anything else is dismissed.
// Needs a local Chrome; the browser cases are skipped when none is found.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { answerDialog, normalizeSpec } from "../goal.js";

const CHROME = [
  process.env.AI_BROWSER_TEST_CHROME,
  path.join(os.homedir(), ".patchright-browser/google-chrome/opt/google/chrome/chrome"),
  "/usr/bin/google-chrome",
].find((p) => p && fs.existsSync(p));

const UBICLOUD = 'Are you sure to delete?\nPlease type "New Account Default" to confirm deletion';

let chrome;
let dir;
let ws;
let server;
let sendCdp;
// The goal the page's dialogs are answered for, as session.goal in server.js.
let goal = null;
// Test files run in parallel: each Chrome gets its own port range.
const port = 40500 + Math.floor(Math.random() * 300);

before(async () => {
  if (!CHROME) return;
  // Deletes only when the typed name matches, like Ubicloud's console.
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>alerts</title><script>
      function remove(message) {
        const typed = prompt(message);
        return typed === "New Account Default" ? "deleted" : \`kept:\${typed}\`;
      }
    </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-prompt-"));
  chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${port}/json/new?http://127.0.0.1:${server.address().port}/`, { method: "PUT" }).then((r) => r.json()).catch(() => null);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.once("open", resolve));
  let id = 0;
  const pending = new Map();
  sendCdp = (method, params = {}) => new Promise((resolve, reject) => {
    const myId = ++id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  ws.on("message", (m) => {
    const d = JSON.parse(m);
    if (d.id && pending.has(d.id)) {
      const { resolve, reject } = pending.get(d.id);
      pending.delete(d.id);
      d.error ? reject(new Error(d.error.message)) : resolve(d.result);
    } else if (d.method === "Page.javascriptDialogOpening") {
      // The daemon's handler (server.js): answer, then record without the answer.
      const { accept, promptText } = answerDialog(goal, d.params.type, d.params.message);
      sendCdp("Page.handleJavaScriptDialog", { accept, ...(promptText !== undefined ? { promptText } : {}) });
    }
  });
  await sendCdp("Page.enable");
  for (let i = 0; i < 50; i++) {
    const { result } = await sendCdp("Runtime.evaluate", { expression: "typeof remove", returnByValue: true });
    if (result.value === "function") break;
    await sleep(100);
  }
});

after(async () => {
  ws?.close();
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill();
    await exited;
  }
  server?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const goalFor = (spec) => {
  const s = normalizeSpec({ goal: "delete the alert", ...spec });
  return { allowIrreversible: s.allowIrreversible, promptAnswers: s.promptAnswers };
};

async function pagePrompt(message) {
  const { result } = await sendCdp("Runtime.evaluate", { expression: `remove(${JSON.stringify(message)})`, returnByValue: true });
  return result.value;
}

test("a matching promptAnswers entry answers the page's prompt()", { skip: !CHROME }, async () => {
  goal = goalFor({ allowIrreversible: true, promptAnswers: [{ match: "/type \"(New Account Default)\"/", value: "New Account Default" }] });
  assert.equal(await pagePrompt(UBICLOUD), "deleted");
  goal = goalFor({ allowIrreversible: true, secrets: { name: "New Account Default" }, promptAnswers: [{ match: "please TYPE", secret: "name" }] });
  assert.equal(await pagePrompt(UBICLOUD), "deleted");
});

test("prompts without a matching answer, or without allowIrreversible, are dismissed", { skip: !CHROME }, async () => {
  goal = goalFor({ allowIrreversible: true, promptAnswers: [{ match: "Other Alert", value: "New Account Default" }] });
  assert.equal(await pagePrompt(UBICLOUD), "kept:null");
  goal = goalFor({ allowIrreversible: true });
  assert.equal(await pagePrompt(UBICLOUD), "kept:null");
  goal = null;
  assert.equal(await pagePrompt(UBICLOUD), "kept:null");
});

test("promptAnswers is validated and needs allowIrreversible", () => {
  assert.throws(() => normalizeSpec({ goal: "g", promptAnswers: [{ match: "x", value: "y" }] }), /allowIrreversible/);
  assert.throws(() => normalizeSpec({ goal: "g", allowIrreversible: true, promptAnswers: [{ match: "x" }] }), /exactly one of value or secret/);
  assert.throws(() => normalizeSpec({ goal: "g", allowIrreversible: true, promptAnswers: [{ match: "x", secret: "missing" }] }), /secrets entry/);
  assert.throws(() => normalizeSpec({ goal: "g", allowIrreversible: true, promptAnswers: [{ match: "/(/", value: "y" }] }), /regular expression/);
  // The first matching entry wins; confirm() is still accepted without answers.
  const g = goalFor({ allowIrreversible: true, promptAnswers: [{ match: "delete", value: "first" }, { match: "delete", value: "second" }] });
  assert.deepEqual(answerDialog(g, "prompt", UBICLOUD), { accept: true, promptText: "first" });
  assert.deepEqual(answerDialog(goalFor({ allowIrreversible: true }), "confirm", "Sure?"), { accept: true });
});
