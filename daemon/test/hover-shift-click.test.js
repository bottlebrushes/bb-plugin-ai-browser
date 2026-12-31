// hover and click_holding on a photo grid in a real Chrome: a tile's checkbox exists only while the pointer is over the
// tile, Shift+click selects a range, no modifier stays down afterwards, and a pay button is gated like a plain click.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DAEMON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

const PAGE = `<!doctype html><style>
  .tile { position: relative; width: 300px; height: 44px; margin: 8px; background: #ddd; }
  .tile [role=checkbox] { display: none; width: 24px; height: 24px; background: #fff; }
  .tile:hover [role=checkbox] { display: block; }
</style><div id="grid"></div><button aria-label="Pay now">Pay now</button><script>
  window.selected = [];
  let last = 0;
  for (let n = 1; n <= 7; n++) {
    const tile = document.createElement("div"); tile.className = "tile"; tile.tabIndex = 0;
    tile.setAttribute("role", "button"); tile.setAttribute("aria-label", "Photo " + n);
    tile.innerHTML = '<div role="checkbox" tabindex="0" aria-checked="false" aria-label="Select photo ' + n + '"></div>';
    tile.addEventListener("click", (event) => {
      const [from, to] = event.shiftKey ? [Math.min(last, n), Math.max(last, n)] : [n, n];
      window.selected = Array.from({ length: to - from + 1 }, (_, i) => from + i); last = n;
    });
    document.getElementById("grid").append(tile);
  }
</script>`;

const PROBE = (port) => `
import asyncio, json, sys, urllib.request
sys.path.insert(0, ${JSON.stringify(DAEMON_DIR)})
import agent as bb
from browser_use import BrowserProfile, BrowserSession
from browser_use.browser.events import ClickElementEvent

async def main():
    url = "http://127.0.0.1:${port}"
    target = next(t["id"] for t in json.loads(urllib.request.urlopen(url + "/json/list").read()) if t["type"] == "page")
    session = BrowserSession(browser_profile=BrowserProfile(
        cdp_url=url, keep_alive=True, highlight_elements=False, no_viewport=True, enable_default_extensions=False,
        captcha_solver=False, paint_order_filtering=False, cross_origin_iframes=True, auto_download_pdfs=False))
    bb.TargetBoundSessionManager.bind(session, target)
    await session.start()
    await asyncio.sleep(0.5)
    cdp = await session.get_or_create_cdp_session(target, focus=True)

    async def index(label):
        state = await session.get_browser_state_summary(include_screenshot=False)
        return next((i for i, n in state.dom_state.selector_map.items() if (n.attributes or {}).get("aria-label") == label), None)

    async def selected():
        await asyncio.sleep(0.1)
        found = await cdp.cdp_client.send.Runtime.evaluate(
            params={"expression": "JSON.stringify(window.selected)", "returnByValue": True}, session_id=cdp.session_id)
        return json.loads(found["result"]["value"])

    async def click(label):
        await session.event_bus.dispatch(ClickElementEvent(node=await session.get_element_by_index(await index(label))))
        return await selected()

    out = {"checkboxBefore": await index("Select photo 2")}
    await bb._hover_indexed_element(session, await index("Photo 2"))
    out["checkboxAfter"] = await index("Select photo 2") is not None
    out["checkboxStays"] = await index("Select photo 2") is not None
    out["one"] = await click("Select photo 2")
    await bb._click_indexed_element_holding(session, await index("Photo 6"), "Shift")
    out["range"] = await selected()
    out["afterwards"] = await click("Photo 4")

    runner = bb.Runner.__new__(bb.Runner)
    runner.spec, runner.submit_count, runner.pending_action = {"maxSubmits": 1, "allowIrreversible": False}, 0, None
    async def irreversible(description, _session):
        return True
    runner.irreversible = irreversible
    gated = await runner.gate("click_holding", {"index": await index("Pay now"), "key": "Control"}, session)
    out["gated"] = bool(gated and gated.is_done) and "Pay now" in runner.pending_action["description"]
    await session.stop()
    bb.RESULT_OUT.write("PROBE_JSON:" + json.dumps(out) + "\\n")
    bb.RESULT_OUT.flush()

asyncio.run(main())
`;

let chrome, profile, server, cdpPort;

before(async () => {
  if (SKIP) return;
  server = http.createServer((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(PAGE));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "bb-hover-shift-"));
  chrome = spawn(CHROME, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", "--window-size=800,700",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}/`,
  ], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !cdpPort; i++) {
    await sleep(100);
    if (fs.existsSync(portFile)) cdpPort = Number(fs.readFileSync(portFile, "utf8").split("\n")[0]) || undefined;
  }
  assert.ok(cdpPort, "Chrome did not start");
  await sleep(500);
});

after(async () => {
  if (chrome && chrome.exitCode === null) {
    const gone = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill("SIGKILL");
    await gone;
  }
  server?.close();
  if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("ai-browser.GOAL: hover reveals hover-only controls and Shift+click selects a range", { skip: SKIP, timeout: 60000 }, async () => {
  const out = await new Promise((resolve, reject) => {
    execFile(AGENT_PYTHON, ["-c", PROBE(cdpPort)], { timeout: 50000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const line = stdout.split("\n").find((l) => l.startsWith("PROBE_JSON:"));
      if (err || !line) return reject(new Error(`probe failed: ${err?.message}\n${stdout}\n${stderr.slice(-3000)}`));
      resolve(JSON.parse(line.slice("PROBE_JSON:".length)));
    });
  });
  assert.deepEqual(out, {
    checkboxBefore: null,
    checkboxAfter: true,
    checkboxStays: true,
    one: [2],
    range: [2, 3, 4, 5, 6],
    afterwards: [4], // a Shift key left down would select 4 to 6
    gated: true,
  });
});
