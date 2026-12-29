// Passkey slot against a real Chrome: prompts must never hang the page, and the
// signed counter must rise from one armed passkey to the next. Needs a local
// Chrome; skipped when none is found.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { PasskeySlot, passkeyNote } from "../passkey.js";

const CHROME = [
  process.env.AI_BROWSER_TEST_CHROME,
  path.join(os.homedir(), ".patchright-browser/google-chrome/opt/google/chrome/chrome"),
  "/usr/bin/google-chrome",
].find((p) => p && fs.existsSync(p));

let chrome;
let dir;
let ws;
let server;
let session;
let slot;
// Test files run in parallel: each Chrome gets its own port range.
const port = 40200 + Math.floor(Math.random() * 300);
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const credentialId = crypto.randomBytes(16).toString("base64");
const credential = {
  credentialId,
  rpId: "localhost",
  privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  userHandle: Buffer.from("user-1").toString("base64"),
  // Bitwarden keeps its passkeys' counter at 0.
  signCount: 0,
  userName: "tester",
};

before(async () => {
  if (!CHROME) return;
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>passkey</title>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-passkey-"));
  chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${port}/json/new?http://localhost:${server.address().port}/`, { method: "PUT" }).then((r) => r.json()).catch(() => null);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.once("open", resolve));
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.on("message", (m) => {
    const d = JSON.parse(m);
    if (d.id && pending.has(d.id)) {
      const { resolve, reject } = pending.get(d.id);
      pending.delete(d.id);
      d.error ? reject(new Error(d.error.message)) : resolve(d.result);
    } else for (const l of listeners) l(d);
  });
  session = {
    sendCdp: (method, params = {}) => new Promise((resolve, reject) => {
      const myId = ++id;
      pending.set(myId, { resolve, reject });
      ws.send(JSON.stringify({ id: myId, method, params }));
    }),
    onEvent: (cb) => listeners.push(cb),
  };
  await sleep(500);
  slot = new PasskeySlot(session);
  await slot.attach();
});

after(async () => {
  ws?.close();
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill();
    await exited;
  }
  server?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

// Runs a WebAuthn call in the page; a call still pending after 5 s reports "pending".
async function webauthn(call) {
  const expression = `(async () => {
    const random = () => crypto.getRandomValues(new Uint8Array(32));
    const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
    const call = ${call};
    const settled = call.then(
      (c) => ({ state: "resolved", authenticatorData: b64(c.response.authenticatorData), clientDataJSON: b64(c.response.clientDataJSON), signature: b64(c.response.signature) }),
      (e) => ({ state: "rejected", name: e.name }));
    return Promise.race([settled, new Promise((r) => setTimeout(() => r({ state: "pending" }), 5000))]);
  })()`;
  const { result } = await session.sendCdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  return result.value;
}

const GET = `navigator.credentials.get({ publicKey: { challenge: random(), rpId: "localhost", userVerification: "required", allowCredentials: [{ type: "public-key", id: bytes("${credentialId}") }] } })`;
const GET_DISCOVERABLE = `navigator.credentials.get({ publicKey: { challenge: random(), rpId: "localhost" } })`;
// Chrome asks only authenticators whose transport the prompt allows.
const GET_ROAMING = `navigator.credentials.get({ publicKey: { challenge: random(), rpId: "localhost", allowCredentials: [{ type: "public-key", id: random(), transports: ["hybrid"] }, { type: "public-key", id: random(), transports: ["usb"] }] } })`;
const CREATE = `navigator.credentials.create({ publicKey: { challenge: random(), rp: { id: "localhost", name: "Fixture" }, user: { id: random(), name: "u", displayName: "u" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "preferred", userVerification: "discouraged" } } })`;
// GitHub sudo's "Use passkey" request (the webauthn-get data-json of its Confirm
// access page, Dec 2026), with rpId and ids from this fixture.
const GITHUB_SUDO = (id) => `navigator.credentials.get({ publicKey: { userVerification: "discouraged", timeout: 60000, challenge: random(), allowCredentials: [{ type: "public-key", id: ${id}, transports: ["internal", "hybrid"] }], extensions: {}, rpId: "localhost" } })`;

function verifiedCounter(assertion, flagsMask = 0x05) {
  const authenticatorData = Buffer.from(assertion.authenticatorData, "base64");
  const signed = Buffer.concat([authenticatorData, crypto.createHash("sha256").update(Buffer.from(assertion.clientDataJSON, "base64")).digest()]);
  assert.equal(crypto.verify("sha256", signed, publicKey, Buffer.from(assertion.signature, "base64")), true);
  const flags = authenticatorData[32];
  assert.equal(flags & flagsMask, flagsMask, "user present (and verified when required)");
  return authenticatorData.readUInt32BE(33);
}

// What browser-use does to every tab when a goal starts: a flattened attach from
// another browser-wide DevTools connection, then a detach. Chrome then drops the
// tab's virtual authenticators.
async function detachOtherClient() {
  const { webSocketDebuggerUrl } = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const page = targets.find((t) => t.type === "page" && t.url.startsWith("http://localhost"));
  const other = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve) => other.once("open", resolve));
  const replies = new Map();
  other.on("message", (m) => { const d = JSON.parse(m); replies.get(d.id)?.(d.result); });
  const call = (id, method, params) => new Promise((resolve) => { replies.set(id, resolve); other.send(JSON.stringify({ id, method, params })); });
  const { sessionId } = await call(1, "Target.attachToTarget", { targetId: page.id, flatten: true });
  await call(2, "Target.detachFromTarget", { sessionId });
  other.close();
  await sleep(300);
}

