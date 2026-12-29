import http from "node:http";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import WebSocket from "ws";
import { CAPTCHA_SECONDS, handleCaptcha } from "./captcha.js";
import { PageDriver, answerDialog, askForGoal, runGoal } from "./goal.js";
import { PasskeySlot } from "./passkey.js";
import { TotpSlot, fillOneTimeCode } from "./totp.js";
import { SecretSlot } from "./secrets.js";
import { Egress, proxyTimezone } from "./egress.js";
import { chromeStats, reapOrphans, stopChrome } from "./process-guard.js";
import { limits, reserve, scopedGoal, sweep } from "./lifecycle.js";
import { HeldCalls } from "./held-calls.js";

const config = limits();

// ai-browser.GOAL.2/FIX.1: completed goals and their per-goal runner logs are
// retained for 30 minutes and seven days respectively.
const GOAL_RETENTION_MS = 30 * 60 * 1000;
const GOAL_LOG_RETENTION_MS = 7 * 24 * 3600 * 1000;
const GOALS_DIR = path.join(os.homedir(), ".patchright-browser", "goals");
const DAEMON_LOG = path.join(os.homedir(), ".patchright-browser", "daemon.log");
const goals = new Map();

function pruneGoals(now = Date.now()) {
  // ai-browser.GOAL.2: release completed goal records after their 30-minute
  // result retention so sessions and runner metadata cannot accumulate.
  for (const [id, record] of goals) {
    if (record.endedAt && now - record.endedAt > GOAL_RETENTION_MS) goals.delete(id);
  }
}

function pruneGoalLogs(now = Date.now()) {
  pruneGoals(now);
  fs.mkdirSync(GOALS_DIR, { recursive: true });
  for (const file of fs.readdirSync(GOALS_DIR, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".log")) continue;
    const full = path.join(GOALS_DIR, file.name);
    try {
      if (now - fs.statSync(full).mtimeMs > GOAL_LOG_RETENTION_MS) fs.rmSync(full, { force: true });
    } catch {}
  }
}

function daemonLog(entry) {
  fs.mkdirSync(path.dirname(DAEMON_LOG), { recursive: true });
  fs.appendFileSync(DAEMON_LOG, `${JSON.stringify(entry)}\n`);
}

function tailFile(file, count) {
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(1000, Number(count) || 100))).join("\n");
  } catch {
    return "";
  }
}

pruneGoalLogs();

const PORT = parseInt(process.env.PATCHRIGHT_PORT || "39482", 10);
const CDP_PORT = PORT + 1;
const DAEMON_DIR = path.join(os.homedir(), ".patchright-browser");
const PROFILE_DIR = process.env.AI_BROWSER_PROFILE_DIR || DAEMON_DIR;
const USER_DATA_DIR = path.join(PROFILE_DIR, "user-data");
const TOKEN_FILE = path.join(DAEMON_DIR, "token");
const GEO_FILE = path.join(DAEMON_DIR, "geo.json");
const CHROME_HOME = path.join(DAEMON_DIR, "google-chrome");
const BUNDLED_CHROME = path.join(CHROME_HOME, "opt", "google", "chrome", "chrome");
const CHROME_REFRESH_MS = 14 * 24 * 3600 * 1000;
// Physical X screen; with the 2x scale factor pages see a 1920x1080 desktop screen.
const XVFB_SCREEN = "3840x2160x24";
const DEVICE_SCALE_FACTOR = 2;
// _NET_WORKAREA (x, y, width, height in physical pixels): a 32px top panel
// like GNOME's, so screen.availHeight/availTop match a desktop session rather
// than a bare X server. -noreset keeps the root property alive after xprop exits.
const XVFB_WORKAREA = "0, 64, 3840, 2096";
const EVENT_RING_SIZE = 200;
// Keep failed captcha subresource requests visible without recording every
// image/font on ordinary pages. Domain fencing is navigation-only; these
// entries are diagnostics, never request interception.
const CAPTCHA_NETWORK_HOST = /(?:^|\.)(?:hcaptcha\.com|stripecdn\.com|stripe\.network|stripethirdparty-srv|js\.stripe\.com)$/i;
function installDomEventObserver() {
  if (globalThis.__bbDomEventQueue && globalThis.__bbDomEventObserver) return;
  globalThis.__bbDomEventQueue = globalThis.__bbDomEventQueue || [];
  const selector = '[role="alert"],[role="status"],[class*="Snackbar"],[class*="snackbar"],[class*="Toast"],[class*="toast"],[class*="notification"]';
  const textOf = (node) => String(node?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 500);
  const matches = (node) => node?.nodeType === 1 && node.matches?.(selector);
  const push = (node, action) => {
    if (!matches(node)) return;
    const text = textOf(node);
    if (!text) return;
    globalThis.__bbDomEventQueue.push({ action, text, at: Date.now() });
    if (globalThis.__bbDomEventQueue.length > 100) globalThis.__bbDomEventQueue.splice(0, globalThis.__bbDomEventQueue.length - 100);
  };
  const scan = (node, action) => {
    if (!node || node.nodeType !== 1) return;
    push(node, action);
    for (const child of node.querySelectorAll?.(selector) || []) push(child, action);
  };
  const start = () => {
    if (!document.documentElement) return setTimeout(start, 0);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) scan(node, "appeared");
        for (const node of record.removedNodes) scan(node, "disappeared");
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    globalThis.__bbDomEventObserver = observer;
  };
  start();
}
const DOM_EVENT_SOURCE = `(${installDomEventObserver.toString()})()`;

// A page that launches an app link (slack://, zoommtg://, mailto:) makes Chrome
// show its "Open xdg-open?" dialog. That dialog is browser UI: screenshots and
// the DOM never show it, yet it swallows every mouse and key event sent to the
// tab until someone answers it, so the goal's clicks silently do nothing. No
// desktop app can open here, so cancel such navigations before Chrome sees
// them (isolated world: the page cannot observe the listener).
function installExternalProtocolGuard() {
  if (globalThis.__bbExternalProtocolGuard || !globalThis.navigation) return;
  globalThis.__bbExternalProtocolGuard = true;
  const web = /^(?:https?|about|blob|data|file|javascript|chrome|chrome-extension|devtools):$/;
  navigation.addEventListener("navigate", (event) => {
    let protocol;
    try { protocol = new URL(event.destination.url).protocol; } catch { return; }
    if (web.test(protocol) || !event.cancelable) return;
    event.preventDefault();
    const queue = (globalThis.__bbDomEventQueue ||= []);
    queue.push({ action: "blocked", text: `Blocked a link to an external app (${protocol}); none can open in this browser`, at: Date.now() });
  });
}
const EXTERNAL_PROTOCOL_GUARD_SOURCE = `(${installExternalProtocolGuard.toString()})()`;

// Every request must carry this token: the daemon can drive the browser and
// run code in pages, so no other local process or web page may call it.
function loadToken() {
  fs.mkdirSync(DAEMON_DIR, { recursive: true });
  try {
    const existing = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(existing)) return existing;
  } catch {}
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  return token;
}
const TOKEN = loadToken();
const TOKEN_BUFFER = Buffer.from(TOKEN);

function authorized(req) {
  const host = String(req.headers.host || "");
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return false;
  const given = Buffer.from(String(req.headers["x-ai-browser-token"] || ""));
  return given.length === TOKEN_BUFFER.length && crypto.timingSafeEqual(given, TOKEN_BUFFER);
}

