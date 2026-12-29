// Page driver regressions on a fixture page: hit-testing under overlays and
// captcha fields/frames in the snapshot that captcha.js reads. Needs a local
// Chrome; skipped when none is found.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { PageDriver, pageHitPoint } from "../goal.js";
import { CAPTCHA_FRAMES, pageImageGridState } from "../captcha.js";

const CHROME = [
  process.env.AI_BROWSER_TEST_CHROME,
  path.join(os.homedir(), ".patchright-browser/google-chrome/opt/google/chrome/chrome"),
  "/usr/bin/google-chrome",
].find((p) => p && fs.existsSync(p));

const PAGE = `<!doctype html><html><head><style>
  body { margin: 0; font: 14px sans-serif; }
  #awsui-fixture { margin-top: 50px; }
  #test-nav { position: fixed; left: 0; right: 0; top: 0; height: 40px; z-index: 100; }
  #nav-target, #nav-cover { position: absolute; left: 0; top: 0; width: 120px; height: 40px; }
  #nav-target { z-index: 1; }
  #nav-cover { z-index: 2; }
  .dialog { position: fixed; left: 40px; right: 40px; top: 40px; bottom: 0; background: #fff; display: flex; flex-direction: column; }
  .body { overflow-y: auto; padding: 16px; flex: 1; }
  .footer { position: absolute; left: 0; right: 0; bottom: 0; background: #fff; padding: 8px 16px; display: flex; flex-direction: column; gap: 8px; }
  .footer button { height: 36px; }
  textarea { width: 90%; height: 74px; }
  .bcapc-popup { box-sizing: border-box; display: none; position: fixed; align-items: center; justify-content: center; inset: 0; background: rgba(0, 0, 0, .5); z-index: 1200; }
  .bcap-modal { width: 343px; height: 479px; padding: 16px; background: #fff; position: relative; font: 14px sans-serif; }
  .bcap-image-table-container { width: 311px; height: 311px; position: relative; overflow: hidden; }
  .bcap-image-table { width: 311px; height: 311px; position: relative; }
  .bcap-image-row { width: 311px; height: 101px; }
  .bcap-image-cell-container { width: 101px; height: 101px; float: left; position: relative; }
  .bcap-image-cell-image { width: 100%; height: 100%; background: #cfd8dc; }
  .bcap-image-cell-container.selected .bcap-image-cell-image { transform: scale(.9); }
  .bcap-success-message, .bcap-error-message { position: absolute; bottom: -48px; height: 48px; width: 100%; z-index: 4; }
  .bcap-top-part { position: relative; }
  .bcap-footer { height: 40px; position: relative; z-index: 5; background: #fff; }
  .bcap-verify-button { width: 128px; height: 40px; display: inline-flex; align-items: center; justify-content: center; background: #fcd535; border-radius: 4px; cursor: pointer; }
  .bcap-icon-refresh { width: 24px; height: 24px; }
</style></head><body>
  <header id="test-nav"><a id="nav-target" href="#target">Sign in to console</a><button id="nav-cover" type="button">Products</button></header>
  <iframe id="aws-threat-captcha" hidden src="https://cdn.us-east-2.threat-mitigation.aws.amazon.com/challenge"></iframe>
  <div class="bcapc-popup bcap-popup"><div class="bcap-modal">
    <div class="bcap-top-part">
      <div class="bcap-text-message-container"><div class="bcap-text-message-title">Please select all images with</div><div class="bcap-text-message-title2">bicycle</div></div>
      <div class="bcap-image-area-container"><div class="bcap-image-table-container bcap-full-size"><div class="bcap-image-table bcap-left-transition page1">
        <div class="bcap-image-row bcap-row1"><div class="bcap-image-cell-container bcap-image11" _id="10" _action="imageSelect"><div class="bcap-image-cell-image"></div></div><div class="bcap-image-cell-container bcap-image12" _id="11" _action="imageSelect"><div class="bcap-image-cell-image"></div></div><div class="bcap-image-cell-container bcap-image13" _id="12" _action="imageSelect"><div class="bcap-image-cell-image"></div></div></div>
        <div class="bcap-image-row bcap-row2"><div class="bcap-image-cell-container bcap-image21" _id="13" _action="imageSelect"><div class="bcap-image-cell-image"></div></div><div class="bcap-image-cell-container bcap-image22" _id="14" _action="imageSelect"><div class="bcap-image-cell-image"></div></div><div class="bcap-image-cell-container bcap-image23" _id="15" _action="imageSelect"><div class="bcap-image-cell-image"></div></div></div>
        <div class="bcap-image-row bcap-row3"><div class="bcap-image-cell-container bcap-image31" _id="16" _action="imageSelect"><div class="bcap-image-cell-image"></div></div><div class="bcap-image-cell-container bcap-image32" _id="17" _action="imageSelect"><div class="bcap-image-cell-image"></div></div><div class="bcap-image-cell-container bcap-image33" _id="18" _action="imageSelect"><div class="bcap-image-cell-image"></div></div></div>
      </div></div></div>
      <div class="bcap-success-message bcap-bottom-transition"><div class="bcap-success-message-text">Success!</div></div>
      <div class="bcap-error-message bcap-bottom-transition"><div class="bcap-error-message-text">Please try again!</div></div>
    </div>
    <div class="bcap-footer"><div class="bcap-action-bar">
      <div class="bcap-icon-container"><svg class="bcap-icon bcap-icon-refresh" width="24" height="24"></svg></div>
      <div class="bcap-verify-button" _id="vb" _action="verify" style="float:right">Verify</div>
    </div></div>
  </div></div>
  <section id="awsui-fixture">
    <label>Email address <input id="email" type="email" name="resolvingInput"></label>
    <label>Password <input id="password" type="password" name="password"></label>
    <div class="awsui-tile" style="cursor:pointer"><input id="root-choice" type="radio" name="awsui-tiles-account" value="root" style="opacity:0"><span>Root user</span></div>
  </section>
    <div id="image-captcha"><label for="captcha-code">Type the code from the image<span aria-hidden="true">*</span></label><img id="captcha-image" alt="captcha" width="120" height="40" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="><button type="button">Refresh code</button><input id="captcha-code" name="Captcha"></div>
  <div class="dialog" role="dialog"><div class="body">
    <label><input type="checkbox" id="reason"> Going out of business</label>
    <input id="swallow" aria-label="Swallowing field">
      <div id="custom-country" role="combobox" aria-label="Custom country" aria-haspopup="listbox" aria-expanded="false" tabindex="0">Finland (+358)</div>
      <div id="custom-options" role="listbox" hidden>
        <div role="option">Finland (+358)</div><div role="option">United States of America (+1)</div>
      </div>
      <label>Masked phone <input id="masked-phone" type="tel" inputmode="tel" aria-label="Masked phone"></label>
    <div style="height: 900px"></div>
    <textarea id="fb" aria-label="Why are you leaving"></textarea>
    <section id="otp-fixtures">
      <input id="single-code" aria-label="Single verification code" autocomplete="one-time-code" inputmode="numeric" maxlength="4" value="#">
      <div id="four-code"><input aria-label="Four digit code 1" inputmode="numeric" maxlength="1" value="#"><input aria-label="Four digit code 2" inputmode="numeric" maxlength="1" value="#"><input aria-label="Four digit code 3" inputmode="numeric" maxlength="1" value="#"><input aria-label="Four digit code 4" inputmode="numeric" maxlength="1" value="#"></div>
      <div id="six-code"><input aria-label="Six digit code 1" maxlength="1" value="#"><input aria-label="Six digit code 2" maxlength="1" value="#"><input aria-label="Six digit code 3" maxlength="1" value="#"><input aria-label="Six digit code 4" maxlength="1" value="#"><input aria-label="Six digit code 5" maxlength="1" value="#"><input aria-label="Six digit code 6" maxlength="1" value="#"></div>
      <select id="country-code" aria-label="Country code"><option>Finland (+358)</option><option>United States of America (+1)</option></select>
      <select id="long-country" aria-label="Long country"></select>
        <label>Full name <input required aria-label="Full name"></label>
        <label>Street address <input required aria-label="Street address or PO Box"></label>
        <label>City <input required aria-label="City"></label>
        <label>State <input required aria-label="State/province"></label>
        <label>Postal code <input required aria-label="Zip code"></label>
        <label>Phone <input required aria-label="Phone number"></label>
      </form>
  </div><div class="footer">
    <button id="submit" disabled>Submit cancellation</button>
    <button id="keep">Keep plan</button>
    <button id="help">Need additional help?</button>
  </div></div>
  <script>
    document.querySelector(".awsui-tile").addEventListener("click", () => { document.getElementById("root-choice").checked = true; });
    const fb = document.getElementById("fb"), submit = document.getElementById("submit");
    const sync = () => { submit.disabled = !(document.getElementById("reason").checked && fb.value.trim()); };
    document.addEventListener("input", sync); document.addEventListener("change", sync);
    const custom = document.getElementById("custom-country"), options = document.getElementById("custom-options");
    const longCountry = document.getElementById("long-country");
    for (let i = 0; i < 230; i++) longCountry.add(new Option("Country " + i, "c" + i));
    longCountry.add(new Option("United States of America", "us"));
    longCountry.add(new Option("United States*", "us-star"));
    window.longCountryEvents = [];
    for (const type of ["input", "change"]) longCountry.addEventListener(type, () => longCountryEvents.push(type));
    custom.addEventListener("click", () => { options.hidden = false; custom.setAttribute("aria-expanded", "true"); });
    for (const option of options.querySelectorAll('[role="option"]')) option.addEventListener("click", () => {
      custom.textContent = option.textContent; custom.dataset.value = option.textContent; options.hidden = true; custom.setAttribute("aria-expanded", "false");
    });
    document.getElementById("masked-phone").addEventListener("input", (event) => {
      const input = event.currentTarget, digits = input.value.replace(/\D/g, "").slice(0, 10);
      input.value = digits.length > 6 ? "(" + digits.slice(0, 3) + ") " + digits.slice(3, 6) + "-" + digits.slice(6) : digits;
      input.setSelectionRange(input.value.length, input.value.length);
    });
    document.getElementById("masked-phone").addEventListener("keydown", (event) => { if (event.key.length === 1) event.preventDefault(); });
    window.clicks = [];
    for (const b of document.querySelectorAll(".footer button")) b.addEventListener("click", () => clicks.push(b.id));
    document.getElementById("swallow").addEventListener("keydown", (e) => { if (e.key.length === 1) e.preventDefault(); });
    // Binance's bCaptcha: tiles toggle the "selected" class; the success and
    // error strips sit at bottom: -48px until they slide in.
    for (const cell of document.querySelectorAll(".bcap-image-cell-container")) {
      cell.addEventListener("click", () => cell.classList.toggle("selected"));
    }
    window.bcapPopup = () => document.querySelector(".bcapc-popup");
    window.bcapShow = () => { document.querySelector(".bcapc-popup").style.display = "flex"; };
    window.bcapPass = () => { document.querySelector(".bcap-success-message").style.bottom = "0px"; };
    window.bcapFail = () => { document.querySelector(".bcap-error-message").style.bottom = "0px"; };
    window.bcapDismiss = () => document.querySelector(".bcapc-popup").remove();
  </script></body></html>`;

