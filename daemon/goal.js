// Page driver + goal runner for the AI Browser daemon.
//
// The page driver runs over the tab's existing daemon CDP socket:
// - Page reads happen in an isolated world (shared DOM, separate JS globals), so
//   page scripts never see our calls and nothing is written into the DOM.
//   Element refs live in a Map inside that world, rebuilt on every snapshot.
// - Input is real CDP input: curved mouse paths with hover/press timing, wheel
//   scrolling, and per-character key events (captcha.js uses it).
// Goals run in browser-use (agent.py, a Python child process) attached to the
// same Chrome over CDP; the daemon solves captchas before every agent step.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CAPTCHA_DOM_SELECTOR, CAPTCHA_FRAMES } from "./captcha.js";
import { ask } from "./claude.js";
import { passkeyNote } from "./passkey.js";

const WORLD_NAME = "bb-ai-browser";

const rand = (min, max) => min + Math.random() * (max - min);
const pause = (min, max) => sleep(Math.round(rand(min, max)));
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// ---------------------------------------------------------------------------
// In-page functions. Serialized with toString() and run in the isolated world,
// so each must be self-contained.

// Custom elements (and <body>, which Cloudflare's widget frame hosts its UI
// on) whose shadow root, if any, scripts cannot see. The driver asks CDP about
// each (DOM.describeNode pierces closed roots) and records closed roots per
// host in __bbClosedOf, non-hosts in __bbNoShadow.
function pageCollectShadowHosts(cap) {
  const closedOf = globalThis.__bbClosedOf || (globalThis.__bbClosedOf = new WeakMap());
  const noShadow = globalThis.__bbNoShadow || (globalThis.__bbNoShadow = new WeakSet());
  const hosts = [];
  const pending = [document];
  let scanned = 0;
  while (pending.length && scanned < 40000 && hosts.length < cap) {
    const root = pending.shift();
    for (const el of root.querySelectorAll("*")) {
      if (++scanned > 40000 || hosts.length >= cap) break;
      const shadow = el.shadowRoot || closedOf.get(el);
      if (shadow) {
        pending.push(shadow);
      } else if ((el.localName.includes("-") || el === document.body) && !noShadow.has(el)) {
        hosts.push(el);
      }
    }
  }
  globalThis.__bbHosts = hosts;
  return hosts.length;
}