// Real Google Chrome, not Chromium/Chrome for Testing: pages see the "Google
// Chrome" brand and the proprietary codecs (H.264/AAC) that real users have.
async function installGoogleChrome() {
  const deb = path.join(DAEMON_DIR, "google-chrome-stable.deb");
  const staging = `${CHROME_HOME}.new`;
  const res = await fetch("https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb", { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`Chrome download HTTP ${res.status}`);
  fs.writeFileSync(deb, Buffer.from(await res.arrayBuffer()));
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    execFileSync("dpkg-deb", ["-x", deb, staging]);
    // The SUID sandbox helper only works when root-owned; without it Chrome
    // would abort instead of falling back, so drop it (we pass --no-sandbox).
    fs.rmSync(path.join(staging, "opt", "google", "chrome", "chrome-sandbox"), { force: true });
    fs.writeFileSync(path.join(staging, "installed-at"), new Date().toISOString());
    fs.rmSync(CHROME_HOME, { recursive: true, force: true });
    fs.renameSync(staging, CHROME_HOME);
  } finally {
    fs.rmSync(deb, { force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
  console.log(`Installed ${execFileSync(BUNDLED_CHROME, ["--version"]).toString().trim()}`);
}

async function resolveChromePath() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  // The binary itself, not the /usr/bin wrapper script: started through the
  // wrapper, Chrome rewrites its browser process's command line into a single
  // argv[0], which process-guard.js refuses as proof that it owns the process,
  // so the daemon could not verify the Chrome it started (seen on boat boxes,
  // ai-browser.BOX.1).
  const system = [
    "/opt/google/chrome/chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => fs.existsSync(p));
  if (system) return system;
  if (process.platform === "linux" && process.arch === "x64") {
    let stale = true;
    try {
      stale = Date.now() - fs.statSync(path.join(CHROME_HOME, "installed-at")).mtimeMs > CHROME_REFRESH_MS;
    } catch {}
    if (stale || !fs.existsSync(BUNDLED_CHROME)) {
      try {
        console.log("[progress] Building missing AI Browser runtime: downloading Google Chrome");
        await installGoogleChrome();
      } catch (err) {
        console.error("Google Chrome install/refresh failed:", err);
      }
    }
    if (fs.existsSync(BUNDLED_CHROME)) return BUNDLED_CHROME;
  }
  const fallback = [
    path.join(os.homedir(), ".cache/puppeteer/chrome/linux-148.0.7778.97/chrome-linux64/chrome"),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ].find((p) => fs.existsSync(p));
  console.error(`WARNING: Google Chrome unavailable, using ${fallback || "google-chrome"}; pages will see a Chromium brand`);
  return fallback || "google-chrome";
}

// A sandbox needs either a root-owned SUID helper or unprivileged user namespaces.
function needsNoSandbox(chromePath) {
  if (process.platform !== "linux") return false;
  try {
    const helper = fs.statSync(path.join(path.dirname(chromePath), "chrome-sandbox"));
    if (helper.uid === 0 && (helper.mode & 0o4000)) return false;
  } catch {}
  try {
    execFileSync("unshare", ["-Ur", "true"], { stdio: "ignore" });
    return false;
  } catch {
    return true;
  }
}

// The page clock must match where the IP appears to be, not the host's zone.
// For a proxied tab, ask ipinfo through that proxy; resolving it from the
// daemon would otherwise describe the host egress and leave an obvious
// timezone/IP mismatch in the page.
async function resolveTimezone(proxy = null) {
  if (proxy) {
    // Never the direct-host or cached geo for a proxy (see proxyTimezone).
    return (await proxyTimezone(proxy)) || process.env.AI_BROWSER_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  if (process.env.AI_BROWSER_TZ) return process.env.AI_BROWSER_TZ;
  try {
    const res = await fetch("https://ipinfo.io/json", { signal: AbortSignal.timeout(3000) });
    const geo = await res.json();
    if (geo?.timezone) {
      fs.writeFileSync(GEO_FILE, JSON.stringify({ ip: geo.ip, country: geo.country, timezone: geo.timezone, at: new Date().toISOString() }));
      return geo.timezone;
    }
  } catch {}
  try {
    return JSON.parse(fs.readFileSync(GEO_FILE, "utf8")).timezone;
  } catch {}
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
let uaBrands = null;
const sessions = new Map();
async function getChromeVersion(cdpPort) {
  for (const host of [`127.0.0.1`, `[::1]`]) {
    try {
      return await new Promise((resolve, reject) => {
        const req = http.get(`http://${host}:${cdpPort}/json/version`, (res) => {
          let str = "";
          res.on("data", (c) => str += c);
          res.on("end", () => {
            try { resolve(JSON.parse(str)); } catch (e) { reject(e); }
          });
        });
        req.on("error", reject);
        req.setTimeout(400, () => { req.destroy(); reject(new Error("timeout")); });
      });
    } catch {}
  }
  return null;
}
// A target can disappear between Target.createTarget and the page websocket
// handshake (renderer crashes and navigations do this). Keep target health
// checks separate from the session map so stale registry entries never get
// handed to browser-use.
async function findPageTarget(browser, targetId) {
  try {
    const result = await browser.cdp("Target.getTargets", {}, 5000);
    return result?.targetInfos?.find((target) => target.targetId === targetId && target.type === "page") || null;
  } catch {
    // null means "not found"; undefined means Chrome itself could not be
    // queried, in which case callers should preserve a possibly healthy tab.
    return undefined;
  }
}

async function waitForPageTarget(browser, targetId, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  let queryFailed = false;
  while (Date.now() < deadline) {
    const target = await findPageTarget(browser, targetId);
    if (target) return target;
    if (target === undefined) queryFailed = true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return queryFailed ? undefined : findPageTarget(browser, targetId);
}

async function closeTarget(browser, targetId) {
  if (!targetId) return;
  await browser.cdp("Target.closeTarget", { targetId }, 5000).catch(() => {});
}

async function createPageTarget(browser, params, attempts = 3, targetTimeoutMs = 1500) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let targetId;
    let target;
    try {
      ({ targetId } = await browser.cdp("Target.createTarget", params, 5000));
      target = await waitForPageTarget(browser, targetId, targetTimeoutMs);
      if (target) {
        browser.createdTargetIds?.add(targetId);
        return targetId;
      }
      lastError = new Error(`Target ${targetId || "(none)"} disappeared before attach`);
    } catch (err) {
      lastError = err;
    }
    // We own the acknowledged ID even when the subsequent health check failed.
    await closeTarget(browser, targetId);
    await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
  }
  throw lastError || new Error("Failed to create a live page target");
}

export { findPageTarget, waitForPageTarget, createPageTarget };


function newTabId(threadId) {
  const suffix = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return threadId ? `${threadId}:${suffix}` : suffix;
}

class ChromeInstance {
  constructor({ proxy = null, cdpPort, userDataDir }) {
    this.proxy = proxy;
    this.cdpPort = cdpPort;
    this.userDataDir = userDataDir;
    this.chromeProcess = null;
    this.browserWs = null;
    this.browserVersion = null;
    this.browserCdpId = 0;
    this.browserPending = new Map();
    this.createdTargetIds = new Set();
    this.startPromise = null;
    this.stopping = null;
    this.opening = 0;
  }

  tabs() {
    return [...sessions.values()].filter(s => s.browser === this);
  }

  stats() {
    return chromeStats(this);
  }

  async cleanTargets() {
    if (this.opening || this.stopping || this.browserWs?.readyState !== 1 || this.tabs().some(s => s.recoveryPromise)) return;
    const [pages, contexts] = await Promise.all([
      this.cdp("Target.getTargets", {}, 3000).catch(() => null),
      this.cdp("Target.getBrowserContexts", {}, 3000).catch(() => null),
    ]);
    if (this.opening || this.stopping || this.tabs().some(s => s.recoveryPromise)) return;
    const owned = new Set(this.tabs().map(s => s.targetId));
    // Only the default profile is persistent. Incognito contexts and pages
    // without an opener (e.g. runner-created new tabs) have no panel owner.
    await Promise.all([
      ...(pages?.targetInfos || []).filter(t => t.type === "page" &&
        !owned.has(t.targetId) && !this.createdTargetIds.has(t.targetId))
        .map(t => closeTarget(this, t.targetId)),
      ...(contexts?.browserContextIds || []).map(browserContextId =>
        this.cdp("Target.disposeBrowserContext", { browserContextId }, 3000).catch(() => {})),
    ]);
  }

  stopIfEmpty() {
    if (!this.opening && !this.tabs().length && this.chromeProcess) return this.stop();
  }

  stop() {
    if (!this.stopping) {
      this.stopping = this.stopOnce().finally(() => { this.stopping = null; });
    }
    return this.stopping;
  }

  async stopOnce() {
    for (const tab of this.tabs()) tab.handleProcessExit();
    if (this.chromeProcess) {
      const child = this.chromeProcess;
      const exited = new Promise(resolve => child.once("close", resolve));
      await this.cdp("Browser.close", {}, 2000).catch(() => {});
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1000).unref())]);
      if (this.chromeProcess === child) await stopChrome(this);
    }
    this.browserWs?.terminate();
    this.createdTargetIds.clear();
  }

  cdp(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.browserWs || this.browserWs.readyState !== 1) return reject(new Error("browser CDP socket not open"));
      const id = ++this.browserCdpId;
      const timer = setTimeout(() => {
        if (this.browserPending.delete(id)) reject(new Error(`browser CDP timeout for ${method}`));
      }, timeoutMs);
      this.browserPending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.browserWs.send(JSON.stringify({ id, method, params }));
    });
  }

  async start() {
    if (!this.startPromise) this.startPromise = this.startOnce().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async startOnce() {
    await startup;
    if (this.stopping) await this.stopping;
    if (this.chromeProcess && this.browserWs?.readyState === 1) return this;
    let versionData = await getChromeVersion(this.cdpPort);
    if (!this.chromeProcess) {
      if (versionData) throw new Error(`Chrome port ${this.cdpPort} is already in use`);
      fs.mkdirSync(this.userDataDir, { recursive: true });
      const chromePath = await resolveChromePath();
      const timezone = await resolveTimezone(this.proxy);
      const chromeArgs = [
        `--remote-debugging-port=${this.cdpPort}`,
        `--bb-ai-browser-daemon-port=${PORT}`,
        // Chrome 157 defaults its DevTools listener to IPv6 loopback when
        // this address is omitted, while the daemon intentionally connects
        // over IPv4 (127.0.0.1).
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${this.userDataDir}`,
        ...(this.proxy ? [`--proxy-server=${this.proxy}`] : []),
        ...(needsNoSandbox(chromePath) ? ["--no-sandbox"] : []),
        "--no-default-browser-check",
        "--no-first-run",
        "--disable-features=ChromeWhatsNewUI",
        "--hide-crash-restore-bubble",
        "--password-store=basic",
        // WebGL through Mesa's OpenGL (llvmpipe on GPU-less hosts) like a Linux
        // desktop without vendor drivers; Chrome blocklists llvmpipe, so the
        // blocklist is ignored. Without a usable GLX, Chrome falls back to SwiftShader.
        "--use-gl=angle",
        "--use-angle=gl",
        "--ignore-gpu-blocklist",
        "--enable-unsafe-swiftshader",
        "--enable-webgl",
        // Pages see prefers-color-scheme: dark, as for a desktop in dark mode.
        "--force-dark-mode",
        "--disable-dev-shm-usage",
        `--renderer-process-limit=${config.renderers}`,
        `--force-device-scale-factor=${DEVICE_SCALE_FACTOR}`,
        "--window-size=600,1040",
        "--lang=en-US",
        "--accept-lang=en-US,en",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "about:blank",
      ];
      const hasXvfb = fs.existsSync("/usr/bin/xvfb-run");
      const launchBin = hasXvfb ? "/usr/bin/xvfb-run" : chromePath;
      // sh sets the work area on the new X server (when xprop exists), then execs Chrome.
      const launchArgs = hasXvfb
        ? [
          "-a", "-s", `-screen 0 ${XVFB_SCREEN} -noreset`,
          "/bin/sh", "-c",
          'command -v xprop >/dev/null && xprop -root -f _NET_WORKAREA 32c -set _NET_WORKAREA "$0"; exec "$@"',
          XVFB_WORKAREA, chromePath, ...chromeArgs,
        ]
        : ["--headless=new", ...chromeArgs];
      console.log(`Launching ${chromePath} (TZ=${timezone}, proxy=${this.proxy || "direct"}, xvfb=${hasXvfb})`);
      const log = fs.openSync(path.join(DAEMON_DIR, this.proxy ? `chrome-proxy-${this.cdpPort}.log` : "chrome.log"), "a");
      this.chromeProcess = spawn(launchBin, launchArgs, {
        stdio: ["ignore", log, log],
        detached: true,
        env: { ...process.env, TZ: timezone },
      });
      fs.closeSync(log);
      const child = this.chromeProcess;
      child.once("error", err => console.error("Chrome launch failed:", err.message));
      child.once("close", () => {
        if (this.chromeProcess !== child) return;
        this.chromeProcess = null;
        this.browserWs?.terminate();
        this.browserWs = null;
        this.createdTargetIds.clear();
        // ai-browser.GOAL.3: Chrome exit aborts every attached goal with a cause.
        for (const session of this.tabs()) session.handleProcessExit("browser/Chrome exited");
      });
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 150));
        versionData = await getChromeVersion(this.cdpPort);
        if (versionData?.webSocketDebuggerUrl) break;
      }
    }
    if (!versionData?.webSocketDebuggerUrl || !this.chromeProcess || (process.platform === "linux" && !chromeStats(this))) {
      throw new Error(`Failed to verify Chrome on ${this.cdpPort}`);
    }
    this.browserVersion = versionData;
    if (!this.browserWs || this.browserWs.readyState !== 1) {
      this.browserWs = new WebSocket(versionData.webSocketDebuggerUrl, { perMessageDeflate: false });
      this.browserWs.on("message", (raw) => this.onMessage(raw));
      const ws = this.browserWs;
      ws.on("close", () => {
        if (this.browserWs !== ws) return;
        this.browserWs = null;
        for (const { reject } of this.browserPending.values()) reject(new Error("browser CDP socket closed"));
        this.browserPending.clear();
      });
      await new Promise((resolve, reject) => {
        this.browserWs.once("open", resolve);
        this.browserWs.once("error", reject);
      });
      await this.cdp("Target.setDiscoverTargets", { discover: true });
    }
    return this;
  }

  onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.id && this.browserPending.has(msg.id)) {
      const { resolve, reject } = this.browserPending.get(msg.id);
      this.browserPending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === "Target.targetDestroyed") {
      const tab = this.tabs().find(s => s.targetId === msg.params.targetId);
      if (tab && !tab.recoveryPromise) void tab.close();
      return;
    }
    if (msg.method !== "Target.targetCreated") return;
    const { targetInfo } = msg.params || {};
    if (targetInfo?.type !== "page" || this.stopping) return;
    const tabs = this.tabs();
    if (tabs.some(s => s.targetId === targetInfo.targetId)) return;
    if (!targetInfo.openerId) {
      // createTarget events precede the response containing their ID.
      if (!this.opening && !tabs.some(s => s.recoveryPromise)) void closeTarget(this, targetInfo.targetId);
      return;
    }
    const opener = tabs.find(s => s.targetId === targetInfo.openerId);
    const slot = opener && !opener.scope?.ending && reserve(this, config, opener);
    if (!slot) {
      void closeTarget(this, targetInfo.targetId);
      return;
    }
    const tabId = newTabId(opener.threadId);
    const popup = new BrowserSession({
      browser: this,
      tabId,
      threadId: opener.threadId,
      targetId: targetInfo.targetId,
      wsUrl: `ws://127.0.0.1:${this.cdpPort}/devtools/page/${targetInfo.targetId}`,
      initialUrl: targetInfo.url,
      browserContextId: opener.browserContextId,
      timezone: opener.timezone,
      adopt: true,
      preservePage: true,
    });
    // Publish ownership before awaiting CDP: nested popups and goal cleanup
    // can both arrive before the first socket handshake completes.
    popup.scope = opener.scope;
    popup.scope?.popups.add(popup);
    popup.goal = opener.goal;
    popup.goal?.sessions.add(popup);
    popup.goalRunning = Boolean(popup.scope);
    popup.connecting = true;
    sessions.set(tabId, popup);
    this.opening--;
    slot.then(async () => {
      if (popup.disposed) return;
      await popup.connect();
      popup.connecting = false;
      if (popup.disposed || popup.scope) return;
      const payload = `event: new-tab\ndata: ${JSON.stringify({
        tabId,
        threadId: opener.threadId,
        url: targetInfo.url || "about:blank",
        title: targetInfo.title || "New Tab",
      })}\n\n`;
      for (const client of opener.clients) client.write(payload);
    }).catch(() => popup.close());
  }
}
const PROXY_WEBRTC_SOURCE = `(() => {
  const Native = globalThis.RTCPeerConnection;
  if (typeof Native !== "function" || Native.__bbProxySafe) return;
  function ProxyRTCPeerConnection(config = {}, ...args) {
    return new Native({ ...config, iceTransportPolicy: "relay" }, ...args);
  }
  ProxyRTCPeerConnection.prototype = Native.prototype;
  Object.defineProperty(ProxyRTCPeerConnection, "name", { value: "RTCPeerConnection" });
  Object.defineProperty(ProxyRTCPeerConnection, "length", { value: 0 });
  Object.defineProperty(ProxyRTCPeerConnection, "__bbProxySafe", { value: true });
  globalThis.RTCPeerConnection = ProxyRTCPeerConnection;
})()`;

