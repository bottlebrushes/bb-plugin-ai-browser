import fs from "node:fs";
import path from "node:path";
import type { RoutingSdk } from "./routing.ts";

/** The bb SDK calls that find and read a caller's file; a narrow seam so tests can fake them. */
export interface SpecFileSdk extends Pick<RoutingSdk, "threadEnvironment" | "environmentHost"> {
  readHostFile(hostId: string, file: string): Promise<{ content: string; contentEncoding: "utf8" | "base64" }>;
}

// ai-browser.GOAL.5: CLI handlers run on the bb server, whatever machine the
// command was typed on, so a --spec-file path is read on the thread's machine.
// Only a caller without a thread machine names a file of the bb server itself.
export async function readSpecFile(sdk: SpecFileSdk, file: string, caller: { threadId?: string; cwd?: string }): Promise<string> {
  const absolute = caller.cwd ? path.resolve(caller.cwd, file) : path.resolve(file);
  let machine = "the bb server";
  try {
    const environmentId = caller.threadId ? await sdk.threadEnvironment(caller.threadId) : null;
    if (!environmentId) return fs.readFileSync(absolute, "utf8");
    machine = "this thread's machine";
    const hostId = await sdk.environmentHost(environmentId);
    machine = `this thread's machine ${hostId}`;
    if (!caller.cwd && !path.isAbsolute(file)) throw new Error("the path is relative and the caller's directory is unknown; use an absolute path");
    const { content, contentEncoding } = await sdk.readHostFile(hostId, absolute);
    return contentEncoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
  } catch (error) {
    throw new Error(`could not read --spec-file ${file} on ${machine}: ${(error as Error)?.message ?? error}. To pass the spec without a file on that machine: --spec="$(cat <path>)"`);
  }
}
