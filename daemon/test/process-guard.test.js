import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromeStats, reapOrphans, stopChrome } from "../process-guard.js";

function fakeProc() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "process-guard-proc-"));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const daemon = path.join(root, "daemon");
  fs.mkdirSync(path.join(daemon, "user-data"), { recursive: true });
  const chrome = path.join(root, "chrome");
  fs.writeFileSync(chrome, "");
  const entries = new Map();
  const write = (pid, { ppid = 1, uid = 1000, start = String(pid), argv, threads = 1 }) => {
    const dir = path.join(root, String(pid));
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "status"), `Name: chrome\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    const fields = ["S", String(ppid), ...Array(15).fill("0"), String(threads), "0", String(start)];
    fs.writeFileSync(path.join(dir, "stat"), `${pid} (chrome) ${fields.join(" ")}\n`);
    fs.writeFileSync(path.join(dir, "cmdline"), `${argv.join("\0")}\0`);
    fs.symlinkSync(chrome, path.join(dir, "exe"));
    entries.set(pid, { ppid, uid, start, argv, threads });
  };
  const remove = (pid) => {
    fs.rmSync(path.join(root, String(pid)), { recursive: true, force: true });
    entries.delete(pid);
  };
  const rewriteStart = (pid, start) => {
    const current = entries.get(pid);
    if (!current) return;
    remove(pid);
    write(pid, { ...current, start });
  };
  return { root, daemon, chrome, write, remove, rewriteStart };
}

const chromeArgs = (profile, port) => [
  "chrome", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
];

// A sweep is restricted to the daemon profile, CDP port, uid, and actual Chrome
// executable; wrappers, Chromium, and another user's process are untouched.
test("reapOrphans only signals the exact daemon Chrome", async () => {
  const fake = fakeProc();
  fake.write(101, { argv: chromeArgs(path.join(fake.daemon, "user-data"), 4001) });
  fake.write(102, { ppid: 101, argv: ["chrome", "--type=renderer"] });
  fake.write(103, { argv: chromeArgs(path.join(fake.daemon, "other-profile"), 4001) });
  fake.write(104, { argv: chromeArgs(path.join(fake.daemon, "user-data"), 4002) });
  fake.write(105, { uid: 1001, argv: chromeArgs(path.join(fake.daemon, "user-data"), 4001) });
  fake.write(106, { argv: ["sh", fake.chrome, ...chromeArgs(path.join(fake.daemon, "user-data"), 4001)] });
  const signals = [];
  const result = await reapOrphans(fake.daemon, 4000, {
    procRoot: fake.root,
    uid: 1000,
    signal: (pid, signal) => signals.push([pid, signal]),
    graceMs: 0,
  });
  assert.deepEqual(signals, [[101, "SIGTERM"], [102, "SIGTERM"], [101, "SIGKILL"], [102, "SIGKILL"]]);
  assert.deepEqual(result, { terminated: 0, killed: 2 });

  fake.remove(101);
  const proxy = "--proxy-server=socks5://localhost:1110";
  const profile = path.join(fake.daemon, "proxy-b7b9fe2881a90a1d");
  fake.write(107, { argv: [...chromeArgs(profile, 4704), proxy] });
  fake.write(108, { argv: [...chromeArgs(path.join(fake.daemon, "proxy-not-a-hash"), 4704), proxy] });
  fake.write(109, { argv: [...chromeArgs(profile, 4705), proxy] });
  fake.write(110, { argv: [...chromeArgs(profile, 4705), proxy, "--bb-ai-browser-daemon-port=4000"] });
  const proxySignals = [];
  await reapOrphans(fake.daemon, 4000, {
    procRoot: fake.root,
    uid: 1000,
    signal: (pid, signal) => proxySignals.push([pid, signal]),
    graceMs: 0,
  });
  assert.deepEqual(proxySignals, [[107, "SIGTERM"], [110, "SIGTERM"], [107, "SIGKILL"], [110, "SIGKILL"]]);
});

test("chromeStats counts only a matching root's Chrome descendants", () => {
  const fake = fakeProc();
  const profile = path.join(fake.daemon, "user-data");
  fake.write(201, { argv: chromeArgs(profile, 4003), threads: 2 });
  fake.write(202, { ppid: 201, argv: ["chrome --type=zygote --no-sandbox"], threads: 4 });
  fake.write(203, { ppid: 202, argv: ["chrome --type=renderer --lang=en-US"], threads: 3 });
  fake.write(204, { argv: chromeArgs(profile, 4004), threads: 8 });
  fake.write(205, { argv: chromeArgs(path.join(fake.daemon, "else"), 4003), threads: 8 });
  assert.deepEqual(chromeStats({ userDataDir: profile, cdpPort: 4003, procRoot: fake.root, uid: 1000 }), {
    processes: 3,
    threads: 9,
    renderers: 1,
  });
});

test("stopChrome never KILLs a reused PID", async () => {
  const fake = fakeProc();
  const profile = path.join(fake.daemon, "user-data");
  fake.write(301, { argv: chromeArgs(profile, 4005), start: "old" });
  const signals = [];
  const result = await stopChrome({
    userDataDir: profile,
    cdpPort: 4005,
    procRoot: fake.root,
    uid: 1000,
    graceMs: 0,
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      if (signal === "SIGTERM") fake.rewriteStart(pid, "new");
    },
  });
  assert.deepEqual(signals, [[301, "SIGTERM"]]);
  assert.deepEqual(result, { terminated: 1, killed: 0 });
});