let chrome;
let dir;
let ws;
let driver;
let snap;
const port = 39600 + Math.floor(Math.random() * 300);

before(async (t) => {
  if (!CHROME) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-typing-"));
  fs.writeFileSync(path.join(dir, "page.html"), PAGE);
  chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}/profile`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${port}/json/new?file://${dir}/page.html`, { method: "PUT" }).then((r) => r.json()).catch(() => null);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.once("open", r));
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
  const session = {
    currentWidth: 600,
    currentHeight: 900,
    sendCdp: (method, params = {}, _timeout, sessionId) => new Promise((resolve, reject) => {
      const myId = ++id;
      pending.set(myId, { resolve, reject });
      ws.send(JSON.stringify({ id: myId, method, params, ...(sessionId ? { sessionId } : {}) }));
    }),
    onEvent: (cb) => listeners.push(cb),
  };
  await session.sendCdp("Emulation.setDeviceMetricsOverride", { width: 600, height: 900, deviceScaleFactor: 1, mobile: false });
  await session.sendCdp("Page.enable");
  await sleep(500);
  driver = new PageDriver(session);
  snap = await driver.snapshot();
});

after(() => {
  ws?.close();
  chrome?.kill();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("treats a menu overlay in the same header as recoverable", { skip: !CHROME }, async () => {
  const hit = await driver.run(pageHitPoint, "#nav-target");
  assert.equal(hit?.interactive, false);
  assert.equal(hit?.blocker, "Products");
});

test("keeps AWS threat-mitigation captcha frames out of the snapshot", { skip: !CHROME }, async () => {
  assert.equal(CAPTCHA_FRAMES.test("https://cdn.us-east-2.threat-mitigation.aws.amazon.com/challenge"), true);
  assert.equal(snap.elements.some((e) => e.frame?.includes("threat-mitigation.aws.amazon.com")), false);
});

test("marks image-text CAPTCHA fields required and associates the image", { skip: !CHROME }, () => {
  const captcha = snap.elements.find((element) => element.inputName === "Captcha");
  assert.equal(captcha?.required, true);
  assert.match(captcha?.name || "", /code from the image/i);
  assert.equal(typeof captcha?.captchaImage?.ref, "string");
});

test("falls back to parent DOM when an OOPIF frame owner has no box model", async () => {
  const calls = [];
  const session = {
    onEvent: () => {},
    sendCdp: async (method) => {
      calls.push(method);
      if (method === "DOM.getFrameOwner") throw new Error("Could not compute box model");
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [2] };
      if (method === "DOM.describeNode") return { node: { frameId: "captcha-frame", backendNodeId: 42 } };
      if (method === "DOM.getBoxModel") return { model: { content: [10, 20, 110, 20, 110, 220] } };
      throw new Error(`unexpected CDP method: ${method}`);
    },
  };
  const fallbackDriver = new PageDriver(session);
  const result = await fallbackDriver.frameOffset(
    { sessionId: "oopif-session", frameId: "captcha-frame", ownerSessionId: undefined },
    new Map(),
  );
  assert.deepEqual(result, { x: 10, y: 20, w: 100, h: 200 });
  assert.deepEqual(calls, ["DOM.getFrameOwner", "DOM.getDocument", "DOM.querySelectorAll", "DOM.describeNode", "DOM.getBoxModel", "Page.getLayoutMetrics"]);
});
 
test("scrolls an off-screen frame owner before retrying its box model", async () => {
  let boxAttempts = 0;
  const calls = [];
  const session = {
    onEvent: () => {},
    sendCdp: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "DOM.getFrameOwner") return { backendNodeId: 42 };
      if (method === "DOM.getBoxModel") {
        boxAttempts++;
        if (boxAttempts === 1) throw new Error("Could not compute box model");
        return { model: { content: [10, 820, 110, 820, 110, 920] } };
      }
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      throw new Error(`unexpected CDP method: ${method}`);
    },
  };
  const offscreenDriver = new PageDriver(session);
  const result = await offscreenDriver.frameOffset(
    { sessionId: "captcha-session", frameId: "captcha-frame" },
    new Map(),
  );
  assert.deepEqual(result, { x: 10, y: 820, w: 100, h: 100 });
  assert.deepEqual(calls.map(({ method }) => method), [
    "DOM.getFrameOwner",
    "DOM.getBoxModel",
    "DOM.scrollIntoViewIfNeeded",
    "DOM.getBoxModel",
    "Page.getLayoutMetrics",
  ]);
});
 
