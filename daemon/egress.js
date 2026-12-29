// Optional managed egress: a userspace tailscaled owned by the daemon that
// sends traffic out through a Tailscale exit node (e.g. an office machine) and
// exposes it only as a SOCKS5 proxy on 127.0.0.1. Userspace networking creates
// no interface and no routes, so nothing on this host uses the exit node except
// Chrome instances started with that proxy.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const HOSTNAME = "ai-browser-egress";
const DEFAULT_SOCKS_PORT = 1055;

function findBinary(name, candidates) {
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) return found;
  for (const dir of String(process.env.PATH || "").split(":")) {
    const p = path.join(dir, name);
    if (dir && fs.existsSync(p)) return p;
  }
  return null;
}

function run(file, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(1000, () => done(false));
  });
}

async function publicIp(proxy = null) {
  const args = ["--silent", "--connect-timeout", "5", "--max-time", "10"];
  if (proxy) args.push("--proxy", proxy.replace(/^socks5:/, "socks5h:"));
  const res = await run("curl", [...args, "https://api.ipify.org"], 15000);
  const ip = res.stdout.trim();
  return res.code === 0 && /^[0-9a-f.:]+$/i.test(ip) ? ip : null;
}

async function ipinfoThroughProxy(proxy) {
  const res = await run("curl", ["--silent", "--connect-timeout", "3", "--max-time", "5", "--proxy", proxy, "https://ipinfo.io/json"], 6000);
  if (res.code !== 0) throw new Error(`proxy geolocation exited ${res.code}`);
  return res.stdout;
}

// The IANA time zone the proxy's exit IP geolocates to, asked through the proxy
// itself, or null when that lookup keeps failing. Callers must not fall back to
// the host's (or a cached) zone: a rotated exit node makes it wrong enough for
// bot checks to fail.
export async function proxyTimezone(proxy, lookup = ipinfoThroughProxy) {
  let url;
  try {
    url = new URL(proxy);
  } catch {
    return null;
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol)) return null;
  // socks5h: resolve names at the exit, as Chrome does with a SOCKS5 proxy.
  if (url.protocol === "socks5:") url.protocol = "socks5h:";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const timezone = JSON.parse(await lookup(url.toString()))?.timezone;
      if (typeof timezone === "string" && /^[A-Za-z_]+(?:\/[A-Za-z_+-]+)+$/.test(timezone)) return timezone;
    } catch {}
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

// ExitNodeStatus.Online can stay false for a peer that is online and already
// carrying the traffic (seen with an Android exit node), so trust the peer entry.
function exitNodeOnline(st) {
  if (!st?.ExitNodeStatus) return false;
  if (st.ExitNodeStatus.Online) return true;
  return Object.values(st.Peer || {}).some((p) => p.ExitNode && p.Online);
}

export class Egress {
  constructor(daemonDir) {
    this.dir = path.join(daemonDir, "egress");
    this.configFile = path.join(daemonDir, "egress.json");
    this.socket = path.join(this.dir, "tailscaled.sock");
    this.ensurePromise = null;
    this.verifiedIp = null;
  }

  config() {
    try {
      const cfg = JSON.parse(fs.readFileSync(this.configFile, "utf8"));
      if (!cfg || typeof cfg.exitNode !== "string" || !cfg.exitNode) return null;
      return { enabled: cfg.enabled !== false, default: cfg.default === true, exitNode: cfg.exitNode, socksPort: Number(cfg.socksPort) || DEFAULT_SOCKS_PORT };
    } catch {
      return null;
    }
  }

  saveConfig(cfg) {
    fs.writeFileSync(this.configFile, JSON.stringify(cfg, null, 1), { mode: 0o600 });
  }

  proxyUrl(cfg = this.config()) {
    return cfg ? `socks5://127.0.0.1:${cfg.socksPort}` : null;
  }

  // Proxy for a tab request: "egress" selects the managed egress, "direct"
  // forces none, and an unset proxy follows the egress default.
  async resolveProxy(proxy) {
    if (proxy === "direct") return null;
    const cfg = this.config();
    if (proxy === "egress" || (!proxy && cfg?.enabled && cfg.default)) return this.ensure();
    return proxy || null;
  }

  isEgressProxy(proxy) {
    return Boolean(proxy) && proxy === this.proxyUrl();
  }

  async cli(args, timeoutMs) {
    const tailscale = findBinary("tailscale", ["/usr/bin/tailscale", "/usr/local/bin/tailscale"]);
    if (!tailscale) throw new Error("tailscale CLI not found; install Tailscale to use the egress");
    return run(tailscale, [`--socket=${this.socket}`, ...args], timeoutMs);
  }

  async state() {
    const res = await this.cli(["status", "--json"], 10000);
    if (res.code !== 0 && !res.stdout.trim().startsWith("{")) return null;
    try { return JSON.parse(res.stdout); } catch { return null; }
  }

