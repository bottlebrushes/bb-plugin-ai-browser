// Captcha solving for AI Browser goals. The browser-use agent (agent.py) is told
// never to touch captcha widgets; before each of its steps the daemon's /goalStep
// hands any unsolved one that is showing to `handleCaptcha`.
// Everything happens in this browser: no third-party solving service.
//
// Per widget:
// 1. Free steps, no model: wait (managed Turnstile and Cloudflare interstitials
//    often pass on their own), then click the checkbox like a person.
// 2. A separate Claude Opus session takes over: its own conversation with a
//    fresh screenshot of the widget every turn, acting through click, drag,
//    type, and wait tools until the widget passes or it gives up. Covers image
//    grids, point and drag puzzles, sliders, Arkose, and anything new.
//
// Reads inside captcha frames run in the driver's isolated world.
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { ask } from "./claude.js";

// Frames of captcha widgets: kept out of the driver's snapshot, handled here.
export const CAPTCHA_FRAMES = /challenges\.cloudflare\.com|google\.com\/recaptcha|recaptcha\.net\/recaptcha|hcaptcha\.com|arkoselabs\.com|funcaptcha\.com|(?:captcha|token)\.awswaf\.com|awswaf|(?:cdn\.)?[a-z0-9-]+\.threat-mitigation\.aws\.amazon\.com|js\.stripe\.com\/.*hcaptcha|stripethirdparty-srv\/assets\/.*HCaptcha/i;

// Per captcha; the goal clock (maxSeconds) stops while one is solved.
export const CAPTCHA_SECONDS = 300;
const SOLVER_MODEL = "claude-opus-5-5";
const MAX_SOLVER_TURNS = 20;
const SCREENSHOTS_KEPT = 2; // older screenshots in the solver's history become text
const INTERSTITIAL_TITLE = /just a moment|attention required/i;
const CHECKBOX_WAIT_MS = 10000; // risk analysis behind a checkbox can take a while

const rand = (min, max) => min + Math.random() * (max - min);
const pause = (min, max) => sleep(Math.round(rand(min, max)));
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const PX_HOLD_MS = 10000;
const captchaDebugDir = () => process.env.CAPTCHA_DEBUG_DUMP === "1" ? "/tmp/captcha-debug" : "";

async function dumpCaptchaShot(session, shot, turn) {
  const debugDir = captchaDebugDir();
  if (!debugDir) return;
  try {
    await mkdir(debugDir, { recursive: true });
    await Promise.all([
      writeFile(`${debugDir}/${turn}.png`, Buffer.from(shot.data, "base64")),
      writeFile(`${debugDir}/${turn}.json`, JSON.stringify({
        targetId: session.targetId,
        cdpSessionId: null,
        targetInfo: shot.targetInfo,
        clip: shot.clip,
        cdpClip: shot.cdpClip,
        viewport: shot.viewport,
        visualViewport: shot.visualViewport,
        screenshot: shot.size,
        capturedAt: new Date().toISOString(),
      }, null, 2)),
    ]);
    console.log(`[captcha-trace] dumped solver image turn=${turn} path=${debugDir}/${turn}.png target=${session.targetId}`);
  } catch (err) {
    console.log(`[captcha-trace] solver image dump failed turn=${turn} err=${err?.message || err}`);
  }
}


// ---------------------------------------------------------------------------
// In-frame functions (isolated world; serialized, so self-contained).

function pageCheckbox(selector) {
  const el = document.querySelector(selector)
    || (selector === "#checkbox" && document.querySelector('iframe[src*="#frame=checkbox"]'));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, checked: el.getAttribute("aria-checked") === "true" };
}
// PerimeterX's Walmart challenge uses same-origin-looking iframe URLs and
// randomizes all selectors. Identify it by its stable copy and role instead.
function pagePxFrameState() {
  const shown = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const button = [...document.querySelectorAll("[role='button'], button, [tabindex]")]
    .find((el) => shown(el) && /press\s*&?\s*hold/i.test(el.textContent || ""));
  const text = document.body?.innerText || "";
  const challenge = /press\s*&?\s*hold|human challenge requires verification/i.test(text) && Boolean(button);
  if (!button) return { challenge, button: null, text };
  const r = button.getBoundingClientRect();
  return { challenge, button: { x: r.left, y: r.top, w: r.width, h: r.height }, text };
}

function pagePxPageState() {
  const host = document.querySelector("#px-captcha");
  const text = document.body?.innerText || "";
  const prompt = /activate and hold|robot or human|human challenge requires verification/i.test(text);
  return { challenge: Boolean(host && prompt), host: Boolean(host), prompt, text };
}

