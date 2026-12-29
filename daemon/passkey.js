// Passkeys for one WebAuthn ceremony. A credential handed to a tab (by the
// Bitwarden broker, after the owner approved that one item) goes straight into
// CDP virtual authenticators on that tab: the page's next passkey prompt for
// its rpId is answered by them, then the credential is removed. It is also
// removed when its time runs out, when another passkey replaces it, and when
// the tab closes. The private key is never logged, stored on disk, or returned.
// The daemon holds it in memory only while the passkey is armed, to put it back
// when Chrome drops the authenticator (below), and forgets it once disarmed.
//
// Armed or not, the tab holds one authenticator per transport, because Chrome
// asks only authenticators whose transport a prompt allows: a site that lists the
// passkey as "hybrid" only would never reach an "internal" one.
//
// While no passkey is armed, those authenticators are empty. Without them Chrome
// answers a passkey prompt with its own dialog, which no screenshot shows and
// nothing can dismiss, so the page waits forever. They hold
// no credential and fail user verification: every navigator.credentials.get()
// and create() is refused at once with NotAllowedError, as when a person cancels
// the browser's prompt, so the site offers its other sign-in options and no
// passkey is ever registered.
//
// Chrome drops a tab's virtual authenticators whenever any DevTools client
// detaches from the tab, not only the one that added them. browser-use does that
// to every tab of the browser when a goal starts (it auto-attaches to all
// targets and detaches from those it does not own) and to its own tab when the
// goal ends. So goals call ensure() before every action, and it puts the
// authenticators back when they are gone.

const DEFAULT_SECONDS = 600;
const MAX_SECONDS = 1800;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const COUNTER_EPOCH_MS = Date.UTC(2020, 0, 1);
const TRANSPORTS = ["internal", "usb", "nfc", "ble", "cable"];
const EMPTY_AUTHENTICATOR = {
  protocol: "ctap2",
  ctap2Version: "ctap2_1",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: false,
  automaticPresenceSimulation: true,
};

