// Run: node --experimental-strip-types --test test/*.test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../server.ts";
import { readSpecFile, type SpecFileSdk } from "../spec-file.ts";

const SPEC = '{"goal":"Read the title","inputs":{"city":"Zürich"}}';

// Files of the thread's machine only; none of them exists where the test (the bb server) runs.
function callerMachine(files: Record<string, { content: string; contentEncoding: "utf8" | "base64" }>): SpecFileSdk {
  return {
    async threadEnvironment(threadId) {
      if (threadId === "thr_gone") throw new Error("Thread not found");
      return threadId === "thr_bare" ? null : "env_1";
    },
    async environmentHost() { return "host_swarm"; },
    async readHostFile(hostId, file) {
      assert.equal(hostId, "host_swarm");
      if (!files[file]) throw new Error(`HTTP 404: Path does not exist: ${file}`);
      return files[file];
    },
  };
}

test("ai-browser.GOAL.5 a spec file is read on the caller's machine, relative to the caller's directory", async () => {
  const sdk = callerMachine({
    "/caller-only/spec.json": { content: SPEC, contentEncoding: "utf8" },
    "/caller-only/b64.json": { content: Buffer.from(SPEC).toString("base64"), contentEncoding: "base64" },
  });
  const caller = { threadId: "thr_1", cwd: "/caller-only/sub" };
  assert.equal(await readSpecFile(sdk, "/caller-only/spec.json", caller), SPEC);
  assert.equal(await readSpecFile(sdk, "../spec.json", caller), SPEC);
  assert.equal(await readSpecFile(sdk, "/caller-only/b64.json", caller), SPEC);
});

test("ai-browser.GOAL.5 a spec file that can't be read names the machine, and never falls back to a bb server file", async () => {
  const sdk = callerMachine({});
  const serverFile = fileURLToPath(import.meta.url);
  await assert.rejects(readSpecFile(sdk, serverFile, { threadId: "thr_1", cwd: "/" }), /on this thread's machine host_swarm: HTTP 404.*--spec=/);
  await assert.rejects(readSpecFile(sdk, serverFile, { threadId: "thr_gone", cwd: "/" }), /Thread not found/);
  await assert.rejects(readSpecFile(sdk, "spec.json", { threadId: "thr_1" }), /use an absolute path/);
});

test("ai-browser.GOAL.5 a caller without a thread machine names a bb server file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-browser-spec-"));
  try {
    fs.writeFileSync(path.join(dir, "spec.json"), SPEC);
    assert.equal(await readSpecFile(callerMachine({}), "spec.json", { cwd: dir }), SPEC);
    assert.equal(await readSpecFile(callerMachine({}), "spec.json", { threadId: "thr_bare", cwd: dir }), SPEC);
    await assert.rejects(readSpecFile(callerMachine({}), "nope.json", { cwd: dir }), /on the bb server: ENOENT/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

// The fault itself: the command's handler opened the path in its own (bb server) process.
// The spec's maxSeconds is invalid, so the command stops at validation and starts no browser.
test("ai-browser.GOAL.5 bb ai-browser goal --spec-file reads the file of the thread's machine", async () => {
  type Run = (argv: string[], ctx: { threadId: string; cwd: string }) => Promise<{ exitCode: number; stderr?: string }>;
  let run: Run | undefined;
  const reads: unknown[] = [];
  const disposers: Array<() => unknown> = [];
  const ignore = () => undefined;
  const bb = {
    settings: { define: () => ({ get: async () => ({ boxBrowser: "on", boxBrowserThreads: "" }), onChange: ignore }) },
    hosts: { experimental_client: () => ({ call: ignore }) },
    cli: { register: (cli: { run: Run }) => { run = cli.run; } },
    onDispose: (dispose: () => unknown) => { disposers.push(dispose); },
    sdk: {
      threads: { get: async () => ({ environmentId: "env_1" }), list: async () => [] },
      environments: { get: async () => ({ hostId: "host_swarm" }) },
      files: {
        read: async ({ hostId, path: file }: { hostId: string; path: string }) => {
          reads.push([hostId, file]);
          return { content: '{"goal":"x","maxSeconds":999}', contentEncoding: "utf8" };
        },
      },
    },
  };
  // Every other registration (tools, rpc, routes, events) is accepted and ignored.
  const sink: unknown = new Proxy(ignore, { get: () => sink });
  const host = new Proxy(bb, { get: (target, key) => (key in target ? target[key as keyof typeof bb] : sink) });
  try {
    await plugin(host as unknown as Parameters<typeof plugin>[0]);
    // ai-browser.SERVER.4: `--spec-file spec.json` is the same option as `--spec-file=spec.json`.
    for (const argv of [["goal", "--spec-file=spec.json"], ["goal", "--spec-file", "spec.json"]]) {
      reads.length = 0;
      const result = await run!(argv, { threadId: "thr_1", cwd: "/caller-only" });
      assert.equal(result.exitCode, 1, argv.join(" "));
      assert.match(result.stderr ?? "", /maxSeconds/);
      assert.deepEqual(reads, [["host_swarm", "/caller-only/spec.json"]]);
    }
  } finally {
    for (const dispose of disposers.reverse()) await dispose();
  }
});
