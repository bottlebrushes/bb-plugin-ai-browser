// Regression test for controls revealed by hovering their parent row. A narrow
// Leads row keeps its Actions button pointer-inert until the row is hovered.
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

function serveFixture() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>
          body { margin: 0; width: 360px; font: 14px sans-serif; }
          #row { position: relative; display: flex; justify-content: space-between; align-items: center; width: 320px;
                 height: 48px; padding: 0 16px; }
          #actions { opacity: 0; pointer-events: none; transition: opacity 200ms; }
          #row:hover #actions { opacity: 1; pointer-events: auto; }
          #row:focus-within #actions { opacity: 1; pointer-events: auto; }
          #actions button { width: 36px; height: 32px; }
          #cover { position: absolute; inset: 0; pointer-events: auto; }
          #row:hover #cover { pointer-events: none; }
          #menu { position: relative; margin: 24px 16px; height: 180px; }
          #menu-trigger { width: 120px; height: 36px; }
          #submenu { position: absolute; left: 180px; top: 0; width: 140px; padding: 8px; background: white; border: 1px solid black; }
          #submenu[hidden] { display: none; }
          #submenu-item { display: block; width: 140px; height: 32px; }
        </style>
        <div id="row"><span>Gift QA</span><span id="actions"><button id="actions-button" aria-label="Actions for Gift QA" data-state="closed">⋮</button></span><span id="cover"></span></div>
        <div id="menu"><button id="menu-trigger" aria-label="New role">New role</button><div id="submenu" hidden><button id="submenu-item" aria-label="Lead role">Lead role</button></div></div>
        <script>
          window.__pointerdowns = 0;
          window.__submenuSelected = false;
          window.__submenuClosedByJump = false;
          let lastPointer = { x: 0, y: 0 };
          const trigger = document.getElementById("menu-trigger");
          const submenu = document.getElementById("submenu");
          const submenuItem = document.getElementById("submenu-item");
          trigger.addEventListener("pointermove", () => { submenu.hidden = false; });
          document.addEventListener("pointermove", (event) => {
            const distance = Math.hypot(event.clientX - lastPointer.x, event.clientY - lastPointer.y);
            if (!submenu.hidden && event.target !== trigger && distance > 70) {
              window.__submenuClosedByJump = true;
              submenu.hidden = true;
            }
            lastPointer = { x: event.clientX, y: event.clientY };
          });
          submenuItem.addEventListener("click", () => { if (!submenu.hidden) window.__submenuSelected = true; });
          window.__trustedPointerdown = false;
          document.getElementById("actions-button").addEventListener("pointerdown", (event) => {
            window.__pointerdowns++;
            window.__trustedPointerdown = event.isTrusted;
            document.getElementById("actions-button").dataset.state = "open";
          });
        </script>`;
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": Buffer.byteLength(html) });
      res.end(html);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function runPythonProbe(cdpPort) {
  const script = `
import asyncio, json, sys, urllib.request
sys.path.insert(0, ${JSON.stringify(DAEMON_DIR)})
import agent as bb_agent
from browser_use import BrowserProfile, BrowserSession
from browser_use.browser.events import ClickElementEvent

async def main():
    cdp_url = f"http://127.0.0.1:{${cdpPort}}"
    targets = json.loads(urllib.request.urlopen(f"{cdp_url}/json/list").read())
    main_target = next(t["id"] for t in targets if t["type"] == "page")
    session = BrowserSession(browser_profile=BrowserProfile(
        cdp_url=cdp_url, keep_alive=True, highlight_elements=False, no_viewport=True,
        enable_default_extensions=False, captcha_solver=False, paint_order_filtering=False,
        cross_origin_iframes=True, max_iframes=100, max_iframe_depth=5, auto_download_pdfs=False,
    ))
    bb_agent.TargetBoundSessionManager.bind(session, main_target)
    await session.start()
    await asyncio.sleep(0.5)
    cdp = await session.get_or_create_cdp_session(main_target, focus=True)
    state = await session.get_browser_state_summary(include_screenshot=False)
    node = next((node for node in state.dom_state.selector_map.values()
                 if (node.attributes or {}).get("aria-label") == "Actions for Gift QA"), None)
    assert node is not None, "Actions button missing from browser state"
    await session.event_bus.dispatch(ClickElementEvent(node=node))
    await asyncio.sleep(0.2)
    result = await cdp.cdp_client.send.Runtime.evaluate(
        params={"expression": "JSON.stringify({state: document.getElementById('actions-button').dataset.state, pointerdowns: window.__pointerdowns, trusted: window.__trustedPointerdown})", "returnByValue": True},
        session_id=cdp.session_id,
    )
    await session.stop()
    bb_agent.RESULT_OUT.write("PROBE_JSON:" + result["result"]["value"] + "\\n")
    bb_agent.RESULT_OUT.flush()