function fail400(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// Chrome's virtual authenticator signs signCount + 1. Bitwarden never advances a
// passkey's counter (it stays 0), so arming the vault's value signed 1 on every
// use: after the first use the relying party holds 1, the next assertion does not
// exceed it, and the RP refuses it as a possibly cloned authenticator (GitHub's
// sudo "Confirm access" did). A clock-based counter rises with every use whatever
// an RP has stored, and never falls below the vault's own counter. Two arms in
// the same second still step up: each count exceeds the one before it.
let lastSignCount = 0;
export function signCountFor(stored, now = Date.now()) {
  lastSignCount = Math.max(stored, Math.floor((now - COUNTER_EPOCH_MS) / 1000), lastSignCount + 1);
  return lastSignCount;
}

// The CDP WebAuthn.Credential shape: binary fields are standard base64.
export function normalizeCredential(raw) {
  if (!raw || typeof raw !== "object") throw fail400("credential is required");
  const { credentialId, rpId, privateKey, userHandle, signCount, userName, userDisplayName, backupEligibility, backupState } = raw;
  if (typeof credentialId !== "string" || !BASE64.test(credentialId)) throw fail400("credential.credentialId must be standard base64");
  if (typeof rpId !== "string" || !HOST.test(rpId)) throw fail400("credential.rpId must be a host name such as google.com");
  if (typeof privateKey !== "string" || !BASE64.test(privateKey)) throw fail400("credential.privateKey must be a standard base64 PKCS#8 key");
  if (userHandle != null && (typeof userHandle !== "string" || !BASE64.test(userHandle))) throw fail400("credential.userHandle must be standard base64");
  if (signCount != null && !(Number.isInteger(signCount) && signCount >= 0)) throw fail400("credential.signCount must be a non-negative integer");
  return {
    credentialId,
    rpId,
    privateKey,
    ...(userHandle ? { userHandle } : {}),
    // The vault's counter; each arm signs signCountFor() of it.
    signCount: signCount ?? 0,
    // Discoverable, so "sign in with a passkey" without a username works too.
    isResidentCredential: true,
    ...(typeof userName === "string" ? { userName } : {}),
    ...(typeof userDisplayName === "string" ? { userDisplayName } : {}),
    // Synced passkeys (Bitwarden's included) are backup eligible and backed up;
    // relying parties may reject a change of these flags.
    backupEligibility: backupEligibility ?? true,
    backupState: backupState ?? true,
  };
}

// What a goal's result says about a passkey that was armed when it ran. A site
// shows the same generic error whether its prompt never asked for this passkey
// or the site refused the signature, so the caller cannot tell from the page.
export function passkeyNote(status) {
  if (status?.state === "armed") {
    return "Not used: the browser signed no prompt with this passkey. If the site did show a passkey error, it most likely asked only for other credentials, so this passkey is probably not registered for that account; use another sign-in option.";
  }
  if (status?.state === "used") {
    return "Used: the browser signed one prompt with this passkey, and refuses every later prompt. If the site still shows a passkey error, it did not accept that signature, or a later prompt was refused; arm the passkey again to retry.";
  }
  return undefined;
}

export class PasskeySlot {
  constructor(session) {
    this.session = session;
    this.armed = null; // { credential, rpId, userName, expiresAt, timer }
    this.last = null; // { rpId, userName, outcome, at } of the previous passkey
    this.authenticatorIds = [];
    this.queue = Promise.resolve();
    session.onEvent((msg) => {
      if (this.armed && msg.method === "WebAuthn.credentialAsserted" && !msg.sessionId && this.authenticatorIds.includes(msg.params?.authenticatorId)) {
        void this.disarm("used");
      }
    });
  }

  send(method, params) {
    return this.session.sendCdp(method, params);
  }

  // Runs fn after every earlier change to the tab's authenticators has settled.
  serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // Runs on every (re)connect of the tab's DevTools session.
  attach() {
    return this.serial(() => this.rebuild());
  }

  // Puts the tab's authenticators back if Chrome dropped them; a no-op otherwise.
  ensure() {
    return this.serial(async () => {
      const probe = this.authenticatorIds[0];
      if (probe) {
        try {
          await this.send("WebAuthn.getCredentials", { authenticatorId: probe });
          return;
        } catch {}
      }
      await this.rebuild();
    });
  }

  // Leaves the tab with one authenticator per transport, holding the armed
  // passkey or nothing.
  // Disabling first clears whatever Chrome still holds, such as authenticators a
  // previous connection added (a second internal one would be refused).
  async rebuild() {
    await this.send("WebAuthn.disable").catch(() => {});
    await this.send("WebAuthn.enable", { enableUI: false });
    this.authenticatorIds = [];
    const stored = this.armed?.credential;
    // Every rebuild signs a higher counter, a re-add after Chrome dropped it too.
    const credential = stored && { ...stored, signCount: signCountFor(stored.signCount) };
    const options = credential
      ? { ...EMPTY_AUTHENTICATOR, isUserVerified: true, defaultBackupEligibility: credential.backupEligibility, defaultBackupState: credential.backupState }
      : EMPTY_AUTHENTICATOR;
    for (const transport of TRANSPORTS) {
      const { authenticatorId } = await this.send("WebAuthn.addVirtualAuthenticator", { options: { ...options, transport } });
      if (credential) await this.send("WebAuthn.addCredential", { authenticatorId, credential });
      this.authenticatorIds.push(authenticatorId);
    }
  }

  // Arms the tab with one credential; resolves with what the caller may see.
  arm(rawCredential, ttlSeconds) {
    const credential = normalizeCredential(rawCredential);
    const seconds = Math.min(MAX_SECONDS, Math.max(30, Number(ttlSeconds) || DEFAULT_SECONDS));
    return this.serial(async () => {
      this.forget("replaced");
      const armed = { credential, rpId: credential.rpId, userName: credential.userName || "", expiresAt: Date.now() + seconds * 1000, timer: null };
      this.armed = armed;
      try {
        await this.rebuild();
      } catch (err) {
        this.armed = null;
        await this.rebuild().catch(() => {});
        // CDP errors name the problem, never echo the parameters.
        throw fail400(`Chrome rejected the passkey: ${err instanceof Error ? err.message : String(err)}`);
      }
      armed.timer = setTimeout(() => void this.disarm("expired"), seconds * 1000);
      return this.status();
    });
  }

  disarm(outcome) {
    return this.serial(async () => {
      if (!this.forget(outcome)) return;
      // A closed tab needs no authenticators.
      if (outcome !== "closed") await this.rebuild().catch(() => {});
    });
  }

  // Drops the armed passkey, its key included; true if one was armed.
  forget(outcome) {
    const armed = this.armed;
    if (!armed) return false;
    this.armed = null;
    clearTimeout(armed.timer);
    armed.credential = null;
    this.last = { rpId: armed.rpId, userName: armed.userName, outcome, at: new Date().toISOString() };
    return true;
  }

  // { state: "armed", rpId, userName, expiresAt } | { state: "used" | "expired" | "replaced" | "closed", rpId, userName, at } | null
  status() {
    if (this.armed) {
      return { state: "armed", rpId: this.armed.rpId, userName: this.armed.userName, expiresAt: new Date(this.armed.expiresAt).toISOString() };
    }
    return this.last ? { state: this.last.outcome, rpId: this.last.rpId, userName: this.last.userName, at: this.last.at } : null;
  }
}