const defaultBrowser = new ChromeInstance({ cdpPort: CDP_PORT, userDataDir: USER_DATA_DIR });
const egress = new Egress(DAEMON_DIR);
const proxyBrowsers = new Map();
const proxyPorts = new Map();

function proxyProfile(proxy) {
  const hash = crypto.createHash("sha256").update(proxy).digest("hex");
  let cdpPort = PORT + 2 + (parseInt(hash.slice(0, 6), 16) % 10000);
  while ([...proxyPorts.entries()].some(([other, port]) => other !== proxy && port === cdpPort)) cdpPort++;
  proxyPorts.set(proxy, cdpPort);
  return { cdpPort, userDataDir: path.join(PROFILE_DIR, `proxy-${hash.slice(0, 16)}`) };
}

function getBrowser(proxy = null) {
  if (!proxy) return defaultBrowser;
  const key = String(proxy);
  let browser = proxyBrowsers.get(key);
  if (!browser) {
    browser = new ChromeInstance({ proxy: key, ...proxyProfile(key) });
    proxyBrowsers.set(key, browser);
  }
  return browser;
}

class BrowserSession {
  constructor({ browser, tabId, threadId, targetId, wsUrl, initialUrl, browserContextId, timezone = null, adopt = false, preservePage = false }) {
    this.browser = browser;
    this.browserContextId = browserContextId || null;
    this.timezone = timezone || null;
    this.tabId = tabId;
    this.threadId = threadId || null;
    this.targetId = targetId;
    this.wsUrl = wsUrl;
    this.ws = null;
    this.cdpId = 1;
    this.pendingCdp = new Map();
    this.clients = new Set();
    this.currentUrl = initialUrl || "https://www.google.com/";
    // Adopted tabs and popups preserve the page already owned by Chrome. In
    // particular, a popup is often reported as about:blank before its opener's
    // navigation commits, so it must never be treated as a new tab.
    this.adopt = adopt;
    this.preservePage = preservePage;
    this.uaOverridden = false;
    this.screencastKey = null; // size of the running screencast, null when stopped
    this.currentTitle = "AI Browser";
    this.lastFrameData = null;
    this.isMobile = false;
    this.deviceScaleFactor = DEVICE_SCALE_FACTOR;
    this.currentWidth = 600;
    this.currentHeight = 900;
    this.windowFrame = null;
    this.lastActive = Date.now();
    this.readers = 0;
    this.disposed = false;
    this.closed = false;
    this.frameCaptureTimer = null;
    this.isCapturingFrame = false;
    this.activeTickerTimer = null;
    this.tickerUntil = 0;
    this.eventListeners = new Set();
    this.events = [];
    this.eventRedactor = (value) => String(value ?? "");
    this.networkRequests = new Map();
    this.isolatedContextId = null;
    this.eventPollTimer = null;
    this.domDrainPromise = null;
    this.pendingEventTasks = new Set();
    this.eventsStarted = Date.now();
    this.dialogs = [];
    // ai-browser.GOAL.1: reserve the tab before asynchronous goal startup so a
    // lifecycle sweep cannot mistake it for an idle tab.
    this.goalStarting = false;
    this.goalRunning = false;
    this.recoveryPromise = null;
    this.recoveryEnabled = false;
    this.driver = new PageDriver(this);
    this.passkey = new PasskeySlot(this);
    this.totp = new TotpSlot(this);
    this.secrets = new SecretSlot();
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }
  setEventRedactor(redactor) {
    this.eventRedactor = typeof redactor === "function" ? redactor : ((value) => String(value ?? ""));
    this.events = this.events.map((event) => this.redactEvent(event));
  }

  redactEvent(event) {
    const copy = { ...event };
    for (const key of ["text", "url", "body", "message"]) {
      if (copy[key] != null) copy[key] = this.eventRedactor(copy[key]);
    }
    return copy;
  }

  recordEvent(event) {
    this.events.push(this.redactEvent({ ...event, at: event.at || Date.now() }));
    if (this.events.length > EVENT_RING_SIZE) this.events.splice(0, this.events.length - EVENT_RING_SIZE);
  }

  eventsSince(since = 0) {
    const value = Number(since) || 0;
    const cutoff = value > 1e12 ? value : value > 0 ? Date.now() - value : 0;
    return this.events.filter((event) => event.at >= cutoff).map((event) => ({ ...event }));
  }

  sanitizeEventUrl(value) {
    try {
      const parsed = new URL(String(value));
      if (parsed.search) {
        for (const [key] of parsed.searchParams) parsed.searchParams.set(key, "[redacted]");
      }
      parsed.hash = "";
      return this.eventRedactor(parsed.toString());
    } catch {
      return this.eventRedactor(String(value || ""));
    }
  }

  captureLogEntry(entry) {
    const level = entry.level === "warning" ? "warn" : entry.level;
    if (level !== "warn" && level !== "error") return;
    const args = Array.isArray(entry.args)
      ? entry.args.map((arg) => arg?.value ?? arg?.description ?? arg?.unserializableValue ?? "").join(" ")
      : "";
    const exception = entry.source === "javascript" || /uncaught exception/i.test(entry.text || args);
    this.recordEvent({
      type: exception ? "exception" : "console",
      level,
      source: entry.source,
      text: entry.text || args,
      ...(entry.url ? { url: this.sanitizeEventUrl(entry.url) } : {}),
      ...(entry.lineNumber != null ? { line: entry.lineNumber } : {}),
    });
  }


  captureNetworkRequest(params, sessionId) {
    const type = String(params.type || "").toLowerCase();
    const url = String(params.request?.url || "");
    let captchaAsset = false;
    try { captchaAsset = CAPTCHA_NETWORK_HOST.test(new URL(url).hostname); } catch {}
    if (type !== "xhr" && type !== "fetch" && !captchaAsset) return;
    const key = `${sessionId || ""}:${params.requestId}`;
    this.networkRequests.set(key, {
      method: String(params.request?.method || "GET"),
      url: this.sanitizeEventUrl(url),
      requestId: params.requestId,
      sessionId,
      type,
      captchaAsset,
      captureBody: type === "xhr" || type === "fetch",
    });
    if (this.networkRequests.size > 1000) this.networkRequests.delete(this.networkRequests.keys().next().value);
  }

  captureNetworkResponse(params, sessionId) {
    const key = `${sessionId || ""}:${params.requestId}`;
    const request = this.networkRequests.get(key);
    if (!request) return;
    request.status = Number(params.response?.status || 0);
    request.contentType = String(params.response?.mimeType || params.response?.headers?.["content-type"] || "");
  }