// State at a top-page point occupied by a captcha frame. A consent banner is
// deliberately recognized here rather than in the frame: cross-origin widget
// documents cannot see the banner that covers their iframe.
function pagePointState({ x, y, captchaPattern }) {
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== "none"
      && s.visibility !== "hidden" && s.opacity !== "0";
  };
  const mark = (el) => {
    const attrs = [
      el.id,
      el.className && typeof el.className === "string" ? el.className : "",
      el.getAttribute?.("data-testid"),
      el.getAttribute?.("data-cy"),
      el.getAttribute?.("aria-label"),
    ].join(" ");
    return /cookiebot|cybot|onetrust|trustarc|truste|truendo|didomi|usercentrics/i.test(attrs);
  };
  const hit = document.elementFromPoint(x, y);
  const stack = document.elementsFromPoint(x, y);
  const captcha = new RegExp(captchaPattern, "i");
  // elementFromPoint is the actual topmost hit. Do not mark a widget merely
  // because its iframe is somewhere underneath an unrelated overlay.
  let widget = Boolean(hit?.tagName === "IFRAME"
    && captcha.test(hit.src || hit.getAttribute("src") || ""));
  let consent = null;
  for (const el of stack) {
    let node = el;
    while (node && node !== document.documentElement) {
      if (mark(node) && visible(node)) {
        consent ||= node;
        break;
      }
      node = node.parentElement;
    }
  }
  if (!consent && hit) {
    let node = hit;
    while (node && node !== document.documentElement) {
      if (node.getAttribute?.("role") === "dialog"
        && /cookies?|consent|privacy/i.test(node.textContent || "")
        && visible(node)) {
        consent = node;
        break;
      }
      node = node.parentElement;
    }
  }
  if (!consent) return { widget, consent: null };

  // Prefer the smallest-consent action. The point is returned so the caller
  // can use real CDP input instead of DOM .click(), preserving browser input
  // semantics and avoiding page-visible synthetic calls.
  const buttons = [
    consent.matches?.("button, [role='button'], input[type='button'], input[type='submit']") ? consent : null,
    ...consent.querySelectorAll(
      "button, [role='button'], input[type='button'], input[type='submit']"
    ),
  ].filter(Boolean).filter(visible);
  const rank = (el) => {
    const text = (el.innerText || el.textContent || el.value || "").trim().replace(/\s+/g, " ");
    if (/^use necessary cookies only$/i.test(text)) return 100;
    if (/^(?:only )?(?:necessary|essential|strictly necessary) cookies?$/i.test(text)) return 95;
    if (/^(?:reject|deny|refuse)(?: all)?$/i.test(text)) return 90;
    if (/(?:necessary|essential|strictly necessary|reject all|deny all|refuse all)/i.test(text)) return 80;
    if (/(?:reject|deny|refuse|do not accept|don't accept|continue without (?:accepting|consent))/i.test(text)) return 70;
    return 0;
  };
  let button = null;
  let best = 0;
  for (const el of buttons) {
    const score = rank(el);
    if (score <= best) continue;
    const r = el.getBoundingClientRect();
    button = { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (el.innerText || el.textContent || el.value || "").trim() };
    best = score;
  }
  return { widget, consent: { button } };
}

// reCAPTCHA challenge frame: is a challenge showing, or has Google refused this browser?
function pageRecaptchaChallenge() {
  const shown = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const refusal = /automated queries|try again later/i.exec(document.body?.innerText || "");
  return {
    open: shown(document.querySelector("#rc-imageselect")) || shown(document.querySelector("#audio-response")),
    refused: refusal ? (document.querySelector(".rc-doscaptcha-body")?.textContent || refusal[0]).trim() : "",
  };
}

// hCaptcha challenge frame: a task showing, or an explicit service error.
function pageHcaptchaChallenge() {
  const shown = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const text = (document.body?.innerText || "").trim().replace(/\s+/g, " ");
  const prompt = [...document.querySelectorAll(".prompt-text, h2")].some(shown);
  const task = prompt && ([...document.querySelectorAll(".task-image")].some(shown) || [...document.querySelectorAll("canvas")].some(shown));
  // hCaptcha can leave a challenge iframe alive after its API returns an
  // error. Treat that as terminal evidence instead of showing Opus a clipped
  // grey overlay and making it wait until its turn budget expires.
  const error = !task && /please try again|unable to load|error loading|temporarily unavailable/i.test(text)
    ? text.slice(0, 240)
    : "";
  return { open: task, error, text: text.slice(0, 240) };
}
// AWS WAF CAPTCHA state. The challenge is commonly an OOPIF from captcha.awswaf.com
// inside an aws-waf-captcha-container, but some integrations render the prompt
// through a shadow root. Tokens are exposed as a hidden aws-waf-token field or
// cookie once the challenge has passed.
function pageAwsWafState() {
  const shown = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const text = document.body?.innerText || "";
  const token = [...document.querySelectorAll(
    'input[name="aws-waf-token"], textarea[name="aws-waf-token"], [data-aws-waf-token]'
  )].some((el) => String(el.value || el.getAttribute("data-aws-waf-token") || "").trim());
  const cookie = /(?:^|;\s*)aws-waf-token=[^;]+/.test(document.cookie || "");
  const marker = [...document.querySelectorAll(
    '#captcha-container, .amzn-captcha-modal, .amzn-captcha-modal-title, [id*="awswaf" i], [class*="awswaf" i], [id*="aws-waf" i], [class*="aws-waf" i], iframe[src*="awswaf" i], iframe[src*="threat-mitigation.aws.amazon.com" i]'
  )].some(shown);
  const prompt = /let['’]s confirm you are human|making sure it['’]?s you|enter the characters|captcha entry is incorrect|choose all the (?:bags|chairs)|incorrect\. please try again/i.test(text);
  return { challenge: marker || prompt, passed: token || cookie };
}



function pageAwsWafBegin() {
  const shown = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const el = [...document.querySelectorAll("button, [role='button'], input[type='button']")]
    .find((node) => shown(node) && /^begin$/i.test(node.textContent?.trim() || node.value || ""));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

function pageTurnstileToken() {
  return [...document.querySelectorAll('[name="cf-turnstile-response"]')].some((el) => el.value);
}

// Turnstile widget frame: does it show its success banner? The widget UI sits
// in a closed shadow root on <body>, resolved into this world beforehand. All
// of its states are role="alert" boxes: the checkbox holds a label and input,
// the failure, expiry, and error banners offer a link (Troubleshoot, Refresh),
// and only the success banner is a bare icon (the check mark) and text.
function pageTurnstileSuccess() {
  const root = globalThis.__bbClosedOf?.get(document.body) || document.body?.shadowRoot || document;
  const shown = (el) => {
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
  };
  return [...root.querySelectorAll('[role="alert"]')].some((el) => shown(el)
    && !el.querySelector("a, button, input, label")
    && [...el.querySelectorAll("svg")].some(shown)
    && el.textContent.trim() !== "");
}

// In-page image-grid captchas: a modal in the top document with a prompt, a
// grid of selectable image tiles, and a Verify button. Binance's "BCaptcha"
// renders exactly this in the page itself (no widget frame), so no
// frame-based probe can see it; the page DOM is the only evidence. The
// generic branch also covers other sites that put a tile grid in an element
// named like a captcha.
function pageImageGridState() {
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };
  // Real visibility, not just CSS: widget banners slide out of their modal
  // (bottom: -48px) and keep a layout box while nothing paints there.
  const shown = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (r.width <= 0 || r.height <= 0) return false;
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return false;
    const x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
    const y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit && (hit === el || el.contains(hit)));
  };
  const named = (sel) => [...document.querySelectorAll(sel)].filter(shown);
  let modal = named(".bcap-modal, .bs-modal, .bs-checkbox-modal")[0] || null;
  if (!modal) {
    // Other vendors: a captcha-named container that looks like a modal (not a
    // page wrapper) and holds a grid of similarly sized image tiles plus a
    // Verify/Submit control.
    modal = named('[class*="captcha" i], [id*="captcha" i], [class*="bcap" i], [id*="bcap" i]')
      .find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 200 || r.width > 900 || r.width * r.height > innerWidth * innerHeight * 0.6) return false;
        if (!/verify|submit|confirm/i.test(el.textContent || "")) return false;
        const tiles = [...el.querySelectorAll('img, canvas, [style*="background-image"]')]
          .map((t) => t.getBoundingClientRect()).filter((b) => b.width >= 40 && b.height >= 40 && b.width <= 300);
        if (tiles.length < 6) return false;
        const median = tiles.map((b) => b.width).sort((a, b) => a - b)[Math.floor(tiles.length / 2)];
        return tiles.filter((b) => Math.abs(b.width - median) <= median * 0.4).length >= 6;
      }) || null;
  }
  // A widget that exists but has not painted yet (sliding/zooming in, or a
  // grid page swapping) is still evidence that a puzzle is coming: callers
  // wait for it instead of letting the agent act on the page behind it.
  const present = Boolean(document.querySelector(".bcapc-popup, .bcap-modal, .bs-modal, .bs-checkbox-modal, .bcap-image-table"));
  if (!modal) return { present, shown: false, challenge: false, kind: "", cells: [] };
  const text = (modal.innerText || "").replace(/\s+/g, " ").trim();
  const promptEl = modal.querySelector(".bcap-text-message-title, .bcap-text-message-title2, .bs-title");
  const promptText = [...modal.querySelectorAll(".bcap-text-message-title, .bcap-text-message-title2, .bs-title")]
    .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" ");
  const cells = named(".bcap-image-cell-container, .bcap-image-table .bcap-image-cell")
    .map((el) => ({
      ...box(el),
      id: el.getAttribute("_id") || "",
      selected: /(?:^|\s)selected(?:\s|$)/.test(el.className || ""),
    }));
  const verifyEl = named(".bcap-verify-button, button, [role='button'], a")
    .filter((el) => modal.contains(el))
    .find((el) => /^(?:verify|submit|confirm|next|continue)$/i.test((el.textContent || "").trim()));
  const refreshEl = named(".bcap-icon-refresh, [class*='refresh' i]").filter((el) => modal.contains(el))[0] || null;
  // Binance parks its result strips at bottom: -48px and slides them in
  // (bottom: 0) on verify. Painted-hit testing alone can miss the slid-in
  // strip when the footer draws over it, so also accept a strip whose offset
  // is back inside the modal.
  const stripShown = (sel) => {
    const el = modal.querySelector(sel);
    if (!el) return false;
    if (shown(el)) return true;
    const bottom = parseFloat(getComputedStyle(el).bottom);
    return Number.isFinite(bottom) && bottom > -1 && el.getClientRects().length > 0;
  };
  const success = stripShown(".bcap-success-message, [class*='success-message' i]");
  const error = stripShown(".bcap-error-message, [class*='error-message' i]");
  const slider = named(".bs-slide-container, .bs-slide-thumb").filter((el) => modal.contains(el))[0] || null;
  const checkbox = named(".bs-checkbox-box").filter((el) => modal.contains(el))[0] || null;
  const grid = modal.querySelector(".bcap-image-table-container, .bcap-image-table");
  const tiles = cells.length || grid
    ? null
    : [...modal.querySelectorAll('img, canvas, [style*="background-image"]')]
      .filter((el) => el.getBoundingClientRect().width >= 40).length;
  const kind = (cells.length || grid || (tiles && tiles >= 6)) ? "image" : slider ? "slider" : checkbox ? "checkbox" : "";
  return {
    present: true,
    shown: true,
    challenge: Boolean(kind) && !success,
    kind,
    prompt: promptText.slice(0, 140) || (promptEl ? promptEl.textContent.trim().slice(0, 140) : ""),
    text: text.slice(0, 240),
    cells,
    verify: verifyEl ? box(verifyEl) : null,
    refresh: refreshEl ? box(refreshEl) : null,
    checked: Boolean(checkbox && (checkbox.className || "").includes("success")),
    success,
    error,
    region: box(modal),
  };
}

