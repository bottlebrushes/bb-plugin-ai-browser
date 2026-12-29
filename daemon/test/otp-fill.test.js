// fillOneTimeCode on fixture pages in a real headless Chrome: picks the OTP
// field over look-alikes, types with real key events, handles split boxes.
// Needs a local Chrome; skipped when none is found.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { PageDriver } from "../goal.js";
import { fillOneTimeCode } from "../totp.js";

const CHROME = [
  process.env.AI_BROWSER_TEST_CHROME,
  path.join(os.homedir(), ".patchright-browser/google-chrome/opt/google/chrome/chrome"),
  "/usr/bin/google-chrome",
].find((p) => p && fs.existsSync(p));

const PAGES = {
  single: `<!doctype html><body>
    <label>Email <input id="email" type="email" name="email" value="me@example.com"></label>
    <label>Promo code <input id="promo" name="promo_code" maxlength="6" inputmode="numeric"></label>
    <form><label for="otp">Authentication code</label>
      <input id="otp" name="otp" inputmode="numeric" maxlength="6" autocomplete="off">
      <button>Verify</button></form>
    <script>
      window.inputEvents = 0;
      document.getElementById("otp").addEventListener("input", () => window.inputEvents++);
    </script></body>`,
  split: `<!doctype html><body><p>Enter the 6-digit code</p>
    <div id="boxes">${Array.from({ length: 6 }, (_, i) => `<input aria-label="Digit ${i + 1}" maxlength="1" inputmode="numeric">`).join("")}</div>
    <script>
      const boxes = [...document.querySelectorAll("#boxes input")];
      boxes.forEach((box, i) => box.addEventListener("input", () => { if (box.value && boxes[i + 1]) boxes[i + 1].focus(); }));
    </script></body>`,
  none: `<!doctype html><body><label>Email <input type="email" name="email"></label>
    <label>Password <input type="password" name="password"></label></body>`,
  splitStatic: `<!doctype html><body><p>Code</p>
    <div>${Array.from({ length: 6 }, (_, i) => `<input aria-label="Digit ${i + 1}" maxlength="1">`).join("")}</div></body>`,
};

let chrome;
let dir;
let ws;
let driver;
let session;
const port = 39900 + Math.floor(Math.random() * 300);

async function open(name) {
  await session.sendCdp("Page.navigate", { url: `file://${dir}/${name}.html` });
  await sleep(400);
  driver.resetTarget();
}

const evaluate = async (expression) => (await session.sendCdp("Runtime.evaluate", { expression, returnByValue: true })).result.value;

before(async () => {
  if (!CHROME) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-otp-"));
  for (const [name, html] of Object.entries(PAGES)) fs.writeFileSync(path.join(dir, `${name}.html`), html);
  chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}/profile`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json()).catch(() => null);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  const opened = Promise.withResolvers();
  ws.once("open", opened.resolve);
  await opened.promise;
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.on("message", (m) => {
    const d = JSON.parse(m);
    if (d.id && pending.has(d.id)) {
      const { resolve, reject } = pending.get(d.id);
      pending.delete(d.id);
      d.error ? reject(new Error(d.error.message)) : resolve(d.result);
    } else for (const l of listeners) l(d);
  });
  session = {
    currentWidth: 600,
    currentHeight: 900,
    sendCdp: (method, params = {}, _timeout, sessionId) => {
      const reply = Promise.withResolvers();
      pending.set(++id, reply);
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return reply.promise;
    },
    onEvent: (cb) => listeners.push(cb),
  };
  await session.sendCdp("Emulation.setDeviceMetricsOverride", { width: 600, height: 900, deviceScaleFactor: 1, mobile: false });
  await session.sendCdp("Page.enable");
  driver = new PageDriver(session);
});

after(() => {
  ws?.close();
  chrome?.kill();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("types the code into the OTP field, not the email or promo field", { skip: !CHROME }, async () => {
  await open("single");
  const result = await fillOneTimeCode(driver, "042917");
  assert.deepEqual(result, { filled: true, fields: 1 });
  assert.equal(await evaluate(`document.getElementById("otp").value`), "042917");
  assert.equal(await evaluate(`document.getElementById("promo").value`), "");
  assert.equal(await evaluate(`document.getElementById("email").value`), "me@example.com");
  assert.equal(await evaluate("window.inputEvents"), 6);
});

test("replaces a stale code already in the field", { skip: !CHROME }, async () => {
  await open("single");
  await fillOneTimeCode(driver, "111111");
  assert.deepEqual(await fillOneTimeCode(driver, "222222"), { filled: true, fields: 1 });
  assert.equal(await evaluate(`document.getElementById("otp").value`), "222222");
});

test("fills split single-digit boxes", { skip: !CHROME }, async () => {
  await open("split");
  assert.deepEqual(await fillOneTimeCode(driver, "908172"), { filled: true, fields: 6 });
  assert.equal(await evaluate(`[...document.querySelectorAll("#boxes input")].map((b) => b.value).join("")`), "908172");
});

test("reports a page without an OTP field instead of typing elsewhere", { skip: !CHROME }, async () => {
  await open("none");
  const result = await fillOneTimeCode(driver, "123456");
  assert.equal(result.filled, false);
  assert.match(result.reason, /No one-time-code field/);
  assert.ok(!JSON.stringify(result).includes("123456"));
  assert.equal(await evaluate(`[...document.querySelectorAll("input")].every((i) => !i.value)`), true);
});

test("fills split boxes that do not advance focus by themselves", { skip: !CHROME }, async () => {
  await open("splitStatic");
  assert.deepEqual(await fillOneTimeCode(driver, "314159"), { filled: true, fields: 6 });
  assert.equal(await evaluate(`[...document.querySelectorAll("input")].map((b) => b.value).join("")`), "314159");
});
