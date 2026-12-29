import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent } from "undici";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import nodeCrypto from "node:crypto";
import { hostContract, type ModelCall } from "./contract.ts";
import { runClaude, type ModelRequest } from "./daemon/claude.js";
import { BoxGoals, Retry, type BoxGoal } from "./box-goals.ts";
import { isTerminalGoalResultError, probeDaemon, waitForDaemonReady } from "./daemon-health.ts";
import { ownerGoneReason, resolveTarget, serverOnlyRefusal, SERVER_TAB_SUFFIX, type BrowserTarget, type OwnerLookup, type RoutingSdk } from "./routing.ts";
import { readSpecFile, type SpecFileSdk } from "./spec-file.ts";

// The daemon files this plugin runs, on the bb server and on each box.
const DAEMON_FILES = ["server.js", "lifecycle.js", "process-guard.js", "goal.js", "held-calls.js", "captcha.js", "claude.js", "passkey.js", "totp.js", "secrets.js", "egress.js", "agent.py", "agent_guard.py", "agent-requirements.txt", "package.json"];

const PATCHRIGHT_PORT = Number(process.env.PATCHRIGHT_PORT || 39482);
const primaryUrl = `http://127.0.0.1:${PATCHRIGHT_PORT}`;
let daemonPort = PATCHRIGHT_PORT;
let baseUrl = primaryUrl;
const draining = new Set<string>();
const DAEMON_DIR = path.join(os.homedir(), ".patchright-browser");
const ACCOUNT_POOL_ROUTE_METHOD = "account-pool.v1.route";
const accountPoolRouteSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("routed"),
    baseUrl: z.string().url(),
    token: z.string().min(1),
  }).strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
]);

type AccountPoolRoute = z.infer<typeof accountPoolRouteSchema>;
const NO_ACCOUNT = "No Claude account available: add one to bb's Account Pooler (`bb pool`)";

// A goal request stays open until the daemon's maxSeconds budget and optional
// extraction finish. Node's default undici headers timeout is 300 seconds,
// which can truncate a valid 270-second goal before its JSON response arrives.
// The caller's AbortSignal remains the request lifetime bound.
const DAEMON_AGENT = new Agent({
  connectTimeout: 10_000,
  headersTimeout: 0,
  bodyTimeout: 0,
});

interface DaemonResponse {
  ok: boolean;
  error?: string;
  message?: string;
  active?: boolean;
  lifecycleVersion?: number;
  stopping?: boolean;
  threadIds?: string[];
  tabId?: string;
  threadId?: string;
  title?: string;
  url?: string;
  result?: unknown;
  goalId?: string;
  done?: boolean;
  status?: string;
  logs?: { daemon: string; goal?: string; goalId?: string };
  daemon?: string;
  goal?: string;
  events?: unknown[];
  data?: string | null;
  egress?: unknown;
  isMobile?: boolean;
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  sessionCount?: number;
  holdsModelCalls?: boolean;
  passkey?: { state: string; rpId: string; userName: string; expiresAt?: string; note?: string };
  totp?: { state: string; expiresAt?: string; period?: number; digits?: number };
  secrets?: { state: string; names?: string[]; expiresAt?: string; secrets?: Array<{ name: string; expiresAt: string }>; at?: string } | null;
  filled?: boolean;
  fields?: number;
  reason?: string;
  tabs?: Array<{
    tabId: string;
    threadId?: string | null;
    targetId: string;
    url: string;
    title: string;
    isMobile: boolean;
    width: number;
    height: number;
  }>;
}

// The structured instruction the browser-use agent runs. Field semantics follow
// browser-use (task, sensitive_data, output schema) and Skyvern
// (navigation_payload, complete/terminate criteria, data_extraction_goal).
const goalSpecShape = {
  goal: z.string().min(1).describe("What to accomplish, with a clear stopping point"),
  startUrl: z.string().url().optional().describe("URL to open first; omit to continue from the tab's current page"),
  files: z.array(z.string().refine((file) => {
    if (!path.isAbsolute(file)) return false;
    try {
      const stat = fs.statSync(file);
      return stat.isFile() && stat.size <= 25 * 1024 * 1024;
    } catch {
      return false;
    }
  }, "must be an absolute path to an existing regular file no larger than 25 MB")).max(10).optional()
    .describe("Absolute local file paths the agent may upload during this goal (up to 10 files, 25 MB each)"),
  proxy: z.string().min(1).optional().describe("Network path for a new tab: a proxy URL (for example http://user:pass@host:port), \"egress\" for the configured Tailscale exit node (`bb ai-browser egress`), or \"direct\" to skip the egress default"),
  where: z.enum(["server", "box"]).optional().describe("Run this goal in the bb server browser or on the thread's box"),
  successCriteria: z.string().optional().describe("What the page shows once the goal is done (e.g. 'the cart lists 2 tickets'); the agent finishes when it sees this"),
  failureCriteria: z.string().optional().describe("A condition that means the goal cannot succeed (e.g. 'the date is sold out'); the agent stops with status failed"),
  constraints: z.array(z.string()).optional().describe("Rules the agent must follow (e.g. 'pick the cheapest fare', 'do not create an account')"),
  inputs: z.record(z.string(), z.string()).optional().describe("Named values the agent types or selects verbatim (e.g. { email: 'a@b.c', city: 'Paris' })"),
  secrets: z.record(z.string(), z.string()).optional().describe("Named values for password, card, CVV, or one-time-code fields. The models see only the names; values are typed into the page and redacted from the result. \"@vault\" types the value the tab holds from `bb bitwarden request` (e.g. card_number, card_code); the goal fails if the tab no longer holds it"),
  allowedDomains: z.array(z.string()).optional().describe("Hosts the agent may visit (subdomains included); navigation elsewhere is refused"),
  extract: z.object({
    instruction: z.string().min(1).describe("What to extract from the final page"),
    schema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema for the extracted data"),
  }).optional().describe("Return structured data from the final page as `data` when the goal finishes"),
  allowIrreversible: z.boolean().optional().describe("Allow submitting payments, orders, bookings, messages, or deletions (default false: stop with needs_confirmation)"),
  promptAnswers: z.array(z.union([
    z.object({ match: z.string().min(1), value: z.string() }).strict(),
    z.object({ match: z.string().min(1), secret: z.string().min(1) }).strict(),
  ])).optional().describe("Answers for the page's window.prompt() dialogs; requires allowIrreversible. Each entry: `match` (case-insensitive substring of the prompt message, or a regex written as \"/pattern/flags\") and either `value` (the text to answer) or `secret` (the name of a `secrets` entry). The first match answers the prompt; prompts without a match are dismissed. The answer is never echoed in the result"),
  captcha: z.enum(["auto", "off"]).optional().describe("auto (default): solve captchas on the way; off: stop with status blocked"),
  maxSteps: z.number().int().min(1).max(60).optional().describe("Step budget (default 24)"),
  maxSubmits: z.number().int().min(1).optional().describe("Maximum submit attempts (default 1)"),
  maxSeconds: z.number().int().min(10).max(270).optional().describe("Wall-clock budget in seconds (default 180)"),
  maxChars: z.number().int().min(100).optional().describe("Cap on the final page text in the result (default 6000)"),
};
const goalSpecSchema = z.object(goalSpecShape).strict();
type GoalSpec = z.infer<typeof goalSpecSchema>;

// Any HTTP answer (even 401) means a daemon owns the port.
async function isDaemonRunning(): Promise<boolean> {
  return (await probeDaemon(baseUrl)) === "up";
}

// The daemon writes a random token (0600) on first start and rejects any
// request without it; read it fresh so a regenerated token is picked up.
function daemonHeaders(): Record<string, string> {
  const token = fs.readFileSync(path.join(DAEMON_DIR, "token"), "utf8").trim();
  return { "x-ai-browser-token": token };
}