  async captureNetworkBody(params, sessionId) {
    const key = `${sessionId || ""}:${params.requestId}`;
    const request = this.networkRequests.get(key);
    this.networkRequests.delete(key);
    if (!request) return;
    if (!request.captureBody) {
      this.recordEvent({
        type: "network",
        resourceType: request.type,
        method: request.method,
        url: request.url,
        status: request.status,
      });
      return;
    }
    let body = "";
    try {
      const result = await this.sendCdp("Network.getResponseBody", { requestId: params.requestId }, 10000, sessionId);
      body = result?.base64Encoded ? Buffer.from(result.body || "", "base64").toString("utf8") : String(result?.body || "");
    } catch {}
    const hasError = /\berror\b/i.test(body);
    const isJson = /json/i.test(request.contentType) || /^[\s]*[{[]/.test(body);
    const includeBody = request.status >= 400 || hasError;
    this.recordEvent({
      type: "network",
      method: request.method,
      url: request.url,
      status: request.status,
      ...(includeBody && (isJson || hasError) && body ? { body: body.slice(0, 500) } : {}),
    });
  }

  async refreshIsolatedWorld() {
    if (this.closed || !this.ws || this.ws.readyState !== 1) return;
    try {
      const tree = await this.sendCdp("Page.getFrameTree");
      const frameId = tree?.frameTree?.frame?.id;
      if (!frameId) return;
      const world = await this.sendCdp("Page.createIsolatedWorld", { frameId, worldName: "bb-ai-browser", grantUniversalAccess: false });
      this.isolatedContextId = world.executionContextId;
      await this.sendCdp("Runtime.evaluate", {
        contextId: this.isolatedContextId,
        expression: DOM_EVENT_SOURCE,
        returnByValue: true,
      });
      this.domObserverInstalled = true;
    } catch {
      this.isolatedContextId = null;
      this.domObserverInstalled = false;
    }
  }

  async drainDomEvents() {
    if (!this.isolatedContextId || this.closed || this.domDrainPromise) return;
    const drain = (async () => {
      try {
        const result = await this.sendCdp("Runtime.evaluate", {
          contextId: this.isolatedContextId,
          expression: "(() => { const q = globalThis.__bbDomEventQueue || []; globalThis.__bbDomEventQueue = []; return q; })()",
          returnByValue: true,
        });
        for (const event of result?.result?.value || []) this.recordEvent({ type: "dom", ...event });
      } catch {
        this.isolatedContextId = null;
        this.domObserverInstalled = false;
      }
    })();
    this.domDrainPromise = drain;
    try {
      await drain;
    } finally {
      if (this.domDrainPromise === drain) this.domDrainPromise = null;
    }
  }

  async flushEvents() {
    await new Promise((resolve) => setTimeout(resolve, 75));
    if (this.pendingEventTasks.size) await Promise.allSettled([...this.pendingEventTasks]);
    await this.drainDomEvents();
  }


  async connect() {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    try {
      await new Promise((resolve, reject) => {
        ws.on("open", resolve);
        ws.on("error", reject);
      });
    } catch (err) {
      if (this.ws === ws) this.ws = null;
      try { ws.close(); } catch {}
      throw err;
    }

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.id && this.pendingCdp.has(msg.id)) {
          const { resolve, reject } = this.pendingCdp.get(msg.id);
          this.pendingCdp.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
          return;
        }
        if (!msg.method) return;
        if (msg.method === "Log.entryAdded") {
          this.captureLogEntry(msg.params?.entry || {});
        } else if (msg.method === "Network.requestWillBeSent") {
          this.captureNetworkRequest(msg.params || {}, msg.sessionId);
        } else if (msg.method === "Network.responseReceived") {
          this.captureNetworkResponse(msg.params || {}, msg.sessionId);
        } else if (msg.method === "Network.loadingFinished") {
          const task = this.captureNetworkBody(msg.params || {}, msg.sessionId);
          this.pendingEventTasks.add(task);
          void task.then(() => this.pendingEventTasks.delete(task), () => this.pendingEventTasks.delete(task));
        } else if (msg.method === "Network.loadingFailed") {
          const params = msg.params || {};
          const key = `${msg.sessionId || ""}:${params.requestId}`;
          const request = this.networkRequests.get(key);
          if (request) {
            this.recordEvent({
              type: "network-failed",
              resourceType: request.type,
              method: request.method,
              url: request.url,
              errorText: String(params.errorText || ""),
              ...(params.blockedReason ? { blockedReason: String(params.blockedReason) } : {}),
              canceled: params.canceled === true,
            });
            this.networkRequests.delete(key);
          }
        }
        if (msg.method === "Page.javascriptDialogOpening") {
          // Dialogs are not rendered in the screencast, so nobody could answer them:
          // the daemon answers (see answerDialog in goal.js), then records what
          // happened. A prompt's answer is never recorded.
          const { type, message } = msg.params;
          const { accept, promptText } = answerDialog(this.goal, type, message);
          this.sendCdp("Page.handleJavaScriptDialog", { accept, ...(promptText !== undefined ? { promptText } : {}) }, 15000, msg.sessionId).catch(() => {});
          this.dialogs.push({ type, message: String(message || "").slice(0, 300), accepted: accept, at: new Date().toISOString() });
          if (this.dialogs.length > 20) this.dialogs.shift();
        } else if (msg.sessionId) {
          // Child-frame session event (cross-origin iframe): only the driver cares.
        } else if (msg.method === "Page.screencastFrame") {
          const { data, sessionId } = msg.params;
          this.lastFrameData = data;
          this.sendCdp("Page.screencastFrameAck", { sessionId }).catch(() => {});
          const payload = `event: frame\ndata: ${JSON.stringify({ data })}\n\n`;
          for (const res of this.clients) {
            res.write(payload);
          }
        } else if (msg.method === "Page.frameNavigated") {
          if (!msg.params.frame.parentId) {
            this.currentUrl = msg.params.frame.url;
            this.isolatedContextId = null;
            this.domObserverInstalled = false;
            void this.refreshIsolatedWorld();
            this.broadcastMeta();
            this.scheduleFrameCapture(50);
          }
        } else if (msg.method === "Page.loadEventFired") {
          this.updateTitleAndMeta();
          this.scheduleFrameCapture(50);
        }
        for (const listener of this.eventListeners) listener(msg);
      } catch (e) {
        console.error(`[Tab ${this.tabId}] CDP parse error:`, e);
      }
    });

    ws.on("close", () => {
      // A timed-out target can be replaced before the old socket's close event
      // arrives. Never let that stale event close the replacement session.
      if (this.ws !== ws) return;
      this.closed = true;
      // handleProcessExit already dealt with the goal of a tab we closed.
      if (!this.disposed) this.abortOwnGoal("tab closed");
      for (const { reject } of this.pendingCdp.values()) reject(new Error(`CDP socket closed for tab ${this.tabId}`));
      this.pendingCdp.clear();
    });

    // Enable domains
    await this.sendCdp("Page.enable");
    await this.sendCdp("DOM.enable");
    await this.sendCdp("Log.enable").catch(() => {});
    // No Runtime.enable: it makes Chrome serialize console arguments, which
    // pages detect as an attached debugger. Console messages and uncaught
    // exceptions are recorded only as far as the Log domain reports them.
    await this.sendCdp("Network.enable").catch(() => {});
    // Empty WebAuthn authenticators refuse passkey prompts until one is armed
    // (see passkey.js); without them Chrome's own prompt would freeze the page.
    await this.passkey.attach().catch((err) => console.error(`[Tab ${this.tabId}] passkey authenticator failed:`, err.message));
    await this.sendCdp("Page.addScriptToEvaluateOnNewDocument", { source: DOM_EVENT_SOURCE, worldName: "bb-ai-browser" }).catch(() => {});
    // runImmediately also guards the page an adopted tab or popup already shows.
    await this.sendCdp("Page.addScriptToEvaluateOnNewDocument", { source: EXTERNAL_PROTOCOL_GUARD_SOURCE, worldName: "bb-ai-browser", runImmediately: true }).catch(() => {});
    if (this.browser.proxy) {
      await this.sendCdp("Page.addScriptToEvaluateOnNewDocument", { source: PROXY_WEBRTC_SOURCE }).catch(() => {});
    }
    await this.refreshIsolatedWorld();
    if (this.disposed) throw new Error("Tab closed during connection");
    if (!this.eventPollTimer) this.eventPollTimer = setInterval(() => { void this.drainDomEvents(); }, 150);
    // Apply the IP-derived zone before the first navigation so page scripts
    // observe a consistent clock, Intl zone, and proxy egress location.
    if (this.timezone) {
      await this.sendCdp("Emulation.setTimezoneOverride", { timezoneId: this.timezone }).catch(() => {});
    }
    // Every tab sits in its own window, so it is always the visible tab; focus
    // emulation keeps document.hasFocus() true like the window a person uses.
    await this.driver.attachFrames().catch((err) => console.error(`[Tab ${this.tabId}] frame auto-attach failed:`, err));
    await this.applyViewportAndEmulation(this.isMobile, this.currentWidth, this.currentHeight, this.deviceScaleFactor);
    if (!this.preservePage && !this.adopt && this.currentUrl && this.currentUrl !== "about:blank") {
      // Navigation can outlive a page process. It must never become an
      // unhandled rejection that takes down the daemon; wait for the document
      // load so a recovered tab is not read while it is still about:blank.
      const load = this.waitForLoad();
      try {
        await this.sendCdp("Page.navigate", { url: this.currentUrl });
        await load;
      } catch (err) {
        console.error(`[Tab ${this.tabId}] initial navigation failed:`, err.message);
      }
    }
    this.adopt = false;
  }

  waitForLoad(timeoutMs = 10000) {
    return new Promise((resolve) => {
      let timer;
      const off = this.onEvent((msg) => {
        if (!msg.sessionId && msg.method === "Page.loadEventFired") {
          off();
          clearTimeout(timer);
          resolve();
        }
      });
      timer = setTimeout(() => {
        off();
        resolve();
      }, timeoutMs);
    });
  }

  sendCdp(method, params = {}, timeoutMs = 15000, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) {
        return reject(new Error(`CDP socket not open for tab ${this.tabId}`));
      }
      const id = this.cdpId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pendingCdp.has(id)) {
            this.pendingCdp.delete(id);
            const error = new Error(`CDP timeout (${timeoutMs}ms) for ${method}`);
            if (method.startsWith("Input.")) {
              resolve({});
            } else if (this.recoveryEnabled) {
              // A page renderer can disappear while Chrome and its target remain
              // alive. Recreate the target before surfacing the timeout so the
              // next operation can recover instead of reusing a dead CDP session.
              void this.recoverAfterTimeout(method).catch(() => {});
              reject(error);
            } else {
              reject(error);
            }
          }
        }, timeoutMs);
      }
      this.pendingCdp.set(id, {
        resolve: (val) => { if (timer) clearTimeout(timer); resolve(val); },
        reject: (err) => { if (timer) clearTimeout(timer); reject(err); }
      });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  recoverAfterTimeout(method) {
    if (this.recoveryPromise) return this.recoveryPromise;
    // Set the single-flight promise before any await. A renderer timeout can
    // leave many Runtime.evaluate calls pending; checking this flag only after
    // Target.getTargets lets every timeout start its own target replacement.
    const recovery = this.recoverAfterTimeoutOnce(method);
    this.recoveryPromise = recovery;
    const clear = () => {
      if (this.recoveryPromise === recovery) this.recoveryPromise = null;
    };
    recovery.then(clear, clear);
    return recovery;
  }

  async recoverAfterTimeoutOnce(method) {
    // A CDP operation can exceed its deadline while a renderer is busy (large
    // pages and screenshots commonly do this). Keep those targets in place,
    // except for navigation, where a stale renderer cannot service the goal.
    const forceRecreate = method === "Page.navigate";
    const targets = await this.browser.cdp("Target.getTargets", {}, 5000).catch(() => null);
    const targetInfo = targets?.targetInfos?.find((t) => t.targetId === this.targetId);
    if (!targetInfo) {
      if (!targets) {
        console.error(`[Tab ${this.tabId}] CDP timeout for ${method}; target health check failed, keeping target`);
        return;
      }
      return this.recreateTarget(method, this.currentUrl);
    }
    // A Page.navigate timeout means the renderer handling this target is not
    // servicing navigation anymore, even when Chrome still lists the target.
    // Replacing it is safe for the start-page navigation (the caller retries
    // the requested URL) and prevents a stale renderer from poisoning a goal.
    if (forceRecreate) return this.recreateTarget(method, this.currentUrl);
    // A tab waiting on its own popup (e.g. an OAuth sign-in window) can be
    // slow to answer; preserving the opener is especially important there.
    if (targets.targetInfos.some((t) => t.type === "page" && t.openerId === this.targetId)) {
      console.error(`[Tab ${this.tabId}] CDP timeout for ${method}; popup open, keeping target`);
      return;
    }
    console.error(`[Tab ${this.tabId}] CDP timeout for ${method}; target still present, keeping target`);
    return;
  }

  async recreateTarget(method, restoreUrl = this.currentUrl) {

    if (this.disposed) throw new Error("Tab closed during recovery");
    const oldTargetId = this.targetId;
    const oldWs = this.ws;
    console.error(`[Tab ${this.tabId}] CDP timeout for ${method}; recreating target`);
    this.closed = true;
    this.ws = null;
    for (const { reject } of this.pendingCdp.values()) reject(new Error(`CDP target reset for tab ${this.tabId}`));
    this.pendingCdp.clear();
    try { oldWs?.close(); } catch {}
    try {
      const targetParams = {
        // Create the replacement at the last committed URL. Starting at
        // about:blank lets browser-use observe a blank page while reconnecting
        // and can trigger another recovery before the restore navigation.
        url: restoreUrl || "about:blank",
        newWindow: true,
        ...(this.browserContextId ? { browserContextId: this.browserContextId } : {}),
      };
      const targetId = await createPageTarget(this.browser, targetParams);
      this.browser.createdTargetIds.delete(targetId);
      if (this.disposed) {
        await closeTarget(this.browser, targetId);
        throw new Error("Tab closed during recovery");
      }
      this.targetId = targetId;
      await closeTarget(this.browser, oldTargetId);
      if (this.disposed) throw new Error("Tab closed during recovery");
      this.wsUrl = `ws://127.0.0.1:${this.browser.cdpPort}/devtools/page/${targetId}`;
      this.cdpId = 1;
      this.closed = false;
      this.adopt = false;
      this.preservePage = false;
      this.driver.resetTarget();
      await this.connect();
    } catch (err) {
      await this.close(`renderer recovery failed: ${err?.message || err}`);
      throw err;
    }
  }
  async applyViewportAndEmulation(mobile, customWidth = null, customHeight = null, customDpr = null) {
    if (typeof mobile === "boolean") {
      this.isMobile = Boolean(mobile);
    }
    if (typeof customDpr === "number" && customDpr > 0) {
      this.deviceScaleFactor = Math.min(Math.max(customDpr, 1), 3);
    } else if (this.isMobile) {
      this.deviceScaleFactor = 2;
    }
    if (typeof customWidth === "number" && customWidth > 0 && typeof customHeight === "number" && customHeight > 0) {
      this.currentWidth = Math.round(customWidth / 2) * 2;
      this.currentHeight = Math.round(customHeight / 2) * 2;
    } else if (!this.currentWidth || !this.currentHeight) {
      this.currentWidth = 600;
      this.currentHeight = 900;
    }
    if (!this.ws || this.ws.readyState !== 1) return;

    try {
      try {
        const win = await this.sendCdp("Browser.getWindowForTarget", { targetId: this.targetId });
        if (win?.windowId) {
          // Browser UI around the viewport, measured by fitWindowViewport; 143px is the tabbed-window default.
          const [frameW, frameH] = this.windowFrame || [0, 143];
          await this.sendCdp("Browser.setWindowBounds", {
            windowId: win.windowId,
            bounds: { width: this.currentWidth + frameW, height: this.currentHeight + frameH },
          });
        }
      } catch {}

      if (this.isMobile) {
        await this.sendCdp("Emulation.setUserAgentOverride", await this.mobileUserAgent());
        await this.sendCdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        this.uaOverridden = true;
      } else if (this.uaOverridden) {
        await this.sendCdp("Emulation.setUserAgentOverride", { userAgent: "" });
        await this.sendCdp("Emulation.setTouchEmulationEnabled", { enabled: false });
        this.uaOverridden = false;
      }

      // A metrics override also resets screen.availHeight/availTop to the full
      // screen (no taskbar), so a desktop tab at the window's own scale factor
      // uses its real window viewport and falls back to the override only when
      // the window cannot take the requested size.
      const fitted = await this.fitWindowViewport();
      const metrics = fitted
        ? await this.sendCdp("Page.getLayoutMetrics").catch(() => null)
        : null;
      const viewport = metrics?.cssLayoutViewport || metrics?.cssVisualViewport || metrics?.layoutViewport;
      const viewportMatches = viewport
        && Math.abs((viewport.clientWidth || viewport.width || 0) - this.currentWidth) <= 1
        && Math.abs((viewport.clientHeight || viewport.height || 0) - this.currentHeight) <= 1;
      if (this.isMobile || this.deviceScaleFactor !== DEVICE_SCALE_FACTOR || !fitted || !viewportMatches) {
        await this.sendCdp("Emulation.setDeviceMetricsOverride", {
          width: this.currentWidth,
          height: this.currentHeight,
          deviceScaleFactor: this.deviceScaleFactor,
          mobile: this.isMobile,
          ...(this.isMobile ? { screenWidth: this.currentWidth, screenHeight: this.currentHeight } : {}),
        });
      }
      await this.syncScreencast();
      this.broadcastMeta();

      await this.pushScreenshotFrame();
    } catch (err) {
      console.error(`[Tab ${this.tabId}] Failed to apply viewport emulation:`, err);
    }
  }

  // Clears any metrics override and resizes the tab's window until its inner
  // size is the requested viewport; false when it never matches.
  async fitWindowViewport() {
    await this.sendCdp("Emulation.clearDeviceMetricsOverride");
    let win = null;
    try { win = await this.sendCdp("Browser.getWindowForTarget", { targetId: this.targetId }); } catch {}
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise((r) => setTimeout(r, 50));
      if (!this.isolatedContextId) await this.refreshIsolatedWorld();
      if (!this.isolatedContextId) continue;
      const res = await this.sendCdp("Runtime.evaluate", {
        contextId: this.isolatedContextId,
        expression: "[innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio]",
        returnByValue: true,
      }).catch(() => null);
      const [innerW, innerH, outerW, outerH, dpr] = res?.result?.value || [];
      if (typeof innerW !== "number") continue;
      this.windowFrame = [outerW - innerW, outerH - innerH];
      if (innerW === this.currentWidth && innerH === this.currentHeight && dpr === DEVICE_SCALE_FACTOR) return true;
      if (win?.windowId && attempt % 4 === 0) {
        await this.sendCdp("Browser.setWindowBounds", {
          windowId: win.windowId,
          bounds: { width: this.currentWidth + this.windowFrame[0], height: this.currentHeight + this.windowFrame[1] },
        }).catch(() => {});
      }
    }
    return false;
  }

  // Stream frames only while a side panel is watching. Every screencast makes
  // the compositor produce and encode frames; with software GL that all runs on
  // the single GPU-process thread, and idle tabs streaming to nobody starve
  // canvas/WebGL work in the tabs that matter (fingerprinting scripts and
  // bot challenges time those operations).
  async syncScreencast() {
    const want = this.clients.size > 0;
    const key = `${this.currentWidth}x${this.currentHeight}@${this.deviceScaleFactor}`;
    if (want && this.screencastKey === key) return;
    if (!want && !this.screencastKey) return;
    await this.sendCdp("Page.stopScreencast").catch(() => {});
    this.screencastKey = null;
    if (!want) return;
    await this.sendCdp("Page.startScreencast", {
      format: "jpeg",
      quality: 95,
      maxWidth: Math.round(this.currentWidth * this.deviceScaleFactor),
      maxHeight: Math.round(this.currentHeight * this.deviceScaleFactor),
    });
    this.screencastKey = key;
  }

  // Android Chrome identity derived from the running browser, so the version,
  // GREASE brand, and Client Hints all agree with the actual engine.
  async mobileUserAgent() {
    if (!uaBrands) {
      uaBrands = await this.driver.run(() => navigator.userAgentData.getHighEntropyValues(["fullVersionList"])
        .then((v) => ({ brands: navigator.userAgentData.brands, fullVersionList: v.fullVersionList })));
    }
    const fullVersion = String(this.browser.browserVersion?.Browser || "Chrome/154.0.0.0").split("/")[1];
    const major = fullVersion.split(".")[0];
    return {
      userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
      acceptLanguage: "en-US,en",
      platform: "Linux armv81",
      userAgentMetadata: {
        brands: uaBrands.brands,
        fullVersionList: uaBrands.fullVersionList,
        fullVersion,
        platform: "Android",
        platformVersion: "14.0.0",
        architecture: "",
        model: "Pixel 8",
        mobile: true,
        bitness: "",
        wow64: false,
      },
    };
  }

  async updateTitleAndMeta() {
    try {
      const res = await this.sendCdp("Target.getTargetInfo", { targetId: this.targetId });
      this.currentTitle = res?.targetInfo?.title || this.currentTitle;
    } catch {}
    this.broadcastMeta();
  }

  broadcastMeta() {
    const payload = `event: meta\ndata: ${JSON.stringify({
      tabId: this.tabId,
      threadId: this.threadId,
      url: this.currentUrl,
      title: this.currentTitle,
      isMobile: this.isMobile,
      width: this.currentWidth,
      height: this.currentHeight,
      deviceScaleFactor: this.deviceScaleFactor,
    })}\n\n`;
    for (const res of this.clients) {
      res.write(payload);
    }
  }

  scheduleFrameCapture(delayMs = 25) {
    if (this.clients.size === 0 || this.closed) return;
    this.triggerActiveTicker(2000);
    clearTimeout(this.frameCaptureTimer ?? undefined);
    this.frameCaptureTimer = setTimeout(() => {
      this.frameCaptureTimer = null;
      void this.pushScreenshotFrame();
    }, delayMs);
  }

  triggerActiveTicker(durationMs = 2000) {
    this.tickerUntil = Math.max(this.tickerUntil, Date.now() + durationMs);
    if (this.activeTickerTimer) return;
    this.activeTickerTimer = setInterval(() => {
      if (this.clients.size === 0 || this.closed || Date.now() > this.tickerUntil) {
        clearInterval(this.activeTickerTimer ?? undefined);
        this.activeTickerTimer = null;
        return;
      }
      void this.pushScreenshotFrame();
    }, 100);
  }

  async pushScreenshotFrame() {
    if (this.isCapturingFrame || !this.ws || this.ws.readyState !== 1 || this.closed) {
      return;
    }
    this.isCapturingFrame = true;
    try {
      const ss = await this.sendCdp("Page.captureScreenshot", {
        format: "jpeg",
        quality: 85,
        optimizeForSpeed: true
      });
      if (ss?.data) {
        this.lastFrameData = ss.data;
        const payload = `event: frame\ndata: ${JSON.stringify({ data: ss.data })}\n\n`;
        for (const res of this.clients) {
          try {
            res.write(payload);
          } catch {}
        }
      }
    } catch (err) {
      // ignore
    } finally {
      this.isCapturingFrame = false;
    }
  }

  async evaluateScript(code) {
    const evaluate = () => this.sendCdp("Runtime.evaluate", {
      expression: code,
      returnByValue: true,
      awaitPromise: true,
    });
    let res;
    try {
      res = await evaluate();
    } catch (err) {
      if (!/CDP timeout \(\d+ms\) for Runtime\.evaluate/.test(String(err?.message))) throw err;
      await this.recoverAfterTimeout("Runtime.evaluate");
      this.driver.resetTarget();
      res = await evaluate();
    }
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || "Evaluation error");
    }
    return res?.result?.value;
  }

  async close(reason = "tab closed") {
    if (this.disposed) return;
    // ai-browser.GOAL.10: every tab close is in daemon.log with its cause (idle, evicted, a
    // caller's close, thread cleanup), so "the tab was gone" can be traced.
    daemonLog({ at: new Date().toISOString(), event: "tab.close", tabId: this.tabId, threadId: this.threadId, reason });
    this.handleProcessExit(reason);
    await closeTarget(this.browser, this.targetId);
    await this.browser.stopIfEmpty();
  }

  // ai-browser.GOAL.3/GOAL.6: losing the goal's own tab aborts the goal with a
  // cause; losing one of its popups does not. `goal` is null once the runner has
  // exited, while `scope` lives on through extraction and popup cleanup.
  abortOwnGoal(reason) {
    if (!this.scope || this.scope.popups.has(this)) return;
    if (this.goal) this.goal.abortCause ??= reason;
    if (!this.scope.abort.signal.aborted) this.scope.abort.abort(reason);
  }

  handleProcessExit(reason = "browser/Chrome exited") {
    this.disposed = true;
    if (sessions.get(this.tabId) === this) sessions.delete(this.tabId);
    this.abortOwnGoal(reason);
    this.scope?.popups.delete(this);
    this.goal?.sessions.delete(this);
    this.browser.createdTargetIds.delete(this.targetId);
    void this.passkey.disarm("closed").catch(() => {});
    void this.totp.disarm("closed").catch(() => {});
    this.secrets.disarm("closed");
    for (const { reject } of this.pendingCdp.values()) reject(new Error("Tab closed"));
    this.pendingCdp.clear();
    clearTimeout(this.frameCaptureTimer);
    this.frameCaptureTimer = null;
    clearInterval(this.activeTickerTimer ?? undefined);
    this.activeTickerTimer = null;
    clearInterval(this.eventPollTimer ?? undefined);
    this.eventPollTimer = null;
    for (const client of this.clients) {
      try { client.end("event: closed\ndata: {}\n\n"); } catch {}
    }
    this.clients.clear();
    if (this.ws) {
      try { this.ws.close(); } catch {}
    }
    this.closed = true;
  }
}

