// ai-browser.INPUT.1/INPUT.2: typing a secret into a field that formats its own
// value (card number in groups, MM/YY expiry that adds the "/" itself), also in a
// cross-origin frame such as a payment provider's card field. Needs a local Chrome
// and the browser-use agent-venv; skipped when absent. AI_BROWSER_LIVE_TESTS=1 adds
// real Stripe Elements (js.stripe.com, test mode, card 4242 4242 4242 4242).
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_DIR = path.resolve(HERE, "..");

const CHROME = [
  process.env.AI_BROWSER_TEST_CHROME,
  path.join(os.homedir(), ".patchright-browser/google-chrome/opt/google/chrome/chrome"),
  "/opt/google/chrome/chrome",
  "/usr/bin/google-chrome",
].find((p) => p && fs.existsSync(p));

const AGENT_PYTHON = [
  process.env.AI_BROWSER_TEST_PYTHON,
  path.join(DAEMON_DIR, "agent-venv/bin/python"),
  path.join(os.homedir(), ".patchright-browser/agent-venv/bin/python"),
].find((p) => p && fs.existsSync(p));

const SKIP = !CHROME || !AGENT_PYTHON;
const LIVE = process.env.AI_BROWSER_LIVE_TESTS === "1";

// A controlled field as React renders one whose formatted value lands a render
// after the keystroke: the input event restores the field to the last rendered
// value at once and the formatted value arrives 30 ms later, so keys typed in
// between are lost (Bright Data's card number). The expiry adds "/" after the
// month itself and keeps a typed "/" too, so "12/34" typed fast becomes "12//34".
const FORMATTERS = `
  function groups(v) { return v.replace(/\\D/g, "").slice(0, 16).replace(/(\\d{4})(?=\\d)/g, "$1 "); }
  function expiry(v) { let s = v.replace(/[^\\d/]/g, ""); if (/^\\d{2}$/.test(s)) s += "/"; return s.slice(0, 7); }
  function lateControlled(el, format) {
    let rendered = el.value;
    el.addEventListener("input", () => {
      const typed = el.value;
      el.value = rendered;
      setTimeout(() => { rendered = format(typed); el.value = rendered; }, 30);
    });
  }
  function formatsAtOnce(el, format) { el.addEventListener("input", () => { el.value = format(el.value); }); }
`;

function page(body) {
  return `<!doctype html><html><body style="font:16px sans-serif;padding:20px">${body}<script>${FORMATTERS}
    document.querySelectorAll("[data-late]").forEach((el) => lateControlled(el, groups));
    document.querySelectorAll("[data-expiry]").forEach((el) => formatsAtOnce(el, expiry));
    window.__frame = {};
    addEventListener("message", (e) => { if (e.data && e.data.frameFields) window.__frame = e.data.frameFields; });
    if (parent !== window) setInterval(() => parent.postMessage({ frameFields: Object.fromEntries(
      [...document.querySelectorAll("input")].map((el) => [el.id, el.value])) }, "*"), 50);
  </script></body></html>`;
}

