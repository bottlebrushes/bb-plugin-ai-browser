// Regression tests for clicking elements inside in-process iframes (such as
// Google's OneGoogle account switcher on ogs.google.com inside Colab).
// Needs a local Chrome and browser-use agent-venv; skipped when absent.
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
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      let html;
      if (url.pathname === "/main") {
        html = `<!doctype html><html><body style="margin:0;height:2200px;">
          <iframe id="switcher" src="/frame?which=fixed"
            style="position:fixed;top:65px;left:500px;width:400px;height:400px;border:0;"></iframe>
          <iframe id="flow-frame" src="/frame?which=flow"
            style="position:absolute;top:650px;left:500px;width:400px;height:400px;border:0;"></iframe>
          <iframe id="nested-outer" src="/outer"
            style="position:fixed;top:65px;left:40px;width:400px;height:400px;border:0;"></iframe>
          <div id="top-cover"
            style="display:none;position:fixed;top:65px;left:500px;width:400px;height:400px;background:rgba(0,0,0,0.5);z-index:9999;">Top cover</div>
        </body></html>`;
      } else if (url.pathname === "/outer") {
        html = `<!doctype html><html><body style="margin:0;">
          <iframe id="nested-inner" src="/frame?which=nested"
            style="position:absolute;top:40px;left:30px;width:350px;height:300px;border:0;"></iframe>
        </body></html>`;
      } else if (url.pathname === "/frame") {
        const which = url.searchParams.get("which") || "unknown";
        html = `<!doctype html><html><body style="margin:0;padding:20px;font:14px sans-serif;">
          <a id="switch-${which}" href="/dest?from=${which}" target="_blank" rel="noopener noreferrer"
             style="display:block;width:260px;height:44px;background:#cfc;line-height:44px;">
            <span>person@example.com (${which})</span>
          </a>
          <div style="position:relative;margin-top:20px;width:260px;height:44px;">
            <a id="covered-${which}" href="/dest?from=covered-${which}" target="_blank" rel="noopener noreferrer"
               style="display:block;width:260px;height:44px;background:#ccf;line-height:44px;">
              <span>Covered (${which})</span>
            </a>
            <div id="inner-cover-${which}"
                 style="position:absolute;inset:0;background:rgba(255,0,0,0.4);">Blocker</div>
          </div>
          <script>
            window.__clicks = [];
            document.addEventListener("click", (e) => {
              const a = e.target.closest && e.target.closest("a");
              window.__clicks.push({ id: a ? a.id : e.target.id, isTrusted: e.isTrusted });
            }, true);
          </script>
        </body></html>`;
      } else {
        html = `<!doctype html><html><body><h1 id="dest">Destination: ${url.pathname}${url.search}</h1></body></html>`;
      }
      const body = Buffer.from(html);
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": body.length });
      res.end(body);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function runPythonProbe(cdpPort, baseUrl) {
  const script = `
import asyncio, json, sys, urllib.request
sys.path.insert(0, ${JSON.stringify(DAEMON_DIR)})
import agent as bb_agent
from browser_use import BrowserProfile, BrowserSession
from browser_use.browser.events import ClickElementEvent

async def main():
    cdp_url = f"http://127.0.0.1:{${cdpPort}}"
    targets = json.loads(urllib.request.urlopen(f"{cdp_url}/json/list").read())
    main_target = next(t["id"] for t in targets if t["type"] == "page" and "/main" in t["url"])

    session = BrowserSession(browser_profile=BrowserProfile(
        cdp_url=cdp_url,
        keep_alive=True,
        highlight_elements=False,
        no_viewport=True,
        enable_default_extensions=False,
        captcha_solver=False,
        paint_order_filtering=False,
        cross_origin_iframes=True,
        max_iframes=100,
        max_iframe_depth=5,
        auto_download_pdfs=False,
    ))
    bb_agent.TargetBoundSessionManager.bind(session, main_target)
    await session.start()
    cdp = await session.get_or_create_cdp_session(main_target, focus=True)
    await asyncio.sleep(0.6)

    watchdog = session._default_action_watchdog

    async def find_node(elem_id):
        state = await session.get_browser_state_summary(include_screenshot=False)
        for node in state.dom_state.selector_map.values():
            if node.attributes.get("id") == elem_id:
                return node
        raise AssertionError(f"element #{elem_id} not found in selector_map")

    async def check_occ(node):
        node_cdp = await session.cdp_client_for_node(node)
        rect = await session.get_element_coordinates(node.backend_node_id, node_cdp)
        assert rect is not None, f"no coordinates for {node.attributes.get('id')}"
        cx = rect.x + rect.width / 2
        cy = rect.y + rect.height / 2
        return await watchdog._check_element_occlusion(node.backend_node_id, cx, cy, node_cdp)

    async def page_targets():
        infos = (await session._cdp_client_root.send.Target.getTargets())["targetInfos"]
        return [t for t in infos if t["type"] == "page"]

    async def close_popups():
        for t in await page_targets():
            if t["targetId"] != main_target:
                await session._cdp_client_root.send.Target.closeTarget(params={"targetId": t["targetId"]})
        await asyncio.sleep(0.2)
        await session.get_or_create_cdp_session(main_target, focus=True)

    results = {}

    # 1. Fresh page (ZERO prior user activation!): click target=_blank inside offset in-process iframe.
    node_fixed = await find_node("switch-fixed")
    results["fixed_occluded"] = await check_occ(node_fixed)
    await session.event_bus.dispatch(ClickElementEvent(node=node_fixed))
    await asyncio.sleep(0.8)
    pages_after_fixed = await page_targets()
    popup_fixed = next((t for t in pages_after_fixed if t["targetId"] != main_target and "from=fixed" in t["url"]), None)
    clicks_fixed = await cdp.cdp_client.send.Runtime.evaluate(
        params={"expression": "JSON.stringify(document.getElementById('switcher').contentWindow.__clicks)", "returnByValue": True},
        session_id=cdp.session_id,
    )
    results["fixed_popup_opened"] = popup_fixed is not None
    results["fixed_focused_popup"] = popup_fixed is not None and session.agent_focus_target_id == popup_fixed["targetId"]
    results["fixed_clicks"] = json.loads(clicks_fixed["result"]["value"])
    await close_popups()

    # 2. Scrolled main page (scrollY=500): fixed and in-flow in-process iframes both stay unoccluded.
    await cdp.cdp_client.send.Runtime.evaluate(params={"expression": "window.scrollTo(0, 500)"}, session_id=cdp.session_id)
    await asyncio.sleep(0.2)
    node_fixed_scrolled = await find_node("switch-fixed")
    results["scrolled_fixed_occluded"] = await check_occ(node_fixed_scrolled)
    node_flow = await find_node("switch-flow")
    results["scrolled_flow_occluded"] = await check_occ(node_flow)
    await session.event_bus.dispatch(ClickElementEvent(node=node_flow))
    await asyncio.sleep(0.8)
    popup_flow = next((t for t in await page_targets() if t["targetId"] != main_target and "from=flow" in t["url"]), None)
    results["scrolled_flow_popup_opened"] = popup_flow is not None
    await close_popups()

    # 3. Two-level nested in-process iframe (#nested-outer -> #nested-inner).
    node_nested = await find_node("switch-nested")
    results["nested_occluded"] = await check_occ(node_nested)
    await session.event_bus.dispatch(ClickElementEvent(node=node_nested))
    await asyncio.sleep(0.8)
    popup_nested = next((t for t in await page_targets() if t["targetId"] != main_target and "from=nested" in t["url"]), None)
    results["nested_popup_opened"] = popup_nested is not None
    await close_popups()

    # 4. Genuine in-iframe overlay MUST still report occluded=True.
    node_covered = await find_node("covered-fixed")
    results["inner_covered_occluded"] = await check_occ(node_covered)

    # 5. Genuine top-level overlay covering the iframe MUST report occluded=True.
    await cdp.cdp_client.send.Runtime.evaluate(
        params={"expression": "document.getElementById('top-cover').style.display = 'block'"},
        session_id=cdp.session_id,
    )
    await asyncio.sleep(0.1)
    node_top_covered = await find_node("switch-fixed")
    results["top_covered_occluded"] = await check_occ(node_top_covered)

    # 6. Fresh tab with ZERO prior user activation: JS click fallback on a genuinely occluded
    # target=_blank link must still pass userGesture=True so Chrome does not popup-block it.
    created = await session._cdp_client_root.send.Target.createTarget(params={"url": ${JSON.stringify(`${baseUrl}/main`)}})
    fresh_tid = created["targetId"]
    getattr(session, "_bb_goal_targets").add(fresh_tid)
    await session._cdp_client_root.send.Target.attachToTarget(params={"targetId": fresh_tid, "flatten": True})
    await asyncio.sleep(0.8)
    await session.get_or_create_cdp_session(fresh_tid, focus=True)
    node_fresh_covered = await find_node("covered-fixed")
    results["fresh_covered_occluded"] = await check_occ(node_fresh_covered)
    await session.event_bus.dispatch(ClickElementEvent(node=node_fresh_covered))
    await asyncio.sleep(0.8)
    popup_covered = next((t for t in await page_targets() if "from=covered-fixed" in t["url"]), None)
    results["fresh_covered_popup_opened"] = popup_covered is not None

    await session.stop()
    bb_agent.RESULT_OUT.write("PROBE_JSON:" + json.dumps(results) + "\\n")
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

let fixture;
let chrome;
let profileDir;
let cdpPort;

before(async () => {
  if (SKIP) return;
  fixture = await serveFixture();
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-inproc-iframe-"));
  cdpPort = 40800 + Math.floor(Math.random() * 200);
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
      `http://127.0.0.1:${fixture.port}/main`,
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

test("clicking target=_blank inside offset, scrolled, and nested in-process iframes dispatches real clicks and preserves occlusion checks", { skip: SKIP }, async () => {
  const res = await runPythonProbe(cdpPort, `http://127.0.0.1:${fixture.port}`);

  // Offset in-process iframe (like ogs.google.com inside Colab) must NOT be falsely flagged occluded.
  assert.equal(res.fixed_occluded, false, "unoccluded link in offset in-process iframe must not be marked occluded");
  assert.equal(res.fixed_popup_opened, true, "clicking target=_blank in offset in-process iframe with no prior user activation must open the new tab");
  assert.equal(res.fixed_focused_popup, true, "TargetBoundSessionManager must switch focus to the newly opened tab");
  assert.equal(res.fixed_clicks.some((c) => c.id === "switch-fixed" && c.isTrusted === true), true, "click must be a trusted CDP mouse click, not an untrusted JS fallback");

  // Scrolled main page with both fixed and in-flow in-process iframes.
  assert.equal(res.scrolled_fixed_occluded, false, "fixed in-process iframe on scrolled page must not be marked occluded");
  assert.equal(res.scrolled_flow_occluded, false, "in-flow in-process iframe on scrolled page must not be marked occluded");
  assert.equal(res.scrolled_flow_popup_opened, true, "clicking target=_blank in scrolled in-flow iframe must open the new tab");

  // Nested two-level in-process iframe.
  assert.equal(res.nested_occluded, false, "link inside nested in-process iframe must not be marked occluded");
  assert.equal(res.nested_popup_opened, true, "clicking target=_blank inside nested in-process iframe must open the new tab");

  // Real occlusion (both in-iframe and top-level overlays) must still be detected.
  assert.equal(res.inner_covered_occluded, true, "in-iframe overlay covering link must still report occluded");
  assert.equal(res.top_covered_occluded, true, "top-level overlay covering iframe must report occluded");

  // Even when a link genuinely falls back to JS click, userGesture=True allows target=_blank to open.
  assert.equal(res.fresh_covered_occluded, true, "covered link on fresh tab must report occluded");
  assert.equal(res.fresh_covered_popup_opened, true, "JS click fallback on occluded target=_blank link must carry userGesture=True");
});
