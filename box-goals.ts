import type { ModelReply, ModelRequest } from "./daemon/claude.js";

// ai-browser.FIX.4-1, SERVER.3: the bb server's side of a box goal's model calls. The box's browser process holds
// each call (daemon/held-calls.js); this collects it, runs it and answers it. Every running goal is in the
// plugin's storage, so the next load of the plugin goes on with it. No bb imports: tests load it directly.

export interface BoxGoal {
  goalId: string;
  hostId: string;
  threadId?: string;
  /** When to give up on a box that can't be reached; one that can says itself when the goal has ended. */
  deadline: number;
}

interface Store {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

interface Deps {
  store: Store;
  retry: Retry;
  request(hostId: string, endpoint: string, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  ask(request: ModelRequest, signal: AbortSignal): Promise<ModelReply>;
  isUnknownGoal(error: unknown): boolean;
  warn(message: string): void;
}

const STORE_PREFIX = "box-goal:";
// Below the 30 s limit of a host RPC.
const COLLECT_WAIT_MS = 20_000;

/** Tries again when bb reports a change that can help (`wake`), and otherwise ever more slowly. */
export class Retry {
  private readonly paused = new Set<() => void>();
  private readonly warn: (message: string) => void;

  constructor(warn: (message: string) => void) {
    this.warn = warn;
  }

  wake(): void {
    for (const resume of [...this.paused]) resume();
  }

  async run<T>(signal: AbortSignal, attempt: () => Promise<T>, final: (error: unknown) => boolean = () => false): Promise<T> {
    for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
      signal.throwIfAborted();
      try {
        return await attempt();
      } catch (error) {
        if (signal.aborted || final(error)) throw error;
        if (wait === 1000) this.warn(`trying again: ${(error as Error)?.message ?? error}`);
      }
      await new Promise<void>((resolve) => {
        const resume = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", resume);
          this.paused.delete(resume);
          resolve();
        };
        const timer = setTimeout(resume, wait);
        signal.addEventListener("abort", resume, { once: true });
        this.paused.add(resume);
      });
    }
  }
}

export class BoxGoals {
  private readonly deps: Deps;
  private readonly serving = new Set<string>();
  private unload: AbortSignal | null = null;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  /** Record a goal before it starts, so a restart at any later moment finds it. */
  async record(goal: BoxGoal): Promise<void> {
    await this.deps.store.set(`${STORE_PREFIX}${goal.goalId}`, goal);
  }

  /** Go on with every recorded goal, until `unload` aborts (the plugin reloads, or bb stops). */
  async resume(unload: AbortSignal): Promise<void> {
    this.unload = unload;
    for (const key of await this.deps.store.list(STORE_PREFIX)) {
      const goal = await this.deps.store.get<BoxGoal>(key);
      if (goal) this.serve(goal);
    }
  }

  /** Answer a recorded goal's model calls until it ends. A goal the box doesn't know (it never started) is dropped. */
  serve(goal: BoxGoal): void {
    const unload = this.unload;
    if (!unload || unload.aborted || this.serving.has(goal.goalId)) return;
    this.serving.add(goal.goalId);
    void this.run(goal, unload)
      .catch((error) => {
        if (!unload.aborted) this.deps.warn(`model calls of box goal ${goal.goalId} stopped: ${(error as Error)?.message ?? error}`);
      })
      .then(() => unload.aborted ? undefined : this.deps.store.delete(`${STORE_PREFIX}${goal.goalId}`))
      .catch((error) => this.deps.warn(`box goal ${goal.goalId} is still recorded: ${(error as Error)?.message ?? error}`))
      .finally(() => this.serving.delete(goal.goalId));
  }

  private async run(goal: BoxGoal, unload: AbortSignal): Promise<void> {
    const ended = new AbortController();
    const signal = AbortSignal.any([unload, ended.signal]);
    const running = new Set<string>();
    try {
      for (;;) {
        const { ended: done, call } = await this.reach(goal, "/modelCalls", { have: [...running], waitMs: COLLECT_WAIT_MS }, signal) as {
          ended: boolean;
          call: { callId: string; request: ModelRequest } | null;
        };
        if (done) return;
        if (!call) continue;
        running.add(call.callId);
        // An answer that could not be given leaves the call waiting, and the box hands it out again.
        void this.answer(goal, call.callId, call.request, signal).catch(() => undefined).finally(() => running.delete(call.callId));
      }
    } finally {
      // An ended or cancelled goal's calls stop with it.
      ended.abort(new Error("the goal ended"));
    }
  }

  private async answer(goal: BoxGoal, callId: string, request: ModelRequest, signal: AbortSignal): Promise<void> {
    let outcome: { reply: ModelReply } | { error: string };
    try {
      outcome = { reply: await this.deps.ask(request, signal) };
    } catch (error) {
      if (signal.aborted) return;
      // bb is stopping and took Claude Code with it: the call is still open, for the next bb to run.
      if ((error as { interrupted?: boolean })?.interrupted) return;
      outcome = { error: (error as Error)?.message ?? String(error) };
    }
    await this.reach(goal, "/modelAnswer", { callId, ...outcome }, signal);
  }

  private reach(goal: BoxGoal, endpoint: string, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return this.deps.retry.run(
      signal,
      () => this.deps.request(goal.hostId, endpoint, { goalId: goal.goalId, threadId: goal.threadId, ...body }, signal),
      (error) => this.deps.isUnknownGoal(error) || Date.now() > goal.deadline,
    );
  }
}
