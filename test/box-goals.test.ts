// A box goal and the bb server that answers its model calls, each with the real code of its side: the plugin's
// server entry on bb's fake plugin host, its host entry, and the browser process that entry installs and starts,
// with real Chrome. Only Claude Code and the browser-use runner are stand-ins (test/fixtures).
// Run: node --experimental-strip-types --test test/*.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost, type FakePluginHost } from "@get-bb/plugin-sdk/testing";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "test", "fixtures");
const CHROME = ["/opt/google/chrome/chrome", "/usr/bin/google-chrome"].some((file) => fs.existsSync(file));
// The last version whose box goals went through a token and a proxy in the host worker. A browser process of it
// stays on a box while a tab is open, and a rollback runs its server against a newer browser process.
const BEFORE_HELD_CALLS = "4b94c94";
const AWAY_MS = 40_000;

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-box-goals-"));
const versions = { new: ROOT, old: path.join(temp, "old") };
type Version = keyof typeof versions;
const saved = { ...process.env };

before(() => {
  fs.mkdirSync(versions.old);
  execFileSync("tar", ["-x", "-C", versions.old], { input: execFileSync("git", ["archive", BEFORE_HELD_CALLS], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }) });
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(versions.old, "node_modules"));
  fs.symlinkSync(path.join(ROOT, "daemon", "node_modules"), path.join(versions.old, "daemon", "node_modules"));
  const host = path.join(versions.old, "host.ts");
  fs.writeFileSync(host, fs.readFileSync(host, "utf8").replace("const PORT = 39482;", "const PORT = Number(process.env.PATCHRIGHT_PORT);"));
});
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until<T>(what: string, check: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (const started = Date.now(); Date.now() - started < 30_000; await sleep(50)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`timed out waiting until ${what}`);
}

let generation = 0;
type HostHandlers = Record<string, (input: unknown, context: unknown) => Promise<unknown>>;

/** A box and the bb server, whose plugin can go away and come back, also as another version. */
class World {
  readonly home = fs.mkdtempSync(path.join(temp, "home-"));
  readonly bin = path.join(this.home, "bin");
  readonly boxDir = path.join(this.home, ".patchright-browser");
  /** False while bb has yet to load its Account Pooler. */
  pooler = true;
  private readonly listeners = new Set<{ event: string; callback(event: { changes: string[] }): void }>();
  private worker: { handlers: HostHandlers; dispose?(): Promise<void> } | null = null;
  private workerStopped = new AbortController();
  private fake!: FakePluginHost;
  private port = 0;

