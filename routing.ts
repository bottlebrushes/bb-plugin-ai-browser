// Where a thread's AI Browser runs (ai-browser.BOX.1-2, SERVER.1-2). No bb imports: tests load it directly.

export type BrowserTarget = { kind: "server"; reason: string } | { kind: "box"; hostId: string; reason: string };
export type BoxBrowserMode = "off" | "threads" | "on";

/** The bb SDK calls routing reads; a narrow seam so tests can fake them. */
export interface RoutingSdk {
  threadEnvironment(threadId: string): Promise<string | null>;
  environmentHost(environmentId: string): Promise<string>;
  hostProvider(hostId: string): Promise<string | null>;
}

// A tab opened with --where=server (or for egress) ends in this suffix, so its
// later reads, input and arming stay on the bb server (ai-browser.SERVER.1-2).
export const SERVER_TAB_SUFFIX = ":bb-server";

// ai-browser.BOX.1, BOX.2: a thread runs its browser on its box when the
// rollout selects it and its environment's machine is a boat box; every other
// thread, and any thread whose machine can't be read, uses the bb server.
export async function resolveTarget(
  sdk: RoutingSdk,
  settings: { boxBrowser: BoxBrowserMode; boxBrowserThreads: string },
  threadId: string | undefined,
  options: { tabId?: string; where?: string } = {},
): Promise<BrowserTarget> {
  if (options.tabId?.endsWith(SERVER_TAB_SUFFIX)) return { kind: "server", reason: "the tab was opened on the bb server" };
  if (options.where === "server") return { kind: "server", reason: "--where=server" };
  if (!threadId) return { kind: "server", reason: "no thread" };
  if (settings.boxBrowser === "off") return { kind: "server", reason: "boxBrowser is off" };
  if (settings.boxBrowser === "threads" && !settings.boxBrowserThreads.split(/[\s,]+/u).includes(threadId)) {
    return { kind: "server", reason: "boxBrowser is threads and this thread is not in boxBrowserThreads" };
  }
  try {
    const environmentId = await sdk.threadEnvironment(threadId);
    if (!environmentId) return { kind: "server", reason: "the thread has no environment" };
    const hostId = await sdk.environmentHost(environmentId);
    const provider = await sdk.hostProvider(hostId);
    if (provider !== "boat") return { kind: "server", reason: `the thread's machine ${hostId} is not a boat box (${provider ?? "no provider"})` };
    return { kind: "box", hostId, reason: `the thread's machine ${hostId} is a boat box` };
  } catch (error) {
    return { kind: "server", reason: `the thread's machine could not be read: ${(error as Error)?.message ?? error}` };
  }
}

// ai-browser.SERVER.1: what a box agent may not do in its own tab.
export function serverOnlyRefusal(operation: "passkey" | "totp" | "secrets", target: BrowserTarget): string | null {
  if (target.kind !== "box") return null;
  const what = operation === "passkey" ? "A passkey" : operation === "totp" ? "A live TOTP code" : "A vault secret (a card, a password)";
  return `${what} is armed only in a bb server tab, never on a box: open one with \`bb ai-browser goal --where=server ...\`, sign in there and keep working in that tab`;
}

// ai-browser.GOAL.1: the periodic owner check may stop a thread's goals only
// when bb says the thread is archived or deleted. A failed lookup (an error, a
// timeout, a 404 from a thread bb serves from another machine) is no evidence:
// thread.archived and thread.deleted events cover live archiving, and an
// orphaned tab still closes on its idle timeout.
export type OwnerLookup =
  | { ok: true; thread: { archivedAt?: number | null; deletedAt?: number | null } }
  | { ok: false; error: unknown };

export function ownerGoneReason(lookup: OwnerLookup): string | null {
  if (!lookup.ok) return null;
  if (lookup.thread.deletedAt != null) return "thread deleted";
  if (lookup.thread.archivedAt != null) return "thread archived";
  return null;
}