function pageSnapshot({ textCap, maxRefs, prefix, includeText, captchaSrc, captchaDom }) {
  const captchaFrame = new RegExp(captchaSrc);
  const captchaBox = captchaDom ? `:is(${captchaDom})` : null;
  const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();
  const refs = new Map();
  globalThis.__bbRefs = refs;
  const vw = innerWidth;
  const vh = innerHeight;
  const closedOf = globalThis.__bbClosedOf;
  const roots = [];
  {
    const pending = [document];
    let scanned = 0;
    while (pending.length && scanned < 40000) {
      const root = pending.shift();
      roots.push(root);
      for (const el of root.querySelectorAll("*")) {
        if (++scanned > 40000) break;
        const shadow = el.shadowRoot || closedOf?.get(el);
        if (shadow) pending.push(shadow);
      }
    }
  }

  const shown = (el) => {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) !== 0;
  };
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const inViewport = (r) => r.w > 0 && r.h > 0 && r.y + r.h > 0 && r.y < vh && r.x + r.w > 0 && r.x < vw;
  const GENERIC = /^(select|choose|dropdown|open|toggle|menu|button|click|click here|more|expand|collapse)$/i;
  const clean = (s) => {
    const t = norm(s);
    return GENERIC.test(t) ? "" : t;
  };
  // Short text just before a control, for forms that skip <label>.
  const nearbyLabel = (el) => {
    let node = el;
    for (let depth = 0; depth < 5 && node; depth++, node = node.parentElement) {
      let sib = node.previousElementSibling;
      for (let i = 0; i < 3 && sib; i++, sib = sib.previousElementSibling) {
        if (sib.matches("select, input, textarea, button")) break;
        const t = norm(sib.innerText);
        if (t && t.length <= 40) return t;
      }
    }
    return "";
  };
  const requiredOf = (el) => {
    if (el.required || el.getAttribute("aria-required") === "true") return true;
    const labelled = [
      ...Array.from(el.labels || []).map((label) => label.textContent || ""),
      el.getAttribute("aria-label") || "",
      (el.getAttribute("aria-labelledby") || "").split(/\s+/)
        .map((id) => id && el.ownerDocument.getElementById(id)?.textContent || "").join(" "),
      nearbyLabel(el),
    ].join(" ");
    if (/\*/.test(labelled)) return true;
    // Some form libraries put the required marker in a sibling span rather
    // than inside the label. Keep this local to avoid treating an unrelated
    // asterisk elsewhere on the page as a requirement.
    for (let node = el.parentElement, depth = 0; node && depth < 3; node = node.parentElement, depth++) {
      const text = norm(node.innerText);
      if (text.length <= 240 && /\*/.test(text)) return true;
    }
    return false;
  };
  const nameOf = (el, tag, type) => {
    const doc = el.ownerDocument;
    const labelledby = norm((el.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .map((id) => (id && doc.getElementById(id)?.textContent) || "")
      .join(" "));
    // Sloppy pages attach several <label for> to one control: use the nearest
    // one before it (or the one wrapping it); later labels describe other rows.
    const preceding = Array.from(el.labels || []).filter((l) => l.contains(el)
      || (l.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    const labels = norm(preceding.at(-1)?.textContent);
    const valueLabel = tag === "input" && ["submit", "button", "reset"].includes(type)
      ? (el.getAttribute("value") ?? (type === "submit" ? "Submit" : ""))
      : "";
    const isField = tag === "input" || tag === "select" || tag === "textarea";
    const icon = () => {
      const img = el.querySelector("img[alt]");
      if (img && norm(img.alt)) return norm(img.alt);
      const svgTitle = el.querySelector("svg title");
      if (svgTitle && norm(svgTitle.textContent)) return norm(svgTitle.textContent);
      const labelled = el.querySelector("[aria-label]");
      return labelled ? clean(labelled.getAttribute("aria-label")) : "";
    };
    return clean(labelledby) || clean(el.getAttribute("aria-label")) || labels || norm(valueLabel)
      || norm(el.getAttribute("placeholder")) || clean(el.getAttribute("title"))
      || (isField ? "" : norm(el.innerText)) || icon() || norm(el.getAttribute("alt"))
      || (isField ? nearbyLabel(el) : "") || norm(el.getAttribute("name")) || "";
  };
  const captchaImageOf = (el, label) => {
    const identity = [
      label,
      el.getAttribute("name") || "",
      el.id || "",
      el.getAttribute("placeholder") || "",
      el.getAttribute("aria-label") || "",
    ].join(" ");
    if (!/captcha|code\s+from\s+the\s+image|security\s+code|verification\s+code/i.test(identity)) return null;
    // Keep the image relationship local to the field. This avoids mistaking a
    // logo elsewhere in a long form for an image-text CAPTCHA.
    for (let node = el.parentElement, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
      const images = [...node.querySelectorAll("img, canvas")].filter((image) => image !== el && shown(image));
      if (!images.length) continue;
      const fieldRect = el.getBoundingClientRect();
      return images.sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        const ad = Math.abs(ar.left - fieldRect.left) + Math.abs(ar.top - fieldRect.top);
        const bd = Math.abs(br.left - fieldRect.left) + Math.abs(br.top - fieldRect.top);
        return ad - bd;
      })[0];
    }
    return null;
  };
  // Custom dropdowns (select2, bootstrap-select, …) hide the real <select>
  // next to the widget: borrow its label and selected option.
  const backingSelect = (el) => {
    let node = el;
    for (let depth = 0; depth < 5 && node; depth++, node = node.parentElement) {
      for (const sib of [node.previousElementSibling, node.nextElementSibling]) {
        if (sib?.tagName === "SELECT") return sib;
      }
    }
    return null;
  };

  const SEL = 'a[href], button, input, textarea, select, summary, [contenteditable=""], [contenteditable="true"], '
    + '[role="button"], [role="link"], [role="searchbox"], [role="textbox"], [role="combobox"], [role="checkbox"], '
    + '[role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="option"], '
    + '[role="treeitem"], [aria-haspopup]:not([aria-haspopup="false"]), [onclick], [jsaction], [tabindex]:not([tabindex="-1"])';
  const otpGroupOf = (el) => {
    if (el.tagName !== "INPUT") return [];
    const max = Number(el.getAttribute("maxlength"));
    const start = el.parentElement;
    for (let node = start, depth = 0; node && depth < 6; node = node.parentElement, depth++) {
      const fields = Array.from(node.querySelectorAll("input")).filter((candidate) => {
        if (candidate.disabled) return false;
        const candidateType = (candidate.getAttribute("type") || "text").toLowerCase();
        return ["text", "tel", "number"].includes(candidateType)
          || ["numeric", "decimal"].includes((candidate.getAttribute("inputmode") || "").toLowerCase());
      });
      const unlabelled = fields.every((candidate) => !candidate.name && !candidate.getAttribute("aria-label")
        && !candidate.getAttribute("placeholder") && (!candidate.id || /^input-\d+$/.test(candidate.id)));
      if (fields.length >= 2 && fields.length <= 8 && (max === 1 || (fields.length >= 4 && unlabelled))) return fields;
    }
    return [];
  };
  const isOtpInput = (el) => {
    if (el.tagName !== "INPUT") return false;
    const attrs = [
      el.getAttribute("autocomplete") || "", el.getAttribute("name") || "",
      el.id || "", el.getAttribute("aria-label") || "", el.getAttribute("placeholder") || "",
      Array.from(el.labels || []).map((label) => label.textContent || "").join(" "),
    ].join(" ").toLowerCase();
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const mode = (el.getAttribute("inputmode") || "").toLowerCase();
    const max = Number(el.getAttribute("maxlength"));
    return ac === "one-time-code"
      || /one.?time|otp|verification|verify|passcode|security.?code|pin/.test(attrs)
      || otpGroupOf(el).length >= 2
      || (["numeric", "decimal"].includes(mode) && max >= 4 && max <= 8);
  };
  const OTP_GROUPS = new WeakMap();
  const otpGroup = (el) => {
    if (!isOtpInput(el)) return [];
    const existing = OTP_GROUPS.get(el);
    if (existing) return existing;
    const group = otpGroupOf(el);
    const result = group.length ? group : [el];
    for (const field of result) OTP_GROUPS.set(field, result);
    return result;
  };
  const SENSITIVE_NAME = /card.?num|cc.?num|cardnumber|cvv|cvc|csc|security.?code|\botp\b|\bpin\b|iban/i;
  const out = [];
  const added = new Set();
  const isNested = (el) => {
    let parent = el.parentElement || el.getRootNode()?.host;
    for (let i = 0; i < 3 && parent; i++, parent = parent.parentElement) {
      if (added.has(parent)) return true;
    }
    return false;
  };
  const push = (entry, target, el) => {
    entry.ref = `${prefix}e${out.length + 1}`;
    refs.set(entry.ref, target);
    added.add(el);
    out.push(entry);
  };
  const imageRef = (image) => {
    const ref = `${prefix}eimg${out.length + 1}`;
    refs.set(ref, image);
    return ref;
  };

  for (const root of roots) {
    for (const el of root.querySelectorAll(SEL)) {
      if (out.length >= maxRefs) break;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      const role = (el.getAttribute("role") || "").toLowerCase();
      const otp = isOtpInput(el);
      const group = otpGroup(el);
      if (group.length > 1 && group[0] !== el) continue;
      if (tag === "input" && (type === "hidden" || type === "file")) continue;
      // In-page captcha widgets are solved by captcha.js, outside the agent's
      // loop. Keep their tiles and Verify button out of the snapshot: the
      // agent is told never to touch a captcha, and a click on Verify there
      // would submit a half-selected grid.
      if (captchaBox && el.closest(captchaBox)) continue;
      const disabled = el.disabled || el.getAttribute("aria-disabled") === "true";
      const isSubmit = (tag === "button" && (type === "submit" || (!el.hasAttribute("type") && !!el.closest("form"))))
        || (tag === "input" && (type === "submit" || type === "image"));
      // Keep disabled submit controls in the snapshot: they tell an incomplete
      // form from a finished page. Other disabled controls cannot be acted on.
      if (disabled && !isSubmit) continue;
      // Styled checkboxes hide the input and show its label: act on the label.
      // OTP controls may be visually hidden behind styled boxes; the fill
      // helper addresses the input directly, so keep it in the snapshot.
      const checkableInput = tag === "input" && (type === "checkbox" || type === "radio");
      let target = el;
      const box = el.getBoundingClientRect();
      if ((!shown(el) || (box.width <= 2 && box.height <= 2) || el.closest('[aria-hidden="true"]')) && !otp) {
        const label = checkableInput
          ? Array.from(el.labels || []).find(shown)
          : tag === "select" ? (Array.from(el.labels || []).find(shown) || el.closest("label"))
            : null;
        if (label) {
          target = label;
        } else if (checkableInput) {
          // awsui tiles keep the native radio opacity:0 inside a visible,
          // pointer-enabled tile rather than associating it with <label>.
          // Drive that tile so the radio option can be selected.
          for (let node = el.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
            if (!shown(node)) continue;
            const style = getComputedStyle(node);
            if (node.matches("label, [role='radio'], [data-testid*='tile' i], [class*='tile' i]")
              || style.cursor === "pointer") {
              target = node;
              break;
            }
          }
        }
        if (target === el) continue;
      }
      const textEntry = tag === "input" || tag === "textarea" || el.isContentEditable;
      const dropdown = !textEntry && (role === "combobox" || role === "listbox"
        || (el.hasAttribute("aria-haspopup") && el.getAttribute("aria-haspopup") !== "false"));
      const backing = dropdown ? backingSelect(el) : null;
      let name = nameOf(el, tag, type);
      let widgetValue;
      if (dropdown) {
        const shownText = norm(el.innerText);
        const backingOpt = backing?.options[backing.selectedIndex];
        widgetValue = shownText || (backingOpt ? norm(backingOpt.label || backingOpt.text) : "");
        const label = backing ? nameOf(backing, "select", "") : "";
        if (label || !name || name === shownText) name = label || nearbyLabel(el) || (name !== shownText ? name : "");
      }
      if (checkableInput && target !== el) {
        const tileName = norm(target.innerText || target.getAttribute("aria-label") || "");
        if (tileName) name = tileName;
      }
      name = name.slice(0, 120);
      const nested = isNested(el);
      if (nested && !name) continue;

      const editable = el.isContentEditable && el.hasAttribute("contenteditable");
      const readonly = el.readOnly || el.getAttribute("aria-readonly") === "true";
      const isSearch = (tag === "input" && type === "search") || role === "searchbox";
      const typeable = !readonly && !dropdown && (tag === "textarea"
        || (tag === "input" && !["submit", "button", "checkbox", "radio", "range", "image", "reset", "color"].includes(type))
        || role === "textbox" || role === "searchbox" || editable);
      // Only text entry is sensitive: a submit button named like its field
      // (LinkedIn's "email-pin-submit-button") must stay clickable.
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      const sensitive = otp || ((textEntry || role === "textbox") && !isSubmit && !checkableInput
        && (type === "password" || /cc-|one-time-code|password/.test(ac) || SENSITIVE_NAME.test(`${el.getAttribute("name") || ""} ${el.id || ""}`)));
      if (readonly && nested && !dropdown) continue;
      const checkable = checkableInput || ["checkbox", "radio", "switch", "menuitemcheckbox"].includes(role);
      const kind = tag === "select" ? "select" : isSearch && typeable ? "search" : isSubmit ? "submit" : typeable ? "type" : "click";
      const rect = rectOf(target);
      const captchaImage = typeable ? captchaImageOf(el, name) : null;

      const entry = {
        kind,
        tag,
        role: dropdown ? "dropdown" : role || (tag === "a" ? "link" : checkableInput ? type : tag === "input" ? `input${type ? `[${type}]` : ""}` : tag),
        name,
        ...(textEntry ? {
          // Keep the DOM identity alongside the human label so provided
          // values can be matched deterministically (e.g. code -> emailAuthCode).
          inputName: norm(el.getAttribute("name")),
          inputId: norm(el.id),
          inputAutocomplete: norm(el.getAttribute("autocomplete")),
          inputMode: norm(el.getAttribute("inputmode")),
          ...(typeof el.maxLength === "number" && el.maxLength >= 0 ? { maxLength: el.maxLength } : {}),
          ...(tag === "input" ? { inputType: type } : {}),
        } : {}),
        inView: inViewport(rect),
        rect,
        ...(otp ? { otp: true, otpLength: group.length } : {}),
        ...(captchaImage ? {
          captchaImage: { ref: imageRef(captchaImage), rect: rectOf(captchaImage) },
        } : {}),
      };
      if (disabled) entry.disabled = true;
      if ((typeable || kind === "select" || dropdown)
        && (requiredOf(el) || (dropdown && backing && requiredOf(backing)))) entry.required = true;
      if (kind === "select") {
        const opt = el.options[el.selectedIndex];
        entry.value = opt ? norm(opt.label || opt.text) : "";
        // Keep every option: country lists commonly have 250+ entries.
        entry.options = Array.from(el.options)
          .map((o, i) => ({ i, label: norm(o.label || o.text).slice(0, 80), ...(o.disabled ? { disabled: true } : {}) }))
          .filter((o) => o.label);
      } else if (typeable) {
        const v = editable ? el.innerText : el.value;
        entry.value = sensitive ? (v ? "[filled]" : "") : norm(v).slice(0, 80);
      } else if (dropdown) {
        entry.value = widgetValue.slice(0, 80);
        if (backing) {
          entry.options = Array.from(backing.options)
            .map((o, i) => ({ i, label: norm(o.label || o.text).slice(0, 80), ...(o.disabled ? { disabled: true } : {}) }))
            .filter((o) => o.label);
        }
        entry.expanded = el.getAttribute("aria-expanded") === "true";
      }
      if (checkable) entry.checked = checkableInput ? el.checked : el.getAttribute("aria-checked") === "true";
      if (tag === "a") entry.href = el.href;
      if (sensitive) entry.sensitive = true;
      if (editable) entry.editable = true;
      // Icon fonts carry meaning the name lacks (a cart button titled after the product).
      if (kind === "click" || kind === "submit") {
        const icons = new Set();
        for (const node of [el, ...el.querySelectorAll("i, svg, span")].slice(0, 6)) {
          const cls = typeof node.className === "string" ? node.className : node.getAttribute("class") || "";
          for (const m of cls.matchAll(/\b(?:fa|fas|far|bi|mdi|icon|ti|glyphicon|lucide)-([a-z][a-z-]{1,30})\b/g)) {
            if (!/^(solid|regular|light|lg|xs|sm|fw|\dx)$/.test(m[1])) icons.add(m[1]);
          }
          const ligature = node.matches(".material-icons, .material-symbols-outlined, .material-symbols-rounded") ? norm(node.textContent) : "";
          if (ligature) icons.add(ligature);
        }
        if (icons.size) entry.icon = [...icons].slice(0, 3).join(" ");
      }
      push(entry, target, el);
    }
  }

  // Controls wired only through JS listeners (div/span with a click handler)
  // show as the outermost element with a pointer cursor.
  const CANDIDATES = "div, span, li, img, svg, td, th, p, i, label, h1, h2, h3, h4, section, article";
  let checked = 0;
  for (const root of roots) {
    for (const el of root.querySelectorAll(CANDIDATES)) {
      if (out.length >= maxRefs || checked > 4000) break;
      checked++;
      if (added.has(el) || el.closest("a[href], button, select, label[for]")) continue;
      if (captchaBox && el.closest(captchaBox)) continue;
      const style = getComputedStyle(el);
      if (style.cursor !== "pointer" || style.visibility === "hidden") continue;
      const parent = el.parentElement;
      if (parent && getComputedStyle(parent).cursor === "pointer") continue;
      const rect = rectOf(el);
      if (rect.w < 8 || rect.h < 8 || rect.w * rect.h > vw * vh * 0.5) continue;
      if (isNested(el) || [...added].some((a) => el.contains(a))) continue;
      const tag = el.tagName.toLowerCase();
      const name = nameOf(el, tag, "").slice(0, 120);
      if (!name) continue;
      push({ kind: "click", tag, role: `${tag} (clickable)`, name, inView: inViewport(rect), rect }, el, el);
    }
  }

  // Disambiguate repeated names ("Add to cart" x 10) with their row's text.
  const counts = new Map();
  for (const e of out) counts.set(`${e.kind}|${e.name}`, (counts.get(`${e.kind}|${e.name}`) || 0) + 1);
  for (const e of out) {
    if (counts.get(`${e.kind}|${e.name}`) < 2) continue;
    let node = refs.get(e.ref).parentElement;
    for (let i = 0; i < 8 && node; i++, node = node.parentElement) {
      const text = norm(node.innerText);
      if (text.length > e.name.length + 12) {
        e.ctx = norm(e.name ? text.replace(e.name, " ") : text).slice(0, 100);
        break;
      }
    }
  }

  // What a person sees: the open modal's text, else the text in the viewport.
  const visibleText = !includeText ? "" : (() => {
    const modal = [...document.querySelectorAll('[aria-modal="true"], dialog[open]')].filter(shown).at(-1);
    if (modal) return norm(modal.innerText).slice(0, textCap);
    const parts = [];
    let length = 0;
    let visited = 0;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node && length < textCap && visited < 5000; node = walker.nextNode()) {
      visited++;
      const text = norm(node.textContent);
      if (!text || !node.parentElement || !shown(node.parentElement)) continue;
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
      parts.push(text);
      length += text.length + 1;
    }
    return parts.join(" ").slice(0, textCap);
  })();

  return {
    url: location.href,
    title: document.title,
    scrollY: Math.round(scrollY),
    scrollHeight: document.documentElement.scrollHeight,
    viewport: [vw, vh],
    text: visibleText,
    elements: out,
  };
}