async function maintenance(endpoint: string, body?: object, url = baseUrl): Promise<DaemonResponse> {
  const response = await fetch(`${url}${endpoint}`, {
    method: body ? "POST" : "GET",
    headers: { ...daemonHeaders(), "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`AI Browser ${endpoint}: HTTP ${response.status}`);
  return await response.json() as DaemonResponse;
}

// A pre-lifecycle daemon cannot drain or stop safely. Keep its existing owners
// on it, but never send it new threads. Use a distinct profile and CDP port
// until it exits; do not interrupt a goal or signal a process by command line.
async function selectDaemon() {
  const primary = await maintenance("/status", undefined, primaryUrl).catch(() => null);
  const alternate = `http://127.0.0.1:${PATCHRIGHT_PORT - 2}`;
  if (primary && !primary.lifecycleVersion) {
    if (primary.active) {
      const registry = path.join(DAEMON_DIR, "sessions.json");
      if (fs.existsSync(registry)) {
        const entries = JSON.parse(fs.readFileSync(registry, "utf8"));
        for (const entry of entries) if (entry.threadId) draining.add(entry.threadId);
      }
    }
  } else if (primary || !(await maintenance("/status", undefined, alternate).catch(() => null))?.active) {
    return;
  }
  daemonPort = PATCHRIGHT_PORT - 2;
  baseUrl = alternate;
}


let resolveBrowserTarget: (threadId?: string, tabId?: string, where?: string) => Promise<BrowserTarget> =
  async () => ({ kind: "server", reason: "plugin not loaded" });
let requestBrowserHost: (
  hostId: string,
  endpoint: string,
  body: Record<string, unknown> | null,
  signal?: AbortSignal,
) => Promise<DaemonResponse> = async () => {
  throw new Error("AI Browser box host is not available");
};

export function isUnknownGoalError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Unknown(?: or expired)? goal/u.test(message);
}

async function routeTarget(threadId?: string, tabId?: string, where?: string): Promise<BrowserTarget> {
  return resolveBrowserTarget(threadId, tabId, where);
}

async function route(threadId?: string, tabId?: string, where?: string) {
  const target = await routeTarget(threadId, tabId, where);
  if (target.kind === "box") return target;
  if (threadId && draining.has(threadId)) {
    const status = await maintenance(`/status?threadId=${encodeURIComponent(threadId)}`, undefined, primaryUrl).catch(err => {
      if (err.cause?.code !== "ECONNREFUSED") throw err;
      return null;
    });
    if (status?.sessionCount) return primaryUrl;
    draining.delete(threadId);
  }
  await ensureDaemon();
  return baseUrl;
}

let daemonEnsurePromise: Promise<void> | null = null;
async function ensureDaemon(): Promise<void> {
  if (!daemonEnsurePromise) {
    daemonEnsurePromise = ensureDaemonOnce().finally(() => {
      daemonEnsurePromise = null;
    });
  }
  return daemonEnsurePromise;
}

async function ensureDaemonOnce(): Promise<void> {
  fs.mkdirSync(DAEMON_DIR, { recursive: true });

  const daemonScript = path.join(DAEMON_DIR, "server.js");
  const daemonFiles = DAEMON_FILES;
  // bb may run server.ts from the plugin root or the bundle from dist/.
  const bundledDir = [path.join(__dirname, "daemon"), path.join(__dirname, "..", "daemon")]
    .find((dir) => fs.existsSync(path.join(dir, "server.js")));

  const spawnLocalDaemon = () => {
    const logFile = path.join(DAEMON_DIR, "daemon.log");
    const out = fs.openSync(logFile, "a");
    const err = fs.openSync(logFile, "a");

    const child = spawn(process.execPath, [daemonScript], {
      detached: true,
      stdio: ["ignore", out, err],
      cwd: DAEMON_DIR,
      env: { ...process.env, PATCHRIGHT_PORT: String(daemonPort),
        AI_BROWSER_PROFILE_DIR: daemonPort === PATCHRIGHT_PORT ? DAEMON_DIR : path.join(DAEMON_DIR, `profiles-${daemonPort}`) },
    });

    fs.closeSync(out);
    fs.closeSync(err);
    child.unref();
  };

  let shouldCopy = false;
  if (bundledDir) {
    shouldCopy = daemonFiles.some((file) => {
      const src = path.join(bundledDir, file);
      const dst = path.join(DAEMON_DIR, file);
      if (!fs.existsSync(dst)) return true;
      const srcStat = fs.statSync(src);
      const dstStat = fs.statSync(dst);
      return srcStat.mtimeMs > dstStat.mtimeMs || srcStat.size !== dstStat.size;
    });

    if (shouldCopy) {
      const state = await probeDaemon(baseUrl);
      if (state === "busy") {
        // Never overwrite a running daemon's files or spawn a duplicate while
        // the live daemon is momentarily slow to answer /status.
        await waitForDaemonReady(() => probeDaemon(baseUrl), spawnLocalDaemon);
        return;
      }
      if (state === "up") {
        const status = await maintenance("/status");
        if (!status.lifecycleVersion || status.active) return;
        if (!(await maintenance("/shutdownIfIdle", {})).stopping) return;
      }
      for (const file of daemonFiles) {
        fs.copyFileSync(path.join(bundledDir, file), path.join(DAEMON_DIR, file));
      }
      const bundledModules = path.join(bundledDir, "node_modules");
      const daemonModules = path.join(DAEMON_DIR, "node_modules");
      if (fs.existsSync(bundledModules)) {
        fs.rmSync(daemonModules, { recursive: true, force: true });
        fs.cpSync(bundledModules, daemonModules, { recursive: true });
      }
    }
  }

  await waitForDaemonReady(() => probeDaemon(baseUrl), spawnLocalDaemon);
}

async function sendToDaemon(
  endpoint: string,
  body: Record<string, unknown> | null = null,
  signal?: AbortSignal,
): Promise<DaemonResponse> {
  const endpointUrl = new URL(endpoint, baseUrl);
  const threadId = body?.threadId || endpointUrl.searchParams.get("threadId");
  const tabId = typeof body?.tabId === "string" ? body.tabId : endpointUrl.searchParams.get("tabId") || undefined;
  const requestedWhere = typeof body?.__where === "string"
    ? body.__where
    : endpointUrl.searchParams.get("where") || (body?.proxy === "egress" ? "server" : undefined);
  const target = await route(typeof threadId === "string" ? threadId : undefined, tabId, requestedWhere);
  if (body && "__where" in body) {
    body = { ...body };
    delete body.__where;
  }
  if (typeof target !== "string") {
    try {
      return await requestBrowserHost(target.hostId, endpoint, body, signal);
    } catch (error) {
      // ai-browser.SERVER.1-2: a box thread's --where=server and egress goals
      // live on the bb server, so a goal the box doesn't know is looked up there.
      const goalId = body?.goalId ?? endpointUrl.searchParams.get("goalId");
      if (!goalId || !isUnknownGoalError(error)) throw error;
      return body
        ? sendToDaemon(endpoint, { ...body, __where: "server" }, signal)
        : sendToDaemon(`${endpoint}${endpoint.includes("?") ? "&" : "?"}where=server`, null, signal);
    }
  }
  const url = target;
  const options: RequestInit & { dispatcher: Agent } = {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...daemonHeaders() },
    signal,
    dispatcher: DAEMON_AGENT,
  };
  if (body) {
    options.body = JSON.stringify(body);
  }

  try {
    const res = await fetch(`${url}${endpoint}`, options);
    const data = (await res.json()) as DaemonResponse;
    if (!data.ok) {
      throw new Error(data.error || "Daemon request failed");
    }
    return data;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`AI Browser daemon request failed: ${message}`);
  }
}