const imageGridState = (driver, unit) => driver.run(pageImageGridState, null, 6000, unit).catch(() => null);
export { pageImageGridState };

// Binance animates its modal in (scale/slide) and swaps the grid between
// rounds, so a single probe can catch a zero-sized or mid-animation box. Wait
// for a settled, full-size region before measuring or screenshotting it.
async function settledImageGrid(driver, min = 200, ms = 3000) {
  const end = Date.now() + ms;
  let previous = null;
  let last = null;
  while (true) {
    const state = await imageGridState(driver, driver.units[0]);
    last = state;
    const region = state?.region;
    const sized = Boolean(state?.shown && region && region.w >= min && region.h >= min);
    const same = sized && previous
      && previous.x === region.x && previous.y === region.y
      && previous.w === region.w && previous.h === region.h;
    previous = sized ? region : null;
    if (same) return state;
    if (Date.now() > end) return last?.shown ? last : null;
    await sleep(150);
  }
}
export { settledImageGrid };

// Screenshot clip (viewport px) for a widget box, or the whole viewport when
// the box is missing or degenerate. A widget that is still animating in must
// never be reported as off screen: the solver would abort before it settled.
function widgetClip(box, vw, vh, margin) {
  const usable = box && box.w >= 20 && box.h >= 20;
  if (!usable) return { x: 0, y: 0, w: vw, h: vh };
  const x = clamp(box.x - margin, 0, vw);
  const y = clamp(box.y - margin, 0, vh);
  const clip = {
    x,
    y,
    w: clamp(box.x + box.w + margin, 0, vw) - x,
    h: clamp(box.y + box.h + margin, 0, vh) - y,
  };
  // Scrolled or animated entirely out of the viewport: fall back to the whole
  // viewport rather than aborting the solve on a zero-area capture.
  if (clip.w < 20 || clip.h < 20) return { x: 0, y: 0, w: vw, h: vh };
  // A box that is only a sliver on screen (Binance slides its modal and its
  // grid pages in from outside the viewport) would hand Opus a cut-off widget.
  // Capture the whole viewport instead; toPage() still maps coordinates right.
  const visible = Math.max(0, Math.min(box.x + box.w, vw) - Math.max(box.x, 0))
    * Math.max(0, Math.min(box.y + box.h, vh) - Math.max(box.y, 0));
  if (visible < box.w * box.h * 0.6) return { x: 0, y: 0, w: vw, h: vh };
  return clip;
}
export { widgetClip };

// In-page image-grid captchas sit in the top document, so their own controls
// must stay out of the agent's snapshot: captcha.js drives them, and a stray
// "Verify" click from the agent would submit a half-selected grid.
const CAPTCHA_DOM_SELECTOR = ".bcapc-popup, .bcap-modal, .bcapc-app-embed, .bs-modal, .bs-checkbox-modal";
export { CAPTCHA_DOM_SELECTOR };

// ---------------------------------------------------------------------------
// Frames and input.
function pageFocusCaptcha(target) {
  const el = globalThis.__bbRefs?.get(target);
  if (!el) return false;
  const focusEl = el.tagName === "SELECT"
    ? el
    : (el.querySelector?.("select") || (el.matches?.("label[for]") ? document.getElementById(el.htmlFor) : null) || el);
  focusEl.focus({ preventScroll: true });
  return focusEl.ownerDocument.activeElement === focusEl;
}