test("a passkey prompt with nothing armed is refused instead of waiting", { skip: !CHROME }, async () => {
  assert.deepEqual(await webauthn(GET), { state: "rejected", name: "NotAllowedError" });
  assert.deepEqual(await webauthn(GET_DISCOVERABLE), { state: "rejected", name: "NotAllowedError" });
  assert.deepEqual(await webauthn(GET_ROAMING), { state: "rejected", name: "NotAllowedError" });
});

test("a site cannot register a passkey in the tab", { skip: !CHROME }, async () => {
  assert.deepEqual(await webauthn(CREATE), { state: "rejected", name: "NotAllowedError" });
});

test("each armed passkey answers once with a higher counter than the last", { skip: !CHROME }, async () => {
  await slot.arm(credential, 60);
  const first = await webauthn(GET);
  assert.equal(first.state, "resolved");
  await sleep(50);
  assert.equal(slot.status().state, "used");
  // Used up: the next prompt is refused, not left hanging.
  assert.deepEqual(await webauthn(GET), { state: "rejected", name: "NotAllowedError" });

  // Re-armed at once, within the same clock second: the counter still rises.
  await slot.arm(credential, 60);
  const second = await webauthn(GET);
  assert.equal(second.state, "resolved");
  assert.ok(verifiedCounter(second) > verifiedCounter(first));
});

// Sites list the transports a passkey was registered with; Chrome then asks only
// authenticators on those.
for (const transport of ["internal", "hybrid", "usb", "nfc", "ble"]) {
  test(`an armed passkey answers a prompt that allows only ${transport}`, { skip: !CHROME }, async () => {
    await slot.arm(credential, 60);
    const assertion = await webauthn(`navigator.credentials.get({ publicKey: { challenge: random(), rpId: "localhost", userVerification: "required", allowCredentials: [{ type: "public-key", id: bytes("${credentialId}"), transports: ["${transport}"] }] } })`);
    assert.equal(assertion.state, "resolved");
    verifiedCounter(assertion);
    await sleep(50);
    assert.equal(slot.status().state, "used");
    assert.match(passkeyNote(slot.status()), /^Used/);
    assert.deepEqual(await webauthn(GET), { state: "rejected", name: "NotAllowedError" });
  });
}

test("a prompt for other credentials is refused at once and leaves the passkey armed and reported unused", { skip: !CHROME }, async () => {
  await slot.arm(credential, 60);
  assert.deepEqual(await webauthn(GET_ROAMING), { state: "rejected", name: "NotAllowedError" });
  assert.deepEqual(await webauthn(GITHUB_SUDO("random()")), { state: "rejected", name: "NotAllowedError" });
  assert.equal(slot.status().state, "armed");
  assert.match(passkeyNote(slot.status()), /^Not used/);
  assert.equal((await webauthn(GET)).state, "resolved");
});

test("GitHub sudo's prompt is refused, not left waiting, after another DevTools client detached", { skip: !CHROME }, async () => {
  await detachOtherClient();
  await slot.ensure();
  assert.deepEqual(await webauthn(GITHUB_SUDO("random()")), { state: "rejected", name: "NotAllowedError" });
});

test("an armed passkey answers GitHub sudo's prompt after another DevTools client detached, twice with rising counters", { skip: !CHROME }, async () => {
  const counters = [];
  for (let i = 0; i < 2; i++) {
    await slot.arm(credential, 60);
    await detachOtherClient();
    await slot.ensure();
    const assertion = await webauthn(GITHUB_SUDO(`bytes("${credentialId}")`));
    assert.equal(assertion.state, "resolved");
    counters.push(verifiedCounter(assertion, 0x01));
    await sleep(50);
    assert.equal(slot.status().state, "used");
  }
  assert.ok(counters[1] > counters[0]);
});