export const rpcContract = defineRpcContract({
  getStreamUrl: {
    input: z.object({
      tabId: z.string().optional(),
      threadId: z.string().optional(),
      url: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      deviceScaleFactor: z.number().optional(),
    }).strict().nullable(),
    output: z.object({
      streamUrl: z.string(),
      daemonUrl: z.string(),
      tabId: z.string().optional(),
      framePull: z.boolean().optional(),
    }),
  },
  getFrame: {
    input: z.object({
      tabId: z.string().optional(),
      threadId: z.string().optional(),
      url: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      deviceScaleFactor: z.number().optional(),
    }).strict().nullable(),
    output: z.object({
      data: z.string().nullable(),
      tabId: z.string().optional(),
      threadId: z.string().nullable().optional(),
      url: z.string().optional(),
      title: z.string().optional(),
    }),
  },
  navigate: {
    input: z.object({
      url: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
      deviceScaleFactor: z.number().optional(),
      tabId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict(),
    output: z.object({
      ok: z.boolean(),
      url: z.string().optional(),
      error: z.string().optional(),
      tabId: z.string().optional(),
    }),
  },
  mouse: {
    input: z.object({
      type: z.string(),
      x: z.number(),
      y: z.number(),
      button: z.string().optional(),
      clickCount: z.number().optional(),
      deltaX: z.number().optional(),
      deltaY: z.number().optional(),
      tabId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  keyboard: {
    input: z.object({
      type: z.string(),
      text: z.string().optional(),
      key: z.string().optional(),
      code: z.string().optional(),
      windowsVirtualKeyCode: z.number().optional(),
      modifiers: z.number().optional(),
      tabId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  insertText: {
    input: z.object({
      text: z.string(),
      tabId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  history: {
    input: z.object({
      action: z.enum(["back", "forward", "reload"]),
      tabId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict(),
    output: z.object({ ok: z.boolean(), url: z.string().optional() }),
  },
  status: {
    input: z.object({
      tabId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict().nullable(),
    output: z.object({
      active: z.boolean(),
      url: z.string().optional(),
      title: z.string().optional(),
      tabId: z.string().optional(),
      threadId: z.string().optional(),
      sessionCount: z.number().optional(),
      totp: z.object({ state: z.string(), expiresAt: z.string().optional(), period: z.number().optional(), digits: z.number().optional() }).nullable().optional(),
      // Names and expiry of the tab's vault secrets, never their values.
      secrets: z.object({
        state: z.string(),
        secrets: z.array(z.object({ name: z.string(), expiresAt: z.string() })).optional(),
        at: z.string().optional(),
      }).nullable().optional(),
    }),
  },
  setViewport: {
    input: z.object({
      mobile: z.boolean().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      deviceScaleFactor: z.number().optional(),
      tabId: z.string().optional(),
      threadId: z.string().optional(),
    }).strict(),
    output: z.object({
      ok: z.boolean(),
      isMobile: z.boolean().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      deviceScaleFactor: z.number().optional(),
    }),
  },
  closeTab: {
    input: z.object({
      tabId: z.string(),
      threadId: z.string().optional(),
    }).strict(),
    output: z.object({
      ok: z.boolean(),
    }),
  },
  listTabs: {
    input: z.object({
      threadId: z.string().optional(),
    }).strict().nullable(),
    output: z.object({
      ok: z.boolean(),
      tabs: z.array(z.object({
        tabId: z.string(),
        threadId: z.string().nullable().optional(),
        url: z.string(),
        title: z.string(),
        isMobile: z.boolean(),
      })),
    }),
  },
  // Called by the Bitwarden broker (`bb bitwarden request-passkey`) after the
  // owner approved the item: arms the thread's tab for one passkey ceremony.
  // Takes a private key; returns only who it signs in, where, and until when.
  armPasskey: {
    input: z.object({
      threadId: z.string().min(1),
      tabId: z.string().optional(),
      credential: z.object({
        credentialId: z.string(),
        rpId: z.string(),
        privateKey: z.string(),
        userHandle: z.string().optional(),
        signCount: z.number().int().min(0),
        userName: z.string().optional(),
        userDisplayName: z.string().optional(),
        backupEligibility: z.boolean(),
        backupState: z.boolean(),
      }).strict(),
      ttlSeconds: z.number().int().min(30).max(1800).optional(),
    }).strict(),
    output: z.object({
      tabId: z.string(),
      passkey: z.object({ rpId: z.string(), userName: z.string(), expiresAt: z.string() }),
    }),
  },
  // Called by the Bitwarden broker after per-item approval; the seed stays
  // inside the daemon's in-memory slot and is never returned.
  armTotp: {
    input: z.object({
      threadId: z.string().min(1),
      tabId: z.string().optional(),
      seed: z.string().min(1),
      ttlSeconds: z.number().int().min(30).max(1800).optional(),
    }).strict(),
    output: z.object({
      tabId: z.string(),
      totp: z.object({ state: z.literal("armed"), expiresAt: z.string(), period: z.number(), digits: z.number() }),
    }),
  },
  // ai-browser.VAULT.1: called by the Bitwarden broker after the owner approved
  // an item: a card's number and code, a login's password, hidden fields go to
  // the tab's in-memory slot. Returns only the names armed and their expiry.
  armSecrets: {
    input: z.object({
      threadId: z.string().min(1),
      tabId: z.string().optional(),
      secrets: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.string().min(1).max(4096)),
      ttlSeconds: z.number().int().min(30).max(1800).optional(),
    }).strict(),
    output: z.object({
      tabId: z.string(),
      secrets: z.object({ state: z.literal("armed"), names: z.array(z.string()), expiresAt: z.string() }),
    }),
  },
  // Called by the Bitwarden broker (`request-totp --tab-id`): types a code it
  // just computed into the tab's one-time-code field. Never opens a tab and
  // never returns the code.
  fillOneTimeCode: {
    input: z.object({
      threadId: z.string().min(1),
      tabId: z.string().min(1),
      code: z.string().regex(/^[0-9A-Z]{4,10}$/),
    }).strict(),
    output: z.object({
      tabId: z.string(),
      filled: z.boolean(),
      fields: z.number(),
      reason: z.string().optional(),
    }),
  },

});


export default async function plugin(bb: BbPluginApi) {
  bb.log.info("AI Browser plugin loaded (multi-instance)");
  // ai-browser.BOX.1: the rollout switch. off = every thread uses the bb
  // server's browser, as before; threads = only the listed ones use their box.
  const settings = bb.settings.define({
    boxBrowser: {
      type: "string",
      label: "Browser on boxes",
      description: "off: every thread uses the bb server's browser. threads: the threads in Box browser threads use their boat box's browser. on: every thread on a boat box uses its box's browser.",
      default: "off",
      experimental_schema: z.enum(["off", "threads", "on"]),
    },
    boxBrowserThreads: {
      type: "string",
      label: "Box browser threads",
      description: "Thread ids, separated by commas or spaces, that use their box's browser while Browser on boxes is threads.",
      default: "",
    },
  });
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });

  // A thread's machine changes only when the thread moves; read it once a minute.
  const targetCache = new Map<string, { at: number; target: BrowserTarget }>();
  const routingSdk: RoutingSdk = {
    async threadEnvironment(threadId) {
      return (await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(5000) })).environmentId ?? null;
    },
    async environmentHost(environmentId) {
      return (await bb.sdk.environments.get({ environmentId })).hostId;
    },
    async hostProvider(hostId) {
      const host = await bb.sdk.hosts.get({ hostId }) as { machineProviderId?: string | null };
      return host.machineProviderId ?? null;
    },
  };
  const specFileSdk: SpecFileSdk = {
    threadEnvironment: routingSdk.threadEnvironment,
    environmentHost: routingSdk.environmentHost,
    readHostFile: (hostId, file) => bb.sdk.files.read({ hostId, path: file, signal: AbortSignal.timeout(15_000) }),
  };
  resolveBrowserTarget = async (threadId, tabId, where) => {
    const current = await settings.get();
    const mode = (["off", "threads", "on"] as const).find((m) => m === current.boxBrowser) ?? "off";
    if (tabId?.endsWith(SERVER_TAB_SUFFIX) || where === "server" || !threadId || mode === "off") {
      return resolveTarget(routingSdk, { boxBrowser: mode, boxBrowserThreads: current.boxBrowserThreads }, threadId, { tabId, where });
    }
    const key = `${mode} ${current.boxBrowserThreads} ${threadId}`;
    const cached = targetCache.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.target;
    const target = await resolveTarget(routingSdk, { boxBrowser: mode, boxBrowserThreads: current.boxBrowserThreads }, threadId, { tabId, where });
    targetCache.set(key, { at: Date.now(), target });
    return target;
  };

  // ai-browser.FIX.4: the daemon files this server runs, sent to a box whose
  // host entry reports another version.
  let bundle: { version: string; files: Array<{ path: string; base64: string }> } | null = null;
  function daemonBundle() {
    if (bundle) return bundle;
    const dir = [path.join(__dirname, "daemon"), path.join(__dirname, "..", "daemon")].find((d) => fs.existsSync(path.join(d, "server.js")));
    if (!dir) throw new Error("the AI Browser daemon files are missing from the plugin install");
    const files: Array<{ path: string; base64: string }> = [];
    const add = (rel: string) => files.push({ path: rel, base64: fs.readFileSync(path.join(dir, rel)).toString("base64") });
    for (const file of DAEMON_FILES) add(file);
    // A git install has no daemon/node_modules: send the modules the bb
    // server's own daemon runs on.
    const modulesRoot = [dir, DAEMON_DIR].find((d) => fs.existsSync(path.join(d, "node_modules", "ws", "package.json")));
    if (!modulesRoot) throw new Error("the AI Browser daemon's node_modules (ws) are missing on the bb server");
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(modulesRoot, rel), { withFileTypes: true })) {
        const child = path.join(rel, entry.name);
        if (entry.isDirectory()) walk(child);
        else if (entry.isFile()) files.push({ path: child, base64: fs.readFileSync(path.join(modulesRoot, child)).toString("base64") });
      }
    };
    walk("node_modules");
    const hash = nodeCrypto.createHash("sha256");
    for (const file of files) hash.update(file.path).update("\0").update(file.base64).update("\0");
    bundle = { version: hash.digest("hex").slice(0, 16), files };
    return bundle;
  }

  requestBrowserHost = async (hostId, endpoint, body, signal) => {
    const call = () => hostClient.call("request", { endpoint, body, version: daemonBundle().version }, { hostId, signal });
    let response = await call().catch((error) => {
      // ai-browser.BOX.4: a stopped box takes its tabs with it.
      throw new Error(`this thread's AI Browser runs on its box, which bb can't reach (the box may be stopped: send the thread a message to wake it): ${(error as Error)?.message ?? error}`);
    });
    if (response.installRequired) {
      const { version, files } = daemonBundle();
      await hostClient.call("install", { version, files }, { hostId, signal });
      response = await call();
    }
    if (response.ok === false) throw new Error(String(response.error || "AI Browser daemon request failed on the box"));
    return response as unknown as DaemonResponse;
  };

  // ai-browser.FIX.4-1: the box goals this server answers model calls for. They
  // are recorded in the plugin's storage and go on at every load of the plugin.
  const warn = (message: string) => bb.log.warn(`AI Browser: ${message}`);
  const retry = new Retry(warn);
  const boxGoals = new BoxGoals({
    store: bb.storage.kv,
    retry,
    request: requestBrowserHost,
    isUnknownGoal: isUnknownGoalError,
    warn,
    // ai-browser.SERVER.3: Claude Code runs here; the box gets its answer only.
    async ask(request, signal) {
      // After a bb restart the Account Pooler can load later than this plugin.
      const route = await retry.run(signal, accountPoolRoute);
      if (!route) throw new Error(NO_ACCOUNT);
      return runClaude(route, request, signal);
    },
  });
  bb.background.service("box-goals", {
    async start(signal) {
      const unsubscribe = [
        bb.sdk.subscribe({ event: "host:changed", callback: ({ changes }) => { if (changes.includes("host-connected")) retry.wake(); } }),
        bb.sdk.subscribe({ event: "system:changed", callback: ({ changes }) => { if (changes.includes("plugins-changed")) retry.wake(); } }),
      ];
      try {
        await boxGoals.resume(signal);
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      } finally {
        for (const stop of unsubscribe) stop();
      }
    },
  });

  // TRA-5192: model calls of a goal on a box whose browser process is from
  // before held calls (it stays while a tab is open); removed with hostproxy.ts
  // once none can run. The box gets a token for this goal alone; this loop
  // collects the calls its host holds, runs each with Claude Code here on the bb
  // server, and answers it. It ends with the goal, and the token with it.
  async function serveBoxGoal(hostId: string, goalToken: string, goalId: string, threadId: string | undefined, maxSeconds: number) {
    const deadline = Date.now() + (maxSeconds + 900) * 1000;
    const answer = async (call: ModelCall) => {
      let status = 200;
      let body: string;
      try {
        const route = await claudeSubscription();
        if (!route) throw new Error(NO_ACCOUNT);
        body = JSON.stringify(await runClaude(route, JSON.parse(call.body) as ModelRequest));
      } catch (error) {
        status = 502;
        body = JSON.stringify({ error: (error as Error)?.message ?? String(error) });
      }
      await hostClient.call("answer", { goalToken, callId: call.callId, status, body }, { hostId }).catch(() => undefined);
    };
    let failures = 0;
    try {
      while (Date.now() < deadline) {
        let pumped: { known: boolean; calls: ModelCall[] };
        try {
          pumped = await hostClient.call("pump", { goalToken, waitMs: 20_000 }, { hostId });
          failures = 0;
        } catch {
          if (++failures > 10) return;
          await sleep(Math.min(30_000, 1000 * 2 ** failures));
          continue;
        }
        if (!pumped.known) return;
        for (const call of pumped.calls) void answer(call);
        if (!pumped.calls.length) {
          const state = await sendToDaemon(`/goalResult?goalId=${encodeURIComponent(goalId)}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ""}`).catch(() => null);
          if (state?.done) return;
        }
      }
    } finally {
      await hostClient.call("revoke", { goalToken }, { hostId }).catch(() => undefined);
    }
  }

  await selectDaemon();

  async function closeOwner(threadId: string, reason: string) {
    bb.log.info(`AI Browser: closing thread ${threadId}'s tabs: ${reason}`);
    const target = await routeTarget(threadId);
    if (target.kind === "box") {
      await sendToDaemon("/closeThread", { threadId, reason }).catch(() => {});
    }
    if (!await isDaemonRunning()) return;
    if ((await maintenance("/status")).lifecycleVersion) await maintenance("/closeThread", { threadId, reason });
  }
  bb.events.on("thread.archived", ({ thread }) => closeOwner(thread.id, "thread archived"));
  bb.events.on("thread.deleted", ({ thread }) => closeOwner(thread.id, "thread deleted"));
  // Not on thread.failed (GOAL.1): a failed turn ends neither its thread nor
  // the thread's goal. Its tabs close when they have been idle.

  // Events may have occurred while the plugin was disabled. A network error
  // or server failure is not proof of deletion.
  async function reconcile() {
    if (!await isDaemonRunning() || !(await maintenance("/status")).lifecycleVersion) return;
    const { threadIds } = await maintenance("/owners");
    for (const threadId of threadIds || []) {
      let lookup: OwnerLookup;
      try {
        lookup = { ok: true, thread: await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(5000) }) };
      } catch (error) {
        lookup = { ok: false, error };
        bb.log.warn(`AI Browser owner check: thread ${threadId} lookup failed, keeping its tabs: ${(error as Error)?.message ?? error}`);
      }
      const reason = ownerGoneReason(lookup);
      if (reason) await closeOwner(threadId, `${reason} (owner check)`);
    }
  }
  let reconciling = false;
  const timer = setInterval(() => {
    if (reconciling) return;
    reconciling = true;
    void reconcile().catch(err => bb.log.warn(`AI Browser owner check: ${err.message}`))
      .finally(() => { reconciling = false; });
  }, 60000);
  bb.onDispose(() => clearInterval(timer));

  async function resolveThreadTab(
    threadId: string | undefined,
    options: { tabId?: string },
  ): Promise<string | undefined> {
    if (options.tabId || !threadId) return options.tabId;
    const statusRes = await sendToDaemon(`/status?threadId=${encodeURIComponent(threadId)}`);
    return statusRes.tabId || openSideTab(threadId);
  }

  // ai-browser.SERVER.1: passkeys, live TOTP seeds and vault secrets are armed
  // only in a bb server tab. A box thread's own tabs are refused, naming --where=server.
  async function serverTabToArm(operation: "passkey" | "totp" | "secrets", threadId: string | undefined, tabId: string | undefined): Promise<string | undefined> {
    const target = await routeTarget(threadId, tabId);
    if (target.kind === "server") return resolveThreadTab(threadId, { tabId });
    if (!tabId && threadId) {
      const server = await sendToDaemon(`/status?threadId=${encodeURIComponent(threadId)}&where=server`).catch(() => null);
      if (server?.tabId?.endsWith(SERVER_TAB_SUFFIX)) return server.tabId;
    }
    throw new Error(serverOnlyRefusal(operation, target) ?? "this tab is not a bb server tab");
  }

  async function runGoal(
    threadId: string | undefined,
    spec: GoalSpec,
    target: { tabId?: string; newTab?: boolean; proxy?: string },
    signal?: AbortSignal,
  ): Promise<DaemonResponse> {
    // ai-browser.SERVER.1-2: --where=server and egress goals run in a bb server
    // tab, marked so the tab's later calls stay there.
    const where = spec.where === "server" || spec.proxy === "egress" ? "server" : undefined;
    const current = !target.tabId && !target.newTab && threadId
      ? await sendToDaemon(`/status?threadId=${encodeURIComponent(threadId)}${where ? "&where=server" : ""}`) : null;
    const found = target.tabId || current?.tabId;
    const existing = !target.newTab && found && (target.tabId || !where || found.endsWith(SERVER_TAB_SUFFIX)) ? found : undefined;
    const tabId = existing || `${threadId || "browser"}:tab-${crypto.randomUUID()}${where ? SERVER_TAB_SUFFIX : ""}`;
    const selected = await routeTarget(threadId, tabId, where);
    const daemonSpec = { ...spec };
    delete daemonSpec.where;
    // The panel owns the root. Navigate only once the goal owns its popups.
    const opened = await sendToDaemon("/createTab", {
      tabId, threadId, url: "about:blank", proxy: spec.proxy, __where: where,
    });
    if (threadId && tabId) {
      await openSideTab(threadId, { tabId, url: spec.startUrl, proxy: spec.proxy }).catch(() => {});
    }
    let started = false;
    try {
      // ai-browser.SERVER.3: a box never gets the Account Pooler's credential.
      // Its browser process holds the goal's model calls, and boxGoals answers
      // them; one from before held calls gets a token for this goal alone.
      const boxGoal: BoxGoal | undefined = selected.kind === "box" && opened.holdsModelCalls ? {
        goalId: `${Date.now()}-${nodeCrypto.randomBytes(6).toString("hex")}`,
        hostId: selected.hostId,
        threadId,
        deadline: Date.now() + ((spec.maxSeconds ?? 270) + 900) * 1000,
      } : undefined;
      const goalToken = selected.kind === "box" && !boxGoal ? nodeCrypto.randomBytes(32).toString("hex") : undefined;
      const subscription = goalToken ? undefined : await claudeSubscription();
      if (boxGoal && !subscription) throw new Error(NO_ACCOUNT);
      const claude = boxGoal ? { hold: true } : goalToken ? { goalToken } : subscription;
      if (boxGoal) await boxGoals.record(boxGoal);
      const launched = await sendToDaemon("/goal", {
        spec: daemonSpec, tabId, threadId, goalId: boxGoal?.goalId, claude, proxy: spec.proxy, __where: where,
      }).finally(() => {
        // Also when the answer was lost: the goal may have started.
        if (boxGoal) boxGoals.serve(boxGoal);
      });
      if (!launched.goalId) throw new Error("AI Browser daemon did not return a goalId");
      started = true;
      if (goalToken && selected.kind === "box") {
        void serveBoxGoal(selected.hostId, goalToken, launched.goalId, threadId, spec.maxSeconds ?? 270)
          .catch((error) => bb.log.warn(`AI Browser: model calls of box goal ${launched.goalId} stopped: ${(error as Error)?.message ?? error}`));
      }
      // ai-browser.GOAL.1/GOAL.2: caller cancellation only ends this wait;
      // the detached daemon goal keeps running and can be fetched by id.
      let transientPollErrors = 0;
      for (;;) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("caller disconnected");
        try {
          const currentResult = await sendToDaemon(`/goalResult?goalId=${encodeURIComponent(launched.goalId)}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ""}${where ? "&where=server" : ""}`);
          transientPollErrors = 0;
          if (currentResult.done) return { ...currentResult, result: currentResult.result, goalId: launched.goalId, tabId: currentResult.tabId || tabId };
        } catch (pollError) {
          if (signal?.aborted || isTerminalGoalResultError(pollError) || ++transientPollErrors > 5) throw pollError;
          bb.log.warn(`AI Browser: transient error polling goal ${launched.goalId} (${transientPollErrors}/5): ${(pollError as Error)?.message ?? pollError}`);
          await sleep(1000);
          continue;
        }
        await sleep(500);
      }
    } catch (error) {
      if (!started && !existing) {
        if (threadId) await closeSideTab(threadId, tabId).catch(() => {});
        else await sendToDaemon("/close", { tabId }).catch(() => {});
      }
      throw error;
    }
  }

  // Ask the active pool for a caller-specific route instead of reading another
  // plugin's private token files. Undefined when the pool has no Claude account;
  // throws while the pool can't be asked.
  async function accountPoolRoute(): Promise<{ baseUrl: string; token: string } | undefined> {
    const plugins = bb.sdk.plugins as typeof bb.sdk.plugins & {
      experimental_discoverRpc(args: { method: string }): Promise<Array<{ pluginId: string }>>;
    };
    const [source] = await plugins.experimental_discoverRpc({ method: ACCOUNT_POOL_ROUTE_METHOD });
    if (!source) throw new Error("bb's Account Pooler is not loaded");
    const request = {
      pluginId: source.pluginId,
      method: ACCOUNT_POOL_ROUTE_METHOD,
      input: { api: "anthropic-messages" },
      outputSchema: accountPoolRouteSchema,
      signal: AbortSignal.timeout(10_000),
    };
    const route: AccountPoolRoute = await plugins.callRpc(request);
    if (route.kind === "unavailable") return undefined;
    return {
      baseUrl: route.baseUrl.replace(/\/+$/u, ""),
      token: route.token,
    };
  }

  // The daemon reports a missing subscription.
  async function claudeSubscription(): Promise<{ baseUrl: string; token: string } | undefined> {
    return accountPoolRoute().catch(() => undefined);
  }

  // 1. Streaming HTTP Route
  bb.http.route("GET", "/stream", async (c) => {
    try {
      let tabId = "";
      let threadId = "";
      let width = "";
      let height = "";
      let dpr = "";
      let targetUrl = "";

      if (c && typeof c === "object" && "req" in c && c.req && typeof c.req === "object" && "url" in c.req && typeof c.req.url === "string") {
        const urlObj = new URL(c.req.url);
        tabId = urlObj.searchParams.get("tabId") || "";
        threadId = urlObj.searchParams.get("threadId") || "";
        width = urlObj.searchParams.get("width") || "";
        height = urlObj.searchParams.get("height") || "";
        dpr = urlObj.searchParams.get("dpr") || "";
        targetUrl = urlObj.searchParams.get("url") || "";
      }
      const qs = new URLSearchParams();
      if (tabId) qs.set("tabId", tabId);
      if (threadId) qs.set("threadId", threadId);
      if (width) qs.set("width", width);
      if (height) qs.set("height", height);
      if (dpr) qs.set("dpr", dpr);
      if (targetUrl) qs.set("url", targetUrl);
      const queryStr = qs.toString() ? `?${qs.toString()}` : "";

      const target = await route(threadId, tabId);
      if (typeof target !== "string") {
        return new Response("Box screencast uses frame pull", { status: 501 });
      }
      const upstream = await fetch(`${target}/screencast${queryStr}`, {
        headers: { Accept: "text/event-stream", ...daemonHeaders() },
      });

      if (!upstream.ok || !upstream.body) {
        return new Response("Failed to connect to browser daemon", { status: 502 });
      }

      return new Response(upstream.body, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(message, { status: 500 });
    }
  });

  // 2. RPC Handlers
  bb.rpc.register(rpcContract, {
    async getStreamUrl(input) {
      const tabId = input?.tabId;
      const threadId = input?.threadId;
      const target = await routeTarget(threadId, tabId);
      if (target.kind === "box") {
        // ai-browser.BOX.4: a box tab's frames come through host RPC (getFrame).
        return { streamUrl: "", daemonUrl: "box", tabId, framePull: true };
      }
      const qs = new URLSearchParams();
      if (tabId) qs.set("tabId", tabId);
      if (threadId) qs.set("threadId", threadId);
      if (input?.width) qs.set("width", String(input.width));
      if (input?.height) qs.set("height", String(input.height));
      if (input?.deviceScaleFactor) qs.set("dpr", String(input.deviceScaleFactor));
      if (input?.url) qs.set("url", input.url);
      const q = qs.toString() ? `?${qs.toString()}` : "";
      return {
        streamUrl: `/api/v1/plugins/${bb.pluginId}/http/stream${q}`,
        daemonUrl: threadId && draining.has(threadId) ? primaryUrl : baseUrl,
        tabId,
      };
    },
    async getFrame(input) {
      // ai-browser.BOX.4: the side panel's view of a box tab, one frame per call.
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries({ tabId: input?.tabId, threadId: input?.threadId, url: input?.url, width: input?.width, height: input?.height, dpr: input?.deviceScaleFactor })) {
        if (value !== undefined && value !== null && value !== "") qs.set(key, String(value));
      }
      const res = await sendToDaemon(`/frame?${qs}`);
      return {
        data: typeof res.data === "string" ? res.data : null,
        tabId: typeof res.tabId === "string" ? res.tabId : input?.tabId,
        threadId: typeof res.threadId === "string" ? res.threadId : input?.threadId,
        url: typeof res.url === "string" ? res.url : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
      };
    },
    async navigate(input) {
      try {
        await sendToDaemon("/goto", {
          url: input.url,
          tabId: input?.tabId,
          threadId: input?.threadId,
          width: input?.width,
          height: input?.height,
          deviceScaleFactor: input?.deviceScaleFactor,
        });
        return { ok: true, url: input.url, tabId: input?.tabId };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message, tabId: input?.tabId };
      }
    },
    async mouse(input) {
      await sendToDaemon("/mouse", input);
      return { ok: true };
    },
    async keyboard(input) {
      await sendToDaemon("/keyboard", input);
      return { ok: true };
    },
    async insertText(input) {
      await sendToDaemon("/insertText", input);
      return { ok: true };
    },
    async history(input) {
      const res = await sendToDaemon("/history", input);
      return { ok: true, url: res.url };
    },
    async status(input) {
      const qs = new URLSearchParams();
      if (input?.tabId) qs.set("tabId", input.tabId);
      if (input?.threadId) qs.set("threadId", input.threadId);
      const q = qs.toString() ? `?${qs.toString()}` : "";
      const res = await sendToDaemon(`/status${q}`);
      return {
        active: Boolean(res.active),
        url: res.url,
        title: res.title,
        tabId: res.tabId,
        threadId: res.threadId,
        sessionCount: res.sessionCount,
        totp: res.totp,
        secrets: res.secrets,
      };
    },
    async setViewport(input) {
      const res = await sendToDaemon("/setViewport", input);
      return {
        ok: true,
        isMobile: Boolean(res.isMobile),
        width: typeof res.width === "number" ? res.width : undefined,
        height: typeof res.height === "number" ? res.height : undefined,
        deviceScaleFactor: typeof res.deviceScaleFactor === "number" ? res.deviceScaleFactor : undefined,
      };
    },
    async closeTab(input) {
      await sendToDaemon("/close", { tabId: input.tabId, threadId: input.threadId });
      return { ok: true };
    },
    async listTabs(input) {
      const qs = input?.threadId ? `?threadId=${encodeURIComponent(input.threadId)}` : "";
      const res = await sendToDaemon(`/tabs${qs}`);
      const tabs = (res.tabs || []).map((t) => ({
        tabId: t.tabId,
        threadId: t.threadId ?? null,
        url: t.url,
        title: t.title,
        isMobile: t.isMobile,
      }));
      return { ok: true, tabs };
    },
    async armPasskey(input) {
      const tabId = await serverTabToArm("passkey", input.threadId, input.tabId);
      const res = await sendToDaemon("/passkey", { tabId, threadId: input.threadId, credential: input.credential, ttlSeconds: input.ttlSeconds });
      const { passkey } = res;
      if (!res.tabId || passkey?.state !== "armed" || !passkey.expiresAt) throw new Error("The AI Browser did not arm the passkey");
      return { tabId: res.tabId, passkey: { rpId: passkey.rpId, userName: passkey.userName, expiresAt: passkey.expiresAt } };
    },
    async armTotp(input) {
      const tabId = await serverTabToArm("totp", input.threadId, input.tabId);
      const res = await sendToDaemon("/totp", { tabId, threadId: input.threadId, seed: input.seed, ttlSeconds: input.ttlSeconds });
      const { totp } = res;
      if (!res.tabId || totp?.state !== "armed" || !totp.expiresAt) throw new Error("The AI Browser did not arm TOTP");
      return { tabId: res.tabId, totp: { state: "armed" as const, expiresAt: totp.expiresAt, period: Number(totp.period), digits: Number(totp.digits) } };
    },
    async armSecrets(input) {
      const tabId = await serverTabToArm("secrets", input.threadId, input.tabId);
      const res = await sendToDaemon("/secrets", { tabId, threadId: input.threadId, secrets: input.secrets, ttlSeconds: input.ttlSeconds });
      const { secrets } = res;
      if (!res.tabId || secrets?.state !== "armed" || !secrets.expiresAt || !Array.isArray(secrets.names)) throw new Error("The AI Browser did not arm the secrets");
      return { tabId: res.tabId, secrets: { state: "armed" as const, names: secrets.names, expiresAt: secrets.expiresAt } };
    },
    async fillOneTimeCode(input) {
      const res = await sendToDaemon("/otp-fill", { tabId: input.tabId, threadId: input.threadId, code: input.code });
      return { tabId: res.tabId || input.tabId, filled: Boolean(res.filled), fields: Number(res.fields) || 0, ...(res.reason ? { reason: res.reason } : {}) };
    },
  });

  async function openSideTab(
    threadId: string,
    options?: { tabId?: string; url?: string; proxy?: string }
  ): Promise<string> {
    const tabId =
      options?.tabId ||
      `${threadId}:tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const current = await bb.sdk.threads.tabs.get({ threadId });
        const tabs = [...current.tabs];

        const existingIdx = tabs.findIndex(
          (t) =>
            t.kind === "plugin-panel" &&
            "pluginId" in t &&
            t.pluginId === bb.pluginId &&
            t.paramsJson &&
            (() => {
              try {
                return JSON.parse(t.paramsJson).tabId === tabId;
              } catch {
                return false;
              }
            })()
        );

        const paramsJson = JSON.stringify({ tabId, threadId, initialUrl: options?.url || "https://www.google.com", proxy: options?.proxy });
        if (existingIdx !== -1) return tabId;

        const newPanelTab = {
          id: `plugin-panel:${bb.pluginId}:ai-browser:${tabId}`,
          kind: "plugin-panel" as const,
          actionId: "ai-browser",
          pluginId: bb.pluginId,
          title: "AI Browser",
          paramsJson,
        };

        const newTabIdx = tabs.findIndex((t) => t.kind === "new-tab");
        if (newTabIdx !== -1) {
          tabs.splice(newTabIdx, 0, newPanelTab);
        } else {
          tabs.push(newPanelTab);
        }

        await bb.sdk.threads.tabs.update({
          threadId,
          expectedRevision: current.revision,
          tabs,
        });
        return tabId;
      } catch (err) {
        if (attempt === 2) throw err;
        await sleep(100);
      }
    }
    return tabId;
  }

  async function closeSideTab(threadId: string, tabId: string): Promise<void> {
    await sendToDaemon("/close", { tabId, threadId });
    try {
      const current = await bb.sdk.threads.tabs.get({ threadId });
      const tabs = current.tabs.filter((t) => {
        if (t.kind !== "plugin-panel" || !("pluginId" in t) || t.pluginId !== bb.pluginId) {
          return true;
        }
        try {
          return JSON.parse(t.paramsJson || "{}").tabId !== tabId;
        } catch {
          return true;
        }
      });
      await bb.sdk.threads.tabs.update({
        threadId,
        expectedRevision: current.revision,
        tabs,
      });
    } catch {}
  }

  // 3. Agent Tools. A browser-use agent is the browser's only operator: agents
  // hand it a structured goal spec and manage tabs, but never click, type, or read pages.
  bb.agents.registerTool({
    name: "ai_browser_goal",
    description: "Give the browser-use agent a structured goal. It stops before irreversible actions unless authorized. Call ai_browser_close when done. Tabs expire after 10 idle minutes by default.",
    instructions: "Call `ai_browser_close` for each tab when done. Goals, reads and human input reset the 10-minute idle timer. The AI Browser's browser-use agent is its only operator: describe website work as an `ai_browser_goal` spec, never as clicks. One goal per call with a clear stopping point, chained across calls; omit `startUrl` to continue on the current page. Put field values in `inputs` and anything for password, card, CVV, or one-time-code fields in `secrets` (the models see only their names; never put secret values in `goal`). For a passkey sign-in, first run `bb bitwarden request-passkey <https-origin> \"<purpose>\"` (owner approves the item; the key goes to the tab, never to you), then the sign-in goal. For a card (or a password you should not see), run `bb bitwarden request \"<item>\" \"<purpose>\" --type card` with the tab open: the number and code go to the tab, never to you, and a goal there types them by name (`secrets: {\"card_number\": \"@vault\", ...}`). Use `successCriteria` for what the finished page shows, `failureCriteria` for dead ends, `constraints` for rules, `allowedDomains` to fence navigation, and `extract` (+ JSON Schema) to get data back; `report` holds the agent's own final answer. Check `status`: done = finished; failed = failure criteria met or the agent could not finish (`error`); needs_confirmation = stopped before an irreversible action (`pending_action`) or the page asked for confirmation: rerun with allowIrreversible=true only when the user approved that action; stuck/max_steps/timeout = rerun with a narrower goal or more inputs; blocked = a captcha could not be solved (see `error`); sensitive_fields_unfilled = rerun with `secrets`. aborted/error = the AI Browser stopped the goal itself (`error` names the cause); every result has a `goalId`, a goal outlives a dropped call (`bb ai-browser result --wait` gives your latest goal), and only `bb ai-browser cancel <goalId>` stops it. A goal that ends aborted or error without your cancel (above all with no steps), loses its tab, can't navigate, can't see or fill a field, loops on the wrong control, or hits a misbehaving CLI/spec option is a plugin bug, and fixing it is your job, at once and without asking anyone: never work around it or hand the task to the user. Spawn a subagent with the spec (secret values removed), the result and `bb ai-browser logs --goal=<goalId>`; it reproduces the failure, fixes it in https://github.com/bottlebrushes/bb-plugin-ai-browser with a test that fails before the fix, merges the pull request to main (from a box use `gh api -X PUT repos/bottlebrushes/bb-plugin-ai-browser/pulls/<n>/merge -f merge_method=merge`; only a merged fix counts; a merge reaches every machine) and reports the merge; then retry the goal. Boat boxes use their own Chrome when `boxBrowser` is `on`, or when `boxBrowser` is `threads` and the thread is listed in `boxBrowserThreads`. Use `where: \"server\"` or `--where=server` for the bb server browser. Passkeys and live TOTP are server-only and box-tab requests name `--where=server`.",
    parameters: z.object({
      ...goalSpecShape,
      tabId: z.string().optional().describe("Optional tabId. Omit to use the thread's active instance or create one"),
      newTab: z.boolean().optional().describe("If true, run the goal in a brand new side-panel browser instance"),
    }),
    presentation: { label: { pending: "The agent is driving the AI Browser", completed: "The agent ran an AI Browser goal" } },
    async execute(args, ctx) {
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;
      const { tabId, newTab, ...spec } = args;
      const res = await runGoal(threadId, spec, { tabId, newTab }, ctx.signal);
      return JSON.stringify({ goalId: res.goalId, tabId: res.tabId, ...(res.result as Record<string, unknown>) });
    },
  });

  // ai-browser.GOAL.2: fetch a detached goal by id without rerunning it.
  bb.agents.registerTool({
    name: "ai_browser_result",
    description: "Fetch a retained AI Browser goal result from this thread",
    parameters: z.object({
      goalId: z.string().optional().describe("Goal id from a goal's result; omit for this thread's latest goal"),
      wait: z.boolean().optional().describe("Wait until the goal ends"),
    }),
    async execute(args, ctx) {
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;
      let goalId = args.goalId || "";
      for (;;) {
        const res = await sendToDaemon(`/goalResult?goalId=${encodeURIComponent(goalId)}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ""}`);
        goalId = res.goalId || goalId;
        if (res.done || !args.wait) return JSON.stringify({ goalId, tabId: res.tabId, ...(res.result as Record<string, unknown> || {}) });
        await sleep(500);
      }
    },
  });

  // ai-browser.GOAL.1: only explicit cancellation stops a detached goal.
  bb.agents.registerTool({
    name: "ai_browser_cancel",
    description: "Cancel a running AI Browser goal",
    parameters: z.object({ goalId: z.string() }),
    async execute(args, ctx) {
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;
      await sendToDaemon("/cancelGoal", { goalId: args.goalId, threadId });
      return `Cancelled AI Browser goal ${args.goalId}.`;
    },
  });

  // ai-browser.FIX.1: print daemon and per-goal redacted runner logs.
  bb.agents.registerTool({
    name: "ai_browser_logs",
    description: "Read AI Browser daemon logs and a goal runner log",
    parameters: z.object({ goalId: z.string().optional(), tail: z.number().int().min(1).max(1000).optional() }),
    async execute(args, ctx) {
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;
      const res = await sendToDaemon("/logs", { goalId: args.goalId, threadId, tail: args.tail });
      return JSON.stringify({ daemon: res.daemon, ...(args.goalId ? { goal: res.goal } : {}) });
    },
  });

  bb.agents.registerTool({
    name: "ai_browser_read",
    description: "Read page and frame text without changing the page, even during a goal. Reading resets the 10-minute idle timer. Call ai_browser_close when done.",
    parameters: z.object({
      tabId: z.string().optional().describe("Optional tabId. Omit to read the thread's active instance"),
      maxChars: z.number().int().min(100).max(200000).optional().describe("Cap on the page text (default 20000)"),
    }),
    presentation: { label: { pending: "Reading AI Browser page", completed: "Read AI Browser page" } },
    async execute(args, ctx) {
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;
      const res = await sendToDaemon("/read", { tabId: args.tabId, threadId, maxChars: args.maxChars });
      return JSON.stringify({ tabId: res.tabId, ...(res.result as Record<string, unknown>) });
    },
  });

  bb.agents.registerTool({
    name: "ai_browser_tabs",
    description: "List this thread's active tabs. Call ai_browser_close for each tab when done. Listing does not reset the 10-minute idle timer.",
    parameters: z.object({}),
    async execute(_args, ctx) {
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;
      const qs = threadId ? `?threadId=${encodeURIComponent(threadId)}` : "";
      const res = await sendToDaemon(`/tabs${qs}`);
      return JSON.stringify(res.tabs || []);
    },
  });

  bb.agents.registerTool({
    name: "ai_browser_close",
    description: "Call ai_browser_close when browser work is done. Closes the page and removes its panel now instead of waiting for idle expiry (10 minutes by default).",
    parameters: z.object({
      tabId: z.string().describe("The tabId of the AI Browser instance to close"),
    }),
    async execute(args, ctx) {
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;
      if (threadId) {
        await closeSideTab(threadId, args.tabId);
      } else {
        await sendToDaemon("/close", { tabId: args.tabId });
      }
      return `Closed AI Browser instance ${args.tabId}.`;
    },
  });

  // 4. CLI Commands
  bb.cli.register({
    name: "ai-browser",
    summary: "Hand website tasks to the browser-use agent in the AI Browser side tab (multi-instance)",
    commands: [
      {
        name: "goal",
        summary: "Let the browser-use agent drive the browser through a structured goal spec",
        usage: "bb ai-browser goal [\"<goal>\"] [startUrl] [--spec=<json> | --spec-file=<path>] [--tab-id=<id>] [--new] [--where=server] [--max-steps=<n>] [--max-submits=<n>] [--max-seconds=<n>] [--max-chars=<n>] [--allow-irreversible] [--captcha=auto|off]",
      },
      {
        name: "read",
        summary: "Print the current page's URL, title, and text (read-only)",
        usage: "bb ai-browser read [--tab-id=<id>] [--max-chars=<n>]",
      },
      {
        name: "events",
        summary: "Print captured console, exception, network, and toast events",
        usage: "bb ai-browser events [--tab-id=<id>] [--since=<ms>]",
      },
      {
        name: "tabs",
        summary: "List active browser instances for the current thread",
        usage: "bb ai-browser tabs",
      },
      {
        name: "status",
        summary: "Check browser status and active instances",
        usage: "bb ai-browser status [--tab-id=<id>]",
      },
      {
        name: "where",
        summary: "Show whether this thread's browser uses the bb server or its Boat box",
        usage: "bb ai-browser where",
      },
      {
        name: "close",
        summary: "Close a browser instance",
        usage: "bb ai-browser close <tab-id>",
      },
      {
        name: "result",
        summary: "Fetch a goal's result (kept 30 minutes); without an id, this thread's latest goal",
        usage: "bb ai-browser result [<goal-id>] [--wait]",
      },
      {
        name: "cancel",
        summary: "Cancel a running goal",
        usage: "bb ai-browser cancel <goal-id>",
      },
      {
        name: "logs",
        summary: "Print the daemon log and a goal's runner log",
        usage: "bb ai-browser logs [--goal=<goal-id>] [--tail=<n>]",
      },
      {
        name: "sync",
        summary: "Synchronize all active browser tabs with BB thread tabs",
        usage: "bb ai-browser sync",
      },
      {
        name: "egress",
        summary: "Optional egress through a Tailscale exit node (tabs opt in with proxy \"egress\")",
        usage: "bb ai-browser egress [status | enable [<exit-node>] [--default | --no-default] | disable]",
      },
    ],
    async run(argv, ctx) {
      const [cmd, ...rawArgs] = argv;
      const threadId = ctx.threadId || process.env.BB_THREAD_ID;

      if (cmd === "egress") {
        const [action = "status", ...rest] = rawArgs;
        if (!["status", "enable", "disable"].includes(action)) return { exitCode: 1, stderr: `Unknown egress action ${action}` };
        const exitNode = rest.find((a) => !a.startsWith("--"));
        const makeDefault = rest.includes("--default") ? true : rest.includes("--no-default") ? false : undefined;
        const res = await sendToDaemon("/egress", { action, exitNode, default: makeDefault });
        return { exitCode: 0, stdout: JSON.stringify(res.egress, null, 2) };
      }

      if (cmd === "where") {
        // ai-browser.BOX.1-2: where this thread's browser runs, and why; `ifOn`
        // is the same answer with boxBrowser on, to check routing before a rollout.
        const current = await settings.get();
        const target = await routeTarget(threadId);
        const ifOn = await resolveTarget(routingSdk, { boxBrowser: "on", boxBrowserThreads: "" }, threadId);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ threadId: threadId || null, boxBrowser: current.boxBrowser, boxBrowserThreads: current.boxBrowserThreads, ...target, ifOn }, null, 2),
        };
      }

      if (cmd === "sync") {
        if (!threadId) return { exitCode: 1, stderr: "Error: No threadId found" };
        const res = await sendToDaemon(`/tabs?threadId=${encodeURIComponent(threadId)}`);
        const daemonTabs = res.tabs || [];
        const current = await bb.sdk.threads.tabs.get({ threadId });
        const existingNonPlugin = current.tabs.filter(t => t.kind !== "plugin-panel" || !("pluginId" in t) || t.pluginId !== bb.pluginId);
        const newPluginTabs = daemonTabs.map(dt => ({
          id: `plugin-panel:${bb.pluginId}:ai-browser:${dt.tabId}`,
          kind: "plugin-panel" as const,
          actionId: "ai-browser",
          pluginId: bb.pluginId,
          title: dt.title || "AI Browser",
          paramsJson: JSON.stringify({
            tabId: dt.tabId,
            threadId,
            initialUrl: dt.url
          })
        }));
        await bb.sdk.threads.tabs.update({
          threadId,
          expectedRevision: current.revision,
          tabs: [...existingNonPlugin, ...newPluginTabs]
        });
        return { exitCode: 0, stdout: `Synced ${newPluginTabs.length} tabs to BB UI.` };
      }

      // Extract flags
      let tabIdArg: string | undefined;
      let goalIdArg: string | undefined;
      let tailLines: number | undefined;
      let waitResult = false;
      let sinceMs: number | undefined;
      let newTabFlag = false;
      let specJson: string | undefined;
      let specFile: string | undefined;
      const overrides: Partial<GoalSpec> = {};
      const args: string[] = [];
      // Flags that take a value accept `--flag=value` and `--flag value`: a
      // `--tab-id <id>` used to leave the id as a stray argument, so `read`
      // looked for the thread's tab on the wrong machine and said none was open.
      const VALUE_FLAGS: Record<string, true> = {
        "--tab-id": true, "--goal": true, "--tail": true, "--since": true, "--spec": true, "--spec-file": true,
        "--max-steps": true, "--max-submits": true, "--max-seconds": true, "--max-chars": true, "--captcha": true, "--where": true,
      };
      for (let i = 0; i < rawArgs.length; i++) {
        const arg = rawArgs[i];
        const eq = arg.indexOf("=");
        const flag = eq === -1 ? arg : arg.slice(0, eq);
        const spaced = eq === -1 && VALUE_FLAGS[flag] === true && i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("--");
        const value = eq !== -1 ? arg.slice(eq + 1) : spaced ? rawArgs[++i] : "";
        if (flag === "--tab-id") {
          tabIdArg = value;
        } else if (flag === "--goal") {
          goalIdArg = value;
        } else if (flag === "--tail") {
          tailLines = Number(value);
        } else if (flag === "--wait") {
          waitResult = true;
        } else if (flag === "--since") {
          sinceMs = Number(value);
        } else if (flag === "--new") {
          newTabFlag = true;
        } else if (flag === "--spec") {
          specJson = value;
        } else if (flag === "--spec-file") {
          specFile = value;
        } else if (flag === "--max-steps") {
          overrides.maxSteps = Number(value);
        } else if (flag === "--max-submits") {
          overrides.maxSubmits = Number(value);
        } else if (flag === "--max-seconds") {
          overrides.maxSeconds = Number(value);
        } else if (flag === "--max-chars") {
          overrides.maxChars = Number(value);
        } else if (flag === "--allow-irreversible") {
          overrides.allowIrreversible = true;
        } else if (flag === "--captcha") {
          overrides.captcha = value as GoalSpec["captcha"];
        } else if (flag === "--where") {
          if (value !== "server" && value !== "box") return { exitCode: 1, stderr: `Invalid --where=${value}; use server or box` };
          overrides.where = value;
        } else if (arg.startsWith("--")) {
          return { exitCode: 1, stderr: `Unknown option ${arg}` };
        } else {
          args.push(arg);
        }
      }

      if (!cmd || cmd === "help" || cmd === "--help") {
        return {
          exitCode: 0,
          stdout: `Commands:
  goal ["<goal>"] [startUrl]  Let the agent drive the tab; --spec=<json> or --spec-file=<path> for the full spec
  tabs                        List active browser instances
  read                        Print the current page's URL, title, and text (read-only)
  events                      Print captured browser events; --since is milliseconds ago
  status                      Check browser status
  where                      Show this thread's browser location
  close <tab-id>              Close a browser instance
  result [<goal-id>] [--wait] Fetch a goal's result; without an id, this thread's latest goal
  cancel <goal-id>            Cancel a running goal
  logs [--goal=<id>] [--tail=<n>]
                              Print the daemon log and a goal's runner log
  sync                        Re-attach browser tabs to this thread's side panel
  egress [status|enable [<exit-node>] [--default]|disable]
                              Optional Tailscale exit-node egress; tabs use it with "proxy": "egress"

Spec fields: goal, startUrl, files[] (absolute local paths, up to 10 files of 25 MB each), successCriteria, failureCriteria, constraints[], inputs{}, secrets{},
allowedDomains[], extract{instruction, schema}, allowIrreversible, promptAnswers[{match, value|secret}], captcha, maxSteps,
maxSubmits, maxSeconds (10-270), maxChars
  Target options: newTab (also accepted in --spec/--spec-file JSON); --new forces a fresh tab. where: "server" or --where=server forces the bb server browser. Positional arguments and flags override the spec.`,
        };
      }

      if (cmd === "result") {
        let id = goalIdArg || args[0] || "";
        const wait = waitResult;
        for (;;) {
          const res = await sendToDaemon(`/goalResult?goalId=${encodeURIComponent(id)}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ""}`);
          id = res.goalId || id;
          if (res.done || !wait) {
            const result = res.result && typeof res.result === "object" ? res.result : {};
            const status = typeof result === "object" && result && "status" in result ? result.status : undefined;
            return { exitCode: res.done && status !== "done" ? 2 : 0, stdout: JSON.stringify({ goalId: id, tabId: res.tabId, ...result }, null, 2) };
          }
          await sleep(500);
        }
      }
      if (cmd === "cancel") {
        const id = goalIdArg || args[0];
        if (!id) return { exitCode: 1, stderr: "goalId required" };
        await sendToDaemon("/cancelGoal", { goalId: id, threadId });
        return { exitCode: 0, stdout: `Cancelled goal ${id}.\n` };
      }
      if (cmd === "logs") {
        const res = await sendToDaemon("/logs", { goalId: goalIdArg, threadId, tail: tailLines });
        return { exitCode: 0, stdout: `${res.logs?.daemon || res.daemon || ""}\n${res.logs?.goal || res.goal || ""}` };
      }
      // ai-browser.SERVER.4: `--where=server` reaches the thread's bb server
      // tabs from a box thread for read, events, status and tabs, as for goal.
      const whereQuery = overrides.where ? `&where=${overrides.where}` : "";
      if (cmd === "read") {
        const res = await sendToDaemon("/read", { tabId: tabIdArg, threadId, maxChars: overrides.maxChars, __where: overrides.where });
        return { exitCode: 0, stdout: JSON.stringify({ tabId: res.tabId, ...(res.result as Record<string, unknown>) }, null, 2) };
      }
      if (cmd === "events") {
        const qs = new URLSearchParams();
        if (tabIdArg) qs.set("tabId", tabIdArg);
        if (threadId) qs.set("threadId", threadId);
        if (sinceMs != null && Number.isFinite(sinceMs)) qs.set("since", String(Math.max(0, sinceMs)));
        if (overrides.where) qs.set("where", overrides.where);
        const query = qs.toString() ? `?${qs.toString()}` : "";
        const res = await sendToDaemon(`/events${query}`);
        return { exitCode: 0, stdout: JSON.stringify({ tabId: res.tabId, events: res.events || [] }, null, 2) };
      }


      if (cmd === "tabs") {
        const qs = threadId ? `?threadId=${encodeURIComponent(threadId)}${whereQuery}` : whereQuery.replace("&", "?");
        const res = await sendToDaemon(`/tabs${qs}`);
        return { exitCode: 0, stdout: JSON.stringify(res.tabs || [], null, 2) };
      }

      if (cmd === "goal") {
        let base: unknown = {};
        try {
          if (specFile) base = JSON.parse(await readSpecFile(specFileSdk, specFile, { threadId, cwd: ctx.cwd }));
          else if (specJson) base = JSON.parse(specJson);
        } catch (err) {
          return { exitCode: 1, stderr: `Invalid spec: ${err instanceof Error ? err.message : String(err)}` };
        }
        const specBase = base && typeof base === "object" && !Array.isArray(base)
          ? { ...(base as Record<string, unknown>) }
          : {};
        // `newTab` selects the CLI target rather than being part of the daemon
        // goal spec. Accept it in JSON specs as the tool schema does.
        const specNewTab = specBase.newTab === true;
        delete specBase.newTab;
        const parsed = goalSpecSchema.safeParse({
          ...specBase,
          ...(args[0] ? { goal: args[0] } : {}),
          ...(args[1] ? { startUrl: args[1] } : {}),
          ...overrides,
        });
        if (!parsed.success) {
          return { exitCode: 1, stderr: `Invalid spec: ${z.prettifyError(parsed.error)}\nExample: bb ai-browser goal "Find the pricing page" https://example.com` };
        }
        // ai-browser.GOAL.1: a dropped CLI connection ends only this wait; the
        // goal stays findable with `bb ai-browser result` (GOAL.2).
        const res = await runGoal(threadId, parsed.data, { tabId: tabIdArg, newTab: newTabFlag || specNewTab }, ctx.signal);
        const result = res.result as { status?: string } | undefined;
        const finished = result?.status === "done";
        return { exitCode: finished ? 0 : 2, stdout: JSON.stringify({ goalId: res.goalId, tabId: res.tabId, ...result }, null, 2) };
      }

      if (cmd === "status") {
        const qs = new URLSearchParams();
        if (tabIdArg) qs.set("tabId", tabIdArg);
        if (threadId) qs.set("threadId", threadId);
        if (overrides.where) qs.set("where", overrides.where);
        const q = qs.toString() ? `?${qs.toString()}` : "";
        const res = await sendToDaemon(`/status${q}`);
        return { exitCode: 0, stdout: JSON.stringify(res, null, 2) };
      }

      if (cmd === "close") {
        const targetTabId = tabIdArg || args[0];
        if (!targetTabId) return { exitCode: 1, stderr: "tabId required to close" };
        if (threadId) {
          await closeSideTab(threadId, targetTabId);
        } else {
          await sendToDaemon("/close", { tabId: targetTabId });
        }
        return { exitCode: 0, stdout: `Closed browser instance ${targetTabId}.` };
      }

      return { exitCode: 1, stderr: `Unknown command: ${cmd}` };
    },
  });
}