function frameRole(url = "") {
  if (/challenges\.cloudflare\.com/.test(url)) return "turnstile";
  if (/\/recaptcha\/(?:api2|enterprise)\/anchor/.test(url)) return "anchor";
  if (/\/recaptcha\/(?:api2|enterprise)\/bframe/.test(url)) return "bframe";
  // Stripe's hosted checkbox document can be served from either
  // stripethirdparty-srv or js.stripe.com. It may be the challenge itself
  // (not a separate hcaptcha.com frame) after the invisible checkbox opens.
  if (/(?:stripethirdparty-srv\/assets\/.*\/HCaptcha\.html|js\.stripe\.com\/.*hcaptcha)/i.test(url)) {
    return /[#&?](?:frame|type)=challenge(?:[#&?]|$)|\/challenge(?:[/?#]|$)/i.test(url)
      ? "hchallenge"
      : "hcheckbox";
  }
  if (/hcaptcha\.com\/.*[#&]frame=challenge(?:[#&]|$)/.test(url)) return "hchallenge";
  if (/hcaptcha\.com\/.*[#&]frame=checkbox(?:-invisible)?(?:[#&]|$)/.test(url)) return "hcheckbox";
  if (/arkoselabs\.com|funcaptcha\.com/.test(url)) return "arkose";
  if (/(?:captcha|token)\.awswaf\.com|awswaf|threat-mitigation\.aws\.amazon\.com/i.test(url)) return "awswaf";
  return null;
}
export { frameRole };
// Invisible reCAPTCHA v3/Enterprise anchors are token plumbing, not an
// interactive puzzle. Keep them out of frame visibility/action checks so a
// goal cannot scroll to or click the badge while the site's execute promise
// is bootstrapping. A visible bframe is still considered below when Google
// actually opens a challenge.
const invisibleRecaptchaAnchor = (url = "") =>
  frameRole(url) === "anchor" && param(url, "size").toLowerCase() === "invisible";

export { invisibleRecaptchaAnchor };

 

const unitKey = (unit) => `${unit.sessionId || ""}|${unit.frameId}`;

function param(url, name) {
  const m = new RegExp(`[?&#]${name}=([^&#]*)`).exec(url || "");
  return m ? decodeURIComponent(m[1]) : "";
}

// Widget frames pushed off-page (top: -10000px) are hidden, not scrolled past.
async function visibleFrames(session, driver, units) {
  const metrics = await session.sendCdp("Page.getLayoutMetrics").catch(() => null);
  const pageY = metrics?.cssVisualViewport?.pageY || 0;
  const out = [];
  for (const unit of units) {
    if (!unit.captcha) continue;
    const role = frameRole(unit.url);
    const off = await driver.frameOffset(unit, new Map()).catch((err) => {
      console.log(`[captcha-trace] frame-offset-failed role=${role || "other"} frame=${unit.frameId} session=${unit.sessionId || ""} owner=${unit.ownerSessionId || ""} err=${err?.message || err}`);
      return null;
    });
    if (!off || off.w < 20 || off.h < 20 || off.y + pageY < -1000 || off.x < -1000) continue;
    console.log(`[captcha-trace] frame role=${role || "other"} id=${unit.frameId} off=${off.x},${off.y},${off.w},${off.h}`);
    out.push({ role, unit, off });
  }
  return out;
}

// PerimeterX challenge iframes are often served from the page's own origin,
// so URL-based frame classification cannot see them. Probe their stable text.
async function visiblePxFrames(driver, units) {
  const out = [];
  for (const unit of units) {
    if (!unit.frameId) continue;
    const state = await inFrame(driver, unit, pagePxFrameState, null, 4000).catch(() => null);
    if (!state?.challenge || !state.button) continue;
    const off = await driver.frameOffset(unit, new Map()).catch(() => null);
    if (!off || off.w < 20 || off.h < 20 || off.x < -1000 || off.y < -1000) continue;
    out.push({ role: "px", unit, off, state });
  }
  return out;
}

// A frame can have a healthy document while its iframe is below the fold or
// hidden behind a consent banner. Only the frame's centre is actionable here;
// the agent remains responsible for scrolling to widgets farther down the page.
async function framePointState(driver, frame) {
  const off = await driver.frameOffset(frame.unit, new Map()).catch(() => null);
  if (!off || off.w < 20 || off.h < 20) return { actionable: false, consent: null };
  const { vw, vh } = driver.viewport();
  const x = off.x + off.w / 2;
  const y = off.y + off.h / 2;
  // Stripe nests the real hCaptcha document under a plain js.stripe.com
  // iframe. At the widget centre, the top-page hit is therefore the wrapper,
  // not an iframe whose src matches CAPTCHA_FRAMES. The frame's own URL and
  // visible box are authoritative here; otherwise the nested checkbox/modal
  // is perpetually reported as non-actionable.
  if (frame.role === "hcheckbox" || frame.role === "hchallenge" || frame.role === "turnstile") {
    // Turnstile's managed challenge iframe can be painted through a page-owned
    // wrapper, so elementFromPoint() may report the wrapper instead of the
    // iframe even while the widget is visibly on top. Its frame URL and
    // measured box are authoritative; retain the consent probe so a cookie
    // banner still prevents real input.
    const state = await driver.run(pagePointState, {
      x, y, captchaPattern: CAPTCHA_FRAMES.source,
    }, 4000).catch(() => null);
    return {
      ...(state || {}),
      widget: true,
      consent: state?.consent || null,
      actionable: !state?.consent,
      off, x, y,
    };
  }
  const state = await driver.run(pagePointState, {
    x, y, captchaPattern: CAPTCHA_FRAMES.source,
  }, 4000).catch(() => null);
  if (!state) return { actionable: false, consent: null };
  return { ...state, actionable: Boolean(state.widget && !state.consent), off, x, y };
}

async function actionableCaptchaFrames(driver, frames) {
  const out = [];
  for (const frame of frames) {
    const state = await framePointState(driver, frame);
    if (state.consent) return { frames: out, consent: state.consent };
    if (state.actionable) out.push({ ...frame, off: state.off });
  }
  return { frames: out, consent: null };
}

export { framePointState };

async function freshFrame(session, driver, role, match = () => true) {
  const frames = await visibleFrames(session, driver, await driver.frameUnits());
  return frames.find((f) => f.role === role && match(f.unit)) || null;
}

// Wheel-scroll until the rect's centre (frame-relative) is inside the viewport, then click it.
async function clickInFrame(driver, unit, getRect) {
  for (let i = 0; i < 10; i++) {
    const off = await driver.frameOffset(unit, new Map()).catch(() => null);
    const rect = off && (await getRect(off));
    if (!rect) return false;
    const { vw, vh } = driver.viewport();
    const x = off.x + rect.x;
    const y = off.y + rect.y;
    const cy = y + rect.h / 2;
    if (cy >= 40 && cy <= vh - 40) {
      await driver.clickAt(x + rect.w * rand(0.3, 0.7), y + rect.h * rand(0.3, 0.7));
      return true;
    }
    await driver.moveTo(clamp(x + rect.w / 2, 20, vw - 20), vh / 2);
    await driver.wheel(clamp(cy - vh / 2, -vh * 0.8, vh * 0.8));
    await pause(150, 260);
  }
  return false;
}

const inFrame = (driver, unit, fn, arg = null, timeoutMs = 8000) => driver.run(fn, arg, timeoutMs, unit);

async function waitFor(ctx, check, ms, every = 400) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(every, undefined, { signal: ctx.signal });
  }
}

async function turnstileToken(driver, units) {
  for (const unit of units) {
    if (unit.captcha) continue;
    if (await inFrame(driver, unit, pageTurnstileToken, null, 4000).catch(() => false)) return true;
  }
  return false;
}

async function turnstileShowsSuccess(driver, unit) {
  await driver.resolveClosedShadowRoots(unit).catch(() => {});
  return Boolean(await inFrame(driver, unit, pageTurnstileSuccess, null, 4000).catch(() => false));
}

// First visible Turnstile widget that has not passed, else null. A widget has
// passed once the page holds a token in its response field or the widget shows
// its success banner: sites rendering with `response-field: false` keep the
// token in script only, and the widget stays on screen after it passes.
async function unsolvedTurnstile(driver, frames, units) {
  const widgets = frames.filter((f) => f.role === "turnstile");
  if (!widgets.length || (await turnstileToken(driver, units))) return null;
  for (const f of widgets) {
    if (!(await turnstileShowsSuccess(driver, f.unit))) return f;
  }
  return null;
}

async function titleNow(session) {
  const info = await session.sendCdp("Target.getTargetInfo", { targetId: session.targetId }).catch(() => null);
  return info?.targetInfo?.title ?? "";
}

// ---------------------------------------------------------------------------
// Free steps. Each returns true once the widget has passed.

async function clickTurnstile(driver, unit) {
  // The checkbox sits at the widget's left edge, vertically centred.
  return clickInFrame(driver, unit, (off) => ({ x: Math.min(30, off.w * 0.12) - 8, y: off.h / 2 - 8, w: 16, h: 16 }));
}

async function freeCloudflare(ctx, session, driver, found, task, log) {
  if (await waitFor(ctx, task.passed, 8000)) {
    log.push("interstitial cleared on its own");
    return true;
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    const frame = await freshFrame(session, driver, "turnstile");
    if (!frame) {
      if (await waitFor(ctx, task.passed, 4000)) return true;
      continue;
    }
    await clickTurnstile(driver, frame.unit);
    log.push(`clicked challenge checkbox (attempt ${attempt})`);
    if (await waitFor(ctx, task.passed, 12000)) return true;
  }
  return false;
}

async function freeTurnstile(ctx, session, driver, found, task, log) {
  if (await waitFor(ctx, task.passed, 5000)) {
    log.push("widget passed on its own");
    return true;
  }
  const frame = await freshFrame(session, driver, "turnstile", (u) => u.frameId === found.unit.frameId) || await freshFrame(session, driver, "turnstile");
  if (!frame) return false;
  await clickTurnstile(driver, frame.unit);
  log.push("clicked Turnstile checkbox");
  return Boolean(await waitFor(ctx, task.passed, 10000));
}

async function freeRecaptcha(ctx, session, driver, found, task, log) {
  if (!found.anchor || found.bframe) return false;
  await clickInFrame(driver, found.anchor.unit, async () => inFrame(driver, found.anchor.unit, pageCheckbox, "#recaptcha-anchor", 4000));
  log.push("clicked reCAPTCHA checkbox");
  const challenge = async () => {
    const frame = await freshFrame(session, driver, "bframe", (u) => param(u.url, "k") === param(found.anchor.unit.url, "k"));
    return frame && (await inFrame(driver, frame.unit, pageRecaptchaChallenge, null, 4000).catch(() => null))?.open;
  };
  return (await waitFor(ctx, async () => (await task.passed()) ? "passed" : (await challenge()) ? "challenge" : null, CHECKBOX_WAIT_MS)) === "passed";
}

async function freeHcaptcha(ctx, session, driver, found, task, log) {
  if (!found.checkbox || found.challenge) return false;
  const cb = await inFrame(driver, found.checkbox.unit, pageCheckbox, "#checkbox", 4000).catch((err) => {
    console.log(`[captcha-trace] checkbox-read-failed frame=${found.checkbox.unit.frameId} err=${err?.message || err}`);
    return null;
  });
  console.log(`[captcha-trace] checkbox frame=${found.checkbox.unit.frameId} rect=${cb ? `${cb.x},${cb.y},${cb.w},${cb.h}` : "null"}`);
  const clicked = cb && await clickInFrame(driver, found.checkbox.unit, async () => cb);
  log.push(`clicked hCaptcha checkbox=${Boolean(clicked)}`);
  const challenge = async () => {
    const frame = await freshFrame(session, driver, "hchallenge");
    return frame && inFrame(driver, frame.unit, pageHcaptchaChallenge, null, 4000).catch(() => false);
  };
  return (await waitFor(ctx, async () => (await task.passed()) ? "passed" : (await challenge()) ? "challenge" : null, CHECKBOX_WAIT_MS)) === "passed";
}

async function freeAwsWaf(ctx, session, driver, found, task, log) {
  const unit = driver.units[0];
  const clicked = await clickInFrame(driver, unit, async () => inFrame(driver, unit, pageAwsWafBegin, null, 4000).catch(() => null));
  if (clicked) {
    log.push("clicked AWS WAF Begin");
    await pause(500, 900);
  }
  return false;
}

async function pressAndHold(session, driver, frame, durationMs = PX_HOLD_MS, signal) {
  const rect = frame.state?.button || await inFrame(driver, frame.unit, pagePxFrameState, null, 4000)
    .then((state) => state?.button).catch(() => null);
  const off = await driver.frameOffset(frame.unit, new Map()).catch(() => null);
  if (!rect || !off) return false;
  const { vw, vh } = driver.viewport();
  const x = clamp(off.x + rect.x + rect.w / 2, 1, vw - 1);
  const y = clamp(off.y + rect.y + rect.h / 2, 1, vh - 1);
  await driver.moveTo(x, y);
  await session.sendCdp("Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1,
  });
  try {
    const end = Date.now() + durationMs;
    while (Date.now() < end) {
      await sleep(Math.min(450, end - Date.now()), undefined, { signal });
      await session.sendCdp("Input.dispatchMouseEvent", {
        type: "mouseMoved", x: x + rand(-1, 1), y: y + rand(-1, 1), button: "left", buttons: 1,
      });
    }
  } finally {
    await session.sendCdp("Input.dispatchMouseEvent", {
      type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1,
    }).catch(() => {});
    driver.mouse = { x, y };
  }
  return true;
}

async function freePx(ctx, session, driver, found, task, log) {
  const frames = await visiblePxFrames(driver, await driver.frameUnits());
  const ordered = [
    ...frames.filter((f) => found.unit && unitKey(f.unit) === unitKey(found.unit)),
    ...frames.filter((f) => !found.unit || unitKey(f.unit) !== unitKey(found.unit)),
  ].slice(0, 3);
  for (const frame of ordered) {
    if (!await pressAndHold(session, driver, frame, PX_HOLD_MS, ctx.signal)) continue;
    log.push("pressed and held PerimeterX challenge button");
    if (await waitFor(ctx, task.passed, 15000)) return true;
  }
  return false;
}

const FREE_STEPS = { cloudflare: freeCloudflare, turnstile: freeTurnstile, recaptcha: freeRecaptcha, hcaptcha: freeHcaptcha, awswaf: freeAwsWaf, px: freePx };

// What the solver looks at and how we know the widget has passed.
function captchaTask(session, driver, found) {
  const ticked = async (unit, selector) => Boolean((await inFrame(driver, unit, pageCheckbox, selector, 4000).catch(() => null))?.checked);
  const closed = async (role) => !(await visibleFrames(session, driver, await driver.frameUnits())).some((f) => f.role === role);
  if (found.kind === "cloudflare") {
    return { name: "Cloudflare challenge page", roles: ["turnstile"], passed: async () => !INTERSTITIAL_TITLE.test(await titleNow(session)) };
  }
  if (found.kind === "turnstile") {
    const passed = async () => {
      const units = await driver.frameUnits();
      return !(await unsolvedTurnstile(driver, await visibleFrames(session, driver, units), units));
    };
    return { name: "Cloudflare Turnstile", roles: ["turnstile"], passed };
  }
  if (found.kind === "recaptcha") {
    return { name: "Google reCAPTCHA", roles: ["bframe", "anchor"], passed: found.anchor ? () => ticked(found.anchor.unit, "#recaptcha-anchor") : () => closed("bframe") };
  }
  if (found.kind === "hcaptcha") {
    return {
      name: "hCaptcha",
      roles: ["hchallenge", "hcheckbox"],
      passed: found.checkbox
        ? async () => {
          if (await ticked(found.checkbox.unit, "#checkbox")) return true;
          // Stripe can navigate the popup to its billing portal immediately
          // after hCaptcha accepts the puzzle. The original checkbox unit is
          // then stale, so disappearance of both widget frames is success.
          const frames = await visibleFrames(session, driver, await driver.frameUnits());
          return !frames.some((f) => f.role === "hchallenge" || f.role === "hcheckbox");
        }
        : async () => {
          const frame = await freshFrame(session, driver, "hchallenge");
          const state = frame && await inFrame(driver, frame.unit, pageHcaptchaChallenge, null, 4000).catch(() => null);
          return !(state?.open);
        },
    };
  }
  if (found.kind === "awswaf") {
    return {
      name: "AWS WAF CAPTCHA",
      roles: ["awswaf"],
      passed: async () => {
        const state = await inFrame(driver, driver.units[0], pageAwsWafState, null, 4000).catch(() => null);
        // AWS sets the token cookie while bootstrapping; it is not proof that
        // the image challenge has passed while the visible prompt remains.
        if (state?.challenge) return false;
        if (state?.passed) return true;
        return !(await visibleFrames(session, driver, await driver.frameUnits())).some((f) => f.role === "awswaf");
      },
    };
  }

  if (found.kind === "px") {
    return {
      name: "PerimeterX press-and-hold human challenge",
      roles: ["px"],
      passed: async () => !(await inFrame(driver, driver.units[0], pagePxPageState, null, 4000).catch(() => null))?.challenge,
    };
  }

  if (found.kind === "image_grid") {
    const describe = found.grid.kind === "image"
      ? "in-page image-grid CAPTCHA (select every tile the prompt names, then press Verify)"
      : found.grid.kind === "slider"
        ? "in-page slider CAPTCHA (drag the slider onto the gap)"
        : "in-page checkbox CAPTCHA (press the checkbox)";
    return {
      name: describe,
      prompt: found.grid.prompt || found.grid.text,
      roles: [],
      region: async () => {
        // Wait for the modal to finish animating in before handing Opus a
        // screenshot box; a probe taken mid-animation can be zero-sized.
        const state = await settledImageGrid(driver);
        return state?.region || null;
      },
      passed: async () => {
        const state = await imageGridState(driver, driver.units[0]);
        // Only positive evidence is a pass: a probe that failed (CDP timeout)
        // must not end the solve. The widget has passed once it is gone, shows
        // its success banner, or stops offering a challenge (Binance swaps the
        // modal for a "Success!" strip before the page continues by itself).
        if (!state) return false;
        // "Present but not painted" is a widget mid-animation or a new round
        // being drawn, not a pass.
        if (!state.shown) return !state.present;
        if (state.success) return true;
        return !state.challenge;
      },
    };
  }

  if (found.kind === "image_text") {
    return {
      name: "image-text CAPTCHA (read the image and type the characters)",
      roles: [],
      field: found.field,
      image: found.image,
      passed: async () => {
        const value = (await driver.locate(found.field.ref).catch(() => null))?.value;
        return typeof value === "string" && Boolean(value.trim());
      },
    };
  }
}

// Google's "Try again later" lockout: no challenge is served, nothing to solve.
async function recaptchaRefusal(session, driver) {
  for (const f of (await visibleFrames(session, driver, await driver.frameUnits())).filter((v) => v.role === "bframe")) {
    const state = await inFrame(driver, f.unit, pageRecaptchaChallenge, null, 4000).catch(() => null);
    if (state?.refused) return state.refused;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Opus solver session, on the Claude account set up in bb (claude.js).

const SOLVER_TOOLS = [
  {
    name: "click",
    description: "Click at a point of the latest screenshot.",
    parameters: { x: { type: "number", description: "Pixels from the left edge of the latest screenshot" }, y: { type: "number", description: "Pixels from the top edge of the latest screenshot" } },
  },
  {
    name: "drag",
    description: "Press at one point and drag to another (sliders, puzzle pieces, rotation handles), with a human-like path.",
    parameters: { from_x: { type: "number" }, from_y: { type: "number" }, to_x: { type: "number" }, to_y: { type: "number" } },
  },
  {
    name: "type",
    description: "Type text with the keyboard into the field that has focus (click it first).",
    parameters: { text: { type: "string" } },
  },
  {
    name: "wait",
    description: "Wait while the widget loads, animates, or swaps images.",
    parameters: { seconds: { type: "number", description: "1 to 6" } },
  },
  {
    name: "press_and_hold",
    description: "Press and hold a challenge button at the screenshot point for 8 to 15 seconds.",
    parameters: {
      x: { type: "number", description: "Pixels from the left edge of the latest screenshot" },
      y: { type: "number", description: "Pixels from the top edge of the latest screenshot" },
      seconds: { type: "number", description: "Hold duration, normally 10" },
    },
  },
  {
    name: "give_up",
    description: "Stop: the widget cannot be solved (e.g. it refuses to serve a challenge).",
    parameters: { reason: { type: "string" } },
  },
];

// One reply: the actions to run in order, each one of SOLVER_TOOLS.
const SOLVER_SCHEMA = {
  type: "object",
  properties: {
    actions: {
      type: "array",
      items: {
        anyOf: SOLVER_TOOLS.map((t) => ({
          type: "object",
          description: t.description,
          properties: { tool: { type: "string", enum: [t.name] }, ...t.parameters },
          required: ["tool", ...Object.keys(t.parameters)],
          additionalProperties: false,
        })),
      },
    },
  },
  required: ["actions"],
  additionalProperties: false,
};

// `history` is what happened so far, `shots` the latest screenshots, oldest first.
export async function askSolver(ctx, history, shots) {
  ctx.usage.captcha_solver_turns++;
  const { output } = await ask(ctx.claude, {
    model: SOLVER_MODEL,
    system: SOLVER_SYSTEM,
    content: [
      { type: "text", text: `So far:\n${history.join("\n")}\n\nThe last image is the latest screenshot.` },
      ...shots.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } })),
    ],
    schema: SOLVER_SCHEMA,
  }, ctx.signal);
  return Array.isArray(output?.actions) ? output.actions : [];
}