function serveFixture() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      let html;
      if (url.pathname === "/main") {
        html = page(`
          <p><label>Card number <input id="number" maxlength="24" data-late placeholder="ex. 1234 1234 1234 1234"></label></p>
          <p><label>Card number on file <input id="filled" maxlength="24" data-late value="4000 0000 0000 0002"></label></p>
          <p><label>Expiration <input id="expiry" maxlength="7" data-expiry placeholder="MM/YY"></label></p>
          <p><label>Security code <input id="cvc" maxlength="4" placeholder="###"></label></p>
          <p><label>Valid thru <input id="plain" placeholder="MM/YY"></label></p>
          <iframe id="provider" src="http://localhost:${server.address().port}/frame" style="width:600px;height:160px;border:1px solid #999"></iframe>`);
      } else if (url.pathname === "/frame") {
        html = page(`
          <p><label>Card number <input id="frame-number" name="cardnumber" autocomplete="cc-number" maxlength="24" data-late></label></p>
          <p><label>Expiration <input id="frame-expiry" name="exp-date" autocomplete="cc-exp" maxlength="7" data-expiry></label></p>`);
      } else if (url.pathname === "/stripe") {
        // Stripe's public documentation test key: test mode only, no account behind it that can charge.
        html = `<!doctype html><html><head><script src="https://js.stripe.com/v3/"></script></head>
          <body style="font:16px sans-serif;padding:20px;max-width:520px">
          <p>Card number</p><div id="cardNumber" style="border:1px solid #999;padding:10px"></div>
          <p>Expiration</p><div id="cardExpiry" style="border:1px solid #999;padding:10px"></div>
          <p>CVC</p><div id="cardCvc" style="border:1px solid #999;padding:10px"></div>
          <script>
            const elements = Stripe("pk_test_TYooMQauvdEDq54NiTphI7jx").elements();
            window.__stripe = {};
            for (const kind of ["cardNumber", "cardExpiry", "cardCvc"]) {
              const el = elements.create(kind);
              el.mount("#" + kind);
              window.__stripe[kind] = { complete: false };
              el.on("change", (e) => { window.__stripe[kind] = { complete: e.complete, error: e.error ? e.error.message : null }; });
            }
          </script></body></html>`;
      } else {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = Buffer.from(html);
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": body.length });
      res.end(body);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

// Types each { find: attribute match, text } through browser-use's input path
// (the one an `input` action takes) as a secret, then reads the fields back.
function runPythonProbe(cdpPort, pagePath, typing, readExpression) {
  const script = `
import asyncio, json, sys, urllib.request
sys.path.insert(0, ${JSON.stringify(DAEMON_DIR)})
import agent as bb_agent
from browser_use import BrowserProfile, BrowserSession
from browser_use.browser.events import TypeTextEvent

TYPING = json.loads(${JSON.stringify(JSON.stringify(typing))})

async def main():
    cdp_url = "http://127.0.0.1:${cdpPort}"
    created = json.loads(urllib.request.urlopen(urllib.request.Request(
        f"{cdp_url}/json/new?" + ${JSON.stringify(pagePath)}, method="PUT")).read())
    target = created["id"]
    await asyncio.sleep(${LIVE ? 4 : 1.5})
    session = BrowserSession(browser_profile=BrowserProfile(
        cdp_url=cdp_url, keep_alive=True, highlight_elements=False, no_viewport=True,
        enable_default_extensions=False, captcha_solver=False, paint_order_filtering=False,
        cross_origin_iframes=True, max_iframes=100, max_iframe_depth=5, auto_download_pdfs=False,
    ))
    bb_agent.TargetBoundSessionManager.bind(session, target)
    await session.start()
    cdp = await session.get_or_create_cdp_session(target, focus=True)
    await asyncio.sleep(0.5)
    out = {"notes": {}}
    for item in TYPING:
        state = await session.get_browser_state_summary(include_screenshot=False)
        node = next((n for n in state.dom_state.selector_map.values()
                     if all(n.attributes.get(k) == v for k, v in item["find"].items())), None)
        assert node is not None, f"no field matching {item['find']}"
        object.__setattr__(session, "_bb_input_note", None)
        event = session.event_bus.dispatch(TypeTextEvent(node=node, text=item["text"], clear=True, is_sensitive=True,
                                                         sensitive_key_name="card"))
        await event
        await event.event_result(raise_if_any=True, raise_if_none=False)
        out["notes"][json.dumps(item["find"], separators=(",", ":"))] = getattr(session, "_bb_input_note", None)
    await asyncio.sleep(0.5)
    read = await cdp.cdp_client.send.Runtime.evaluate(
        params={"expression": ${JSON.stringify(readExpression)}, "returnByValue": True}, session_id=cdp.session_id)
    out["fields"] = json.loads(read["result"]["value"])
    await session.stop()
    urllib.request.urlopen(f"{cdp_url}/json/close/{target}").read()
    bb_agent.RESULT_OUT.write("PROBE_JSON:" + json.dumps(out) + "\\n")
    bb_agent.RESULT_OUT.flush()

asyncio.run(main())
`;
  return new Promise((resolve, reject) => {
    execFile(AGENT_PYTHON, ["-c", script], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`probe failed: ${err.message}\nstdout:\n${stdout}\nstderr:\n${stderr.slice(-4000)}`));
      const line = stdout.split("\n").find((l) => l.startsWith("PROBE_JSON:"));
      if (!line) return reject(new Error(`missing PROBE_JSON in output:\n${stdout}\nstderr:\n${stderr.slice(-4000)}`));
      resolve({ ...JSON.parse(line.slice("PROBE_JSON:".length)), stderr });
    });
  });
}