test("uses parent DOM fallback when frame owner lookup returns empty", async () => {
  const calls = [];
  const session = {
    currentWidth: 600,
    currentHeight: 900,
    onEvent: () => {},
    sendCdp: async (method, params = {}, _timeout, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "DOM.getFrameOwner" && sessionId === "other-session") return { backendNodeId: 99 };
      if (method === "DOM.getFrameOwner") return {};
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [2] };
      if (method === "DOM.describeNode") return { node: { frameId: "turnstile-frame", backendNodeId: 42 } };
      if (method === "DOM.getBoxModel") return { model: { content: [0, 0, 1920, 0, 1920, 1080] } };
      if (method === "Page.getLayoutMetrics") return { cssLayoutViewport: { clientWidth: 1920, clientHeight: 1080 } };
      throw new Error(`unexpected CDP method: ${method}`);
    },
  };
  const driver = new PageDriver(session);
  driver.childSessions.set("other-session", { sessionId: "other-session", targetId: "other-target", parent: null });
  const result = await driver.frameOffset(
    { sessionId: "turnstile-session", frameId: "turnstile-frame" },
    new Map(),
  );
  assert.deepEqual(result, { x: 0, y: 0, w: 1920, h: 1080 });
  assert.equal(calls.some(({ method }) => method === "DOM.querySelectorAll"), true);
  assert.equal(calls.some(({ method, sessionId }) => method === "DOM.getBoxModel" && sessionId === undefined), true);
  assert.equal(calls.some(({ method, sessionId }) => method === "DOM.getFrameOwner" && sessionId === "other-session"), false);
});
 