const SOLVER_SYSTEM = `You solve a captcha in a real web browser on behalf of the person using it. Each turn you get a screenshot of the captcha widget (or of the page, when the widget has no frame of its own). Answer with the actions to take; coordinates are pixels of the latest screenshot, origin top-left. You may give several actions in one turn; they run in order, then you get a new screenshot.
- Read the widget's instructions exactly and follow them. Select every matching tile or object, then press the verify/submit/next button.
- When clicked tiles are replaced by new images ("click verify once there are none left"), wait for the new images and keep selecting until none match, then verify.
- When one picture is split into squares, select every square showing any part of the object. When nothing matches and the widget offers "skip", press skip.
- For an image-text CAPTCHA, read the characters in the image screenshot and type them into the already-focused page field. Do not click page controls.
- Use wait while the widget is loading, spinning, blank, or fading.
- An error like "Please try again" means a new round started: look again and solve it.
- Only touch the captcha widget. Never press the page's own buttons or links (Submit, Log in, ...); the user's agent does that after the captcha passes.
- For PerimeterX press-and-hold challenges, use press_and_hold on the button and hold for about 10 seconds.
- Call give_up only when the widget refuses to serve a challenge at all. The run ends by itself once the widget has passed.`;

const pngSize = (base64) => {
  const buf = Buffer.from(base64.slice(0, 64), "base64");
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
};