const pendingOpens = new Map();

async function getOrCreateSession(tabId, threadId, ...options) {
  tabId ||= newTabId(threadId);
  const pending = pendingOpens.get(tabId);
  if (pending) {
    if (!ownsSession(pending, threadId)) throw tabAccessDenied(tabId);
    return pending.promise;
  }
  const request = { threadId: threadId || null, cancelled: false };
  pendingOpens.set(tabId, request);
  try {
    request.promise = openSession(request, tabId, threadId, ...options);
    return await request.promise;
  } finally {
    pendingOpens.delete(tabId);
  }
}

async function openSession(request, tabId, threadId = null, initialUrl = "https://www.google.com", initialWidth = null, initialHeight = null, initialDpr = null, proxy = null) {
  const existing = tabId ? sessions.get(tabId) : null;
  if (existing && !ownsSession(existing, threadId)) throw tabAccessDenied(tabId);
  if (existing && !existing.closed && existing.ws && existing.ws.readyState === 1) {
    // A websocket can outlive its target after a renderer crash. Only reuse it
    // when the browser endpoint still reports the target as a page.
    const target = await findPageTarget(existing.browser, existing.targetId);
    if ((target || target === undefined) && !existing.disposed && !request.cancelled) return existing;
  }
  if (existing) await existing.close("its page target was gone; reopened");

  // A recreated tab keeps its network path; a new one resolves "egress",
  // "direct", or the egress default.
  proxy = existing ? existing.browser.proxy : await egress.resolveProxy(proxy);
  const browser = getBrowser(proxy);
  const slot = reserve(browser, config);
  if (!slot) throw Object.assign(new Error("All AI Browser tabs are busy"), { statusCode: 429 });
  try {
    await slot;
    if (request.cancelled) throw new Error("Tab creation cancelled");
    await browser.start();
    return await attachSession(browser, request, tabId, threadId, initialUrl, initialWidth, initialHeight, initialDpr);
  } finally {
    browser.opening--;
    await browser.stopIfEmpty();
    await browser.cleanTargets();
  }
}

