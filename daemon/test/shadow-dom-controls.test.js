// Regression tests for Shadow DOM & custom-styled radio/checkbox controls
// (such as Google Colab's Material 3 / MWC "Change runtime type" dialog):
// 1. Visibility/indexing of interactive opacity:0 native radio/checkbox inputs.
// 2. Shadow-piercing occlusion detection so real CDP clicks land on controls
//    inside open/closed shadow DOM, slotted buttons, and custom radio wrappers.
// 3. Shadow-DOM-aware page text extraction (fullText / readPage).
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
import WebSocket from "ws";
import { PageDriver } from "../goal.js";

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

const FIXTURE_HTML = `<!doctype html><html><head><style>
  body { margin: 0; font: 14px sans-serif; height: 2200px; }
  .custom-cb { position: relative; display: inline-block; width: 24px; height: 24px; cursor: pointer; }
  .custom-cb input { position: absolute; inset: 0; width: 24px; height: 24px; margin: 0; opacity: 0; z-index: 1; cursor: pointer; }
  .custom-cb .box { display: block; width: 18px; height: 18px; border: 2px solid #444; }
</style></head><body>
  <div id="page-top" style="padding: 16px;">Colab Notebook Header</div>
  <div style="height: 450px;"></div>
  <x-md-dialog id="rt-dialog">
    <div slot="headline">Change runtime type</div>
    <form slot="content" method="dialog">
      <colab-runtime-selector id="selector"></colab-runtime-selector>
      <div style="margin-top: 10px;">
        <div class="custom-cb">
          <input id="light-cb" type="checkbox" aria-label="Accept terms">
          <span class="box"></span>
        </div>
        <span>Accept terms</span>
      </div>
      <div style="margin-top: 8px;">
        <x-closed-btn id="closed-btn"></x-closed-btn>
      </div>
      <!-- Non-interactive / genuinely hidden checkables that must NOT be exposed -->
      <input id="radix-hidden" type="radio" aria-hidden="true" tabindex="-1"
        style="position:absolute;opacity:0;pointer-events:none;width:16px;height:16px;">
      <input id="sr-only" type="radio" aria-label="SR only"
        style="position:absolute;opacity:0;width:1px;height:1px;overflow:hidden;">
      <div style="opacity:0;width:24px;height:24px;">
        <input id="faded-cb" type="checkbox" aria-label="Faded container"
          style="opacity:0;width:20px;height:20px;">
      </div>
    </form>
    <x-md-button slot="actions" id="cancel-btn" value="cancel">Cancel</x-md-button>
    <x-md-button slot="actions" id="save-btn" value="ok">Save</x-md-button>
  </x-md-dialog>
  <script>
    window.__events = [];

    class XMdDialog extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: "open" });
        s.innerHTML = \`
          <style>
            :host { display: block; }
            dialog { margin: 0; position: fixed; top: 24px; left: 40px; width: 460px; padding: 16px; border: 1px solid #ccc; background: #fff; }
            .scrim { pointer-events: none; }
            .actions { margin-top: 12px; display: flex; gap: 8px; justify-content: flex-end; }
          </style>
          <div class="scrim"></div>
          <dialog id="native-dialog" role="alertdialog">
            <h2><slot name="headline"></slot></h2>
            <div class="content"><slot name="content"></slot></div>
            <div class="actions"><slot name="actions"></slot></div>
          </dialog>
        \`;
      }
      open() { this.shadowRoot.getElementById("native-dialog").showModal(); }
    }
    customElements.define("x-md-dialog", XMdDialog);

    class XMdButton extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: "open" });
        s.innerHTML = \`
          <style>
            :host { display: inline-block; }
            button { position: relative; min-width: 72px; height: 36px; padding: 0 16px; cursor: pointer; }
          </style>
          <button id="button" type="button"><span class="label"><slot></slot></span></button>
        \`;
        s.getElementById("button").addEventListener("click", (e) => {
          window.__events.push({ kind: "button", id: this.id, isTrusted: e.isTrusted });
        });
      }
    }
    customElements.define("x-md-button", XMdButton);

    class XMwcRadio extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: "open" });
        s.innerHTML = \`
          <style>
            :host { display: inline-block; width: 48px; height: 48px; }
            .mdc-radio { position: relative; display: inline-block; width: 40px; height: 40px; padding: 4px; cursor: pointer; }
            .mdc-radio__native-control {
              position: absolute; inset: 0; width: 48px; height: 48px; margin: 0;
              opacity: 0; z-index: 1; cursor: pointer; pointer-events: auto;
            }
            .mdc-radio__background { position: relative; width: 20px; height: 20px; margin: 10px; cursor: pointer; }
            .mdc-radio__outer-circle { width: 20px; height: 20px; border: 2px solid #555; border-radius: 50%; box-sizing: border-box; cursor: pointer; }
            .mdc-radio__inner-circle { width: 10px; height: 10px; border-radius: 50%; margin: 3px; cursor: pointer; }
          </style>
          <div class="mdc-radio mdc-radio--touch">
            <input class="mdc-radio__native-control" type="radio">
            <div class="mdc-radio__background">
              <div class="mdc-radio__outer-circle"></div>
              <div class="mdc-radio__inner-circle"></div>
            </div>
          </div>
        \`;
      }
      connectedCallback() {
        const input = this.shadowRoot.querySelector("input");
        const val = this.getAttribute("value") ?? "";
        const label = this.getAttribute("data-label") ?? "";
        const name = this.getAttribute("name") ?? "";
        input.name = name;
        input.value = val;
        input.setAttribute("aria-label", label);
        input.id = "radio-input-" + (val || "cpu").toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const div = this.shadowRoot.querySelector(".mdc-radio");
        div.id = "radio-div-" + (val || "cpu").toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const outer = this.shadowRoot.querySelector(".mdc-radio__outer-circle");
        outer.id = "radio-outer-" + (val || "cpu").toLowerCase().replace(/[^a-z0-9]+/g, "-");
        if (this.hasAttribute("checked")) input.checked = true;
        input.addEventListener("click", (e) => {
          // Mimic MWC radio group exclusivity across sibling shadow roots.
          const root = this.getRootNode();
          if (root && root.querySelectorAll) {
            for (const other of root.querySelectorAll('x-mwc-radio[name="' + name + '"]')) {
              const otherInput = other.shadowRoot.querySelector("input");
              otherInput.checked = other === this;
            }
          }
          window.__events.push({ kind: "radio", value: val, checked: input.checked, isTrusted: e.isTrusted });
        });
      }
      get checked() { return this.shadowRoot.querySelector("input").checked; }
    }
    customElements.define("x-mwc-radio", XMwcRadio);

    class XMwcFormfield extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: "open" });
        s.innerHTML = \`
          <style>
            :host { display: inline-flex; align-items: center; margin-right: 12px; }
            .mdc-form-field { display: inline-flex; align-items: center; }
            .mdc-label { display: block; cursor: default; }
          </style>
          <div class="mdc-form-field"><slot></slot><label class="mdc-label"></label></div>
        \`;
      }
      connectedCallback() {
        this.shadowRoot.querySelector("label").textContent = this.getAttribute("label") || "";
      }
    }
    customElements.define("x-mwc-formfield", XMwcFormfield);

    // Material 3 ElementInternals-style radio (no inner <input>, touch overlay inside shadow root)
    class XMd3Radio extends HTMLElement {
      constructor() {
        super();
        this.setAttribute("role", "radio");
        this.setAttribute("tabindex", "0");
        this.setAttribute("aria-checked", "false");
        const s = this.attachShadow({ mode: "open" });
        s.innerHTML = \`
          <style>
            :host { display: inline-block; width: 32px; height: 32px; cursor: pointer; }
            .touch { width: 32px; height: 32px; border: 2px solid #333; border-radius: 50%; box-sizing: border-box; }
          </style>
          <div class="touch"></div>
        \`;
        this.addEventListener("click", (e) => {
          this.setAttribute("aria-checked", "true");
          window.__events.push({ kind: "md3-radio", id: this.id, isTrusted: e.isTrusted });
        });
      }
    }
    customElements.define("x-md3-radio", XMd3Radio);

    class XClosedBtn extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: "closed" });
        s.innerHTML = \`<button id="closed-inner" style="width:120px;height:32px;cursor:pointer;">Closed action</button>\`;
        s.getElementById("closed-inner").addEventListener("click", (e) => {
          window.__events.push({ kind: "closed-btn", isTrusted: e.isTrusted });
        });
      }
    }
    customElements.define("x-closed-btn", XClosedBtn);

    class ColabRuntimeSelector extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: "open" });
        s.innerHTML = \`
          <style>
            .hidden-menu { display: none; }
            .covered-wrap { position: relative; width: 160px; height: 32px; margin-top: 8px; }
            .covered-wrap button { width: 160px; height: 32px; }
            .covered-wrap .blocker { position: absolute; inset: 0; background: rgba(255,0,0,0.4); z-index: 10; }
          </style>
          <div>Runtime type</div>
          <div>Python 3</div>
          <div class="hidden-menu">Hidden Option 2026.01</div>
          <div>Hardware accelerator</div>
          <div role="radiogroup">
            <x-mwc-formfield label="CPU">
              <x-mwc-radio name="accelerator" value="" data-label="CPU" checked></x-mwc-radio>
            </x-mwc-formfield>
            <x-mwc-formfield label="H100 GPU">
              <x-mwc-radio name="accelerator" value="GPU,H100" data-label="H100 GPU"></x-mwc-radio>
            </x-mwc-formfield>
            <x-mwc-formfield label="A100 GPU">
              <x-mwc-radio name="accelerator" value="GPU,A100" data-label="A100 GPU"></x-mwc-radio>
            </x-mwc-formfield>
          </div>
          <div style="margin-top:8px;">
            <x-md3-radio id="md3-high-ram" aria-label="High-RAM"></x-md3-radio>
            <span>High-RAM</span>
          </div>
          <div class="covered-wrap">
            <button id="shadow-covered-btn" type="button">Covered in shadow</button>
            <div class="blocker">Overlay</div>
          </div>
        \`;
      }
    }
    customElements.define("colab-runtime-selector", ColabRuntimeSelector);

    document.getElementById("light-cb").addEventListener("click", (e) => {
      window.__events.push({ kind: "light-cb", checked: e.target.checked, isTrusted: e.isTrusted });
    });

    window.scrollTo(0, 400);
    document.getElementById("rt-dialog").open();
  </script>
</body></html>`;