  async open(version: Version) {
    fs.mkdirSync(this.bin);
    fs.mkdirSync(path.join(this.boxDir, "agent-venv", "bin"), { recursive: true });
    for (const [file, fixture] of [[path.join(this.bin, "claude"), "claude.mjs"], [path.join(this.boxDir, "agent-venv", "bin", "python"), "runner.mjs"]]) {
      // Node runs these without an extension as modules through this one-line loader.
      fs.writeFileSync(file, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(path.join(FIXTURES, fixture)).href)});\n`, { mode: 0o755 });
    }
    fs.copyFileSync(path.join(ROOT, "daemon", "agent-requirements.txt"), path.join(this.boxDir, "agent-venv", ".requirements"));
    this.port = await freePort();
    Object.assign(process.env, {
      HOME: this.home, PATH: `${this.bin}:${saved.PATH}`, AI_BROWSER_TZ: "UTC",
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(FIXTURES, "daemon-clock.mjs")).href}`, CLOCK_JUMP_MS: String(AWAY_MS),
    });
    assert.equal(os.homedir(), this.home, "the box's files go to its own home");
    this.fake = createFakePluginHost({
      pluginId: "ai-browser",
      settings: { boxBrowser: "on" },
      experimental_callHostRpc: ({ method, input, signal }) => {
        if (!this.worker) throw new Error("host is not connected");
        const stopped = this.workerStopped.signal;
        return this.worker.handlers[method](input, {
          signal: signal ? AbortSignal.any([signal, stopped]) : stopped,
          experimental_retainWorker: () => ({ async dispose() {} }),
        });
      },
      sdk: {
        subscribe: (listener) => {
          this.listeners.add(listener as never);
          return () => this.listeners.delete(listener as never);
        },
        threads: {
          get: async () => ({ environmentId: "env" }),
          tabs: { get: async () => ({ revision: 1, tabs: [] }), update: async () => ({}) },
        },
        environments: { get: async () => ({ hostId: "box" }) },
        hosts: { get: async () => ({ machineProviderId: "boat" }) },
        plugins: {
          experimental_discoverRpc: async () => this.pooler ? [{ pluginId: "account-pool" }] : [],
          callRpc: async () => ({ kind: "routed", baseUrl: "http://127.0.0.1:9", token: "pool-credential" }),
        },
      } as never,
    });
    await this.start(version);
  }

  /** bb starts with this version of the plugin; the box connects once it is up. */
  async start(version: Version) {
    const dir = versions[version];
    (globalThis as { __dirname?: string }).__dirname = dir;
    const load = async (file: string, port: number) => {
      process.env.PATCHRIGHT_PORT = String(port);
      return (await import(`${pathToFileURL(path.join(dir, file)).href}?generation=${++generation}`)).default;
    };
    // Port 1: nothing runs in the bb server's own browser.
    const plugin = await load("server.ts", 1) as (bb: BbPluginApi) => Promise<void>;
    // As on the wire to a real host: JSON has no undefined, which the fake refuses.
    this.fake = await this.fake.harness.lifecycle.reload((bb) => plugin(Object.create(bb, {
      hosts: {
        value: {
          experimental_client: (args: never) => {
            const client = bb.hosts.experimental_client(args) as { call(method: string, input: unknown, options: unknown): Promise<unknown> };
            return { call: (method: string, input: unknown, options: unknown) => client.call(method, JSON.parse(JSON.stringify(input)), options) };
          },
        },
      },
    })));
    for (const { name } of this.fake.harness.inspection.registrations.services) this.fake.harness.behavior.runService(name);
    this.workerStopped = new AbortController();
    this.worker = await load("host.ts", this.port);
    process.env.PATCHRIGHT_PORT = String(this.port);
    this.announce("host:changed", "host-connected");
  }

  announce(event: string, change: string) {
    for (const listener of [...this.listeners]) if (listener.event === event) listener.callback({ changes: [change] });
  }

  /** bb stops: the box's host worker and the plugin's server side are gone, the browser process stays. */
  async stop() {
    const worker = this.worker;
    this.worker = null;
    this.workerStopped.abort(new Error("the worker stopped"));
    this.fake = await this.fake.harness.lifecycle.reload(async () => {});
    await worker?.dispose?.();
  }

  async cli(...argv: string[]): Promise<{ exitCode: number; result: Record<string, string> }> {
    const { exitCode, stdout, stderr } = await this.fake.harness.behavior.runCli(argv, { threadId: "thread" });
    assert.ok(stdout, stderr);
    return { exitCode, result: JSON.parse(stdout) };
  }

  goal(text: string) {
    return this.cli("goal", text);
  }

  /** Asks the browser process itself, without bb. */
  async box(endpoint: string, body?: object): Promise<Record<string, unknown>> {
    const token = fs.readFileSync(path.join(this.boxDir, "token"), "utf8").trim();
    const res = await fetch(`http://127.0.0.1:${this.port}${endpoint}`, {
      method: body ? "POST" : "GET", headers: { "x-ai-browser-token": token }, body: body && JSON.stringify(body),
    });
    return await res.json() as Record<string, unknown>;
  }

  asked(): string[] {
    const file = path.join(this.bin, "asked");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
  }

  /** 40 seconds pass on the box. */
  async passTime() {
    const clock = path.join(this.home, "clock");
    process.kill(Number(fs.readFileSync(clock, "utf8")), "SIGUSR2");
    await until("the box's clock moved", () => fs.readFileSync(clock, "utf8").endsWith("moved"));
  }

  async recordedGoals(): Promise<string[]> {
    return this.fake.bb.storage.kv.list();
  }

  async close() {
    await this.stop().catch(() => {});
    if (!fs.existsSync(path.join(this.boxDir, "token"))) return;
    await this.box("/closeThread", { threadId: "thread" }).catch(() => {});
    await this.box("/shutdownIfIdle", {}).catch(() => {});
    try { process.kill(Number.parseInt(fs.readFileSync(path.join(this.home, "clock"), "utf8"), 10)); } catch {}
  }
}