// Bounding box (viewport px) of the visible frames of the first role present.
async function regionOf(session, driver, roles) {
  const frames = await visibleFrames(session, driver, await driver.frameUnits());
  for (const role of roles) {
    const hits = frames.filter((f) => f.role === role).map((f) => f.off);
    if (!hits.length) continue;
    const x = Math.min(...hits.map((o) => o.x));
    const y = Math.min(...hits.map((o) => o.y));
    return { x, y, w: Math.max(...hits.map((o) => o.x + o.w)) - x, h: Math.max(...hits.map((o) => o.y + o.h)) - y };
  }
  return null;
}

// A nested hCaptcha OOPIF can be visible in the root compositor while its
// surface is omitted from Page.captureScreenshot on the parent target. Capture
// that target directly when possible. The returned clip is the frame's
// top-level viewport box, so solver coordinates still map to root-page input.
async function captureChallengeSurface(session, driver) {
  const frames = await visibleFrames(session, driver, await driver.frameUnits());
  const frame = frames.find((f) => f.role === "hchallenge" && f.unit.sessionId);
  if (!frame) return null;
  const data = await session.sendCdp("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
  }, 15000, frame.unit.sessionId).catch(() => null);
  if (!data?.data) return null;
  const size = pngSize(data.data);
  if (!size.w || !size.h) return null;
  const { vw, vh } = driver.viewport();
  // A frame-sized surface is the hchallenge target itself. A much larger
  // surface belongs to its containing OOPIF; map it through that target's
  const surfaceFrame = size.w <= frame.off.w * 3 && size.h <= frame.off.h * 3;
  const root = !surfaceFrame && frames.find((f) =>
    f.unit.sessionId === frame.unit.sessionId
    && f.unit.ownerSessionId !== f.unit.sessionId
  );
  const clip = surfaceFrame || !root
    ? { x: frame.off.x, y: frame.off.y, w: frame.off.w, h: frame.off.h }
    : { x: root.off.x, y: root.off.y, w: root.off.w, h: root.off.h };
  if (clip.w < 20 || clip.h < 20) return null;
  console.log(`[captcha-trace] challenge-surface frame=${frame.unit.frameId} session=${frame.unit.sessionId} pixels=${size.w}x${size.h} clip=${clip.x},${clip.y},${clip.w},${clip.h}`);
  return {
    data: data.data,
    size,
    clip,
    cdpClip: null,
    viewport: { vw, vh },
    visualViewport: null,
    targetInfo: null,
    toPage: (px, py) => ({
      x: clip.x + clamp(Number(px) || 0, 0, size.w) * (clip.w / size.w),
      y: clip.y + clamp(Number(py) || 0, 0, size.h) * (clip.h / size.h),
    }),
  };
}

// Screenshot of the widget (plus a margin), scrolled into view; the whole viewport when it has no frame.
async function captureWidget(session, driver, roles, image, region = null) {
  const { vw, vh } = driver.viewport();
  if (!image && roles.includes("hchallenge")) {
    const childShot = await captureChallengeSurface(session, driver);
    if (childShot) return childShot;
  }
  let box;
  if (image) {
    const loc = await driver.ensureInView(image.ref).catch(() => null);
    box = loc && { x: loc.x, y: loc.y, w: loc.w, h: loc.h };
    if (!box && image.rect) box = image.rect;
  } else if (region) {
    // In-page widgets have no frame to find: the caller passes the widget's
    // own viewport box (already clipped to the viewport).
    box = region;
  } else {
    box = await regionOf(session, driver, roles);
    if (box && box.h < vh && (box.y < 0 || box.y + box.h > vh)) {
      await driver.moveTo(clamp(box.x + box.w / 2, 20, vw - 20), vh / 2);
      await driver.wheel(clamp(box.y + box.h / 2 - vh / 2, -vh * 0.8, vh * 0.8));
      await pause(300, 500);
      box = await regionOf(session, driver, roles);
    }
  }
  // A widget with no measurable box yet (still animating, just swapped by a
  // new round) is captured as the whole viewport instead of failing the solve.
  const margin = image ? 8 : 24;
  const metrics = await session.sendCdp("Page.getLayoutMetrics");
  const vv = metrics.cssVisualViewport;
  // Page.getLayoutMetrics is authoritative: the tab's emulated size can lag
  // behind the driver's cached viewport (e.g. 600x900 vs 592x788 here), and
  // clipping past the real viewport shrinks the screenshot's usable area.
  const lw = metrics.cssLayoutViewport?.clientWidth || vw;
  const lh = metrics.cssLayoutViewport?.clientHeight || vh;
  const clip = widgetClip(box, lw, lh, margin);
  if (clip.w < 20 || clip.h < 20) return null;
  const cdpClip = { x: clip.x + vv.pageX, y: clip.y + vv.pageY, width: clip.w, height: clip.h, scale: 1 };
  const { data } = await session.sendCdp("Page.captureScreenshot", {
    format: "png",
    clip: cdpClip,
  });
  const targetInfo = await session.sendCdp("Target.getTargetInfo", { targetId: session.targetId })
    .then((result) => result?.targetInfo || null)
    .catch(() => null);
  // The image is in device pixels; map screenshot pixels back to viewport CSS pixels.
  const size = pngSize(data);
  return {
    data,
    size,
    clip,
    cdpClip,
    viewport: { vw, vh },
    visualViewport: vv,
    targetInfo,
    toPage: (px, py) => ({
      x: clip.x + clamp(Number(px) || 0, 0, size.w) * (clip.w / size.w),
      y: clip.y + clamp(Number(py) || 0, 0, size.h) * (clip.h / size.h),
    }),
  };
}

