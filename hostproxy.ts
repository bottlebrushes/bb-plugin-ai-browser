import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ModelCall } from "./contract.ts";

// ai-browser.SERVER.3: the box daemon's model calls go to this loopback proxy
// in the host worker. Each goal has a token the bb server issued; a call waits
// here until the server collects it (pump), runs it with Claude Code and
// answers it. A box holds no Claude credential, and a revoked or unknown token
// gets 401.

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const CALL_TIMEOUT_MS = 300_000;

// ai-browser.BOX.7: the box's browser and runner connect to sites directly;
// nothing of the sandbox guardian's proxy or placeholders reaches them, and no
// model credential does either (SERVER.3).
export function daemonEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(https?|all|no)_proxy$/iu.test(key) || /guardian/iu.test(key) || /^(ANTHROPIC|CLAUDE|OPENAI)_/u.test(key)) continue;
    if (typeof value === "string" && /guardian-[a-z0-9-]+/u.test(value)) continue;
    out[key] = value;
  }
  return out;
}

type Pending = { call: ModelCall; resolve: (answer: Answer) => void };
type Answer = { status: number; body: string };
type Goal = { queue: ModelCall[]; pending: Map<string, Pending>; wake: Set<() => void> };

export class ModelProxy {
  private server: http.Server | null = null;
  private port = 0;
  private readonly goals = new Map<string, Goal>();
  private readonly persisted = new Set<string>();
  private readonly storageFile: string | null;
  private readonly listenPort: number;

  constructor(storageDir: string | null = null, listenPort = 0) {
    this.storageFile = storageDir ? path.join(storageDir, "model-goals.json") : null;
    this.listenPort = listenPort;
  }

  private loadPersisted(): void {
    if (!this.storageFile || this.persisted.size || !fs.existsSync(this.storageFile)) return;
    try {
      const values = JSON.parse(fs.readFileSync(this.storageFile, "utf8"));
      if (!Array.isArray(values)) return;
      for (const value of values) {
        if (typeof value !== "string" || !value) continue;
        this.persisted.add(value);
        this.goals.set(value, { queue: [], pending: new Map(), wake: new Set() });
      }
    } catch {}
  }

  private savePersisted(): void {
    if (!this.storageFile) return;
    const dir = path.dirname(this.storageFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${this.storageFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...this.persisted]), { mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, this.storageFile);
    fs.chmodSync(this.storageFile, 0o600);
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.loadPersisted();
    const server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.listenPort, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    // Drop in-flight HTTP calls with a retryable response, but keep the token
    // registrations so a restarted host can resume the goal.
    for (const goal of this.goals.values()) {
      for (const [callId, pending] of goal.pending) {
        goal.pending.delete(callId);
        goal.queue = goal.queue.filter((call) => call.callId !== callId);
        pending.resolve({ status: 503, body: JSON.stringify({ error: "the host model proxy is restarting" }) });
      }
      for (const wake of goal.wake) wake();
    }
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Where the daemon sends this goal's model calls (`<url>/ask`). */
  baseUrl(goalToken: string): string {
    return `http://127.0.0.1:${this.port}/g/${goalToken}`;
  }

  register(goalToken: string): void {
    if (!this.goals.has(goalToken)) this.goals.set(goalToken, { queue: [], pending: new Map(), wake: new Set() });
    if (!this.persisted.has(goalToken)) {
      this.persisted.add(goalToken);
      this.savePersisted();
    }
  }

  get size(): number {
    return this.goals.size;
  }

  revoke(goalToken: string): boolean {
    const goal = this.goals.get(goalToken);
    const revoked = Boolean(goal);
    if (goal) {
      this.goals.delete(goalToken);
      for (const { resolve } of goal.pending.values()) {
        resolve({ status: 401, body: JSON.stringify({ error: "the goal ended: its model token is revoked" }) });
      }
      for (const wake of goal.wake) wake();
    }
    if (this.persisted.delete(goalToken)) this.savePersisted();
    return revoked;
  }

  reconcile(activeTokens: Iterable<string>): void {
    const active = new Set(activeTokens);
    for (const token of [...this.goals.keys()]) {
      if (!active.has(token)) this.revoke(token);
    }
    for (const token of active) this.register(token);
  }

  async pump(goalToken: string, waitMs: number): Promise<{ known: boolean; calls: ModelCall[] }> {
    const goal = this.goals.get(goalToken);
    if (!goal) return { known: false, calls: [] };
    if (!goal.queue.length && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          goal.wake.delete(done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        goal.wake.add(done);
      });
    }
    return { known: this.goals.has(goalToken), calls: goal.queue.splice(0) };
  }

  answer(goalToken: string, callId: string, answer: Answer): boolean {
    const pending = this.goals.get(goalToken)?.pending.get(callId);
    if (!pending) return false;
    pending.resolve(answer);
    return true;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const match = /^\/g\/([^/]+)\/ask$/u.exec(req.url || "");
    const goalToken = match?.[1] || "";
    const goal = this.goals.get(goalToken);
    const given = String(req.headers.authorization || "").replace(/^Bearer\s+/iu, "");
    if (!match || !goal || given !== goalToken) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unknown or revoked goal token" }));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const call: ModelCall = { callId: crypto.randomUUID(), body: Buffer.concat(chunks).toString("utf8") };
    const answer = await new Promise<Answer>((resolve) => {
      const timer = setTimeout(() => resolve({ status: 504, body: JSON.stringify({ error: "the bb server did not answer the model call" }) }), CALL_TIMEOUT_MS);
      goal.pending.set(call.callId, { call, resolve: (a) => { clearTimeout(timer); goal.pending.delete(call.callId); resolve(a); } });
      goal.queue.push(call);
      for (const wake of goal.wake) wake();
    });
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(answer.body);
  }
}