test("finds a frame owner inside a closed shadow root", async () => {
  const session = {
    onEvent: () => {},
    sendCdp: async (method) => {
      if (method === "DOM.getFrameOwner") return {};
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelectorAll") return { nodeIds: [] };
      if (method === "DOM.getFlattenedDocument") return { nodes: [{ nodeId: 2, nodeName: "IFRAME" }] };
      if (method === "DOM.describeNode") return { node: { frameId: "shadow-frame", backendNodeId: 42 } };
      if (method === "DOM.getBoxModel") return { model: { content: [10, 20, 110, 20, 110, 120] } };
      throw new Error(`unexpected CDP method: ${method}`);
    },
  };
  const driver = new PageDriver(session);
  assert.deepEqual(await driver.frameOffset({ sessionId: "shadow-session", frameId: "shadow-frame" }, new Map()), { x: 10, y: 20, w: 100, h: 100 });
});

test("chains nested OOPIF offsets through each owner's root frame", async () => {
  const calls = [];
  const session = {
    onEvent: () => {},
    sendCdp: async (method, params = {}, _timeout, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "DOM.getFrameOwner") {
        if (params.frameId === "captcha-root" && sessionId === "stripe-session") return { backendNodeId: 301 };
        if (params.frameId === "stripe-root" && !sessionId) return { backendNodeId: 201 };
        throw new Error(`unexpected frame owner: ${params.frameId}/${sessionId}`);
      }
      if (method === "DOM.getBoxModel") {
        if (params.backendNodeId === 301) return { model: { content: [15, 25, 115, 25, 115, 125, 15, 125] } };
        if (params.backendNodeId === 201) return { model: { content: [100, 200, 500, 200, 500, 600, 100, 600] } };
        throw new Error(`unexpected backend node: ${params.backendNodeId}`);
      }
      if (method === "Page.getFrameTree" && sessionId === "stripe-session") {
        return { frameTree: { frame: { id: "stripe-root" } } };
      }
      if (method === "Page.getLayoutMetrics" && sessionId === "stripe-session") {
        return { cssLayoutViewport: { clientWidth: 400, clientHeight: 400 } };
      }
    },
  };
  const nestedDriver = new PageDriver(session);
  nestedDriver.childSessions.set("stripe-session", {
    sessionId: "stripe-session",
    targetId: "target-id-is-not-a-frame-id",
    parent: null,
  });
  const result = await nestedDriver.frameOffset(
    { sessionId: "hcaptcha-session", frameId: "captcha-root", ownerSessionId: "stripe-session" },
    new Map(),
  );
  assert.deepEqual(result, { x: 115, y: 225, w: 100, h: 100 });
  assert.equal(calls.some(({ params }) => params.frameId === "target-id-is-not-a-frame-id"), false);
});