async function drag(session, driver, from, to) {
  await driver.moveTo(from.x, from.y);
  await pause(80, 200);
  await session.sendCdp("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
  const steps = clamp(Math.round(Math.hypot(to.x - from.x, to.y - from.y) / 12), 10, 40);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    const jitter = i < steps ? rand(-1, 1) : 0;
    await session.sendCdp("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: from.x + (to.x - from.x) * eased + jitter,
      y: from.y + (to.y - from.y) * eased + jitter,
      button: "left",
      buttons: 1,
    });
    await pause(12, 28);
  }
  await pause(80, 180);
  await session.sendCdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
  driver.mouse = { x: to.x, y: to.y };
}

async function runTool(ctx, session, driver, shot, task, name, args) {
  if (name === "click") {
    const p = shot.toPage(args.x, args.y);
    await driver.clickAt(p.x, p.y);
    return "clicked";
  }
  if (name === "drag") {
    await drag(session, driver, shot.toPage(args.from_x, args.from_y), shot.toPage(args.to_x, args.to_y));
    return "dragged";
  }
  if (name === "press_and_hold") {
    const p = shot.toPage(args.x, args.y);
    const seconds = clamp(Number(args.seconds) || 10, 8, 15);
    await driver.moveTo(p.x, p.y);
    await session.sendCdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 });
    try {
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        await sleep(Math.min(450, end - Date.now()), undefined, { signal: ctx.signal });
        await session.sendCdp("Input.dispatchMouseEvent", {
          type: "mouseMoved", x: p.x + rand(-1, 1), y: p.y + rand(-1, 1), button: "left", buttons: 1,
        });
      }
    } finally {
      await session.sendCdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", buttons: 0, clickCount: 1 }).catch(() => {});
      driver.mouse = { x: p.x, y: p.y };
    }
    return `pressed and held for ${seconds}s`;
  }
  if (name === "type") {
    // Keep image-text CAPTCHA entry anchored to its field even if a widget
    // click changed focus. Never pass newlines to page input: they can submit
    // a form when the field is single-line.
    if (task.field?.ref) {
      await driver.ensureInView(task.field.ref);
      await driver.runFor(task.field.ref, pageFocusCaptcha);
    }
    const text = String(args.text || "").replace(/[\r\n]/g, "").slice(0, 80);
    for (const ch of Array.from(text)) {
      await driver.typeChar(ch);
      await pause(40, 120);
    }
    return "typed";
  }
  if (name === "wait") {
    await sleep(clamp(Number(args.seconds) || 2, 1, 6) * 1000, undefined, { signal: ctx.signal });
    return "waited";
  }
  return `unknown tool ${name}`;
}

async function solveWithOpus(ctx, session, driver, task, log) {
  if (!ctx.claude) {
    log.push("no Claude account available: add one to bb's Account Pooler (`bb pool`)");
    return false;
  }
  const history = [];
  const shots = [];
  let note = "The captcha has not passed yet.";
  for (let turn = 1; turn <= MAX_SOLVER_TURNS; turn++) {
    if (await task.passed().catch(() => false)) return true;
    if (turn === 1 && task.roles.includes("hchallenge")) {
      // Stripe creates the challenge OOPIF before hCaptcha has painted the
      // prompt. Do not hand Opus a grey root surface during that interval.
      await waitFor(ctx, async () => {
        const frame = await freshFrame(session, driver, "hchallenge");
        const state = frame && await inFrame(driver, frame.unit, pageHcaptchaChallenge, null, 4000).catch(() => null);
        return state?.open || state?.error || false;
      }, 45000, 500);
    }
    const shot = await captureWidget(session, driver, task.roles, task.image, task.region ? await task.region() : null);
    if (!shot) {
      log.push("solver: widget is off screen");
      return false;
    }
    await dumpCaptchaShot(session, shot, turn);
    // Only the latest screenshots are sent; older ones would only add tokens.
    shots.push(shot.data);
    if (shots.length > SCREENSHOTS_KEPT) shots.shift();
    history.push(`Turn ${turn}. ${note} Widget: ${task.name}${task.prompt ? ` — prompt: ${task.prompt}` : ""}. Screenshot ${shot.size.w}x${shot.size.h} px.`);

    const actions = await askSolver(ctx, history, shots);
    log.push(`opus ${turn}: ${actions.map((a) => a.tool).join(",") || "no action"}`);
    if (!actions.length) {
      note = "You gave no action and the captcha has not passed yet. Act on it.";
      continue;
    }
    for (const action of actions) {
      if (action.tool === "give_up") {
        log.push(`opus gave up: ${String(action.reason || "").slice(0, 120)}`);
        return task.passed().catch(() => false);
      }
      const did = await runTool(ctx, session, driver, shot, task, action.tool, action);
      history.push(`You: ${JSON.stringify(action)} -> ${did}`);
      await pause(200, 450);
    }
    if (await waitFor(ctx, task.passed, 1500)) return true;
    note = "Your actions ran. The captcha has not passed yet.";
  }
  log.push(`opus: not passed after ${MAX_SOLVER_TURNS} turns`);
  return false;
}

// ---------------------------------------------------------------------------

export function imageCaptchaNeedsSolve(imageField, rejected, captchaDone) {
  const filled = typeof imageField?.value === "string" && imageField.value.trim().length > 0;
  return ((!filled && !captchaDone.has(imageField.ref)) || rejected);
}