function pageLocate(target) {
  let el = globalThis.__bbRefs?.get(target) || null;
  if (!el) {
    try { el = document.querySelector(target); } catch {}
  }
  if (!el || !el.isConnected) return null;
  const select = el.tagName === "SELECT" ? el
    : el.querySelector("select")
      || (el.matches("label[for]") ? document.getElementById(el.htmlFor) : null);
  const r = el.getBoundingClientRect();
  return {
    x: r.left,
    y: r.top,
    w: r.width,
    h: r.height,
    vw: innerWidth,
    maxLength: typeof (select ? select.maxLength : el.maxLength) === "number" && (select ? select.maxLength : el.maxLength) >= 0
      ? (select ? select.maxLength : el.maxLength) : undefined,
    autocomplete: el.getAttribute?.("autocomplete") || "",
    value: select ? select.value : (el.isContentEditable ? el.innerText : (typeof el.value === "string" ? el.value : null)),
    selectedLabel: select && select.selectedIndex >= 0
      ? (select.options[select.selectedIndex]?.label || select.options[select.selectedIndex]?.text || "")
      : undefined,
    selectedIndex: select ? select.selectedIndex : null,
    checked: el.type === "checkbox" || el.type === "radio"
      ? el.checked
      : el.hasAttribute("aria-checked") ? el.getAttribute("aria-checked") === "true" : null,
  };
}

// A viewport point where a click lands on the element itself (or its label),
// not on something drawn over it such as a sticky dialog footer. Returns
// { x, y } or { x: null, blocker, interactive } when every sampled point is
// covered; null when the element is gone or outside the viewport.
function pageHitPoint(target) {
  let el = globalThis.__bbRefs?.get(target) || null;
  if (!el) {
    try { el = document.querySelector(target); } catch {}
  }
  if (!el || !el.isConnected) return null;
  const deepHit = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const hosts = new Set();
  for (let n = el.getRootNode(); n && n.host; n = n.host.getRootNode()) hosts.add(n.host);
  const navOf = (node) => node?.closest?.("header, nav, [role='banner'], [role='navigation']");
  const lands = (hit) => {
    if (!hit) return false;
    if (hit === el || el.contains(hit) || hosts.has(hit)) return true;
    const label = hit.closest?.("label");
    return Boolean(label && (label.control === el || label.contains(el)));
  };
  const r = el.getBoundingClientRect();
  const x0 = Math.max(r.left, 0);
  const x1 = Math.min(r.right, innerWidth);
  const y0 = Math.max(r.top, 0);
  const y1 = Math.min(r.bottom, innerHeight);
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  const fractions = [0.5, 0.3, 0.7, 0.12, 0.88];
  for (const fy of fractions) {
    for (const fx of fractions) {
      const x = x0 + (x1 - x0) * fx;
      const y = y0 + (y1 - y0) * fy;
      if (lands(deepHit(x, y))) return { x, y };
    }
  }
  const blocker = deepHit((x0 + x1) / 2, (y0 + y1) / 2);
  const control = blocker?.closest?.('a[href], button, input, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="menuitem"]');
  // Responsive headers commonly leave a menu panel over a sibling link while
  // the pointer travels through the nav. Treat that as a recoverable overlay:
  // the click target and the blocker are still in one header/nav container.
  // A real control elsewhere (notably sticky dialog footers) remains a hard
  // occlusion and is never clicked through.
  const sameNav = Boolean(navOf(el) && navOf(el) === navOf(blocker));
  const name = (blocker?.innerText || blocker?.getAttribute?.("aria-label") || blocker?.tagName || "").replace(/\s+/g, " ").trim();
  return { x: null, blocker: name.slice(0, 60), interactive: Boolean(control) && !sameNav };
}
export { pageHitPoint };

function pageScrollIntoView(target) {
  let el = globalThis.__bbRefs?.get(target) || null;
  if (!el) {
    try { el = document.querySelector(target); } catch {}
  }
  if (!el) return false;
  el.scrollIntoView({ block: "center", inline: "nearest" });
  return true;
}

function pageFullText(cap) {
  const body = document.body;
  if (!body) return { content: "", truncated: false, true_length: 0 };
  const closedOf = globalThis.__bbClosedOf;
  const shadowOf = (el) => el.shadowRoot || closedOf?.get(el) || null;
  let hasShadow = Boolean(shadowOf(body));
  if (!hasShadow) {
    for (const el of body.querySelectorAll("*")) {
      if (shadowOf(el)) {
        hasShadow = true;
        break;
      }
    }
  }
  if (!hasShadow) {
    const text = body.innerText ?? "";
    return { content: text.slice(0, cap), truncated: text.length > cap, true_length: text.length };
  }
  // Walk the composed flat tree (entering open/resolved-closed shadow roots and
  // projecting <slot> assigned nodes) so Web Component / Material 3 UIs appear
  // in page text without duplicating slotted light-DOM nodes or leaking hidden
  // subtrees.
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE"]);
  const BLOCK = new Set(["block", "flex", "grid", "table", "table-row", "table-cell", "list-item", "flow-root"]);
  const chunks = [];
  let visited = 0;
  const pushBreak = () => {
    if (chunks.length && chunks[chunks.length - 1] !== "\n") chunks.push("\n");
  };
  const walk = (node, hiddenVis) => {
    if (++visited > 150000) return;
    if (node.nodeType === 3) {
      if (hiddenVis) return;
      const raw = (node.nodeValue || "").replace(/\s+/g, " ");
      const trimmed = raw.trim();
      if (!trimmed) return;
      if (chunks.length && chunks[chunks.length - 1] !== "\n" && !chunks[chunks.length - 1].endsWith(" ")) {
        chunks.push(" ");
      }
      chunks.push(trimmed);
      return;
    }
    if (node.nodeType === 11) {
      for (const child of node.childNodes) walk(child, hiddenVis);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName || "").toUpperCase();
    if (SKIP.has(tag)) return;
    if (tag === "BR") {
      pushBreak();
      return;
    }
    if (tag === "SLOT") {
      const assigned = node.assignedNodes ? node.assignedNodes() : [];
      const kids = assigned.length ? assigned : node.childNodes;
      for (const child of kids) walk(child, hiddenVis);
      return;
    }
    const cs = getComputedStyle(node);
    if (cs.display === "none") return;
    const isHidden = cs.visibility === "hidden" || cs.visibility === "collapse";
    const isBlock = BLOCK.has(cs.display);
    if (isBlock) pushBreak();
    const shadow = shadowOf(node);
    if (shadow) {
      walk(shadow, isHidden);
    } else {
      for (const child of node.childNodes) walk(child, isHidden);
    }
    if (isBlock) pushBreak();
  };
  walk(body, false);
  const text = chunks.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { content: text.slice(0, cap), truncated: text.length > cap, true_length: text.length };
}

// ---------------------------------------------------------------------------
// Page driver: isolated-world reads + realistic CDP input on one tab.

const KEYS = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
};

const MAX_FRAME_UNITS = 20;
const AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: "iframe", exclude: false }, { exclude: true }],
};

