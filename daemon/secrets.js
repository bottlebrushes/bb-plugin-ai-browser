// Vault values for this tab (ai-browser.VAULT): a card's number and security
// code, a login's password, hidden custom fields. The Bitwarden broker hands
// them over after the owner approved the item, so the agent that asked never
// sees them. A goal on the tab types each one where its `secrets` name it
// (goal.js merges them in and redacts them like any other secret). Values are
// never returned, logged or stored: `status()` names them and their expiry.

export const SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_SECRETS = 32;
const MAX_VALUE = 4096;
const DEFAULT_TTL_SECONDS = 600;

function fail400(message) { return Object.assign(new Error(message), { statusCode: 400 }); }

export class SecretSlot {
  constructor() {
    this.entries = new Map(); // name -> { value, expiresAt }
    this.timers = new Set();
    this.last = null; // { outcome, at } once the slot emptied
  }

  // ai-browser.VAULT.1/VAULT.3: adds `secrets` (name -> value) for `ttlSeconds`
  // (30-1800, default 600). A name armed again takes the new value and expiry;
  // other names stay.
  arm(secrets, ttlSeconds) {
    if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) throw fail400("secrets must be an object of name -> value");
    const entries = Object.entries(secrets);
    if (!entries.length) throw fail400("secrets is empty");
    if (entries.length > MAX_SECRETS) throw fail400(`at most ${MAX_SECRETS} secrets`);
    for (const [name, value] of entries) {
      // Errors name the secret, never its value.
      if (!SECRET_NAME.test(name)) throw fail400(`secret name ${JSON.stringify(name.slice(0, 64))} must be lowercase letters, digits and _`);
      if (typeof value !== "string" || !value.length || value.length > MAX_VALUE) throw fail400(`secret ${name} must be a string of 1-${MAX_VALUE} characters`);
    }
    const seconds = Math.min(1800, Math.max(30, Math.round(Number(ttlSeconds)) || DEFAULT_TTL_SECONDS));
    const expiresAt = Date.now() + seconds * 1000;
    for (const [name, value] of entries) this.entries.set(name, { value, expiresAt });
    const timer = setTimeout(() => { this.timers.delete(timer); this.prune(); }, seconds * 1000);
    timer.unref?.();
    this.timers.add(timer);
    return { state: "armed", names: entries.map(([name]) => name), expiresAt: new Date(expiresAt).toISOString() };
  }

  prune(now = Date.now()) {
    if (!this.entries.size) return;
    for (const [name, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(name);
    if (!this.entries.size) this.last = { outcome: "expired", at: new Date(now).toISOString() };
  }

  /** The live values by name, for a goal on this tab only. */
  values(now = Date.now()) {
    this.prune(now);
    return Object.fromEntries([...this.entries].map(([name, entry]) => [name, entry.value]));
  }

  disarm(outcome) {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    if (!this.entries.size) return;
    this.entries.clear();
    this.last = { outcome, at: new Date().toISOString() };
  }

  status(now = Date.now()) {
    this.prune(now);
    if (this.entries.size) {
      return {
        state: "armed",
        secrets: [...this.entries].map(([name, entry]) => ({ name, expiresAt: new Date(entry.expiresAt).toISOString() })),
      };
    }
    return this.last ? { state: this.last.outcome, at: this.last.at } : null;
  }
}
