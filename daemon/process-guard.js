import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const chromeName = /^(chrome|google-chrome|google-chrome-stable)$/;

// Read only Chrome command lines, never the arguments of unrelated processes.
// A process may disappear between any two reads.
function record(pid, { procRoot = "/proc", uid = process.getuid() }) {
  const dir = `${procRoot}/${pid}`;
  try {
    const exe = fs.readlinkSync(`${dir}/exe`);
    if (!chromeName.test(path.basename(exe))) return;
    const status = fs.readFileSync(`${dir}/status`, "utf8");
    if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) return;
    const stat = fs.readFileSync(`${dir}/stat`, "utf8");
    // comm can contain spaces and parentheses. The remaining fields start at 3.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const argv = fs.readFileSync(`${dir}/cmdline`, "utf8").split("\0");
    // Chrome rewrites a child process title as one space-separated argv[0].
    // Recognize only the type here; a flattened title can never prove root ownership.
    const type = flag(argv, "type") || / --type=([^ ]+)/.exec(argv[0])?.[1];
    if (!fields[19] || (!type && !chromeName.test(path.basename(argv[0])))) return;
    return { pid, exe, argv, type, ppid: Number(fields[1]), threads: Number(fields[17]), start: fields[19] };
  } catch (err) {
    if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(err.code)) throw err;
  }
}

// Only the exact flags the daemon launches with qualify. In particular a
// renderer inherits profile arguments, and xvfb-run contains the whole command.
function flag(argv, name) {
  const matches = argv.filter(arg => arg.startsWith(`--${name}=`));
  if (matches.length === 1) return matches[0].slice(name.length + 3);
}

function tree(options, matches) {
  const owned = new Map();
  if (process.platform !== "linux") return owned;
  const children = new Map();
  for (const name of fs.readdirSync(options.procRoot || "/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const proc = record(Number(name), options);
    if (!proc) continue;
    if (proc.type) {
      if (!children.has(proc.ppid)) children.set(proc.ppid, []);
      children.get(proc.ppid).push(proc);
    } else {
      const profile = flag(proc.argv, "user-data-dir");
      const port = Number(flag(proc.argv, "remote-debugging-port"));
      if (profile && port > 0 && port < 65536 && matches(profile, port, proc.argv)) owned.set(proc.pid, proc);
    }
  }
  // Map iteration includes the descendants added during the walk.
  for (const parent of owned.values()) {
    for (const child of children.get(parent.pid) || []) {
      if (child.exe === parent.exe) owned.set(child.pid, child);
    }
  }
  return owned;
}

function instanceTree(options) {
  return tree(options, (profile, port) => profile === options.userDataDir && port === options.cdpPort);
}

export function chromeStats(options) {
  const processes = instanceTree(options);
  if (!processes.size) return null;
  let threads = 0, renderers = 0;
  for (const proc of processes.values()) {
    threads += proc.threads;
    if (proc.type === "renderer") renderers++;
  }
  return { processes: processes.size, threads, renderers };
}

async function terminate(processes, options) {
  const count = processes.size;
  if (!count) return { terminated: 0, killed: 0 };
  const signal = options.signal || process.kill;
  function check(action) {
    for (const [pid, previous] of processes) {
      const current = record(pid, options);
      if (current?.start !== previous.start || current.exe !== previous.exe) {
        processes.delete(pid);
      } else if (action) {
        try { signal(pid, action); } catch (err) {
          if (err.code !== "ESRCH") throw err;
          processes.delete(pid);
        }
      }
    }
  }
  check("SIGTERM");
  const deadline = Date.now() + (options.graceMs ?? 1000);
  while (processes.size && Date.now() < deadline) {
    await sleep(50);
    check();
  }
  check("SIGKILL");
  return { terminated: count - processes.size, killed: processes.size };
}

export function stopChrome(options) {
  return terminate(instanceTree(options), options);
}

export async function reapOrphans(dir, daemonPort, options = {}) {
  const stale = tree(options, (profile, port, argv) => {
    if (profile === path.join(dir, "user-data")) return port === daemonPort + 1;
    const proxy = flag(argv, "proxy-server");
    if (!proxy) return false;
    const hash = crypto.createHash("sha256").update(proxy).digest("hex");
    if (profile !== path.join(dir, `proxy-${hash.slice(0, 16)}`)) return false;
    const base = daemonPort + 2 + parseInt(hash.slice(0, 6), 16) % 10000;
    // The marker disambiguates a port incremented to resolve a hash collision.
    const marker = flag(argv, "bb-ai-browser-daemon-port");
    return marker ? Number(marker) === daemonPort && port >= base : port === base;
  });
  if (stale.size) console.warn(`[watchdog] reaping ${stale.size} orphan Chrome processes`);
  return terminate(stale, options);
}