function serveFixture() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      const body = Buffer.from(FIXTURE_HTML);
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": body.length });
      res.end(body);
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
    await asyncio.sleep(0.5)

    watchdog = session._default_action_watchdog

    async def get_state():
        return await session.get_browser_state_summary(include_screenshot=False)

    def find_by_id(state, elem_id):
        for node in state.dom_state.selector_map.values():
            if (node.attributes or {}).get("id") == elem_id:
                return node
        return None

    async def check_occ(node):
        node_cdp = await session.cdp_client_for_node(node)
        rect = await session.get_element_coordinates(node.backend_node_id, node_cdp)
        assert rect is not None, f"no coordinates for {node.attributes}"
        return await watchdog._check_element_occlusion(
            node.backend_node_id, rect.x + rect.width / 2, rect.y + rect.height / 2, node_cdp
        )

    async def read_state():
        res = await cdp.cdp_client.send.Runtime.evaluate(
            params={"expression": """(() => {
              const sel = document.getElementById("selector").shadowRoot;
              const radios = Object.fromEntries(
                Array.from(sel.querySelectorAll("x-mwc-radio")).map(r => [r.getAttribute("data-label"), r.checked])
              );
              return {
                radios,
                md3Checked: sel.getElementById("md3-high-ram").getAttribute("aria-checked"),
                lightCbChecked: document.getElementById("light-cb").checked,
                events: window.__events,
              };
            })()""", "returnByValue": True},
            session_id=cdp.session_id,
        )
        return res["result"]["value"]

    state = await get_state()
    llm_text = state.dom_state.llm_representation()

    results = {
        "llm_has_h100_radio": "aria-label=H100 GPU" in llm_text and "type=radio" in llm_text,
        "llm_has_light_cb": "aria-label=Accept terms" in llm_text and "type=checkbox" in llm_text,
        "has_h100_input": find_by_id(state, "radio-input-gpu-h100") is not None,
        "has_cpu_input": find_by_id(state, "radio-input-cpu") is not None,
        "has_a100_input": find_by_id(state, "radio-input-gpu-a100") is not None,
        "has_light_cb": find_by_id(state, "light-cb") is not None,
        "has_radix_hidden": find_by_id(state, "radix-hidden") is not None,
        "has_sr_only": find_by_id(state, "sr-only") is not None,
        "has_faded_cb": find_by_id(state, "faded-cb") is not None,
    }

    # 1. Exact Colab failure repro: click the wrapper div.mdc-radio for H100 GPU.
    h100_div = find_by_id(state, "radio-div-gpu-h100")
    assert h100_div is not None, "radio-div-gpu-h100 missing"
    results["h100_div_occluded"] = await check_occ(h100_div)
    await session.event_bus.dispatch(ClickElementEvent(node=h100_div))
    await asyncio.sleep(0.2)
    results["after_div_click"] = (await read_state())["radios"]

    # 2. Click the innermost visual circle (div.mdc-radio__outer-circle) for A100 GPU.
    a100_outer = find_by_id(state, "radio-outer-gpu-a100")
    assert a100_outer is not None, "radio-outer-gpu-a100 missing"
    results["a100_outer_occluded"] = await check_occ(a100_outer)
    await session.event_bus.dispatch(ClickElementEvent(node=a100_outer))
    await asyncio.sleep(0.2)
    results["after_outer_click"] = (await read_state())["radios"]

    # 3. Click the native opacity:0 <input type=radio> for H100 GPU directly (when indexed).
    h100_input = find_by_id(state, "radio-input-gpu-h100")
    if h100_input is not None:
        results["h100_input_occluded"] = await check_occ(h100_input)
        await session.event_bus.dispatch(ClickElementEvent(node=h100_input))
        await asyncio.sleep(0.2)
        results["after_input_click"] = (await read_state())["radios"]
    else:
        results["h100_input_occluded"] = None
        results["after_input_click"] = None

    # 4. Material 3 ElementInternals-style radio inside shadow DOM.
    md3_radio = find_by_id(state, "md3-high-ram")
    assert md3_radio is not None, "md3-high-ram missing"
    results["md3_radio_occluded"] = await check_occ(md3_radio)
    await session.event_bus.dispatch(ClickElementEvent(node=md3_radio))
    await asyncio.sleep(0.2)

    # 5. Material 3 button with slotted light-DOM text ("Save").
    save_inner = next(
        (n for n in state.dom_state.selector_map.values()
         if (n.attributes or {}).get("id") == "button"
         and n.parent_node and n.parent_node.parent_node
         and (n.parent_node.parent_node.attributes or {}).get("id") == "save-btn"),
        None,
    )
    assert save_inner is not None, "inner Save button missing"
    results["save_inner_occluded"] = await check_occ(save_inner)
    await session.event_bus.dispatch(ClickElementEvent(node=save_inner))
    await asyncio.sleep(0.2)

    # 6. Light-DOM opacity:0 custom checkbox.
    light_cb = find_by_id(state, "light-cb")
    if light_cb is not None:
        results["light_cb_occluded"] = await check_occ(light_cb)
        await session.event_bus.dispatch(ClickElementEvent(node=light_cb))
        await asyncio.sleep(0.2)
    else:
        results["light_cb_occluded"] = None

    # 7. Closed shadow DOM button.
    closed_inner = find_by_id(state, "closed-inner")
    assert closed_inner is not None, "closed-inner button missing"
    results["closed_btn_occluded"] = await check_occ(closed_inner)
    await session.event_bus.dispatch(ClickElementEvent(node=closed_inner))
    await asyncio.sleep(0.2)

    # 8. Genuinely occluded button inside shadow DOM MUST still report occluded=True.
    covered_btn = find_by_id(state, "shadow-covered-btn")
    assert covered_btn is not None, "shadow-covered-btn missing"
    results["shadow_covered_occluded"] = await check_occ(covered_btn)

    results["final_state"] = await read_state()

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
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-shadow-dom-"));
  cdpPort = 41000 + Math.floor(Math.random() * 200);
  chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--no-sandbox",
      `--remote-debugging-port=${cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profileDir}`,
      "--force-device-scale-factor=2",
      "--no-first-run",
      "--window-size=900,800",
      `http://127.0.0.1:${fixture.port}/`,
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

