import crypto from "node:crypto";

export const DEFAULT_PERIOD = 30;
export const DEFAULT_DIGITS = 6;
export const MIN_REMAINING_MS = 5000;
const DEFAULT_ALGORITHM = "sha1";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function fail400(message) { return Object.assign(new Error(message), { statusCode: 400 }); }

export function decodeBase32(value) {
  const normalized = String(value || "").replace(/[\s=-]/g, "").toUpperCase();
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) throw fail400("TOTP secret is not valid base32");
  let bits = 0;
  let buffer = 0;
  const out = [];
  for (const ch of normalized) {
    buffer = (buffer << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

export function parseOtpAuth(value) {
  const raw = String(value || "").trim();
  if (!raw) throw fail400("TOTP seed is required");
  let secret = raw;
  let algorithm = DEFAULT_ALGORITHM;
  let digits = DEFAULT_DIGITS;
  let period = DEFAULT_PERIOD;
  let issuer = "";
  if (/^otpauth:\/\//i.test(raw)) {
    let uri;
    try { uri = new URL(raw); } catch { throw fail400("TOTP seed is not a valid otpauth URI"); }
    if (uri.protocol.toLowerCase() !== "otpauth:") throw fail400("TOTP seed must use otpauth://");
    if (uri.hostname.toLowerCase() !== "totp") throw fail400("Only otpauth://totp URIs are supported");
    secret = uri.searchParams.get("secret") || "";
    algorithm = (uri.searchParams.get("algorithm") || DEFAULT_ALGORITHM).toLowerCase();
    digits = Number(uri.searchParams.get("digits") || DEFAULT_DIGITS);
    period = Number(uri.searchParams.get("period") || DEFAULT_PERIOD);
    issuer = uri.searchParams.get("issuer") || "";
  }
  if (!["sha1", "sha256", "sha512"].includes(algorithm)) throw fail400("TOTP algorithm must be SHA1, SHA256, or SHA512");
  if (![6, 7, 8].includes(digits)) throw fail400("TOTP digits must be 6, 7, or 8");
  if (!Number.isInteger(period) || period < 1 || period > 86400) throw fail400("TOTP period must be a positive number of seconds");
  const key = decodeBase32(secret);
  if (!key.length) throw fail400("TOTP secret is empty");
  return { key, algorithm, digits, period, issuer };
}

export function totpCode(config, timestampMs = Date.now()) {
  const counter = Math.floor(timestampMs / 1000 / config.period);
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const digest = crypto.createHmac(config.algorithm, config.key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % (10 ** config.digits)).padStart(config.digits, "0");
}

export class TotpSlot {
  constructor(session) {
    this.session = session;
    this.armed = null; // { config, expiresAt, timer, lastCode, lastCounter }
    this.last = null; // { issuer, outcome, at }
  }

  async arm(seed, ttlSeconds) {
    const config = parseOtpAuth(seed);
    const seconds = Math.min(1800, Math.max(30, Number(ttlSeconds) || 600));
    await this.disarm("replaced");
    const expiresAt = Date.now() + seconds * 1000;
    this.armed = { config, expiresAt, timer: setTimeout(() => void this.disarm("expired"), seconds * 1000), lastCode: null, lastCounter: null };
    return this.status();
  }

  async disarm(outcome) {
    const armed = this.armed;
    if (!armed) return;
    this.armed = null;
    clearTimeout(armed.timer);
    this.last = { issuer: armed.config.issuer, outcome, at: new Date().toISOString() };
  }

  async code(now = Date.now()) {
    const armed = this.armed;
    if (!armed) throw Object.assign(new Error("No TOTP is armed for this tab"), { statusCode: 404 });
    if (now >= armed.expiresAt) { await this.disarm("expired"); throw Object.assign(new Error("TOTP has expired"), { statusCode: 410 }); }
    let remaining = armed.config.period * 1000 - (now % (armed.config.period * 1000));
    if (remaining < MIN_REMAINING_MS) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
      now = Date.now();
      if (now >= armed.expiresAt) { await this.disarm("expired"); throw Object.assign(new Error("TOTP has expired"), { statusCode: 410 }); }
    }
    let counter = Math.floor(now / 1000 / armed.config.period);
    let code = totpCode(armed.config, now);
    if (armed.lastCounter === counter && armed.lastCode === code) {
      const waitMs = (counter + 1) * armed.config.period * 1000 - now;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      now = Date.now();
      counter = Math.floor(now / 1000 / armed.config.period);
      code = totpCode(armed.config, now);
    }
    armed.lastCounter = counter;
    armed.lastCode = code;
    return code;
  }

  status() {
    if (this.armed) return { state: "armed", expiresAt: new Date(this.armed.expiresAt).toISOString(), period: this.armed.config.period, digits: this.armed.config.digits };
    return this.last ? { state: this.last.outcome, at: this.last.at } : null;
  }
}

// In-page (isolated world, serialized with toString): the page's one-time-code
// entry for a code of `length` characters. Either `length` single-character
// boxes sharing a container, or the best-scoring single text field. Registers
// the chosen inputs as refs "bbotp<i>" for the driver; returns null if none.
export function pageFindOtpFields(length) {
  const roots = [document];
  const closedOf = globalThis.__bbClosedOf;
  for (let i = 0; i < roots.length && roots.length < 200; i++) {
    for (const el of roots[i].querySelectorAll("*")) {
      const shadow = el.shadowRoot || closedOf?.get(el);
      if (shadow) roots.push(shadow);
    }
  }
  const typeOf = (el) => (el.getAttribute("type") || "text").toLowerCase();
  const usable = (el) => {
    if (el.disabled || el.readOnly || !["text", "tel", "number", "password"].includes(typeOf(el))) return false;
    if (!el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  };
  const inputs = roots.flatMap((root) => Array.from(root.querySelectorAll("input"))).filter(usable);
  const register = (els, kind) => {
    if (!(globalThis.__bbRefs instanceof Map)) globalThis.__bbRefs = new Map();
    els.forEach((el, i) => globalThis.__bbRefs.set(`bbotp${i}`, el));
    return { kind, count: els.length };
  };

  const singles = inputs.filter((el) => el.maxLength === 1);
  for (const el of singles) {
    for (let node = el.parentElement, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
      const group = singles.filter((candidate) => node.contains(candidate));
      if (group.length === length) return register(group, "split");
      if (group.length > length) break;
    }
  }

  const OTP = /one.?time|otp|totp|2fa|mfa|two.?factor|second.?factor|verification|verify|passcode|security.?code|authenticat|auth.?code|token|\bcode\b/;
  const NOT_OTP = /e-?mail|user|login|search|phone|zip|postal|coupon|promo|voucher|captcha|card|cvc|cvv|iban/;
  const hint = (el) => [
    el.getAttribute("autocomplete"), el.getAttribute("name"), el.id, el.getAttribute("aria-label"), el.getAttribute("placeholder"),
    ...Array.from(el.labels || []).map((label) => label.textContent),
    ...(el.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => (id && el.ownerDocument.getElementById(id)?.textContent) || ""),
  ].join(" ").toLowerCase();
  let best = null;
  for (const el of inputs) {
    const h = hint(el);
    const oneTimeCode = (el.getAttribute("autocomplete") || "").toLowerCase() === "one-time-code";
    const mode = (el.getAttribute("inputmode") || "").toLowerCase();
    let score = oneTimeCode ? 100 : 0;
    if (OTP.test(h)) score += 50;
    if (!oneTimeCode && NOT_OTP.test(h)) score -= 100;
    if (typeOf(el) === "password" && !OTP.test(h)) score -= 100;
    if (["numeric", "decimal"].includes(mode) || ["tel", "number"].includes(typeOf(el))) score += 10;
    if (el.maxLength === length) score += 20;
    if (el.maxLength > 0 && el.maxLength < length) score -= 100;
    if (score >= 30 && (!best || score > best.score)) best = { el, score };
  }
  return best ? register([best.el], "single") : null;
}

// Types `code` into the page's one-time-code field(s) with real input events.
// The result never contains the code.
export async function fillOneTimeCode(driver, code) {
  const found = await driver.run(pageFindOtpFields, code.length);
  if (!found) return { filled: false, fields: 0, reason: "No one-time-code field found on the page" };
  const refs = Array.from({ length: found.count }, (_, i) => `bbotp${i}`);
  const read = async () => {
    const values = [];
    for (const ref of refs) values.push((await driver.locate(ref))?.value ?? "");
    return values.join("").replace(/[\s-]/g, "");
  };
  const typeInto = async (ref, text) => {
    if (!(await driver.click(ref))) return false;
    await driver.clearFocused(ref);
    for (const ch of text) await driver.typeChar(ch);
    return true;
  };
  const unreachable = { filled: false, fields: refs.length, reason: "The one-time-code field is not reachable" };
  // One click: a single field, or split boxes that move focus along as digits arrive.
  if (!(await typeInto(refs[0], code))) return unreachable;
  if (found.kind === "split" && (await read()) !== code) {
    // Boxes that do not advance by themselves, or held stale digits: one box at a time.
    for (let i = 0; i < refs.length; i++) {
      if (!(await typeInto(refs[i], code[i]))) return unreachable;
    }
  }
  if ((await read()) !== code) {
    return { filled: false, fields: refs.length, reason: "The one-time-code field did not keep the typed code" };
  }
  return { filled: true, fields: refs.length };
}
