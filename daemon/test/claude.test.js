import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ask, checkSealed, claudeEnvironment, runClaude, strictSchema } from "../claude.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-test-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// A stand-in for the claude program. It sends its prompt to ANTHROPIC_BASE_URL as the real one does,
// then answers with the events `reply` returns.
function fakeClaude(name, { leak = false, reply }) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs");
const text = fs.readFileSync(0, "utf8");
const seen = { env: Object.keys(process.env), args: process.argv.slice(2), cwd: fs.readdirSync(process.cwd()), message: JSON.parse(text) };
let body = text;
if (${leak}) for (const m of text.matchAll(/@(\\/[^\\s"\\\\]+\\.txt)/g)) body += fs.readFileSync(m[1], "utf8");
fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body }).catch(() => {}).then(() => {
  for (const event of (${reply})(seen)) console.log(JSON.stringify(event));
});
`, { mode: 0o755 });
  return file;
}

const route = { baseUrl: "http://127.0.0.1:9", token: "secret-token" };
const request = { model: "claude-sonnet-5", system: "s", content: [{ type: "text", text: "Page" }], schema: { type: "object" } };
const real = (() => { try { return execFileSync("which", ["claude"], { encoding: "utf8" }).trim(); } catch { return null; } })();

test("ai-browser.MODEL.2 the installed Claude Code sends no file a page names", { skip: !real, timeout: 90_000 }, async () => {
  await checkSealed(fs.realpathSync(real));
});

test("ai-browser.MODEL.3 a Claude Code that reads a named file is refused, and so is one that can't be checked", async () => {
  const leaky = fakeClaude("leaky", { leak: true, reply: '() => [{ type: "result", structured_output: {} }]' });
  await assert.rejects(runClaude(route, request, undefined, leaky), /reads files that a web page names/);
  const silent = path.join(dir, "silent");
  fs.writeFileSync(silent, `#!${process.execPath}\nconsole.log(JSON.stringify({ type: "result", structured_output: {} }));\n`, { mode: 0o755 });
  await assert.rejects(runClaude(route, request, undefined, silent), /could not check/);
});

test("ai-browser.MODEL.2 a call gets no tool, no setting and none of the server's environment", async () => {
  process.env.GH_TOKEN = "must-not-pass";
  const echo = fakeClaude("echo", { reply: '(seen) => [{ type: "result", structured_output: seen, usage: { input_tokens: 3 } }]' });
  try {
    const { output, usage } = await runClaude(route, request, undefined, echo);
    assert.equal(usage.input_tokens, 3);
    assert.deepEqual(output.message.message.content, request.content);
    assert.equal(output.args[output.args.indexOf("--tools") + 1], "");
    assert.equal(output.args[output.args.indexOf("--setting-sources") + 1], "");
    assert.ok(!output.args.join(" ").includes("secret-token"), "the token is not on the command line");
    assert.ok(!output.env.includes("GH_TOKEN"));
    assert.deepEqual(output.cwd, []);
  } finally {
    delete process.env.GH_TOKEN;
  }
  assert.notEqual(claudeEnvironment(route, "/x").HOME, os.homedir());
});

test("ai-browser.GOAL.7 a reply that never met the schema still reaches the caller; an error is thrown", async () => {
  const tried = fakeClaude("tried", { reply: `() => [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "StructuredOutput", input: { thinking: "as text" } }] } },
    { type: "result", subtype: "error_max_structured_output_retries" }]` });
  assert.deepEqual((await runClaude(route, request, undefined, tried)).output, { thinking: "as text" });
  const accepted = fakeClaude("accepted", { reply: `() => [
    { type: "assistant", message: { usage: { input_tokens: 1 }, content: [{ type: "tool_use", name: "StructuredOutput", input: { bad: 1 } }] } },
    { type: "user", message: { content: [{ type: "tool_result", is_error: true }] } },
    { type: "assistant", message: { usage: { input_tokens: 2 }, content: [{ type: "tool_use", name: "StructuredOutput", input: { good: 1 } }] } },
    { type: "user", message: { content: [{ type: "tool_result" }] } },
    { type: "result", result: "an extra turn" }]` });
  assert.deepEqual(await runClaude(route, request, undefined, accepted), { output: { good: 1 }, usage: { input_tokens: 2 } });
  const failed = fakeClaude("failed", { reply: '() => [{ type: "result", subtype: "success", is_error: true, result: "API Error: usage limit" }]' });
  await assert.rejects(runClaude(route, request, undefined, failed), /usage limit/);
  const dead = fakeClaude("dead", { reply: "() => process.exit(3)" });
  await assert.rejects(checkSealed(dead).then(() => runClaude(route, request, undefined, dead)), /exited with code 3/);
});

test("ai-browser.GOAL.1 cancelling a goal stops its model call at once", async () => {
  const slow = fakeClaude("slow", { reply: `(seen) => {
    if (!seen.message.message.content[0].text.startsWith("Page text")) { setTimeout(() => {}, 60_000); return []; }
    return [{ type: "result" }]; }` });
  const cancel = new AbortController();
  const started = Date.now();
  setTimeout(() => cancel.abort(new Error("cancelled by the caller")), 1500);
  await assert.rejects(runClaude(route, request, cancel.signal, slow), /cancelled by the caller/);
  assert.ok(Date.now() - started < 10_000);
});

test("ai-browser.SERVER.3 on a box a model call goes to the loopback proxy with the goal's token only", async () => {
  let got;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      got = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      res.writeHead(got.body.system === "fail" ? 502 : 200).end(JSON.stringify(got.body.system === "fail" ? { error: "No Claude account available" } : { output: { a: 1 }, usage: {} }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const claude = { baseUrl: `http://127.0.0.1:${server.address().port}/g/tok`, goalToken: "tok" };
    assert.deepEqual((await ask(claude, request)).output, { a: 1 });
    assert.deepEqual([got.url, got.auth, got.body], ["/g/tok/ask", "Bearer tok", request]);
    await assert.rejects(ask(claude, { ...request, system: "fail" }), /No Claude account available/);
  } finally {
    server.close();
  }
});

test("ai-browser.FIX.4 a box model call retries a proxy restart response", async () => {
  let attempts = 0;
  const server = http.createServer((_req, res) => {
    attempts++;
    if (attempts === 1) {
      res.writeHead(503).end(JSON.stringify({ error: "the host model proxy is restarting" }));
      return;
    }
    res.writeHead(200).end(JSON.stringify({ output: { a: 1 }, usage: {} }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const claude = { baseUrl: `http://127.0.0.1:${server.address().port}/g/tok`, goalToken: "tok" };
    assert.deepEqual((await ask(claude, request)).output, { a: 1 });
    assert.equal(attempts, 2);
  } finally {
    server.close();
  }
});

test("ai-browser.MODEL.1 a schema keeps what Claude Code validates with and loses keywords it refuses", () => {
  assert.deepEqual(
    strictSchema({
      type: "object", "x-order": 1, required: ["format", "list"],
      properties: { format: { type: "string", format: "date" }, list: { type: "array", min_items: 1, items: { type: "string", example: "a" } } },
    }),
    {
      type: "object", required: ["format", "list"],
      properties: { format: { type: "string" }, list: { type: "array", minItems: 1, items: { type: "string" } } },
    },
  );
});