export class PageDriver {
  constructor(session) {
    this.session = session;
    this.mouse = null;
    // Cross-origin iframe sessions attached under this tab only (flattened).
    this.childSessions = new Map(); // sessionId -> { sessionId, targetId, parent }
    this.frameOwners = new Map(); // frameId -> sessionId that owns its iframe element
    this.contexts = new Map(); // `${sessionId}|${frameId}` -> isolated world contextId
    this.mainFrameId = null;
    // Snapshot units: index 0 is the main frame, refs "f<k>e<n>" live in unit k.
    this.units = [{ sessionId: undefined, frameId: null, url: "" }];
    session.onEvent((msg) => this.onEvent(msg));
  }
  resetTarget() {
    this.childSessions.clear();
    this.frameOwners.clear();
    this.contexts.clear();
    this.mainFrameId = null;
    this.units = [{ sessionId: undefined, frameId: null, url: "" }];
  }
  async frameOwner(unit) {
    const cached = this.frameOwners.get(unit.frameId);
    const candidates = [unit.ownerSessionId, cached, undefined, ...this.childSessions.keys()]
      .filter((sid, i, all) => sid !== unit.sessionId && all.indexOf(sid) === i);
    let lastError;
    for (const owner of candidates) {
      let backendNodeId;
      try {
        ({ backendNodeId } = await this.session.sendCdp("DOM.getFrameOwner", { frameId: unit.frameId }, 5000, owner));
      } catch (err) {
        lastError = err;
      }
      // DOM.getFrameOwner can return an empty result during OOPIF promotion
      // (not just throw), including for an iframe inside a closed shadow root.
      // Search the parent DOM in that case before trying unrelated child
      // sessions; accepting a child session here makes a top-level widget's
      // own viewport look like its parent and produces huge bogus offsets.
      if (!backendNodeId) {
        try {
          const doc = await this.session.sendCdp("DOM.getDocument", { depth: -1, pierce: true }, 5000, owner);
          const query = await this.session.sendCdp("DOM.querySelectorAll", {
            nodeId: doc.root.nodeId,
            selector: "iframe",
          }, 5000, owner);
          let nodeIds = query.nodeIds || [];
          if (!nodeIds.length) {
            const flattened = await this.session.sendCdp("DOM.getFlattenedDocument", { depth: -1, pierce: true }, 5000, owner);
            nodeIds = (flattened.nodes || [])
              .filter((node) => String(node.nodeName || "").toLowerCase() === "iframe")
              .map((node) => node.nodeId);
          }
          for (const nodeId of nodeIds) {
            const described = await this.session.sendCdp("DOM.describeNode", { nodeId, depth: 0 }, 5000, owner);
            if (described.node?.frameId === unit.frameId) {
              backendNodeId = described.node.backendNodeId;
              break;
            }
          }
        } catch (fallbackError) {
          lastError = fallbackError;
        }
      }
      if (backendNodeId) {
        this.frameOwners.set(unit.frameId, owner);
        return { backendNodeId, owner };
      }
    }
    throw lastError || new Error("Could not resolve frame owner");
  }
  async frameOffset(unit, memo = new Map()) {
    if (!unit.frameId) return { x: 0, y: 0, w: Infinity, h: Infinity };
    const key = `${unit.sessionId || ""}|${unit.frameId}`;
    if (memo.has(key)) return memo.get(key);
    const { backendNodeId, owner } = await this.frameOwner(unit);
    let model;
    let lastError;
    // An OOPIF that is below the fold (or still being promoted) can have a
    // frame owner without a box model. Scroll that owner in its parent frame,
    // then retry: this also makes nested cross-origin frame offsets usable.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        ({ model } = await this.session.sendCdp("DOM.getBoxModel", { backendNodeId }, 5000, owner));
        if (model?.content?.length >= 6) break;
        throw new Error("Could not compute box model");
      } catch (err) {
        lastError = err;
        if (attempt === 2) throw lastError;
        await this.session.sendCdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }, 5000, owner).catch(() => {});
        await sleep(80);
      }
    }
    if (!model?.content?.length) throw lastError || new Error("Could not compute box model");
    const [x1, y1, x2, , , y3] = model.content;
    const modelW = x2 - x1;
    const modelH = y3 - y1;
    let base = { x: 0, y: 0 };
    let scaleX = 1;
    let scaleY = 1;
    if (owner) {
      const parent = this.childSessions.get(owner);
      if (parent) {
        // `targetId` identifies the iframe target, not its root frame. Resolve
        // the owner's root frame before walking one level up the OOPIF chain.
        // This matters for widgets nested inside a cross-origin iframe: the
        // nested frame's box model is relative to the owner's viewport.
        const tree = await this.session.sendCdp("Page.getFrameTree", {}, 5000, owner).catch(() => null);
        const rootFrameId = tree?.frameTree?.frame?.id;
        if (rootFrameId) {
          base = await this.frameOffset({
            sessionId: owner,
            frameId: rootFrameId,
            ownerSessionId: parent.parent || undefined,
          }, memo);
          const metrics = await this.session.sendCdp("Page.getLayoutMetrics", {}, 5000, owner).catch(() => null);
          const viewport = metrics?.cssLayoutViewport || metrics?.cssVisualViewport || metrics?.layoutViewport;
          const vw = viewport?.clientWidth || viewport?.width;
          const vh = viewport?.clientHeight || viewport?.height;
          if (Number.isFinite(vw) && vw > 0 && Number.isFinite(base.w) && base.w > 0) scaleX = base.w / vw;
          if (Number.isFinite(vh) && vh > 0 && Number.isFinite(base.h) && base.h > 0) scaleY = base.h / vh;
        }
      }
    } else if (unit.sessionId) {
      // A root OOPIF's box model is already in the parent's coordinate space.
      // Keep its on-screen box unchanged; this ratio is only diagnostic and
      // describes the child CSS viewport's mapping into that box.
      const metrics = await this.session.sendCdp("Page.getLayoutMetrics", {}, 5000, unit.sessionId).catch(() => null);
      const viewport = metrics?.cssLayoutViewport || metrics?.cssVisualViewport || metrics?.layoutViewport;
      const vw = viewport?.clientWidth || viewport?.width;
      const vh = viewport?.clientHeight || viewport?.height;
      const frameScaleX = Number.isFinite(vw) && vw > 0 ? modelW / vw : 1;
      const frameScaleY = Number.isFinite(vh) && vh > 0 ? modelH / vh : 1;
    }
    const offset = { x: base.x + x1 * scaleX, y: base.y + y1 * scaleY, w: modelW * scaleX, h: modelH * scaleY };
    memo.set(key, offset);
    return offset;
  }

  syncFrameViewport(sessionId) {
    return this.session.sendCdp("Emulation.setDeviceMetricsOverride", {
      width: this.session.currentWidth,
      height: this.session.currentHeight,
      deviceScaleFactor: this.session.deviceScaleFactor,
      mobile: this.session.isMobile,
    }, 15000, sessionId).catch(() => {});
  }

  onEvent(msg) {
    const sid = msg.sessionId;
    this.contexts ||= new Map();
    this.frameOwners ||= new Map();
    if (msg.method === "Page.frameNavigated") {
      const frame = msg.params.frame;
      if (!sid && !frame.parentId) {
        this.mainFrameId = frame.id;
        this.contexts.clear();
      } else {
        this.contexts.delete(`${sid || ""}|${frame.id}`);
      }
      // Navigation can reset the renderer's emulation. Re-apply after every
      // frame navigation, including the main document and hCaptcha challenge.
      void this.syncFrameViewport(sid);
    } else if (msg.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo } = msg.params;
      if (targetInfo.type !== "iframe") return;
      this.childSessions.set(sessionId, { sessionId, targetId: targetInfo.targetId, parent: sid || null });
      // Page events invalidate worlds on navigation; DOM resolves nested frame
      // owners; auto-attach reaches iframes nested inside this one. None of
      // these are observable from the page (no Runtime.enable).
      const send = (method, params = {}) => this.session.sendCdp(method, params, 15000, sessionId).catch(() => {});
      void send("Page.enable");
      void send("DOM.enable");
      // OOPIFs otherwise keep Chrome's 1920x1080 screen viewport instead of
      // the tab's emulated viewport. Full-screen captcha overlays then center
      // outside a narrow tab (for example x=866 in a 600px tab), so the
      // challenge is genuinely off-screen and root screenshots are blank.
      void this.syncFrameViewport(sessionId);
      void send("Target.setAutoAttach", AUTO_ATTACH);
    } else if (msg.method === "Target.detachedFromTarget") {
      this.childSessions.delete(msg.params.sessionId);
      for (const key of this.contexts.keys()) {
        if (key.startsWith(`${msg.params.sessionId}|`)) this.contexts.delete(key);
      }
    }
  }

  // Auto-attach to this tab's own cross-origin iframes. Scoped to the tab (not
  // the browser), iframes only (no workers), and without pausing new frames.
  attachFrames() {
    return this.session.sendCdp("Target.setAutoAttach", AUTO_ATTACH);
  }

  async world(unit = this.units[0]) {
    let frameId = unit.frameId;
    if (!unit.sessionId && !frameId) {
      if (!this.mainFrameId) {
        const { frameTree } = await this.session.sendCdp("Page.getFrameTree");
        this.mainFrameId = frameTree.frame.id;
      }
      frameId = this.mainFrameId;
    }
    const key = `${unit.sessionId || ""}|${frameId}`;
    if (this.contexts.has(key)) return this.contexts.get(key);
    const res = await this.session.sendCdp("Page.createIsolatedWorld", { frameId, worldName: WORLD_NAME }, 15000, unit.sessionId);
    this.contexts.set(key, res.executionContextId);
    return res.executionContextId;
  }

  forget(unit) {
    const frameId = unit.frameId || this.mainFrameId;
    this.contexts.delete(`${unit.sessionId || ""}|${frameId}`);
  }

  async run(fn, arg = null, timeoutMs = 10000, unit = this.units[0]) {
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
    for (let attempt = 0; ; attempt++) {
      try {
        const contextId = await this.world(unit);
        const res = await this.session.sendCdp("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true }, timeoutMs, unit.sessionId);
        if (res?.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "page script error");
        }
        return res?.result?.value;
      } catch (err) {
        const message = String(err?.message);
        // Navigation destroys the world; a dead renderer destroys the target.
        if (attempt < 2 && (/context/i.test(message) || /CDP (?:timeout|socket closed|target reset)/i.test(message))) {
          if (/CDP /i.test(message)) await this.session.recoverAfterTimeout("page driver");
          this.resetTarget();
          unit = this.units[0];
          await sleep(250);
          continue;
        }
        throw err;
      }
    }
  }

  // Every frame in the tab: in-process frames from each session's frame tree,
  // plus the root frame of each attached cross-origin iframe session. Captcha
  // widget frames are included but flagged.
  async frameUnits() {
    const units = [{ sessionId: undefined, frameId: null, url: "", parentSessionId: null }];
    const sessions = [{ sessionId: undefined, parent: null }, ...this.childSessions.values()];
    for (const s of sessions) {
      let tree;
      try {
        tree = (await this.session.sendCdp("Page.getFrameTree", {}, 5000, s.sessionId)).frameTree;
      } catch {
        continue;
      }
      const walk = (node, isRoot) => {
        // Keep walking after the normal snapshot cap: captcha widgets can be
        // nested below many Stripe OOPIFs and must remain discoverable.
        const url = `${node.frame.url || ""}${node.frame.urlFragment || ""}`;
        const captcha = CAPTCHA_FRAMES.test(url);
        if (!(isRoot && !s.sessionId) && (units.length <= MAX_FRAME_UNITS || captcha)) {
          // An OOPIF's root frame is owned by an element in the parent session.
          units.push({ sessionId: s.sessionId, frameId: node.frame.id, url, ownerSessionId: isRoot ? s.parent || undefined : s.sessionId, captcha });
        }
        for (const child of node.childFrames || []) walk(child, false);
      };
      walk(tree, true);
    }
    return units;
  }


  // Resolve closed shadow roots of this frame's custom elements into the world.
  async resolveClosedShadowRoots(unit) {
    const contextId = await this.world(unit);
    const send = (method, params) => this.session.sendCdp(method, params, 5000, unit.sessionId);
    for (let round = 0; round < 2; round++) {
      const count = await this.run(pageCollectShadowHosts, 60, 10000, unit);
      if (!count) return;
      for (let i = 0; i < count; i++) {
        const host = await send("Runtime.evaluate", { expression: `globalThis.__bbHosts[${i}]`, contextId });
        const hostId = host?.result?.objectId;
        if (!hostId) continue;
        try {
          const { node } = await send("DOM.describeNode", { objectId: hostId, depth: 1 });
          const closed = (node.shadowRoots || []).find((r) => r.shadowRootType === "closed");
          if (closed) {
            const { object } = await send("DOM.resolveNode", { backendNodeId: closed.backendNodeId, executionContextId: contextId });
            await send("Runtime.callFunctionOn", {
              objectId: hostId,
              functionDeclaration: "function (root) { globalThis.__bbClosedOf.set(this, root); }",
              arguments: [{ objectId: object.objectId }],
            });
            await send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {});
          } else {
            await send("Runtime.callFunctionOn", { objectId: hostId, functionDeclaration: "function () { globalThis.__bbNoShadow.add(this); }" });
          }
        } finally {
          await send("Runtime.releaseObject", { objectId: hostId }).catch(() => {});
        }
      }
    }
  }

  async snapshot() {
    const units = await this.frameUnits();
    this.units = units;
    await this.resolveClosedShadowRoots(units[0]).catch(() => {});
    const main = await this.run(pageSnapshot, { textCap: 1500, maxRefs: 600, prefix: "", includeText: true, captchaSrc: CAPTCHA_FRAMES.source, captchaDom: CAPTCHA_DOM_SELECTOR }, 15000, units[0]);
    const [vw, vh] = main.viewport;
    const memo = new Map();
    let unreachable = 0;
    for (let k = 1; k < units.length; k++) {
      const unit = units[k];
      if (unit.captcha) continue;
      try {
        const off = await this.frameOffset(unit, memo);
        if (off.w < 2 || off.h < 2) continue;
        await this.resolveClosedShadowRoots(unit).catch(() => {});
        const sub = await this.run(pageSnapshot, { textCap: 300, maxRefs: 200, prefix: `f${k}`, includeText: true, captchaSrc: CAPTCHA_FRAMES.source, captchaDom: CAPTCHA_DOM_SELECTOR }, 15000, unit);
        let host = "";
        try { host = new URL(sub.url).host; } catch {}
        if (sub.text && off.y + off.h > 0 && off.y < vh) (main.frameText ||= []).push({ frame: host, text: sub.text });
        for (const e of sub.elements) {
          const x = off.x + e.rect.x;
          const y = off.y + e.rect.y;
          e.rect = { ...e.rect, x: Math.round(x), y: Math.round(y) };
          e.inView = e.inView && y + e.rect.h > 0 && y < vh && x + e.rect.w > 0 && x < vw;
          if (e.captchaImage?.rect) {
            e.captchaImage.rect = {
              ...e.captchaImage.rect,
              x: Math.round(off.x + e.captchaImage.rect.x),
              y: Math.round(off.y + e.captchaImage.rect.y),
            };
          }
          e.frame = host;
          main.elements.push(e);
        }
      } catch {
        unreachable++;
      }
    }
    if (unreachable) main.unreachableFrames = unreachable;
    return main;
  }

  unitFor(target) {
    const m = /^f(\d+)e(?:\d+|img\d+)$/.exec(target);
    if (!m) return this.units[0];
    return this.units[Number(m[1])] || null;
  }

  fullText(cap) {
    return this.run(pageFullText, cap);
  }

  // Read-only: page text plus each embedded frame's text. Leaves this.units and
  // the element refs alone, so it is safe while a goal drives the tab.
  async readPage(cap) {
    const page = await this.run(pageFullText, cap);
    const frames = [];
    for (const unit of (await this.frameUnits()).slice(1)) {
      if (unit.captcha) continue;
      const sub = await this.run(pageFullText, 2000, 5000, unit).catch(() => null);
      if (!sub?.content.trim()) continue;
      let host = "";
      try { host = new URL(unit.url).host; } catch {}
      frames.push({ frame: host, text: sub.content, truncated: sub.truncated });
    }
    return { ...page, ...(frames.length ? { frames } : {}) };
  }

  async locate(target) {
    const unit = this.unitFor(target);
    if (!unit) return null;
    const loc = await this.run(pageLocate, target, 10000, unit);
    if (!loc || unit === this.units[0]) return loc;
    const off = await this.frameOffset(unit);
    const { vw, vh } = this.viewport();
    return { ...loc, x: loc.x + off.x, y: loc.y + off.y, vw, vh };
  }

  runFor(target, fn) {
    const unit = this.unitFor(target);
    return unit ? this.run(fn, target, 10000, unit) : null;
  }

  viewport() {
    return { vw: this.session.currentWidth || 600, vh: this.session.currentHeight || 900 };
  }

  async moveTo(x, y) {
    const { vw, vh } = this.viewport();
    const from = this.mouse || { x: vw * rand(0.35, 0.65), y: vh * rand(0.35, 0.65) };
    const dx = x - from.x;
    const dy = y - from.y;
    const dist = Math.hypot(dx, dy);
    const steps = clamp(Math.round(dist / 22), 6, 28);
    const bend = (Math.random() - 0.5) * Math.min(120, dist * 0.25);
    const nx = dist ? -dy / dist : 0;
    const ny = dist ? dx / dist : 0;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const arc = Math.sin(Math.PI * t) * bend;
      await this.session.sendCdp("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: from.x + dx * eased + nx * arc,
        y: from.y + dy * eased + ny * arc,
      });
      await pause(6, 16);
    }
    this.mouse = { x, y };
  }

  async clickAt(x, y) {
    await this.moveTo(x, y);
    await pause(60, 180);
    await this.session.sendCdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await pause(50, 120);
    await this.session.sendCdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  }

  async wheel(deltaY) {
    const { vw, vh } = this.viewport();
    if (!this.mouse || !Number.isFinite(this.mouse.x) || !Number.isFinite(this.mouse.y)) {
      await this.moveTo(vw * 0.5, vh * 0.5);
    }
    const notches = Math.max(1, Math.round(Math.abs(deltaY) / 100));
    const sign = Math.sign(deltaY) || 1;
    for (let i = 0; i < notches; i++) {
      await this.session.sendCdp("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: this.mouse.x,
        y: this.mouse.y,
        deltaX: 0,
        deltaY: sign * rand(90, 120),
      });
      await pause(25, 60);
    }
  }

  // Wheel-scroll until the element's centre is comfortably inside the viewport.
  async ensureInView(target) {
    let loc = await this.locate(target);
    for (let attempt = 0; loc && attempt < 14; attempt++) {
      const cy = loc.y + loc.h / 2;
      if (loc.h > 0 && cy >= 60 && cy <= loc.vh - 60) return loc;
      await this.moveTo(clamp(loc.x + loc.w / 2, 20, loc.vw - 20), clamp(cy, 40, loc.vh - 40));
      await this.wheel(clamp(cy - loc.vh / 2, -loc.vh * 0.8, loc.vh * 0.8));
      await pause(120, 220);
      const next = await this.locate(target);
      if (next && Math.abs(next.y - loc.y) < 2) {
        // Wheel cannot move it (e.g. fixed container): last-resort programmatic scroll.
        await this.runFor(target, pageScrollIntoView);
        await pause(150, 250);
        return this.locate(target);
      }
      loc = next;
    }
    return loc;
  }

  // Unoccluded viewport point on the element, main-page coordinates. Scrolls
  // the element to the centre of its scroll container once when something is
  // drawn over it (sticky footers, cookie bars). Returns null when the element
  // is gone, { x, y } when reachable, or { x: null, blocker, interactive }.
  async reachablePoint(target) {
    const loc = await this.ensureInView(target);
    if (!loc || loc.w <= 0 || loc.h <= 0) return null;
    const unit = this.unitFor(target);
    const probe = async () => {
      const hit = await this.run(pageHitPoint, target, 10000, unit);
      if (!hit || hit.x == null || unit === this.units[0]) return hit;
      const off = await this.frameOffset(unit);
      return { x: hit.x + off.x, y: hit.y + off.y };
    };
    let hit = await probe();
    if (hit && hit.x == null) {
      await this.runFor(target, pageScrollIntoView);
      await pause(150, 250);
      hit = await probe();
    }
    return hit ?? { x: null, blocker: "", interactive: false, loc };
  }

  async click(target) {
    const hit = await this.reachablePoint(target);
    if (!hit) return false;
    if (hit.x != null) {
      await this.clickAt(hit.x + rand(-1.5, 1.5), hit.y + rand(-1.5, 1.5));
      return true;
    }
    // Covered by another control: clicking would hit that control instead.
    if (hit.interactive) throw new Error(`element is covered by "${hit.blocker}"; clicking would hit that instead`);
    // Covered by a passive overlay (e.g. a styled span over a hidden checkbox):
    // click where the element is, as before.
    const loc = await this.locate(target);
    if (!loc || loc.w <= 0 || loc.h <= 0) return false;
    await this.clickAt(loc.x + loc.w * rand(0.3, 0.7), loc.y + loc.h * rand(0.3, 0.7));
    return true;
  }

  async keyEvent(params) {
    await this.session.sendCdp("Input.dispatchKeyEvent", params);
  }

  async press(key, modifiers = 0) {
    const k = KEYS[key];
    const base = { key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers };
    await this.keyEvent(k.text ? { type: "keyDown", ...base, text: k.text, unmodifiedText: k.text } : { type: "rawKeyDown", ...base });
    await pause(30, 80);
    await this.keyEvent({ type: "keyUp", ...base });
  }

  async selectAll() {
    const ctrl = { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, modifiers: 2 };
    const a = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 };
    await this.keyEvent({ type: "rawKeyDown", ...ctrl });
    await pause(40, 90);
    await this.keyEvent({ type: "rawKeyDown", ...a, commands: ["selectAll"] });
    await pause(30, 70);
    await this.keyEvent({ type: "keyUp", ...a });
    await this.keyEvent({ type: "keyUp", ...ctrl, modifiers: 0 });
  }

  async typeChar(ch) {
    const letter = /^[a-z]$/i.test(ch);
    const digit = /^[0-9]$/.test(ch);
    const upper = /^[A-Z]$/.test(ch);
    const code = letter ? `Key${ch.toUpperCase()}` : digit ? `Digit${ch}` : ch === " " ? "Space" : "";
    const vk = letter ? ch.toUpperCase().charCodeAt(0) : digit ? ch.charCodeAt(0) : ch === " " ? 32 : 0;
    const base = { key: ch, code, windowsVirtualKeyCode: vk, modifiers: upper ? 8 : 0 };
    await this.keyEvent({ type: "keyDown", ...base, text: ch, unmodifiedText: upper ? ch.toLowerCase() : ch });
    await pause(20, 60);
    await this.keyEvent({ type: "keyUp", ...base });
  }

  async clearFocused(target) {
    const current = await this.locate(target);
    if (!current?.value) return;
    await this.selectAll();
    await pause(40, 100);
    await this.press("Backspace");
    await pause(60, 140);
  }
}

