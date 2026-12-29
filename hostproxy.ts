import http from "node:http";
import crypto from "node:crypto";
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

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const token of [...this.goals.keys()]) this.revoke(token);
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
  }

  get size(): number {
    return this.goals.size;
  }

  revoke(goalToken: string): boolean {
    const goal = this.goals.get(goalToken);
    if (!goal) return false;
    this.goals.delete(goalToken);
    for (const { resolve } of goal.pending.values()) {
      resolve({ status: 401, body: JSON.stringify({ error: "the goal ended: its model token is revoked" }) });
    }
    for (const wake of goal.wake) wake();
    return true;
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
