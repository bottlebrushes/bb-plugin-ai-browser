export type DaemonProbeState = "up" | "down" | "busy";

export function isConnectionRefused(error: unknown): boolean {
  const err = error as {
    code?: unknown;
    cause?: { code?: unknown; errors?: Array<{ code?: unknown }> };
  } | null;
  if (!err || typeof err !== "object") return false;
  if (err.code === "ECONNREFUSED" || err.cause?.code === "ECONNREFUSED") return true;
  if (Array.isArray(err.cause?.errors)) {
    return err.cause.errors.some((entry) => entry?.code === "ECONNREFUSED");
  }
  return false;
}

// Distinguish a missing daemon (ECONNREFUSED -> "down", safe to spawn) from a
// running daemon that is momentarily slow to answer /status (TimeoutError ->
// "busy", wait instead of spawning a duplicate process or overwriting its files).
export async function probeDaemon(
  url: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<DaemonProbeState> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    await fetchFn(`${url}/status`, { signal: AbortSignal.timeout(timeoutMs) });
    return "up";
  } catch (error) {
    return isConnectionRefused(error) ? "down" : "busy";
  }
}

export async function waitForDaemonReady(
  probe: () => Promise<DaemonProbeState>,
  spawnDaemon: () => void,
  options: {
    timeoutMs?: number;
    pollMs?: number;
    sleepImpl?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 250;
  const sleepFn = options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;

  let state = await probe();
  if (state === "up") return;

  let spawned = false;
  if (state === "down") {
    spawnDaemon();
    spawned = true;
  }

  const start = now();
  while (now() - start < timeoutMs) {
    await sleepFn(pollMs);
    state = await probe();
    if (state === "up") return;
    if (state === "down" && !spawned) {
      spawnDaemon();
      spawned = true;
    }
  }
  throw new Error(
    spawned
      ? "Timed out waiting for AI Browser daemon to start"
      : "Timed out waiting for busy AI Browser daemon to respond",
  );
}

export function isTerminalGoalResultError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Unknown or expired goal|belongs to another thread|HTTP 40[0134]\b/i.test(message);
}