let fixture;
let chrome;
let profileDir;
let cdpPort;

before(async () => {
  if (SKIP) return;
  fixture = await serveFixture();
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-formatted-input-"));
  cdpPort = 41000 + Math.floor(Math.random() * 200);
  chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--no-sandbox",
      `--remote-debugging-port=${cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    const ok = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok).catch(() => false);
    if (ok) break;
  }
});

after(async () => {
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise((resolve) => chrome.once("close", resolve));
    chrome.kill();
    await Promise.race([exited, sleep(3000)]);
  }
  fixture?.server?.close();
  if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
});

const READ_FIELDS = `JSON.stringify({ ...Object.fromEntries([...document.querySelectorAll("input")].map((el) => [el.id, el.value])), ...window.__frame })`;

test("ai-browser.INPUT.1 a secret typed into fields that format themselves ends up whole, also in a cross-origin frame", { skip: SKIP }, async () => {
  const res = await runPythonProbe(cdpPort, `http://127.0.0.1:${fixture.port}/main`, [
    { find: { id: "number" }, text: "4242424242424242" },
    { find: { id: "filled" }, text: "4242424242424242" },
    { find: { id: "expiry" }, text: "12/34" },
    { find: { id: "cvc" }, text: "123" },
    { find: { id: "plain" }, text: "12/34" },
    { find: { name: "cardnumber" }, text: "4242424242424242" },
    { find: { name: "exp-date" }, text: "12/34" },
  ], READ_FIELDS);
  assert.equal(res.fields.number, "4242 4242 4242 4242", "keys the late formatter dropped are typed again");
  assert.equal(res.fields.filled, "4242 4242 4242 4242", "a field that held a number is emptied first, not appended to");
  assert.equal(res.fields.expiry, "12/34", "an expiry field that adds its own / gets the digits, not 12//34");
  assert.equal(res.fields.cvc, "123");
  assert.equal(res.fields.plain, "12/34", "a field that doesn't format keeps the text exactly as given");
  assert.equal(res.fields["frame-number"], "4242 4242 4242 4242", "a card field in a cross-origin frame ends up whole");
  assert.equal(res.fields["frame-expiry"], "12/34");
});

test("ai-browser.INPUT.2 the agent hears that a secret field was retyped, never its value", { skip: SKIP }, async () => {
  const res = await runPythonProbe(cdpPort, `http://127.0.0.1:${fixture.port}/main`, [
    { find: { id: "number" }, text: "4242424242424242" },
    { find: { id: "cvc" }, text: "123" },
  ], READ_FIELDS);
  const note = res.notes[JSON.stringify({ id: "number" })];
  assert.match(note, /typed again slowly and now holds it/);
  assert.doesNotMatch(note, /4242/);
  assert.equal(res.notes[JSON.stringify({ id: "cvc" })], null, "a field that took the value first time says nothing more");
  assert.doesNotMatch(res.stderr, /4242/, "the runner's log never holds the value");
});

test("ai-browser.INPUT.1 real Stripe Elements report the card complete", { skip: SKIP || !LIVE }, async () => {
  const res = await runPythonProbe(cdpPort, `http://127.0.0.1:${fixture.port}/stripe`, [
    { find: { name: "cardnumber" }, text: "4242424242424242" },
    { find: { name: "exp-date" }, text: "12/34" },
    { find: { name: "cvc" }, text: "123" },
  ], "JSON.stringify(window.__stripe)");
  assert.deepEqual(Object.fromEntries(Object.entries(res.fields).map(([k, v]) => [k, v.complete])),
    { cardNumber: true, cardExpiry: true, cardCvc: true });
});
