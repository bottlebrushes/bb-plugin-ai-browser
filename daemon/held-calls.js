// ai-browser.FIX.4-1: a box goal's model calls wait here, in the browser process, because it is what outlives
// a bb restart or a plugin update. The bb server collects each call, runs it and answers it (ai-browser.SERVER.3).
// A call waits until it is answered, its caller stops waiting (every caller is bound by the goal's budget),
// or the goal ends.
import crypto from "node:crypto";

export class HeldCalls {
  #calls = new Map();
  #collectors = new Set();
  #ended = null;

  /** One model call of the goal: `claude.js`'s request in, its reply out. */
  ask(request, signal) {
    return new Promise((resolve, reject) => {
      if (this.#ended) return reject(this.#ended);
      if (signal?.aborted) return reject(signal.reason);
      const callId = crypto.randomUUID();
      const settle = (finish, value) => {
        this.#calls.delete(callId);
        signal?.removeEventListener("abort", onAbort);
        finish(value);
      };
      const onAbort = () => settle(reject, signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#calls.set(callId, { request, resolve: (reply) => settle(resolve, reply), reject: (error) => settle(reject, error) });
      this.#wake();
    });
  }

  /**
   * The first unanswered call the server isn't already running (`have`), waiting up to `waitMs` for one. A server
   * that lost its state has none, so it gets every unanswered call again. One at a time: a call can hold
   * screenshots, and a host RPC answer is limited to 8 MiB.
   */
  async collect(have, waitMs, signal) {
    const next = () => {
      for (const [callId, { request }] of this.#calls) if (!have.includes(callId)) return { callId, request };
      return null;
    };
    const deadline = Date.now() + waitMs;
    while (!this.#ended && !signal?.aborted && !next() && Date.now() < deadline) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          this.#collectors.delete(done);
          resolve();
        };
        const timer = setTimeout(done, deadline - Date.now());
        signal?.addEventListener("abort", done, { once: true });
        this.#collectors.add(done);
      });
    }
    return { ended: Boolean(this.#ended), call: next() };
  }

  /** False when nothing waits for this answer: a second one, or one that came too late. */
  answer(callId, { reply, error }) {
    const call = this.#calls.get(callId);
    if (!call) return false;
    if (reply) call.resolve(reply);
    else call.reject(new Error(String(error || "the bb server did not answer the model call")));
    return true;
  }

  /** The goal ended or was cancelled: no call waits, and none is accepted, from here on. */
  end(reason) {
    if (this.#ended) return;
    this.#ended = new Error(`the goal ended: ${reason}`);
    for (const call of [...this.#calls.values()]) call.reject(this.#ended);
    this.#wake();
  }

  #wake() {
    for (const done of [...this.#collectors]) done();
  }
}