// ---------------------------------------------------------------------------
// Redaction for everything returned to the caller.

// Card-like numbers: 4-digit groups (4242 4242 4242 4242) or 13-19 contiguous digits.
const CARD_LIKE = /\b(?:\d{4}[ -]?){3}\d{1,7}\b|\b\d{13,19}\b/g;

// A run of 6 or more digits, single spaces or dashes allowed between them.
const DIGIT_RUN = /\d(?:[ -]?\d){5,}/g;

// Secret values become [secret:<name>]; longest first so overlaps redact fully.
// ai-browser.VAULT.4: a long numeric secret (a card number) is also redacted
// where it shows up reformatted or in part, as a model describing a half-typed
// field writes it ("4242 4242 424"): any run of 6+ digits found in its digits.
export function makeRedactor(secrets, includeShort = false) {
  const values = Object.entries(secrets).filter(([, v]) => includeShort ? v.length > 0 : v.length >= 3)
    .sort((a, b) => b[1].length - a[1].length);
  const numeric = values.map(([name, v]) => [name, v.replace(/[ -]/g, "")]).filter(([, d]) => /^\d{12,}$/.test(d));
  return (s) => {
    let out = String(s ?? "");
    for (const [name, value] of values) out = out.split(value).join(`[secret:${name}]`);
    if (numeric.length) {
      out = out.replace(DIGIT_RUN, (run) => {
        const digits = run.replace(/[ -]/g, "");
        const hit = numeric.find(([, d]) => d.includes(digits));
        return hit ? `[secret:${hit[0]}]` : run;
      });
    }
    return out.replace(CARD_LIKE, "[number]");
  };
}

