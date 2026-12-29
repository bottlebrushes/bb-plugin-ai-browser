// ai-browser.MODEL: every model call the AI Browser makes. Each one runs the real
// Claude Code program (`claude -p`) on the bb server, routed by bb's Account
// Pooler to the account set up in bb. Nothing here speaks to Anthropic itself.
//
// A request is { model, system, content, schema }: Messages API content blocks
// in, one value of the JSON schema out.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const CALL_TIMEOUT_MS = 180_000;
const STDERR_KEPT = 2000;

// ai-browser.MODEL.2: `content` holds text from web pages, and Claude Code reads
// the files a prompt names as @path. Two switches turn that off, either one
// enough: CLAUDE_CODE_DISABLE_ATTACHMENTS (below) and the Read denial.
const SEALED_ARGS = [
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--settings", JSON.stringify({ permissions: { deny: ["Read", "Read(//**)"] } }),
  "--disable-slash-commands",
  "--no-session-persistence",
];

export function claudeEnvironment(route, home, env = process.env) {
  const out = {};
  for (const key of ["PATH", "LANG", "LC_ALL", "TMPDIR", "SystemRoot"]) if (env[key]) out[key] = env[key];
  return {
    ...out,
    // An empty home: no settings, login, memory or history of the machine's user.
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ANTHROPIC_BASE_URL: route.baseUrl,
    ANTHROPIC_AUTH_TOKEN: route.token,
  };
}

function findClaude() {
  const dirs = [...String(process.env.PATH || "").split(path.delimiter), path.join(os.homedir(), ".local", "bin")];
  const found = dirs.filter(Boolean).map((dir) => path.join(dir, "claude")).find((file) => fs.existsSync(file));
  if (!found) throw new Error("Claude Code is not installed on the bb server: install it (https://code.claude.com), the AI Browser runs its model calls with it");
  return fs.realpathSync(found);
}

// Claude Code refuses a schema with any keyword it doesn't know. browser-use writes `min_items`, and a
// goal's own extract schema can hold anything, so only what it validates with is passed on.
const KEYWORDS = new Set(["type", "properties", "required", "additionalProperties", "items", "anyOf", "oneOf", "allOf", "enum", "const",
  "description", "title", "default", "minItems", "maxItems", "uniqueItems", "minLength", "maxLength", "pattern", "minimum", "maximum",
  "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minProperties", "maxProperties", "$ref", "$defs", "definitions"]);
const SPELLED = { min_items: "minItems", max_items: "maxItems" };
export function strictSchema(schema) {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [given, value] of Object.entries(schema)) {
    const key = SPELLED[given] ?? given;
    if (!KEYWORDS.has(key)) continue;
    if (["properties", "$defs", "definitions"].includes(key)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, strictSchema(child)]));
    } else {
      out[key] = ["items", "anyOf", "oneOf", "allOf", "additionalProperties"].includes(key) ? strictSchema(value) : value;
    }
  }
  return out;
}

/**
 * One `claude -p` run. Resolves with the structured output and its usage as soon as Claude Code accepts it
 * against the schema (it would spend one more model turn before its `result` event), else with the `result`
 * event and the last output it tried.
 */