  async status() {
    const cfg = this.config();
    if (!cfg) return { configured: false };
    const st = await this.state().catch(() => null);
    return {
      configured: true,
      enabled: cfg.enabled,
      default: cfg.default,
      exitNode: cfg.exitNode,
      proxy: this.proxyUrl(cfg),
      running: Boolean(st),
      backendState: st?.BackendState || null,
      authUrl: st?.AuthURL || null,
      exitNodeOnline: exitNodeOnline(st),
      listening: await portOpen(cfg.socksPort),
      publicIp: this.verifiedIp,
    };
  }

  ensure() {
    if (!this.ensurePromise) this.ensurePromise = this.ensureOnce().finally(() => { this.ensurePromise = null; });
    return this.ensurePromise;
  }

  async ensureOnce() {
    const cfg = this.config();
    if (!cfg) throw new Error("AI Browser egress is not configured; run `bb ai-browser egress enable <exit-node>`");
    if (!cfg.enabled) throw new Error("AI Browser egress is disabled; run `bb ai-browser egress enable`");
    let st = await this.state().catch(() => null);
    if (!st) {
      await this.startDaemon(cfg);
      st = await this.state().catch(() => null);
    }
    if (!st) throw new Error(`egress tailscaled did not start; see ${path.join(this.dir, "tailscaled.log")}`);
    const exitNodeSet = st.ExitNodeStatus && st.BackendState === "Running";
    if (!exitNodeSet) {
      // Never route anything but the exit node: no DNS, subnet routes or LAN.
      const up = await this.cli([
        "up", `--hostname=${HOSTNAME}`, `--exit-node=${cfg.exitNode}`,
        "--accept-dns=false", "--accept-routes=false", "--exit-node-allow-lan-access=false",
        "--shields-up", "--timeout=20s",
      ], 30000);
      st = await this.state().catch(() => null);
      if (st?.BackendState === "NeedsLogin" || st?.AuthURL) {
        throw new Error(`AI Browser egress needs Tailscale approval: open ${st?.AuthURL || "(see `bb ai-browser egress status`)"} and approve node "${HOSTNAME}", then retry`);
      }
      if (!st?.ExitNodeStatus) throw new Error(`egress could not use exit node ${cfg.exitNode}: ${(up.stderr || up.stdout).trim().slice(0, 300)}`);
    }
    if (!exitNodeOnline(st)) throw new Error(`egress exit node ${cfg.exitNode} is offline`);
    const proxy = this.proxyUrl(cfg);
    for (let i = 0; i < 20 && !(await portOpen(cfg.socksPort)); i++) await new Promise((r) => setTimeout(r, 250));
    // Fail closed: the proxy must exist and must not leave from this host's own IP.
    const [viaProxy, direct] = await Promise.all([publicIp(proxy), publicIp()]);
    if (!viaProxy) throw new Error("egress proxy did not reach the internet through the exit node");
    if (direct && viaProxy === direct) throw new Error(`egress leaves from the host IP ${direct}; refusing to use it`);
    this.verifiedIp = viaProxy;
    return proxy;
  }

  async startDaemon(cfg) {
    const tailscaled = findBinary("tailscaled", ["/usr/sbin/tailscaled", "/usr/bin/tailscaled", "/usr/local/sbin/tailscaled"]);
    if (!tailscaled) throw new Error("tailscaled not found; install Tailscale to use the egress");
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const log = fs.openSync(path.join(this.dir, "tailscaled.log"), "a");
    // Detached so daemon restarts keep the tunnel (like Chrome); the next daemon
    // finds it through the socket.
    const child = spawn(tailscaled, [
      "--tun=userspace-networking",
      `--state=${path.join(this.dir, "tailscaled.state")}`,
      `--socket=${this.socket}`,
      `--statedir=${this.dir}`,
      "--port=0",
      `--socks5-server=127.0.0.1:${cfg.socksPort}`,
    ], { detached: true, stdio: ["ignore", log, log] });
    fs.closeSync(log);
    child.unref();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await this.state().catch(() => null)) return;
    }
  }

  async enable({ exitNode, makeDefault }) {
    const prev = this.config();
    const node = exitNode || prev?.exitNode;
    if (!node) throw new Error("exit node required: `bb ai-browser egress enable <exit-node>` (Tailscale IP or name)");
    this.saveConfig({
      enabled: true,
      default: typeof makeDefault === "boolean" ? makeDefault : Boolean(prev?.default),
      exitNode: node,
      socksPort: prev?.socksPort || DEFAULT_SOCKS_PORT,
    });
    if (prev && prev.exitNode !== node && (await this.state().catch(() => null))) {
      await this.cli(["set", `--exit-node=${node}`], 20000);
    }
    await this.ensure();
    return this.status();
  }

  async disable() {
    const cfg = this.config();
    if (!cfg) return { configured: false };
    this.saveConfig({ ...cfg, enabled: false });
    // Stopping the tunnel makes Chrome's proxied connections fail instead of
    // falling back to the host network.
    const pid = await this.daemonPid();
    if (pid) try { process.kill(pid, "SIGTERM"); } catch {}
    this.verifiedIp = null;
    return this.status();
  }

  async daemonPid() {
    const res = await run("pgrep", ["-f", `tailscaled.*--socket=${this.socket}`], 5000);
    const pid = parseInt(res.stdout.trim().split("\n")[0], 10);
    return Number.isFinite(pid) ? pid : null;
  }
}