test("discovers a missing nested OOPIF owner session", async () => {
  const calls = [];
  const session = {
    onEvent: () => {},
    sendCdp: async (method, params = {}, _timeout, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "DOM.getFrameOwner") {
        if (params.frameId === "captcha-root" && sessionId === "stripe-session") return { backendNodeId: 301 };
        if (params.frameId === "stripe-root" && !sessionId) return { backendNodeId: 201 };
        throw new Error(`frame owner unavailable: ${params.frameId}/${sessionId}`);
      }
      if (method === "DOM.getBoxModel") {
        if (params.backendNodeId === 301) return { model: { content: [15, 25, 115, 25, 115, 125, 15, 125] } };
        if (params.backendNodeId === 201) return { model: { content: [100, 200, 500, 200, 500, 600, 100, 600] } };
      }
      if (method === "Page.getFrameTree" && sessionId === "stripe-session") {
        return { frameTree: { frame: { id: "stripe-root" } } };
      }
      if (method === "Page.getLayoutMetrics" && sessionId === "stripe-session") {
        return { cssLayoutViewport: { clientWidth: 400, clientHeight: 400 } };
      }
      throw new Error(`unexpected CDP method: ${method}`);
    },
  };
  const driver = new PageDriver(session);
  driver.childSessions.set("stripe-session", {
    sessionId: "stripe-session",
    targetId: "stripe-target",
    parent: null,
  });
  const result = await driver.frameOffset(
    { sessionId: "hcaptcha-session", frameId: "captcha-root", ownerSessionId: undefined },
    new Map(),
  );
  assert.deepEqual(result, { x: 115, y: 225, w: 100, h: 100 });
  assert.equal(calls.some(({ method, sessionId }) => method === "DOM.getFrameOwner" && sessionId === "stripe-session"), true);
});