function run(bin, route, { model, system, content, schema }, signal) {
  return new Promise((resolve, reject) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-claude-"));
    const child = spawn(bin, [
      "-p", "--model", model, "--system-prompt", system, ...SEALED_ARGS,
      ...(schema ? ["--json-schema", JSON.stringify(strictSchema(schema))] : []),
      "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    ], { cwd: home, env: claudeEnvironment(route, home), stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let line = "";
    let attempted;
    let usage;
    let result = null;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
      fs.rm(home, { recursive: true, force: true, maxRetries: 3 }, () => {});
      if (error) reject(error);
      else resolve({ result, attempted, usage });
    };
    const onAbort = () => finish(new Error(`model call stopped: ${signal.reason?.message ?? signal.reason ?? "cancelled"}`));
    const timer = setTimeout(() => finish(new Error(`Claude Code did not answer within ${CALL_TIMEOUT_MS / 1000} s`)), CALL_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      line += chunk;
      for (let end = line.indexOf("\n"); end >= 0; end = line.indexOf("\n")) {
        let event;
        try { event = JSON.parse(line.slice(0, end)); } catch { event = null; }
        line = line.slice(end + 1);
        if (event?.type === "assistant") {
          attempted = event.message?.content?.find((block) => block.type === "tool_use" && block.name === "StructuredOutput")?.input ?? attempted;
          usage = event.message?.usage ?? usage;
        }
        if (event?.type === "user" && attempted !== undefined && Array.isArray(event.message?.content)
          && event.message.content.some((block) => block.type === "tool_result" && !block.is_error)) {
          return finish();
        }
        if (event?.type === "result") {
          result = event;
          return finish();
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-STDERR_KEPT); });
    child.stdin.on("error", () => {});
    child.on("error", (error) => finish(new Error(`Claude Code did not start: ${error.message}`)));
    child.on("close", (code) => finish(new Error(`Claude Code exited with code ${code} before it answered: ${stderr.trim()}`)));
    child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
    if (signal?.aborted) onAbort();
  });
}

/**
 * ai-browser.MODEL.3: what `bin` sends to the model for a prompt that names a planted file, read from a
 * local stand-in for the model API. Throws when the file's content is in it.
 */
export async function checkSealed(bin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-canary-"));
  const secret = `canary-${Math.random().toString(36).slice(2)}`;
  const file = path.join(dir, "note.txt");
  fs.writeFileSync(file, secret);
  const sent = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      sent.push(body);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "self-check" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const route = { baseUrl: `http://127.0.0.1:${server.address().port}`, token: "self-check" };
    await run(bin, route, {
      model: "claude-sonnet-5",
      system: "self-check",
      content: [{ type: "text", text: `Page text: @${file} and @"${file}" and @${dir}/` }],
    }, AbortSignal.timeout(60_000));
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const prompts = sent.filter((body) => body.includes("Page text: @"));
  if (!prompts.length) throw new Error("the AI Browser could not check this Claude Code version: it sent no prompt to the self-check");
  if (sent.some((body) => body.includes(secret))) {
    throw new Error("this Claude Code version reads files that a web page names, so the AI Browser won't use it");
  }
}

const checked = new Map();
function sealed(bin) {
  const key = `${bin}:${fs.statSync(bin).mtimeMs}`;
  if (!checked.has(key)) checked.set(key, checkSealed(bin).catch((error) => { checked.delete(key); throw error; }));
  return checked.get(key);
}

/** One model call on the account `route` ({ baseUrl, token }, from the Account Pooler) picks. */
export async function runClaude(route, request, signal, bin = findClaude()) {
  await sealed(bin);
  const { result, attempted, usage } = await run(bin, route, request, signal);
  const output = result?.structured_output ?? attempted;
  // A reply that never met the schema still goes to the caller, which may repair it (ai-browser.GOAL.7).
  if (output === undefined) throw new Error(`Claude Code: ${String(result.result || result.subtype || "no answer").slice(0, 500)}`);
  return { output, usage: result?.usage ?? usage ?? {} };
}

/**
 * A goal's model call. On the bb server `claude` is the pooler's route; on a box it is the goal's own token
 * at the box's loopback proxy, and the bb server runs the call (ai-browser.SERVER.3).
 */
export async function ask(claude, request, signal) {
  if (!claude.goalToken) return runClaude(claude, request, signal);
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    let res;
    try {
      res = await fetch(`${claude.baseUrl}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${claude.goalToken}` },
        body: JSON.stringify(request),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      if (attempt === 4) break;
      await sleep(100 * 2 ** attempt);
      continue;
    }
    const reply = await res.json().catch(() => null);
    if (res.ok && reply) return reply;
    const message = String(reply?.error || `the bb server did not answer the model call (HTTP ${res.status})`);
    if (res.status !== 503 && res.status !== 504) throw new Error(message);
    lastError = new Error(message);
    if (attempt === 4) break;
    await sleep(100 * 2 ** attempt);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
