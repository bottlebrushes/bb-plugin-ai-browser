import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.ts";
import { daemonEnvironment, ModelProxy } from "./hostproxy.ts";

// ai-browser.BOX.1: the AI Browser on a box. The bb server calls this entry
// through bb's host RPC; it runs the same daemon as the bb server, in the same
// directory the box template fills (boat-machines.BOX.7), so a box with the
// template downloads nothing (BOX.3).
const DAEMON_DIR = path.join(os.homedir(), ".patchright-browser");
const VERSION_FILE = path.join(DAEMON_DIR, ".host-version");
const PORT = 39482;
const PROXY_PORT = PORT + 1;
const DAEMON_URL = `http://127.0.0.1:${PORT}`;

type Lease = { dispose(): Promise<void> };
const tabLeases = new Map<string, { lease: Lease; threadId: string | null }>();
const goalLeases = new Map<string, Lease>();
const proxy = new ModelProxy(DAEMON_DIR, PROXY_PORT);
let starting: Promise<void> | null = null;

function token(): string {
  return fs.readFileSync(path.join(DAEMON_DIR, "token"), "utf8").trim();
}

async function daemon(endpoint: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`${DAEMON_URL}${endpoint}`, {
    method: body === undefined || body === null ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-ai-browser-token": token() },
    body: body === undefined || body === null ? undefined : JSON.stringify(body),
    signal,
  });
}

async function status(): Promise<{ active?: boolean; sessionCount?: number } | null> {
  try {
    const res = await daemon("/status", null, AbortSignal.timeout(2000));
    return res.ok ? await res.json() as { active?: boolean; sessionCount?: number } : null;
  } catch {
    return null;
  }
}

function installedVersion(): string | null {
  try {
    return fs.readFileSync(VERSION_FILE, "utf8").trim();
  } catch {
    return null;
  }
}

async function ensureDaemon(): Promise<void> {
  starting ??= (async () => {
    if (await status()) return;
    const log = fs.openSync(path.join(DAEMON_DIR, "daemon.log"), "a");
    const child = spawn(process.execPath, [path.join(DAEMON_DIR, "server.js")], {
      cwd: DAEMON_DIR,
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...daemonEnvironment(process.env), PATCHRIGHT_PORT: String(PORT), AI_BROWSER_PROFILE_DIR: DAEMON_DIR },
    });
    fs.closeSync(log);
    child.unref();
    const started = Date.now();
    while (Date.now() - started < 20_000) {
      await sleep(200);
      if (await status()) return;
    }
    // ai-browser.FIX.1: a daemon that can't start can't serve its own logs.
    const tail = fs.readFileSync(path.join(DAEMON_DIR, "daemon.log"), "utf8").split("\n").slice(-15).join("\n");
    throw new Error(`the AI Browser daemon on this box did not start within 20 s; the end of ${path.join(DAEMON_DIR, "daemon.log")}:\n${tail}`);
  })().finally(() => { starting = null; });
  return starting;
}

function releaseTab(tabId: string): Promise<void> | undefined {
  const held = tabLeases.get(tabId);
  tabLeases.delete(tabId);
  return held?.lease.dispose();
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async request(input, context) {
      const installed = installedVersion();
      if (installed !== input.version) {
        // ai-browser.FIX.4: a running goal finishes on the daemon it started on.
        const current = await status();
        if (!installed || !current?.active) return { ok: false, installRequired: true };
      }
      await ensureDaemon();
      let body = input.body ?? null;
      if (input.endpoint === "/goal" && body) {
        // ai-browser.SERVER.3: the server sent only a goal token; the daemon
        // gets this host's loopback proxy for it, never a pooler credential.
        const claude = body.claude as { goalToken?: unknown } | undefined;
        if (claude && typeof claude.goalToken === "string") {
          await proxy.start();
          proxy.register(claude.goalToken);
          if (!goalLeases.has(claude.goalToken)) goalLeases.set(claude.goalToken, context.experimental_retainWorker());
          body = { ...body, claude: { baseUrl: proxy.baseUrl(claude.goalToken), goalToken: claude.goalToken } };
        }
      }
      const res = await daemon(input.endpoint, body, context.signal);
      const result = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` })) as Record<string, unknown>;
      if (!res.ok && result.ok !== false) result.ok = false;
      if (!res.ok) result.status = res.status;
      if (input.endpoint === "/activeGoals" && res.ok && Array.isArray(result.goals)) {
        const activeTokens = result.goals
          .map((goal) => goal && typeof goal === "object" && "goalToken" in goal ? goal.goalToken : null)
          .filter((goalToken): goalToken is string => typeof goalToken === "string" && goalToken.length > 0);
        await proxy.start();
        proxy.reconcile(activeTokens);
        for (const goalToken of activeTokens) {
          if (!goalLeases.has(goalToken)) goalLeases.set(goalToken, context.experimental_retainWorker());
        }
      }

      // ai-browser.BOX.6: the worker stays while a tab is open, and only then.
      const tabId = typeof result.tabId === "string" ? result.tabId : typeof body?.tabId === "string" ? body.tabId : undefined;
      if (res.ok && input.endpoint === "/createTab" && tabId && !tabLeases.has(tabId)) {
        tabLeases.set(tabId, { lease: context.experimental_retainWorker(), threadId: typeof body?.threadId === "string" ? body.threadId : null });
      }
      if (input.endpoint === "/close" && tabId) await releaseTab(tabId);
      if (input.endpoint === "/closeThread" && typeof body?.threadId === "string") {
        for (const [id, held] of [...tabLeases]) if (held.threadId === body.threadId) await releaseTab(id);
      }
      if (input.endpoint.startsWith("/status") && result.sessionCount === 0) {
        for (const id of [...tabLeases.keys()]) await releaseTab(id);
      }
      return result;
    },

    async install(input) {
      if (installedVersion() === input.version) return { installed: true, deferred: false };
      const current = await status();
      if (current?.active) return { installed: false, deferred: true };
      if (current) {
        await daemon("/shutdownIfIdle", {}).catch(() => undefined);
        for (let i = 0; i < 50 && await status(); i++) await sleep(200);
        if (await status()) return { installed: false, deferred: true };
      }
      fs.mkdirSync(DAEMON_DIR, { recursive: true });
      for (const file of input.files) {
        const target = path.resolve(DAEMON_DIR, file.path);
        if (!target.startsWith(`${DAEMON_DIR}${path.sep}`)) throw new Error(`refusing to write outside ${DAEMON_DIR}: ${file.path}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(file.base64, "base64"));
      }
      fs.writeFileSync(VERSION_FILE, input.version);
      return { installed: true, deferred: false };
    },

    async pump(input, context) {
      const waitMs = context.signal.aborted ? 0 : input.waitMs;
      return proxy.pump(input.goalToken, waitMs);
    },

    async answer(input) {
      return { delivered: proxy.answer(input.goalToken, input.callId, input) };
    },

    async revoke(input) {
      const revoked = proxy.revoke(input.goalToken);
      await goalLeases.get(input.goalToken)?.dispose();
      goalLeases.delete(input.goalToken);
      return { revoked };
    },
  },
  async dispose() {
    await proxy.stop();
  },
});