function redactUrl(u, redact) {
  try {
    const url = new URL(u);
    const long = [...url.searchParams].filter(([, v]) => v.length > 24).map(([k]) => k);
    for (const k of long) url.searchParams.set(k, "[redacted]");
    return redact(url.toString());
  } catch {
    return redact(u);
  }
}

// ---------------------------------------------------------------------------
// Goal spec.

const fail400 = (message) => Object.assign(new Error(message), { statusCode: 400 });

function stringMap(value, field) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw fail400(`${field} must be an object of strings`);
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") throw fail400(`${field}.${k} must be a string`);
  }
  return { ...value };
}

function stringList(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw fail400(`${field} must be an array of strings`);
  return value.map((v) => v.trim()).filter(Boolean);
}

// promptAnswers: [{ match, value } | { match, secret }]. `match` is a
// case-insensitive substring of the prompt() message, or a regular expression
// written as "/pattern/flags"; `secret` names a `secrets` entry.
function promptAnswerList(value, secrets) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw fail400("promptAnswers must be an array of {match, value} objects");
  return value.map((entry, i) => {
    const field = `promptAnswers[${i}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw fail400(`${field} must be an object`);
    if (typeof entry.match !== "string" || !entry.match.trim()) throw fail400(`${field}.match must be a non-empty string`);
    if ((entry.value == null) === (entry.secret == null)) throw fail400(`${field} needs exactly one of value or secret`);
    if (entry.value != null && typeof entry.value !== "string") throw fail400(`${field}.value must be a string`);
    if (entry.secret != null && !Object.hasOwn(secrets, entry.secret)) throw fail400(`${field}.secret must name a secrets entry`);
    const regex = /^\/(.+)\/([a-z]*)$/s.exec(entry.match);
    if (regex) {
      try {
        new RegExp(regex[1], regex[2]);
      } catch {
        throw fail400(`${field}.match is not a valid regular expression`);
      }
    }
    return { match: entry.match, value: entry.value ?? secrets[entry.secret] };
  });
}

function promptMatches(match, message) {
  const regex = /^\/(.+)\/([a-z]*)$/s.exec(match);
  if (regex) return new RegExp(regex[1], regex[2]).test(message);
  return message.toLowerCase().includes(match.toLowerCase());
}

// How the daemon answers a page dialog for the goal running on its tab (none:
// null). Dialogs are not rendered in the screencast, so nobody else could:
// alerts and beforeunload are acknowledged; confirm() is accepted and prompt()
// answered (with the first matching promptAnswers value) only for a goal
// allowed irreversible actions; anything else is dismissed.
export function answerDialog(goal, type, message) {
  if (type === "alert" || type === "beforeunload") return { accept: true };
  if (goal?.allowIrreversible !== true) return { accept: false };
  if (type === "confirm") return { accept: true };
  if (type === "prompt") {
    const answer = goal.promptAnswers?.find((a) => promptMatches(a.match, String(message || "")));
    if (answer) return { accept: true, promptText: answer.value };
  }
  return { accept: false };
}

// Accepts "example.com", "*.example.com", or a URL; matches the host and its subdomains.
function normalizeDomain(d) {
  const raw = d.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+/, "");
  try {
    return raw.includes("://") ? new URL(raw).hostname : raw.split("/")[0];
  } catch {
    throw fail400(`allowedDomains entry "${d}" is not a domain`);
  }
}

export const VAULT_PLACEHOLDER = "@vault";

// `armed`: the tab's vault secrets (secrets.js). They join the spec's own and
// win over a same-named entry, which a caller sets only as a placeholder.
export function normalizeSpec(raw, armed = {}) {
  const goal = String(raw?.goal || "").trim();
  if (!goal) throw fail400("goal is required");
  const extract = raw.extract == null ? null : raw.extract;
  if (extract && (typeof extract.instruction !== "string" || !extract.instruction.trim())) throw fail400("extract.instruction is required");
  if (extract?.schema != null && (typeof extract.schema !== "object" || Array.isArray(extract.schema))) throw fail400("extract.schema must be a JSON Schema object");
  if (raw.captcha != null && raw.captcha !== "auto" && raw.captcha !== "off") throw fail400('captcha must be "auto" or "off"');
  if (raw.maxSubmits != null && (!Number.isInteger(raw.maxSubmits) || raw.maxSubmits < 1)) throw fail400("maxSubmits must be an integer >= 1");
  if (raw.promptAnswers?.length && raw.allowIrreversible !== true) throw fail400("promptAnswers needs allowIrreversible: true");
  const files = raw.files == null ? [] : raw.files;
  if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) {
    throw fail400("files must be an array of paths");
  }
  const secrets = { ...stringMap(raw.secrets, "secrets"), ...armed };
  // A caller names a vault secret with the placeholder "@vault"; one the tab
  // no longer holds (expired, tab closed) must fail, never be typed as text.
  const missing = Object.keys(secrets).filter((name) => secrets[name] === VAULT_PLACEHOLDER);
  if (missing.length) throw fail400(`This tab holds no vault secret ${missing.join(", ")} (expired or never armed): request the item again with \`bb bitwarden request ... --tab-id <tab>\``);
  return {
    goal,
    startUrl: raw.startUrl ? String(raw.startUrl) : undefined,
    successCriteria: raw.successCriteria ? String(raw.successCriteria).trim() : "",
    failureCriteria: raw.failureCriteria ? String(raw.failureCriteria).trim() : "",
    constraints: stringList(raw.constraints, "constraints"),
    inputs: stringMap(raw.inputs, "inputs"),
    secrets,
    files: [...files],
    allowedDomains: stringList(raw.allowedDomains, "allowedDomains").map(normalizeDomain),
    extract: extract ? { instruction: extract.instruction.trim(), ...(extract.schema ? { schema: extract.schema } : {}) } : null,
    allowIrreversible: raw.allowIrreversible === true,
    promptAnswers: promptAnswerList(raw.promptAnswers, secrets),
    captcha: raw.captcha || "auto",
    maxSteps: clamp(Number(raw.maxSteps) || 24, 1, 60),
    maxSeconds: clamp(Number(raw.maxSeconds) || 180, 10, 270),
    maxChars: clamp(Number(raw.maxChars) || 6000, 100, 200000),
    maxSubmits: raw.maxSubmits ?? 1,
  };
}

