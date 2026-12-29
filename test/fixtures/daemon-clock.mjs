// Loaded into the browser process (node --import): on SIGUSR2 its clock moves CLOCK_JUMP_MS ahead, a second at a
// time, firing every timer that comes due. `clock` in its home holds its pid, then its pid and "moved".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.argv[1]?.endsWith("server.js")) {
  const now = Date.now;
  const { setTimeout: later, clearTimeout: cancel } = globalThis;
  const timers = new Set();
  let ahead = 0;
  Date.now = () => now() + ahead;

  class Timer {
    constructor(run, ms, every) {
      Object.assign(this, { run, ms: Number(ms) || 0, every, due: Date.now() + (Number(ms) || 0), kept: true });
      timers.add(this);
      this.arm();
    }
    arm() {
      cancel(this.real);
      this.real = later(() => this.fire(), Math.max(0, this.due - Date.now()));
      if (!this.kept) this.real.unref();
    }
    fire() {
      if (!timers.has(this)) return;
      if (this.every) {
        this.due = Date.now() + this.ms;
        this.arm();
      } else this.stop();
      this.run();
    }
    stop() { timers.delete(this); cancel(this.real); }
    ref() { this.kept = true; this.real.ref(); return this; }
    unref() { this.kept = false; this.real.unref(); return this; }
    hasRef() { return this.kept; }
    refresh() { this.due = Date.now() + this.ms; timers.add(this); this.arm(); return this; }
    [Symbol.dispose]() { this.stop(); }
  }
  globalThis.setTimeout = (run, ms, ...args) => new Timer(() => run(...args), ms, false);
  globalThis.setInterval = (run, ms, ...args) => new Timer(() => run(...args), ms, true);
  globalThis.clearTimeout = globalThis.clearInterval = (timer) => timer instanceof Timer ? timer.stop() : cancel(timer);
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    new Timer(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms, false).unref();
    return controller.signal;
  };

  const state = path.join(os.homedir(), "clock");
  fs.writeFileSync(state, String(process.pid));
  process.on("SIGUSR2", () => {
    const end = ahead + Number(process.env.CLOCK_JUMP_MS);
    const step = () => {
      ahead += 1000;
      for (const timer of [...timers]) if (timer.due <= Date.now()) timer.fire(); else timer.arm();
      if (ahead < end) later(step, 10);
      else fs.writeFileSync(state, `${process.pid} moved`);
    };
    step();
  });
}