async function world(version: Version, run: (world: World) => Promise<void>) {
  const made = new World();
  try {
    await made.open(version);
    await run(made);
  } catch (error) {
    const log = path.join(made.boxDir, "daemon.log");
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8").slice(-3000));
    throw error;
  } finally {
    await made.close();
  }
}

test("ai-browser.FIX.4-1 a box goal waiting on a model call outlives bb being away for 40 seconds", { skip: !CHROME, timeout: 120_000 }, async () => {
  await world("new", async (it) => {
    fs.writeFileSync(path.join(it.bin, "hang"), "");
    let stopping = false;
    const caller = it.goal("HANG until bb restarts").then(
      ({ result }) => assert.fail(`ended early: ${JSON.stringify(result)}`),
      (error) => { if (!stopping) throw error; },
    );
    await Promise.race([caller, until("the model is asked", () => it.asked().length === 1)]);
    stopping = true;
    // Stopping bb ends its processes too, Claude Code included.
    process.kill(Number.parseInt(it.asked()[0], 10));
    await it.stop();
    await caller;
    await it.passTime();
    assert.equal((await it.box("/goalResult?threadId=thread")).done, false, "the goal still waits");

    fs.rmSync(path.join(it.bin, "hang"));
    it.pooler = false;
    await it.start("new");
    await sleep(500);
    it.pooler = true;
    it.announce("system:changed", "plugins-changed");
    const { exitCode, result } = await it.cli("result", "--wait");
    assert.deepEqual([exitCode, result.status, result.report], [0, "done", "answered: HANG until bb restarts"]);
    assert.equal(it.asked().length, 2, "the unanswered call was run again, once");
    await until("the ended goal is forgotten", async () => (await it.recordedGoals()).length === 0);
  });
});

test("ai-browser.FIX.4-1 a cancelled goal gets no more model calls, and its running one stops", { skip: !CHROME, timeout: 120_000 }, async () => {
  await world("new", async (it) => {
    fs.writeFileSync(path.join(it.bin, "hang"), "");
    const running = it.goal("HANG until cancelled");
    await until("the model is asked", () => it.asked().length === 1);
    const { goalId } = await it.box("/goalResult?threadId=thread");
    await it.cli("cancel", String(goalId)).catch(() => {});
    assert.equal((await running).result.status, "aborted");
    await until("the ended goal is forgotten", async () => (await it.recordedGoals()).length === 0);
    assert.equal(it.asked().length, 1);
  });
});

// TRA-5192: drop the pairs with `old` together with the token path.
for (const [first, second] of [["new", "old"], ["old", "new"]] as const) {
  test(`ai-browser.FIX.4-2 goals run on a box whose browser process is ${first} under the ${first} and the ${second} server`, { skip: !CHROME, timeout: 120_000 }, async () => {
    await world(first, async (it) => {
      assert.equal((await it.goal("before the update")).result.report, "answered: before the update");
      const pid = fs.readFileSync(path.join(it.home, "clock"), "utf8");
      await it.stop();
      await it.start(second);
      const { exitCode, result } = await it.goal("after the update");
      assert.deepEqual([exitCode, result.status, result.report], [0, "done", "answered: after the update"]);
      assert.equal((await it.cli("result", result.goalId)).result.report, "answered: after the update");
      assert.equal(fs.readFileSync(path.join(it.home, "clock"), "utf8"), pid, "the open tab kept the browser process");
    });
  });
}