function hostAllowed(spec, u) {
  if (!spec.allowedDomains.length) return true;
  let url;
  try {
    url = new URL(u);
  } catch {
    return true;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  const host = url.hostname.toLowerCase();
  return spec.allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
}

// Page.navigate reports network failures in its result instead of rejecting
// the CDP call.  Wait for the main document's load event as well: slow sites
// otherwise leave about:blank for the agent's first look at the page.
async function navigateToStart(session, url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let cancelLoad;
    let navigationSeen = false;
    const load = typeof session.onEvent === "function"
      ? new Promise((resolve) => {
        let settled = false;
        let off = () => {};
        let timer;
        const finish = (loaded) => {
          if (settled) return;
          settled = true;
          off();
          clearTimeout(timer);
          resolve(loaded);
        };
        off = session.onEvent((msg) => {
          if (msg.sessionId) return;
          if (msg.method === "Page.frameNavigated" && !msg.params.frame.parentId) {
            navigationSeen = true;
          } else if (msg.method === "Page.loadEventFired" && navigationSeen) {
            finish(true);
          }
        });
        timer = setTimeout(() => finish(false), 8000);
        cancelLoad = () => finish(false);
      })
      : null;
    let result;
    try {
      result = await session.sendCdp("Page.navigate", { url });
    } catch (err) {
      cancelLoad?.();
      if (attempt === 0 && /CDP timeout .*Page\.navigate/i.test(String(err?.message || err))) {
        // A renderer can remain listed as a live target while its navigation
        // handler is wedged. The daemon replaces that target on this timeout;
        // retry against the replacement instead of starting the agent on
        // about:blank.
        await session.recoverAfterTimeout("Page.navigate");
        continue;
      }
      throw err;
    }
    if (result?.errorText) {
      if (/ERR_ABORTED/i.test(result.errorText) && load && await load) {
        session.currentUrl = url;
        return;
      }
      cancelLoad?.();
      throw new Error(`navigation to ${url} failed: ${result.errorText}`);
    }
    session.currentUrl = url;
    if (load && result?.frameId) await load;
    return;
  }
}

// ---------------------------------------------------------------------------
// The browser-use runner (agent.py), in a venv built from agent-requirements.txt.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT_SCRIPT = path.join(HERE, "agent.py");
const AGENT_REQUIREMENTS = path.join(HERE, "agent-requirements.txt");
const AGENT_VENV = path.join(HERE, "agent-venv");
const AGENT_PYTHON = path.join(AGENT_VENV, "bin", "python");
const AGENT_STAMP = path.join(AGENT_VENV, ".requirements");
const AGENT_LOG = path.join(HERE, "agent-last.log");
const GOALS_DIR = path.join(os.homedir(), ".patchright-browser", "goals");
const GOAL_LOG_RETENTION_MS = 7 * 24 * 3600 * 1000;
// The model that drives the browser and extracts data, on bb's Claude subscription.
const AGENT_MODEL = "claude-sonnet-5";
// The runner's own model call can be blocked in a synchronous worker thread.
// Kill it at the hard goal budget rather than allowing an extra grace period
// that turns a maxSeconds goal into a much longer request or hides its timeout
// from the caller.
export function runnerKillAfterMs(maxSeconds, captchaMs = 0) {
  return Math.max(0, Number(maxSeconds) || 0) * 1000 + Math.max(0, Number(captchaMs) || 0);
}
const EXTRACT_CHARS = 60000;
// How long Claude Code gets for one answer. A box's call can wait longer than this for a bb server that is
// restarting (ai-browser.FIX.4-1), so the limit is on the run, not on the wait.
const STEP_ANSWER_MS = 90_000;
const EXTRACT_ANSWER_MS = 60_000;

function pruneGoalLogs(now = Date.now()) {
  fs.mkdirSync(GOALS_DIR, { recursive: true });
  for (const file of fs.readdirSync(GOALS_DIR, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".log")) continue;
    const full = path.join(GOALS_DIR, file.name);
    try {
      if (now - fs.statSync(full).mtimeMs > GOAL_LOG_RETENTION_MS) fs.rmSync(full, { force: true });
    } catch {}
  }
}

function findUv() {
  const dirs = [...String(process.env.PATH || "").split(path.delimiter), path.join(os.homedir(), ".local", "bin"), path.join(os.homedir(), ".cargo", "bin")];
  return [process.env.UV, ...dirs.filter(Boolean).map((d) => path.join(d, "uv"))].find((p) => p && fs.existsSync(p));
}

function execFileAsync(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(file)} ${args[0]} failed: ${String(stderr || err.message).slice(-800)}`));
      else resolve(stdout);
    });
  });
}

async function buildAgentVenv() {
  const wanted = fs.readFileSync(AGENT_REQUIREMENTS, "utf8");
  if (fs.existsSync(AGENT_PYTHON) && fs.existsSync(AGENT_STAMP) && fs.readFileSync(AGENT_STAMP, "utf8") === wanted) return;
  const uv = findUv();
  if (!uv) throw new Error("uv not found: install it (https://docs.astral.sh/uv/) so the AI Browser can build its browser-use runner");
  fs.rmSync(AGENT_VENV, { recursive: true, force: true });
  await execFileAsync(uv, ["venv", "--quiet", "--python", "3.12", AGENT_VENV], 300000);
  await execFileAsync(uv, ["pip", "install", "--quiet", "--python", AGENT_PYTHON, "-r", AGENT_REQUIREMENTS], 600000);
  fs.writeFileSync(AGENT_STAMP, wanted);
}

let venvPromise = null;
function ensureAgentVenv() {
  venvPromise ??= buildAgentVenv().finally(() => { venvPromise = null; });
  return venvPromise;
}

// ai-browser.GOAL.9: the runner prints each finished step as a
// {"progress": step} line before its result line, so a runner killed at the
// budget (or crashing) still reports the steps it took.
export function progressSteps(stdout) {
  const steps = [];
  for (const line of String(stdout).split("\n")) {
    if (!line.startsWith('{"progress"')) continue;
    try {
      const { progress } = JSON.parse(line);
      if (progress && typeof progress === "object") steps.push(progress);
    } catch {}
  }
  return steps;
}

// ai-browser.GOAL.3/FIX.1: runner termination always has a cause and each
// goal gets a redacted seven-day log.
function runAgent(job, goal, signal, redact) {
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|OPENAI_|BROWSER_USE_)/.test(k)));
    Object.assign(env, {
      ANONYMIZED_TELEMETRY: "false",
      BROWSER_USE_SETUP_LOGGING: "false",
      BROWSER_USE_CLOUD_SYNC: "false",
      BROWSER_USE_CLOUD_HINTS: "false",
      PYTHONUNBUFFERED: "1",
    });
    const child = spawn(AGENT_PYTHON, [AGENT_SCRIPT], { cwd: HERE, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killedFor = null;
    let settled = false;
    const started = Date.now();
    const kill = (reason) => {
      if (killedFor) return;
      killedFor = reason;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    };
    const onAbort = () => kill(String(signal?.reason || "cancelled"));
    const hung = setInterval(() => {
      if (Date.now() - started > runnerKillAfterMs(job.spec.maxSeconds, goal.captchaMs)) {
        kill(`budget exhausted (maxSeconds=${job.spec.maxSeconds})`);
      }
    }, 1000);
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearInterval(hung);
      signal?.removeEventListener("abort", onAbort);
      pruneGoalLogs();
      const runnerLog = job.goalLog || AGENT_LOG;
      fs.mkdirSync(path.dirname(runnerLog), { recursive: true });
      // ai-browser.FIX.1: the goal's log holds the runner's stderr and how the
      // goal ended (status, cause, each step's action), so a failed goal can be
      // diagnosed from `bb ai-browser logs --goal=<id>` alone.
      const outcome = {
        goalId: job.daemon?.goalId ?? null,
        exitedAfterMs: Date.now() - started,
        status: out?.status ?? null,
        error: out?.error ?? null,
        steps: Array.isArray(out?.steps) ? out.steps.map((s) => ({ action: s?.action ?? null, detail: s?.detail ?? null })) : [],
      };
      fs.writeFile(runnerLog, redact(`${stderr}\n--- outcome ---\n${JSON.stringify(outcome, null, 1)}\n`), () => {});
      fs.writeFile(AGENT_LOG, redact(stderr), () => {});
      resolve(out);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-200000); });
    child.on("error", (err) => finish({ status: "aborted", error: `runner failed to start: ${err.message}`, steps: [] }));
    child.on("close", (code, termSignal) => {
      if (killedFor) {
        const status = /^budget exhausted/.test(killedFor) ? "timeout" : "aborted";
        return finish({ status, error: killedFor, steps: progressSteps(stdout) });
      }
      try {
        const parsed = JSON.parse(stdout.trim().split("\n").pop());
        if (parsed?.status === "aborted" && !parsed.error) parsed.error = `runner exited with code ${code ?? "null"}${termSignal ? ` (${termSignal})` : ""}`;
        if (parsed && !parsed.steps?.length) parsed.steps = progressSteps(stdout);
        finish(parsed);
      } catch {
        finish({ status: "aborted", error: `runner exited with code ${code ?? "null"}${termSignal ? ` (${termSignal})` : ""}: ${redact(stderr.slice(-800))}`, steps: progressSteps(stdout) });
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(job));
  });
}

// Typed data from the final page and the agent's report. Structured output is
// an object, so other schemas ride in a wrapper.
async function extractData(claude, extract, report, text, url, signal) {
  const wrap = extract.schema && extract.schema.type !== "object";
  const schema = !extract.schema ? { type: "object" } : wrap ? { type: "object", properties: { data: extract.schema }, required: ["data"] } : extract.schema;
  const { output } = await ask(claude, {
    model: AGENT_MODEL,
    system: "You extract data from a web page. Use only what the page text or the browsing agent's report states; use null for anything neither states.",
    content: [{
      type: "text",
      text: `Instruction: ${extract.instruction}\nPage URL: ${url}\n\nThe browsing agent's final report:\n${report || "(none)"}\n\nFinal page text:\n${text}`,
    }],
    schema,
    timeoutMs: EXTRACT_ANSWER_MS,
  }, signal);
  return wrap ? output.data : output;
}