test("keeps a root OOPIF owner box in parent coordinates", async () => {
  const session = {
    currentWidth: 600,
    currentHeight: 900,
    onEvent: () => {},
    sendCdp: async (method, params = {}, _timeout, sessionId) => {
      if (method === "DOM.getFrameOwner") return { backendNodeId: 1 };
      if (method === "DOM.getBoxModel") return { model: { content: [512, 304, 812, 304, 812, 369, 512, 369] } };
      if (method === "Page.getLayoutMetrics") {
        assert.equal(sessionId, "stripe-session");
        return { cssLayoutViewport: { clientWidth: 600, clientHeight: 130 }, cssVisualViewport: { clientWidth: 3840, clientHeight: 2160, scale: 1 } };
      }
      throw new Error(`unexpected CDP method: ${method}`);
    },
  };
  const driver = new PageDriver(session);
  const result = await driver.frameOffset({ sessionId: "stripe-session", frameId: "stripe-root" }, new Map());
  assert.deepEqual(result, { x: 512, y: 304, w: 300, h: 65 });
});

test("keeps captcha frames after the ordinary frame-unit cap", async () => {
  const session = {
    onEvent: () => {},
    sendCdp: async (method, _params = {}, _timeout, sessionId) => {
      if (method !== "Page.getFrameTree") throw new Error(`unexpected CDP method: ${method}`);
      return { frameTree: { frame: { id: sessionId ? `${sessionId}-root` : "main", url: sessionId === "captcha" ? "https://newassets.hcaptcha.com/captcha.html#frame=checkbox" : "https://stripe.com/frame" } } };
    },
  };
  const driver = new PageDriver(session);
  for (let i = 0; i < 25; i++) driver.childSessions.set(`stripe-${i}`, { sessionId: `stripe-${i}`, targetId: `target-${i}`, parent: null });
  driver.childSessions.set("captcha", { sessionId: "captcha", targetId: "captcha-target", parent: null });
  const units = await driver.frameUnits();
  assert.equal(units.some((unit) => unit.sessionId === "captcha" && unit.captcha), true);
});