test("shadow DOM and opacity:0 checkable controls are indexed, unoccluded, and selectable with trusted clicks", { skip: SKIP }, async () => {
  const res = await runPythonProbe(cdpPort);

  // Visually-replaced opacity:0 native radios & checkboxes must be indexed and shown to the LLM.
  assert.equal(res.has_cpu_input, true, "CPU opacity:0 native radio input must be indexed");
  assert.equal(res.has_h100_input, true, "H100 GPU opacity:0 native radio input must be indexed");
  assert.equal(res.has_a100_input, true, "A100 GPU opacity:0 native radio input must be indexed");
  assert.equal(res.llm_has_h100_radio, true, "LLM DOM representation must include labeled H100 GPU radio input");
  assert.equal(res.has_light_cb, true, "light-DOM opacity:0 custom checkbox must be indexed");
  assert.equal(res.llm_has_light_cb, true, "LLM DOM representation must include labeled light-DOM checkbox");

  // Non-interactive / genuinely hidden checkables must stay excluded.
  assert.equal(res.has_radix_hidden, false, "aria-hidden / pointer-events:none bubble input must stay excluded");
  assert.equal(res.has_sr_only, false, "1x1 sr-only input must stay excluded");
  assert.equal(res.has_faded_cb, false, "input inside opacity:0 container must stay excluded");

  // Exact Colab repro: clicking wrapper div.mdc-radio, visual outer-circle, or native input selects the radio.
  assert.equal(res.h100_div_occluded, false, "shadow-DOM mdc-radio wrapper must not be falsely flagged occluded");
  assert.equal(res.after_div_click["H100 GPU"], true, "clicking shadow-DOM mdc-radio wrapper must select H100 GPU");
  assert.equal(res.after_div_click["CPU"], false, "selecting H100 GPU must uncheck CPU");

  assert.equal(res.a100_outer_occluded, false, "visual circle under opacity:0 native radio must not be flagged occluded");
  assert.equal(res.after_outer_click["A100 GPU"], true, "clicking visual circle must select A100 GPU via real click");

  assert.equal(res.h100_input_occluded, false, "native shadow-DOM radio input must not be flagged occluded");
  assert.equal(res.after_input_click["H100 GPU"], true, "clicking native radio input directly must select H100 GPU");

  // Material 3 ElementInternals radio, slotted Save button, light-DOM custom checkbox, and closed shadow button.
  assert.equal(res.md3_radio_occluded, false, "ElementInternals md3-radio must not be flagged occluded");
  assert.equal(res.save_inner_occluded, false, "shadow-DOM button with slotted text must not be flagged occluded");
  assert.equal(res.light_cb_occluded, false, "light-DOM opacity:0 checkbox must not be flagged occluded");
  assert.equal(res.closed_btn_occluded, false, "closed shadow DOM button must not be flagged occluded");

  const final = res.final_state;
  assert.equal(final.md3Checked, "true", "ElementInternals radio must become checked");
  assert.equal(final.lightCbChecked, true, "light-DOM opacity:0 checkbox must become checked");
  assert.equal(
    final.events.some((e) => e.kind === "radio" && e.value === "GPU,H100" && e.isTrusted === true),
    true,
    "radio click must be a trusted CDP mouse click",
  );
  assert.equal(
    final.events.some((e) => e.kind === "button" && e.id === "save-btn" && e.isTrusted === true),
    true,
    "slotted shadow-DOM button click must be trusted",
  );
  assert.equal(
    final.events.some((e) => e.kind === "closed-btn" && e.isTrusted === true),
    true,
    "closed shadow-DOM button click must be trusted",
  );

  // Genuine occlusion inside shadow DOM must still be detected.
  assert.equal(res.shadow_covered_occluded, true, "genuinely covered shadow-DOM button must still report occluded");
});