// ai-browser.MODEL.1: agent.py asks the daemon, which holds the goal's model
// access; the runner's process never does.
export function askForGoal(goal, request, signal) {
  return ask(goal.claude, { ...request, model: AGENT_MODEL, timeoutMs: STEP_ANSWER_MS }, signal);
}

// ---------------------------------------------------------------------------
// Goal run.

// keys: { claude: { baseUrl, token } (bb's Account Pooler) or { held: HeldCalls } (on a box), daemon: { baseUrl, token }, cdpUrl }
export async function runGoal(session, rawSpec, keys, signal) {
  // ai-browser.VAULT.2: the tab's vault secrets are typed by name and redacted
  // from everything the goal returns, like the caller's own secrets.
  const spec = normalizeSpec(rawSpec, session.secrets?.values() ?? {});
  const vaultSecrets = session.secrets?.status();
  if (!keys.claude) throw fail400("No Claude account available: add one to bb's Account Pooler (`bb pool`)");
  if (spec.startUrl && !hostAllowed(spec, spec.startUrl)) throw fail400(`startUrl ${spec.startUrl} is outside allowedDomains`);
  const started = Date.now();
  const redact = makeRedactor(spec.secrets);
  session.setEventRedactor?.(makeRedactor(spec.secrets, true));
  const passkey = session.passkey?.status();
  const passkeyArmed = passkey?.state === "armed" ? passkey : null;
  const totp = session.totp?.status();
  const totpArmed = totp?.state === "armed" ? totp : null;
  const goal = {
    id: keys.goalId || `${started}-${Math.random().toString(36).slice(2)}`,
    startedAt: started,
    allowIrreversible: spec.allowIrreversible,
    promptAnswers: spec.promptAnswers,
    claude: keys.claude,
    captchaMode: spec.captcha,
    captchaDone: new Set(),
    captchaMs: 0,
    usage: { captcha_solver_turns: 0 },
    redact,
    sessions: new Set([session]),
    abortCause: null,
  };
  session.goal = goal;
  // Tabs live in their own windows with focus emulation always on, so a goal
  // never needs to bring its tab forward (and never fights a parallel goal).
  session.triggerActiveTicker((spec.maxSeconds + 5) * 1000);

  let out;
  try {
    const wantedRequirements = fs.readFileSync(AGENT_REQUIREMENTS, "utf8");
    const hasRunner = fs.existsSync(AGENT_PYTHON) && fs.existsSync(AGENT_STAMP) &&
      fs.readFileSync(AGENT_STAMP, "utf8") === wantedRequirements;
    if (!hasRunner) {
      fs.mkdirSync(path.dirname(keys.goalLog), { recursive: true });
      fs.appendFileSync(keys.goalLog, `[progress] Building missing AI Browser runner from ${path.basename(AGENT_REQUIREMENTS)}\n`);
      await ensureAgentVenv();
    }
    // The previous goal's runner dropped the tab's WebAuthn authenticators when
    // it detached (see passkey.js); the start page may prompt as it loads.
    await session.passkey?.ensure().catch(() => {});
    if (spec.startUrl) {
      await navigateToStart(session, spec.startUrl);
      await sleep(600);
    }
    out = await runAgent({
      spec: totpArmed ? { ...spec, secrets: { ...spec.secrets, totp_code: "__BB_TOTP_LIVE__" } } : spec,
      model: AGENT_MODEL,
      cdpUrl: keys.cdpUrl,
      targetId: session.targetId,
      daemon: { ...keys.daemon, tabId: session.tabId, threadId: session.threadId, goalId: goal.id },
      goalLog: keys.goalLog,
      ...(passkeyArmed
        ? { passkeyHint: `This browser holds a passkey for ${passkeyArmed.rpId}${passkeyArmed.userName ? ` (${redact(passkeyArmed.userName)})` : ""}. Where the site offers to sign in with a passkey, choose that; the browser answers the passkey prompt by itself, once. If the site then reports that the passkey failed, retry at most once; after that, stop and report it.` }
        : {}),
      ...(totpArmed
        ? { totpHint: `This browser holds a live TOTP for this tab. Use the totp_code secret for the one-time-code field; the daemon computes a fresh code at the moment it is typed.` }
        : {}),
      }, goal, signal, redact);
  } catch (err) {
    const cause = goal.abortCause || signal?.reason || (signal?.aborted ? "cancelled" : null);
    out = {
      status: cause ? "aborted" : "error",
      error: cause ? String(cause) : (err instanceof Error ? err.message : String(err)),
      steps: [],
    };
  } finally {
    for (const owned of goal.sessions) {
      if (owned.goal === goal) owned.goal = null;
      // The runner has exited; its detach dropped the authenticators.
      if (!owned.closed) await owned.passkey?.ensure().catch(() => {});
    }
    goal.sessions.clear();
  }
  await session.flushEvents?.();

  const driver = session.driver;
  const info = await session.sendCdp("Target.getTargetInfo", { targetId: session.targetId }).catch(() => null);
  const finalUrl = info?.targetInfo?.url ?? session.currentUrl;
  const page = await driver.fullText(spec.maxChars).catch(() => null);
  if (page) page.content = redact(page.content);
  const report = out.final_report ? redact(out.final_report) : undefined;

  let data;
  let extractError;
  if (spec.extract && out.status === "done") {
    // Extraction gets its own budget, as the goal's may be spent, and what is left of the goal's when that is more.
    try {
      const full = await driver.fullText(EXTRACT_CHARS);
      const left = started + runnerKillAfterMs(spec.maxSeconds, goal.captchaMs) - Date.now();
      const extractSignal = AbortSignal.any([AbortSignal.timeout(Math.max(EXTRACT_ANSWER_MS, left)), ...(signal ? [signal] : [])]);
      data = await extractData(keys.claude, spec.extract, report, redact(full.content), redactUrl(finalUrl, redact), extractSignal);
    } catch (err) {
      extractError = redact(err instanceof Error ? err.message : String(err));
    }
  }

  // The passkey armed for this tab, or the one used up since the goal began.
  const passkeyAfter = passkeyArmed || (session.passkey?.last && Date.parse(session.passkey.last.at) >= started) ? session.passkey.status() : null;
  const note = passkeyNote(passkeyAfter);
  const dialogs = session.dialogs.filter((d) => Date.parse(d.at) >= started);
  const steps = (out.steps || []).map((s) => ({
    ...s,
    detail: redact(s.detail),
    ...(s.action_error ? { action_error: redact(s.action_error) } : {}),
  }));
  return {
    goalId: goal.id,
    status: out.status,
    ...((out.status === "aborted" && !out.error) ? { error: goal.abortCause || "goal aborted without a cause" } : {}),
    ...(out.error ? { error: redact(out.error) } : {}),
    final_url: redactUrl(finalUrl, redact),
    title: redact(info?.targetInfo?.title ?? session.currentTitle),
    elapsed_ms: Date.now() - started,
    events: session.eventsSince?.(started) || [],
    steps,
    ...(report !== undefined ? { report } : {}),
    submit_count: out.submit_count ?? 0,
    ...(out.submitLimitReached ? { submitLimitReached: true, submit_limit_note: `submit limit reached (${spec.maxSubmits}); wait for or report the result` } : {}),
    ...(out.pending_action ? { pending_action: { description: redact(out.pending_action.description) } } : {}),
    ...(dialogs.length ? { dialogs: dialogs.map((d) => ({ ...d, message: redact(d.message) })) } : {}),
    ...(out.sensitive_fields_unfilled ? { sensitive_fields_unfilled: out.sensitive_fields_unfilled.map(redact) } : {}),
    ...(passkeyAfter ? { passkey: { ...passkeyAfter, ...(note ? { note } : {}) } } : {}),
    // The TOTP armed for this tab, or the one used up since the goal began.
    ...(totpArmed || (session.totp?.last && Date.parse(session.totp.last.at) >= started) ? { totp: session.totp.status() } : {}),
    // The vault secrets this goal could type: names and expiry, never values.
    ...(vaultSecrets?.state === "armed" ? { vaultSecrets } : {}),
    ...(data !== undefined ? { data } : {}),
    ...(extractError ? { extract_error: extractError } : {}),
    page,
    usage: { model: AGENT_MODEL, ...(out.usage || {}), captcha_solver_turns: goal.usage.captcha_solver_turns },
  };
}