const bcap = (expression) => driver.session.sendCdp("Runtime.evaluate", { expression });
const bcapState = () => driver.run(pageImageGridState);

test("detects an in-page image-grid captcha from the top document", { skip: !CHROME }, async () => {
  // The fixture's popup is display:none and its strips are parked off-modal.
  assert.equal((await bcapState()).shown, false);
  await bcap("bcapShow()");
  await sleep(200);
  const grid = await bcapState();
  assert.equal(grid.shown, true);
  assert.equal(grid.challenge, true);
  assert.equal(grid.kind, "image");
  assert.match(grid.prompt, /please select all images with/i);
  assert.equal(grid.cells.length, 9);
  assert.equal(grid.cells[4].id, "14");
  assert.equal(grid.verify.w, 128);
  assert.ok(grid.region.w >= 300 && grid.region.h >= 400);
});

test("reports tile selection and the parked success strip correctly", { skip: !CHROME }, async () => {
  const cell = (await bcapState()).cells[0];
  await driver.clickAt(cell.x + cell.w / 2, cell.y + cell.h / 2);
  await sleep(150);
  const selected = await bcapState();
  assert.equal(selected.cells[0].selected, true);
  assert.equal(selected.cells[1].selected, false);
  // Success and error strips both have a layout box at bottom: -48px; that is
  // not a painted pass. Only sliding one in counts.
  assert.equal(selected.success, false);
  await bcap("bcapPass()");
  await sleep(350);
  const passed = await bcapState();
  assert.equal(passed.success, true);
  assert.equal(passed.challenge, false);
});

test("an error strip starts a new round instead of ending the challenge", { skip: !CHROME }, async () => {
  await bcap("document.querySelector('.bcap-success-message').style.bottom = '-48px'; bcapFail()");
  await sleep(350);
  const grid = await bcapState();
  assert.equal(grid.success, false);
  assert.equal(grid.error, true);
  assert.equal(grid.challenge, true);
});

test("a dismissed widget reports no challenge at all", { skip: !CHROME }, async () => {
  await bcap("bcapDismiss()");
  await sleep(200);
  const grid = await bcapState();
  assert.equal(grid.shown, false);
  assert.equal(grid.challenge, false);
});

test("an in-page widget that is present but not painted yet is waited for, not missed", { skip: !CHROME }, async () => {
  // Binance slides its modal in from outside the viewport. Right after Register
  // the element exists with no paint: detection must wait for it to settle
  // instead of reporting "no captcha" (the agent would then poke the page), and
  // the solver must never report "widget is off screen" for that interval.
  const popup = '<div class="bcapc-popup bcap-popup"><div class="bcap-modal"><div class="bcap-image-table-container bcap-full-size"><div class="bcap-image-table page1">'
    + '<div class="bcap-image-row bcap-row1"><div class="bcap-image-cell-container bcap-image11"><div class="bcap-image-cell-image"></div></div></div>'
    + '</div></div></div></div></div>';
  await bcap("document.querySelector('.bcapc-popup')?.remove()");
  await sleep(100);
  assert.equal((await bcapState()).shown, false);
  await bcap(`document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(popup)}); document.querySelector('.bcapc-popup').style.display = 'flex'; document.querySelector('.bcap-modal').style.transform = 'translateY(-900px)'; window.__slide = () => { const m = document.querySelector('.bcap-modal'); m.style.transition = 'transform .45s ease-out'; requestAnimationFrame(() => { m.style.transform = 'translateY(0)'; }); };`);
  await sleep(150);
  const early = await bcapState();
  assert.equal(early.shown, false);
  assert.equal(early.present, true);
  await bcap("__slide()");
  await sleep(700);
  const settled = await bcapState();
  assert.equal(settled.shown, true);
  assert.equal(settled.challenge, true);
  await bcap("document.querySelector('.bcapc-popup')?.remove()");
});