async function attachSession(browser, request, effectiveTabId, threadId, initialUrl, initialWidth, initialHeight, initialDpr) {
  const timezone = await resolveTimezone(browser.proxy);
  const targetParams = { url: "about:blank", newWindow: true };
  let lastError;

  // Target.createTarget can acknowledge a page before Chrome publishes it in
  // /json/list. Retry the whole page session and close each orphan target.
  for (let attempt = 0; attempt < 3; attempt++) {
    let targetId;
    let session;
    try {
      targetId = await createPageTarget(browser, targetParams);
      session = new BrowserSession({
        browser,
        tabId: effectiveTabId,
        threadId,
        targetId,
        wsUrl: `ws://127.0.0.1:${browser.cdpPort}/devtools/page/${targetId}`,
        initialUrl,
        timezone,
      });
      if (typeof initialWidth === "number" && initialWidth > 0 && typeof initialHeight === "number" && initialHeight > 0) {
        session.currentWidth = Math.round(initialWidth / 2) * 2;
        session.currentHeight = Math.round(initialHeight / 2) * 2;
      }
      if (typeof initialDpr === "number" && initialDpr > 0) {
        session.deviceScaleFactor = initialDpr;
      }
      await session.connect();
      if (request.cancelled || session.closed) throw new Error("Tab closed during creation");
      sessions.set(effectiveTabId, session);
      browser.createdTargetIds.delete(targetId);
      session.recoveryEnabled = true;
      return session;
    } catch (err) {
      lastError = err;
      if (session) await session.close();
      else await closeTarget(browser, targetId);
      if (request.cancelled) throw err;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
  throw lastError || new Error("Failed to create AI Browser tab");
}

// Every tab belongs to the thread that created it (null when created outside a thread).
// Callers only see or drive tabs owned by their own threadId; there is no cross-thread fallback.
function ownsSession(session, threadId) {
  return session.threadId === (threadId || null);
}

function tabAccessDenied(tabId) {
  const err = new Error(`Tab ${tabId} belongs to another thread`);
  err.statusCode = 403;
  return err;
}

// Most recently active open tab owned by threadId.
function resolveSession(threadId) {
  let latest = null;
  for (const s of sessions.values()) {
    if (!s.closed && ownsSession(s, threadId) && (!latest || s.lastActive > latest.lastActive)) {
      latest = s;
    }
  }
  return latest;
}

// ai-browser.GOAL.1/GOAL.2/GOAL.3: start a goal independently of its HTTP
// caller, retaining its result for result/cancel requests.
// ai-browser.FIX.4-1: a bb server that sends `{ hold: true }` for the model
// collects the goal's model calls here (/modelCalls), and names the goal itself
// so that it can record it before it starts.
function startDetachedGoal(session, spec, claude, givenId) {
  if (givenId && (!/^[\w-]{1,64}$/.test(givenId) || goals.has(givenId))) throw Object.assign(new Error("Invalid goal id"), { statusCode: 400 });
  pruneGoalLogs();
  const goalId = givenId || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const abort = new AbortController();
  const held = claude?.hold ? new HeldCalls() : null;
  if (held) abort.signal.addEventListener("abort", () => held.end(String(abort.signal.reason)), { once: true });
  const goalLog = path.join(GOALS_DIR, `${goalId}.log`);
  const record = {
    id: goalId,
    tabId: session.tabId,
    threadId: session.threadId,
    session,
    abort,
    startedAt: Date.now(),
    result: null,
    endedAt: null,
    goalLog,
    held,
  };
  goals.set(goalId, record);
  session.goalStarting = true;
  daemonLog({ at: new Date().toISOString(), event: "goal.start", goalId, tabId: session.tabId, threadId: session.threadId });
  void scopedGoal(session, false, abort, async () => runGoal(session, spec, {
    goalId,
    goalLog,
    claude: held ? { held } : claude,
    daemon: { baseUrl: `http://127.0.0.1:${PORT}`, token: TOKEN },
    cdpUrl: `http://127.0.0.1:${session.browser.cdpPort}`,
  }, abort.signal)).then(result => {
    record.result = result;
  }, error => {
    record.result = { status: "aborted", error: error?.message || "goal failed", steps: [], goalId };
  }).finally(() => {
    held?.end("it has its result");
    record.endedAt = Date.now();
    session.goalStarting = false;
    const result = record.result || { status: "aborted", error: "goal ended without a result", steps: [], goalId };
    record.result = { goalId, ...result };
    daemonLog({
      at: new Date().toISOString(), event: "goal.end", goalId, tabId: record.tabId,
      threadId: record.threadId, status: record.result.status, cause: record.result.error || null,
    });
    // ai-browser.GOAL.4: a failed or cancelled goal leaves its tab open and
    // unlocked; explicit close/caller cleanup remains the only tab teardown.
    // Thread-less tabs follow the normal idle timeout rather than closing here.
  });
  return { goalId, tabId: session.tabId, threadId: session.threadId };
}

function latestGoal(threadId) {
  let latest = null;
  for (const record of goals.values()) {
    if (record.threadId === threadId && (!latest || record.startedAt > latest.startedAt)) latest = record;
  }
  return latest;
}

// HTTP Daemon Server
const server = http.createServer(async (req, res) => {
  // No CORS: browsers must not be able to read or drive this API. The token
  // (0600 file shared with the plugin) and loopback Host check (blocks DNS
  // rebinding) gate every request, including the screencast stream.
  if (!authorized(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
    return;
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (url.pathname === "/owners") {
    const tabs = [...sessions.values()].filter(s => s.threadId).map(({ threadId, tabId }) => ({ threadId, tabId }));
    const threadIds = [...new Set(tabs.map(tab => tab.threadId))];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, threadIds, tabs }));
    return;
  }

  if (url.pathname === "/status") {
    const qTabId = url.searchParams.get("tabId");
    const qThreadId = url.searchParams.get("threadId");

    const sessionList = [];
    for (const s of sessions.values()) {
      if (!s.closed) {
        if (ownsSession(s, qThreadId)) {
          sessionList.push({
            tabId: s.tabId,
            threadId: s.threadId,
            targetId: s.targetId,
            url: s.currentUrl,
            title: s.currentTitle,
            isMobile: s.isMobile,
            width: s.currentWidth,
            height: s.currentHeight,
          });
        }
      }
    }

    const found = qTabId ? sessions.get(qTabId) : resolveSession(qThreadId);
    const targetSession = found && !found.closed && ownsSession(found, qThreadId) ? found : null;

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      lifecycleVersion: 1,
      active: sessions.size > 0 || pendingOpens.size > 0,
      sessionCount: sessionList.length,
      sessions: sessionList,
      tabId: targetSession?.tabId,
      threadId: targetSession?.threadId,
      url: targetSession?.currentUrl,
      title: targetSession?.currentTitle,
      isMobile: targetSession?.isMobile ?? false,
      width: targetSession?.currentWidth ?? 1280,
      passkey: targetSession?.passkey.status() ?? null,
      totp: targetSession?.totp.status() ?? null,
      secrets: targetSession?.secrets.status() ?? null,
    }));
    return;
  }

  if (url.pathname === "/tabs") {
    const qThreadId = url.searchParams.get("threadId");
    const tabList = [];
    for (const s of sessions.values()) {
      if (!s.closed && ownsSession(s, qThreadId)) {
        tabList.push({
          tabId: s.tabId,
          threadId: s.threadId,
          targetId: s.targetId,
          url: s.currentUrl,
          title: s.currentTitle,
          isMobile: s.isMobile,
          width: s.currentWidth,
          height: s.currentHeight,
          clientsCount: s.clients.size,
        });
      }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, tabs: tabList }));
    return;
  }
  if (url.pathname === "/events") {
    const qTabId = url.searchParams.get("tabId");
    const qThreadId = url.searchParams.get("threadId");
    const session = qTabId ? sessions.get(qTabId) : resolveSession(qThreadId);
    if (session && !ownsSession(session, qThreadId)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: tabAccessDenied(qTabId).message }));
      return;
    }
    if (!session || session.closed) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "No AI Browser tab is open for this thread" }));
      return;
    }
    const since = Number(url.searchParams.get("since") || 0);
    await session.flushEvents();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, tabId: session.tabId, events: session.eventsSince(since) }));
    return;
  }

  // ai-browser.BOX.4: host RPC can pull the latest screenshot when a shared
  // port cannot carry the browser's SSE stream.
  if (url.pathname === "/frame") {
    const qTabId = url.searchParams.get("tabId");
    const qThreadId = url.searchParams.get("threadId");
    let session = qTabId ? sessions.get(qTabId) : null;
    if (session && !ownsSession(session, qThreadId)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: tabAccessDenied(qTabId).message }));
      return;
    }
    if (!session || session.closed) {
      try {
        session = await getOrCreateSession(
          qTabId,
          qThreadId,
          url.searchParams.get("url") || "https://www.google.com",
          Number(url.searchParams.get("width") || 0) || null,
          Number(url.searchParams.get("height") || 0) || null,
          Number(url.searchParams.get("dpr") || 0) || null,
        );
      } catch (err) {
        res.writeHead(err.statusCode || 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `Failed to initialize session: ${err.message}` }));
        return;
      }
    }
    await session.syncScreencast().catch(() => {});
    if (!session.lastFrameData) await session.pushScreenshotFrame().catch(() => {});
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      tabId: session.tabId,
      threadId: session.threadId,
      data: session.lastFrameData || null,
      url: session.currentUrl,
      title: session.currentTitle,
    }));
    return;
  }

  if (url.pathname === "/screencast") {
    const qTabId = url.searchParams.get("tabId");
    const qThreadId = url.searchParams.get("threadId");
    const qWidth = parseInt(url.searchParams.get("width") || "0", 10);
    const qHeight = parseInt(url.searchParams.get("height") || "0", 10);
    const qDpr = parseFloat(url.searchParams.get("dpr") || "0");

    let session = qTabId ? sessions.get(qTabId) : null;
    if (session && !ownsSession(session, qThreadId)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(tabAccessDenied(qTabId).message);
      return;
    }
    if (!session || session.closed) {
      try {
        session = await getOrCreateSession(
          qTabId,
          qThreadId,
          url.searchParams.get("url") || "https://www.google.com",
          qWidth > 0 ? qWidth : null,
          qHeight > 0 ? qHeight : null,
          qDpr > 0 ? qDpr : null
        );
      } catch (err) {
        res.writeHead(err.statusCode || 500, { "Content-Type": "text/plain" });
        res.end("Failed to initialize session: " + err.message);
        return;
      }
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    });

    session.clients.add(res);
    void session.syncScreencast().catch(() => {});
    req.on("close", () => {
      session.clients.delete(res);
      void session.syncScreencast().catch(() => {});
    });

    res.write(`event: meta\ndata: ${JSON.stringify({
      tabId: session.tabId,
      threadId: session.threadId,
      url: session.currentUrl,
      title: session.currentTitle,
      isMobile: session.isMobile,
      width: session.currentWidth,
      height: session.currentHeight
    })}\n\n`);

    if (session.lastFrameData) {
      res.write(`event: frame\ndata: ${JSON.stringify({ data: session.lastFrameData })}\n\n`);
    }

    if (qWidth > 0 && qHeight > 0 && (Math.abs(session.currentWidth - qWidth) > 8 || Math.abs(session.currentHeight - qHeight) > 8)) {
      void session.applyViewportAndEmulation(false, qWidth, qHeight, qDpr > 0 ? qDpr : session.deviceScaleFactor);
    } else {
      void session.pushScreenshotFrame();
    }
    return;
  }

  let body = "";
  req.setEncoding("utf8");
  req.on("data", (c) => body += c);
  await new Promise((r) => req.on("end", r));
  try {
    const json = body ? JSON.parse(body) : {};
    const reqTabId = json.tabId || url.searchParams.get("tabId");
    const reqThreadId = json.threadId || url.searchParams.get("threadId");
    const requestedGoalId = json.goalId || url.searchParams.get("goalId");

    // ai-browser.GOAL.2: results are readable only by the owning thread and
    // remain available for 30 minutes after completion.
    if (url.pathname === "/goalResult") {
      // ai-browser.GOAL.2: without an id, the thread's latest goal, so a caller
      // whose connection dropped before it saw the id can still find it.
      const record = requestedGoalId ? goals.get(requestedGoalId) : latestGoal(reqThreadId || null);
      if (!requestedGoalId && !record) throw Object.assign(new Error("This thread has no goal in the last 30 minutes"), { statusCode: 404 });
      if (!record || (record.endedAt && Date.now() - record.endedAt > GOAL_RETENTION_MS)) {
        if (record) goals.delete(record.id);
        throw Object.assign(new Error("Unknown or expired goal"), { statusCode: 404 });
      }
      if (record.threadId !== (reqThreadId || null)) throw tabAccessDenied(record.tabId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, goalId: record.id, tabId: record.tabId, threadId: record.threadId, done: Boolean(record.result), result: record.result }));
      return;
    }
    // ai-browser.GOAL.1/GOAL.3: cancellation is explicit and names the
    // command that caused the abort.
    if (url.pathname === "/cancelGoal") {
      const record = goals.get(requestedGoalId);
      if (!record) throw Object.assign(new Error("Unknown goal"), { statusCode: 404 });
      if (record.threadId !== (reqThreadId || null)) throw tabAccessDenied(record.tabId);
      if (!record.result) record.abort.abort(`cancelled by bb ai-browser cancel ${record.id}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, goalId: record.id }));
      return;
    }
    // ai-browser.SERVER.3: the bb server collects a goal's waiting model calls
    // and answers each one. Nothing here depends on which bb server asks.
    if (url.pathname === "/modelCalls" || url.pathname === "/modelAnswer") {
      const record = goals.get(requestedGoalId);
      if (!record?.held) throw Object.assign(new Error("Unknown goal"), { statusCode: 404 });
      if (record.threadId !== (reqThreadId || null)) throw tabAccessDenied(record.tabId);
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const reply = url.pathname === "/modelAnswer"
        ? { delivered: record.held.answer(json.callId, json) }
        : await record.held.collect(json.have || [], Number(json.waitMs) || 0, gone.signal);
      if (gone.signal.aborted) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...reply }));
      return;
    }
    // ai-browser.FIX.1: return daemon diagnostics and one goal's redacted
    // runner log without exposing other threads' goal logs.
    if (url.pathname === "/logs") {
      const record = requestedGoalId ? goals.get(requestedGoalId) : null;
      if (requestedGoalId && !record) throw Object.assign(new Error("Unknown goal"), { statusCode: 404 });
      if (record && record.threadId !== (reqThreadId || null)) throw tabAccessDenied(record.tabId);
      const count = json.tail || url.searchParams.get("tail");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        daemon: tailFile(DAEMON_LOG, count),
        ...(record ? { goalId: record.id, goal: tailFile(record.goalLog, count) } : {}),
      }));
      return;
    }

    if (url.pathname === "/shutdownIfIdle" && req.method === "POST") {
      const stopping = !sessions.size && !pendingOpens.size;
      res.end(JSON.stringify({ ok: true, stopping }));
      if (stopping) {
        server.close();
        await Promise.all(browsers().map(browser => browser.stop()));
      }
      return;
    }
    if (url.pathname === "/closeThread" && req.method === "POST") {
      if (!reqThreadId) throw Object.assign(new Error("Missing threadId"), { statusCode: 400 });
      for (const pending of pendingOpens.values()) {
        if (ownsSession(pending, reqThreadId)) pending.cancelled = true;
      }
      // ai-browser.GOAL.1/GOAL.3: thread cleanup is an explicit goal abort.
      const reason = typeof json.reason === "string" && json.reason ? json.reason.slice(0, 200) : "thread closed";
      await Promise.all([...sessions.values()].filter(s => ownsSession(s, reqThreadId)).map(s => s.close(reason)));
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Optional Tailscale exit-node egress: status, enable (exit node, default
    // for new tabs), disable. Tabs opt in with proxy "egress".
    if (url.pathname === "/egress") {
      const action = json.action || "status";
      const result = action === "enable"
        ? await egress.enable({ exitNode: json.exitNode, makeDefault: json.default })
        : action === "disable" ? await egress.disable() : await egress.status();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, egress: result }));
      return;
    }

    if (url.pathname === "/createTab") {
      const session = await getOrCreateSession(reqTabId, reqThreadId, json.url, null, null, null, json.proxy);
      if (typeof json.mobile === "boolean") {
        await session.applyViewportAndEmulation(json.mobile);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        tabId: session.tabId,
        threadId: session.threadId,
        targetId: session.targetId,
        url: session.currentUrl,
        title: session.currentTitle,
        // Tells the bb server that this process has /modelCalls: one from
        // before an update stays while a tab is open.
        holdsModelCalls: true,
      }));
      return;
    }

    let session = reqTabId ? sessions.get(reqTabId) : resolveSession(reqThreadId);
    if (session && !ownsSession(session, reqThreadId)) throw tabAccessDenied(reqTabId);
    if (url.pathname === "/goal" && session && !session.closed && (session.goalRunning || session.goalStarting)) {
      throw Object.assign(new Error(`A goal is running in tab ${session.tabId}`), { statusCode: 409 });
    }
    if (url.pathname === "/goal" && session && !session.closed && !session.goalRunning) {
      const target = await findPageTarget(session.browser, session.targetId);
      if (target === null || session.disposed) {
        await session.close("its page target was gone when a goal started");
        throw Object.assign(new Error("AI Browser target closed"), { statusCode: 404 });
      }
    }
    if (url.pathname === "/close") {
      const pending = pendingOpens.get(reqTabId);
      if (pending && ownsSession(pending, reqThreadId)) pending.cancelled = true;
      await session?.close("closed by a caller (ai_browser_close or bb ai-browser close)");
      res.end(JSON.stringify({ ok: true, tabId: reqTabId, closed: true }));
      return;
    }

    // Read-only: never opens a tab, navigates, or touches input; allowed mid-goal.
    if (url.pathname === "/read") {
      if (!session || session.closed) throw Object.assign(new Error("No AI Browser tab is open for this thread"), { statusCode: 404 });
      const maxChars = Math.min(200000, Math.max(100, Number(json.maxChars) || 20000));
      session.readers++;
      session.lastActive = Date.now();
      let page, info;
      try {
        page = await session.driver.readPage(maxChars);
        info = await session.sendCdp("Target.getTargetInfo", { targetId: session.targetId }).catch(() => null);
      } finally {
        session.lastActive = Date.now();
        session.readers--;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        tabId: session.tabId,
        result: {
          url: info?.targetInfo?.url ?? session.currentUrl,
          title: info?.targetInfo?.title ?? session.currentTitle,
          goalRunning: session.goalRunning,
          ...page,
        },
      }));
      return;
    }

    // Types a one-time code (from the Bitwarden broker) into the page's OTP
    // field. Never opens a tab; never logs or echoes the code.
    if (url.pathname === "/otp-fill") {
      if (!session || session.closed) throw Object.assign(new Error("No AI Browser tab is open for this thread"), { statusCode: 404 });
      if (session.goalRunning) throw Object.assign(new Error(`A goal is running in tab ${session.tabId}`), { statusCode: 409 });
      const code = String(json.code || "");
      if (!/^[0-9A-Z]{4,10}$/.test(code)) throw Object.assign(new Error("code must be 4-10 digits or capital letters"), { statusCode: 400 });
      const result = await fillOneTimeCode(session.driver, code);
      session.scheduleFrameCapture();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId, ...result }));
      return;
    }

    if (!session || session.closed) {
      // Late runner callbacks, resize observers and stale closes must never
      // start Chrome. Only explicit opens/navigation can allocate a tab.
      if (!["/goal", "/goto", "/passkey", "/totp", "/secrets"].includes(url.pathname) || session?.disposed) {
        throw Object.assign(new Error("No AI Browser tab is open for this thread"), { statusCode: 404 });
      }
      session = await getOrCreateSession(reqTabId, reqThreadId, json.url || "about:blank", json.width, json.height, json.deviceScaleFactor, json.proxy);
    }

    // While a goal drives a tab, side-panel input is dropped (it would fight the
    // goal's mouse and keyboard) and navigation requests are refused.
    if (session.goalRunning) {
      if (["/mouse", "/keyboard", "/insertText"].includes(url.pathname)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ignored: "goal running" }));
        return;
      }
      if (["/goal", "/goto", "/history", "/setViewport"].includes(url.pathname)) {
        throw Object.assign(new Error(`A goal is running in tab ${session.tabId}`), { statusCode: 409 });
      }
    }

    if (["/goto", "/history", "/mouse", "/keyboard", "/insertText", "/passkey", "/totp", "/secrets"].includes(url.pathname)) {
      session.lastActive = Date.now();
    }

    if (url.pathname === "/setViewport") {
      const mobile = typeof json.mobile === "boolean" ? json.mobile : session.isMobile;
      const width = typeof json.width === "number" && json.width > 0 ? Math.round(json.width / 2) * 2 : session.currentWidth;
      const height = typeof json.height === "number" && json.height > 0 ? Math.round(json.height / 2) * 2 : session.currentHeight;
      const dpr = typeof json.deviceScaleFactor === "number" && json.deviceScaleFactor > 0 ? json.deviceScaleFactor : (typeof json.dpr === "number" && json.dpr > 0 ? json.dpr : session.deviceScaleFactor);

      if (width !== session.currentWidth || height !== session.currentHeight || mobile !== session.isMobile || Math.abs(dpr - session.deviceScaleFactor) > 0.1) {
        await session.applyViewportAndEmulation(mobile, width, height, dpr);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        isMobile: session.isMobile,
        width: session.currentWidth,
        height: session.currentHeight,
        deviceScaleFactor: session.deviceScaleFactor,
      }));
      return;
    }
    if (url.pathname === "/goto") {
      const targetUrl = json.url || "about:blank";
      if (typeof json.width === "number" && json.width > 0 && typeof json.height === "number" && json.height > 0) {
        await session.applyViewportAndEmulation(Boolean(json.mobile), json.width, json.height, json.deviceScaleFactor);
      } else if (typeof json.mobile === "boolean" && json.mobile !== session.isMobile) {
        await session.applyViewportAndEmulation(json.mobile, session.currentWidth, session.currentHeight);
      }
      if (session.currentUrl !== targetUrl || json.forceReload) {
        await session.sendCdp("Page.navigate", { url: targetUrl });
        session.currentUrl = targetUrl;
        setTimeout(() => session.updateTitleAndMeta(), 500);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId, threadId: session.threadId, url: session.currentUrl }));
      return;
    }

    if (url.pathname === "/mouse") {
      const { type, x, y, button = "left", clickCount = 1, deltaX = 0, deltaY = 0 } = json;
      if (typeof x === "number" && typeof y === "number") session.driver.mouse = { x, y };
      if (type === "move") {
        void session.sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});
      } else if (type === "down" || type === "mousePressed") {
        void session.sendCdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount }).catch(() => {});
      } else if (type === "up" || type === "mouseReleased") {
        void session.sendCdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount }).catch(() => {});
      } else if (type === "wheel" || type === "mouseWheel") {
        void session.sendCdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY }).catch(() => {});
        const sx = Number(deltaX) || 0;
        const sy = Number(deltaY) || 0;
        if (sx !== 0 || sy !== 0) {
          void session.evaluateScript(`(() => { const el = document.scrollingElement || document.documentElement || document.body; if (el) el.scrollBy({ left: ${sx}, top: ${sy}, behavior: 'instant' }); })()`).catch(() => {});
        }
      }
      session.scheduleFrameCapture(type === "wheel" || type === "mouseWheel" ? 15 : 25);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId }));
      return;
    }

    if (url.pathname === "/keyboard") {
      let { type, key, code, text, windowsVirtualKeyCode } = json;
      const modifiers = typeof json.modifiers === "number" ? json.modifiers : 0;

      const VIRTUAL_KEYS = {
        Backspace: 8,
        Tab: 9,
        Enter: 13,
        Shift: 16,
        Control: 17,
        Alt: 18,
        Pause: 19,
        CapsLock: 20,
        Escape: 27,
        Space: 32,
        " ": 32,
        PageUp: 33,
        PageDown: 34,
        End: 35,
        Home: 36,
        ArrowLeft: 37,
        ArrowUp: 38,
        ArrowRight: 39,
        ArrowDown: 40,
        Insert: 45,
        Delete: 46,
      };

      if (!windowsVirtualKeyCode) {
        if (key && VIRTUAL_KEYS[key]) {
          windowsVirtualKeyCode = VIRTUAL_KEYS[key];
        } else if (key && key.length === 1) {
          windowsVirtualKeyCode = key.toUpperCase().charCodeAt(0);
        }
      }

      if (key === "Enter") text = "\r";
      if (key === "Tab") text = "\t";
      if (["Backspace", "Delete", "Escape"].includes(key) || (modifiers & 2)) {
        text = undefined;
      }

      if (type === "down" || type === "keyDown") {
        // A keyDown carrying `text` already inserts the character; a separate `char` event would type it twice.
        void session.sendCdp("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key,
          code,
          text,
          unmodifiedText: text,
          windowsVirtualKeyCode,
          modifiers,
        }).catch(() => {});
      } else if (type === "up" || type === "keyUp") {
        void session.sendCdp("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code,
          windowsVirtualKeyCode,
          modifiers,
        }).catch(() => {});
      }
      session.scheduleFrameCapture(25);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId }));
      return;
    }

    if (url.pathname === "/insertText") {
      const text = json.text || "";
      if (text) {
        await session.sendCdp("Input.insertText", { text });
      }
      session.scheduleFrameCapture();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId }));
      return;
    }

    if (url.pathname === "/history") {
      const { action } = json;
      if (action === "back") {
        const hist = await session.sendCdp("Page.getNavigationHistory");
        if (hist.currentIndex > 0) {
          const entry = hist.entries[hist.currentIndex - 1];
          await session.sendCdp("Page.navigateToHistoryEntry", { entryId: entry.id });
        }
      } else if (action === "forward") {
        const hist = await session.sendCdp("Page.getNavigationHistory");
        if (hist.currentIndex < hist.entries.length - 1) {
          const entry = hist.entries[hist.currentIndex + 1];
          await session.sendCdp("Page.navigateToHistoryEntry", { entryId: entry.id });
        }
      } else if (action === "reload") {
        await session.sendCdp("Page.reload");
      }
      session.scheduleFrameCapture();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId, url: session.currentUrl }));
      return;
    }

    if (url.pathname === "/goal") {
      // ai-browser.GOAL.1: detach execution from the HTTP caller. Closing this
      // response never aborts the runner; only cancel, tab close, or thread
      // cleanup can abort it.
      const started = startDetachedGoal(session, json.spec || {}, json.claude || null, json.goalId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...started }));
      return;
    }

    // Called by the goal's browser-use runner before each of its steps: solve
    // any captcha that is showing (captcha.js, human-like input) and report a
    // confirm()/prompt() the daemon refused, which stops the goal.
    if (url.pathname === "/goalStep") {
      const goal = session.goal;
      if (!goal || !json.goalId || json.goalId !== goal.id) {
        // A client-side timeout can leave browser-use unwinding after a newer
        // goal starts. Do not let that stale runner touch the new goal (or
        // turn a harmless teardown race into an HTTP 500).
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, stale: true }));
        return;
      }
      const started = Date.now();
      let captcha = null;
      try {
        const candidates = [...(goal.sessions || [session])].filter((owned) => owned && !owned.closed);
        for (const owned of candidates) {
          let snap;
          try {
            snap = await owned.driver.snapshot();
          } catch {
            continue;
          }
          const ctx = { claude: goal.claude, captchaMode: goal.captchaMode, captchaDone: goal.captchaDone, usage: goal.usage, signal: AbortSignal.timeout(CAPTCHA_SECONDS * 1000) };
          try {
            captcha = await handleCaptcha(ctx, owned, owned.driver, snap);
          } catch (err) {
            if (!ctx.signal.aborted) throw err;
            captcha = { kind: "captcha", solved: false, method: "opus", detail: `not solved within ${CAPTCHA_SECONDS}s` };
          }
          if (captcha) {
            captcha = { ...captcha, tabId: owned.tabId };
            break;
          }
        }
      } finally {
        goal.captchaMs += Date.now() - started;
      }
      const refused = session.dialogs.find((d) => !d.accepted && Date.parse(d.at) >= goal.startedAt);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        captcha: captcha && { ...captcha, detail: goal.redact(captcha.detail || "") },
        refusedDialog: refused ? { type: refused.type, message: goal.redact(refused.message) } : null,
      }));
      return;
    }

    // ai-browser.MODEL.1: a model call of the goal's runner.
    if (url.pathname === "/goalModel") {
      const goal = session.goal;
      const gone = new AbortController();
      res.on("close", () => { if (!res.writableEnded) gone.abort(new Error("the goal's runner stopped waiting")); });
      let status = 200;
      let reply;
      if (!goal || !json.goalId || json.goalId !== goal.id) {
        status = 409;
        reply = { ok: false, error: "goal is no longer active" };
      } else {
        try {
          reply = { ok: true, ...await askForGoal(goal, json.request, gone.signal) };
        } catch (err) {
          status = 502;
          reply = { ok: false, error: goal.redact(err instanceof Error ? err.message : String(err)) };
        }
      }
      if (gone.signal.aborted) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
      return;
    }

    // agent.py calls this before every goal action: a DevTools client's detach
    // may have dropped the WebAuthn authenticators of the goal's tabs (see
    // passkey.js), and the action may open a passkey prompt.
    if (url.pathname === "/authenticators") {
      const owned = [...(session.goal?.sessions || [session])].filter((s) => s && !s.closed);
      await Promise.all(owned.map((s) => s.passkey.ensure()));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // A passkey for the tab's next WebAuthn ceremony (see passkey.js). The
    // request body holds a private key: never log it or echo it back.
    if (url.pathname === "/passkey") {
      const passkey = await session.passkey.arm(json.credential, json.ttlSeconds);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId, threadId: session.threadId, passkey }));
      return;
    }
    // A TOTP seed is kept only in this tab's in-memory slot. Never echo it.
    if (url.pathname === "/totp") {
      const totp = await session.totp.arm(json.seed, json.ttlSeconds);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId, threadId: session.threadId, totp }));
      return;
    }
    // Vault values (a card, a password) for goals on this tab (see secrets.js).
    // The body holds them: never log them or echo them back.
    if (url.pathname === "/secrets") {
      const secrets = session.secrets.arm(json.secrets, json.ttlSeconds);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabId: session.tabId, threadId: session.threadId, secrets }));
      return;
    }
    if (url.pathname === "/totp-code") {
      const code = await session.totp.code();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, code }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Unknown endpoint" }));
  } catch (err) {
    console.error("Handler error:", err);
    res.writeHead(err.statusCode || 500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: err.message }));
  }
});

server.on("error", (err) => {
  // A concurrent launcher may lose the bind race while an older daemon still
  // owns the port. Exit quietly; the owner is the daemon clients should use.
  if (err?.code === "EADDRINUSE") {
    console.error(`AI Browser daemon already listening on ${PORT}`);
    process.exit(0);
  }
  console.error("AI Browser daemon server error:", err);
});

function browsers() {
  return [defaultBrowser, ...proxyBrowsers.values()];
}

let startup;
server.listen(PORT, "127.0.0.1", () => {
  // A bind loser must never reap the winner's browser.
  startup = reapOrphans(PROFILE_DIR, PORT);
  startup.catch(err => console.error("Chrome orphan cleanup failed:", err));
  console.log(`Multi-instance AI Browser daemon listening on http://127.0.0.1:${PORT}`);
  const timer = setInterval(() => {
    pruneGoalLogs();
    for (const browser of browsers()) {
      if (browser.stopping || browser.sweeping || browser.startPromise) continue;
      if (!browser.chromeProcess && !browser.opening) {
        if (browser.proxy) {
          proxyBrowsers.delete(browser.proxy);
          proxyPorts.delete(browser.proxy);
        }
        continue;
      }
      browser.sweeping = true;
      void Promise.resolve().then(() => sweep(browser, config, browser.stats()))
        .catch(err => console.error(`[watchdog] port=${browser.cdpPort}`, err.message))
        .finally(() => { browser.sweeping = false; });
    }
  }, config.sweep);
  timer.unref();
  server.once("close", () => clearInterval(timer));
});
export { server, BrowserSession };