async function detect(ctx, session, driver, snap) {
  const all = await visibleFrames(session, driver, driver.units);
  const pending = all.filter((f) => !ctx.captchaDone.has(unitKey(f.unit)));
  const active = await actionableCaptchaFrames(driver, pending);
  console.log(`[captcha-trace] visible=${all.map((f) => `${f.role || "other"}:${f.unit.frameId}`).join(",")} pending=${pending.length} actionable=${active.frames.length} activeFrames=${active.frames.map((f) => `${f.role || "other"}:${f.unit.frameId}`).join(",")} consent=${Boolean(active.consent)}`);
  // A consent dialog is an ordinary page obstacle, not a captcha. Let the agent
  // handle it, or click its least-consent button with real input below.
  if (active.consent) return { kind: "consent", consent: active.consent, key: null };
  const pxPage = await inFrame(driver, driver.units[0], pagePxPageState, null, 4000).catch(() => null);
  if (pxPage?.challenge) {
    const px = await visiblePxFrames(driver, await driver.frameUnits());
    const frame = px[0] || null;
    return { kind: "px", frame, unit: frame?.unit || null, key: frame?.unit || "px" };
  }
  const imageField = snap.elements.find((element) => element.captchaImage
    && ["type", "search"].includes(element.kind));
  if (imageField) {
    const rejected = /captcha|verification|security|code/i.test(snap.text || "")
      && /incorrect|invalid|wrong|try again|does not match|not valid/i.test(snap.text || "");
    // A second goal may inspect the same tab after the first goal solved this
    // field. Do not clear and solve it again unless the page rejected it.
    if (imageCaptchaNeedsSolve(imageField, rejected, ctx.captchaDone)) {
      const refresh = snap.elements.find((element) => element.kind === "click"
        && /(?:refresh|generate|new).*(?:captcha|code)|captcha.*(?:refresh|new)/i.test(element.name || ""));
      return {
        kind: "image_text",
        field: imageField,
        image: imageField.captchaImage,
        refresh,
        rejected,
        key: imageField.ref,
      };
    }
  }
  const activeKeys = new Set(active.frames.map((f) => unitKey(f.unit)));
  const frames = pending.filter((f) => activeKeys.has(unitKey(f.unit)));
  const of = (role) => frames.filter((f) => f.role === role);
  for (const f of of("bframe")) {
    const k = param(f.unit.url, "k");
    // The checkbox may already be marked done; it still decides whether this challenge is live.
    const anchor = all.find((a) => a.role === "anchor" && param(a.unit.url, "k") === k) || null;
    // Google leaves the challenge frame in place after its checkbox is ticked.
    if (anchor && (await inFrame(driver, anchor.unit, pageCheckbox, "#recaptcha-anchor", 4000).catch(() => null))?.checked) continue;
    const state = await inFrame(driver, f.unit, pageRecaptchaChallenge, null, 4000).catch(() => null);
    if (state && (state.open || state.refused)) return { kind: "recaptcha", bframe: f, anchor, key: f.unit };
  }
  for (const f of of("hchallenge")) {
    // A visible #frame=challenge is authoritative even when hCaptcha has
    // changed its task DOM. Probe its own document, however, so an API error
    // is reported with evidence instead of being mistaken for a blank UI.
    const state = await inFrame(driver, f.unit, pageHcaptchaChallenge, null, 4000).catch(() => null);
    console.log(`[captcha-trace] hchallenge-state frame=${f.unit.frameId} state=${state ? JSON.stringify(state) : "null"}`);
    return {
      kind: "hcaptcha",
      challenge: f,
      checkbox: of("hcheckbox")[0] || null,
      challengeError: state?.error || "",
      key: f.unit,
    };
  }
  for (const f of of("anchor")) {
    if (param(f.unit.url, "size") === "invisible") continue;
    const cb = await inFrame(driver, f.unit, pageCheckbox, "#recaptcha-anchor", 4000).catch(() => null);
    if (cb && !cb.checked) return { kind: "recaptcha", anchor: f, bframe: null, key: f.unit };
  }
  for (const f of of("hcheckbox")) {
    const cb = await inFrame(driver, f.unit, pageCheckbox, "#checkbox", 4000).catch(() => null);
    console.log(`[captcha-trace] hcheckbox-probe frame=${f.unit.frameId} cb=${cb ? `${cb.x},${cb.y},${cb.w},${cb.h},checked=${cb.checked}` : "null"}`);
    if (cb && !cb.checked) return { kind: "hcaptcha", checkbox: f, challenge: null, key: f.unit };
  }
  // In-page image-grid puzzles (Binance's bCaptcha, and other vendors that
  // draw the grid in the page instead of a widget iframe). Without this the
  // widget is invisible to frame-based detection and the agent waits forever.
  let grid = await imageGridState(driver, driver.units[0]);
  if (grid?.present && !grid.challenge) {
    // The widget is in the DOM but not painted yet (it animates in, or the
    // previous round's success strip is being replaced). Wait for it rather
    // than reporting "no captcha" and letting the agent poke the page.
    const settled = await settledImageGrid(driver, 200, 2000);
    if (settled?.challenge) grid = settled;
  }
  if (grid?.challenge) {
    console.log(`[captcha-trace] image-grid kind=${grid.kind} cells=${grid.cells.length} prompt=${JSON.stringify(grid.prompt)} verify=${Boolean(grid.verify)}`);
    // No sticky key: the widget reports its own state, so a solved unit that
    // keeps a success banner is not re-detected, while a fresh round after
    // "Please try again!" is.
    return { kind: "image_grid", unit: driver.units[0], grid, key: null };
  }
  // AWS WAF can render in a shielded component absent from the isolated DOM.
  // Its distinctive copy remains in the snapshot; route it before the agent acts.
  if (/let['’]s confirm you are human|making sure it['’]?s you|enter the characters|captcha entry is incorrect|choose all the (?:bags|buckets|chairs|curtains)|incorrect\. please try again/i.test(snap.text || "")) {
    return { kind: "awswaf", frame: null, key: null };
  }
  const awsState = await inFrame(driver, driver.units[0], pageAwsWafState, null, 4000).catch(() => null);
  const awsFrames = of("awswaf");
  if (awsFrames.length && awsState?.passed !== true) {
    return { kind: "awswaf", frame: awsFrames[0], key: awsFrames[0].unit };
  }
  if (awsState?.challenge && awsState.passed !== true) {
    return { kind: "awswaf", frame: null, key: null };
  }

  if (of("arkose").length) return { kind: "arkose", key: of("arkose")[0].unit };
  if (INTERSTITIAL_TITLE.test(snap.title || "")) {
    // "Sorry, you have been blocked" pages carry no challenge to solve.
    if (!of("turnstile").length && /you have been blocked/i.test(snap.text || "")) return { kind: "cloudflare_block", key: null };
    return { kind: "cloudflare", key: null };
  }
  const turnstile = await unsolvedTurnstile(driver, frames, driver.units);
  if (turnstile) return { kind: "turnstile", unit: turnstile.unit, key: turnstile.unit };
  return null;
}

// ctx: { signal, usage, claude?: claude.js's model access, captchaMode: "auto" | "off", captchaDone: Set }
// Returns null when no unsolved captcha is showing, else { kind, solved, method, detail }.
export async function handleCaptcha(ctx, session, driver, snap) {
  const found = await detect(ctx, session, driver, snap);
  if (!found) return null;
  if (found.kind === "consent") {
    const button = found.consent?.button;
    if (button) await driver.clickAt(button.x, button.y);
    // Cookie consent is a normal page obstacle. Never report it as a captcha:
    // after an auto-click (or with no known button), the next goal step gets
    // the updated page and can continue scrolling/filling normally.
    return null;
  }
  if (found.kind === "hcaptcha" && found.challengeError) {
    return {
      kind: "hcaptcha",
      solved: false,
      method: "none",
      detail: `hCaptcha challenge document reported: ${found.challengeError}`,
    };
  }
  if (ctx.captchaMode === "off") {
    return { kind: found.kind, solved: false, method: "none", detail: "captcha solving is off for this goal" };
  }
  if (found.kind === "image_text") {
    if (found.rejected) {
      ctx.captchaDone.delete(found.key);
      if (found.refresh?.ref) await driver.click(found.refresh.ref);
      await sleep(500);
    }
    await driver.ensureInView(found.field.ref);
    await driver.click(found.field.ref);
    await driver.clearFocused(found.field.ref);
  }
  if (found.kind === "cloudflare_block") {
    return { kind: "cloudflare", solved: false, method: "none", detail: "Cloudflare blocked this connection outright; there is no challenge to solve" };
  }
  const task = captchaTask(session, driver, found);
  const log = [];
  let method = "none";
  let solved = false;
  try {
    const free = FREE_STEPS[found.kind];
    if (free && (await free(ctx, session, driver, found, task, log))) {
      solved = true;
      method = "click";
    } else {
      const refused = found.kind === "recaptcha" ? await recaptchaRefusal(session, driver) : "";
      if (refused) {
        log.push(`Google refused to serve a challenge: ${refused.slice(0, 120)}`);
      } else {
        method = "opus";
        solved = await solveWithOpus(ctx, session, driver, task, log);
      }
    }
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    log.push(`error: ${err instanceof Error ? err.message : String(err)}`);
  }
  // An invisible widget that passed can keep its frame around: never handle it again.
  if (solved && found.key) ctx.captchaDone.add(typeof found.key === "string" ? found.key : unitKey(found.key));
  return { kind: found.kind, solved, method, detail: log.join("; ") };
}