test("PageDriver.fullText and readPage include visible shadow-DOM text without duplicating slotted light-DOM text", { skip: SKIP }, async () => {
  const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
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
    currentWidth: 900,
    currentHeight: 800,
    sendCdp: (method, params = {}, _timeout, sessionId) => new Promise((resolve, reject) => {
      const myId = ++id;
      pending.set(myId, { resolve, reject });
      ws.send(JSON.stringify({ id: myId, method, params, ...(sessionId ? { sessionId } : {}) }));
    }),
    onEvent: (cb) => listeners.push(cb),
  };
  try {
    await session.sendCdp("Page.enable");
    const driver = new PageDriver(session);
    const full = await driver.fullText(20000);
    const read = await driver.readPage(20000);

    for (const result of [full, read]) {
      assert.match(result.content, /Change runtime type/);
      assert.match(result.content, /Runtime type/);
      assert.match(result.content, /Python 3/);
      assert.match(result.content, /Hardware accelerator/);
      assert.match(result.content, /CPU/);
      assert.match(result.content, /H100 GPU/);
      assert.match(result.content, /A100 GPU/);
      assert.match(result.content, /High-RAM/);
      assert.match(result.content, /Cancel/);
      assert.match(result.content, /Save/);
      // Display:none shadow content must NOT leak into extracted text.
      assert.doesNotMatch(result.content, /Hidden Option 2026\.01/);
      // Slotted light-DOM text must appear once, not twice.
      assert.equal(result.content.match(/Change runtime type/g)?.length, 1);
      assert.equal(result.content.match(/\bSave\b/g)?.length, 1);
    }
  } finally {
    ws.close();
  }
});