asyncio.run(main())
`;
  return new Promise((resolve, reject) => {
    execFile(AGENT_PYTHON, ["-c", script], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`probe failed: ${err.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      const line = stdout.split("\n").find((l) => l.startsWith("PROBE_JSON:"));
      if (!line) return reject(new Error(`missing PROBE_JSON in output:\n${stdout}\nstderr:\n${stderr}`));
      resolve(JSON.parse(line.slice("PROBE_JSON:".length)));
    });
  });
}

function runPythonSubmenuProbe(cdpPort) {
  const script = `
import asyncio, json, sys, urllib.request
sys.path.insert(0, ${JSON.stringify(DAEMON_DIR)})
import agent as bb_agent
from browser_use import BrowserProfile, BrowserSession
from browser_use.browser.events import ClickElementEvent

async def main():
    cdp_url = f"http://127.0.0.1:{${cdpPort}}"
    targets = json.loads(urllib.request.urlopen(f"{cdp_url}/json/list").read())
    main_target = next(t["id"] for t in targets if t["type"] == "page")
    session = BrowserSession(browser_profile=BrowserProfile(
        cdp_url=cdp_url, keep_alive=True, highlight_elements=False, no_viewport=True,
        enable_default_extensions=False, captcha_solver=False, paint_order_filtering=False,
        cross_origin_iframes=True, max_iframes=100, max_iframe_depth=5, auto_download_pdfs=False,
    ))
    bb_agent.TargetBoundSessionManager.bind(session, main_target)
    await session.start()
    await asyncio.sleep(0.5)
    cdp = await session.get_or_create_cdp_session(main_target, focus=True)
    state = await session.get_browser_state_summary(include_screenshot=False)
    trigger = next((node for node in state.dom_state.selector_map.values()
                    if (node.attributes or {}).get("aria-label") == "New role"), None)
    assert trigger is not None, "submenu trigger missing from browser state"
    await session.event_bus.dispatch(ClickElementEvent(node=trigger))
    await asyncio.sleep(0.2)
    state = await session.get_browser_state_summary(include_screenshot=False)
    item = next((node for node in state.dom_state.selector_map.values()
                 if (node.attributes or {}).get("aria-label") == "Lead role"), None)
    assert item is not None, "submenu item missing after trigger click"
    error = None
    try:
        await asyncio.wait_for(session.event_bus.dispatch(ClickElementEvent(node=item)), timeout=3)
    except Exception as exc:
        error = str(exc)
    await asyncio.sleep(0.2)
    result = await cdp.cdp_client.send.Runtime.evaluate(
        params={"expression": "JSON.stringify({selected: window.__submenuSelected, closedByJump: window.__submenuClosedByJump})", "returnByValue": True},
        session_id=cdp.session_id,
    )
    await session.stop()
    bb_agent.RESULT_OUT.write("SUBMENU_PROBE_JSON:" + json.dumps({"page": json.loads(result["result"]["value"]), "error": error}) + "\\n")
    bb_agent.RESULT_OUT.flush()

asyncio.run(main())
`;
  return new Promise((resolve, reject) => {
    execFile(AGENT_PYTHON, ["-c", script], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`submenu probe failed: ${err.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      const line = stdout.split("\n").find((l) => l.startsWith("SUBMENU_PROBE_JSON:"));
      if (!line) return reject(new Error(`missing SUBMENU_PROBE_JSON in output:\n${stdout}\nstderr:\n${stderr}`));
      resolve(JSON.parse(line.slice("SUBMENU_PROBE_JSON:".length)));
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
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-hover-click-"));
  cdpPort = 41000 + Math.floor(Math.random() * 200);
  chrome = spawn(CHROME, [
    "--headless=new", "--no-sandbox", "--touch-events=disabled", `--remote-debugging-port=${cdpPort}`,
    "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profileDir}`,
    "--force-device-scale-factor=2", "--no-first-run", "--window-size=360,800",
    `http://127.0.0.1:${fixture.port}/`,
  ], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    if (await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok).catch(() => false)) break;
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

test("hover-revealed pointer-inert button opens from an identity click", { skip: SKIP }, async () => {
  const result = await runPythonProbe(cdpPort);
  assert.equal(result.state, "open", "pointerdown should reach the hovered Actions button");
  assert.equal(result.pointerdowns, 1);
  assert.equal(result.trusted, true, "the action should use a trusted browser pointer event");
});

test("hover submenu item survives movement from its trigger", { skip: SKIP }, async () => {
  const result = await runPythonSubmenuProbe(cdpPort);
  assert.equal(result.page.closedByJump, false, "the submenu should stay open during pointer travel");
  assert.equal(result.page.selected, true, `submenu item should be selected${result.error ? `: ${result.error}` : ""}`);
});
