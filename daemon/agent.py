"""browser-use goal runner for the AI Browser daemon.

The daemon (goal.js) spawns this once per goal with a JSON job on stdin and reads one
JSON result line from stdout. browser-use attaches over CDP to the daemon's Chrome and
drives only the goal's tab. The daemon keeps everything stealth-relevant:

- Chrome itself (real Google Chrome under Xvfb, no automation flags).
- Captchas and page dialogs: POST /goalStep before every step runs the daemon's captcha
  solver (human-like input) and reports confirm()/prompt() dialogs it refused.

This runner adds the goal-spec contract on top of browser-use: submit limit, the
irreversible-action gate, secrets by name, the time budget, and status mapping.
Main-world JavaScript actions (evaluate, find_elements, search_page) are excluded.
"""

import asyncio
import contextvars
import json
import logging
import os
import re
import sys
import time
from urllib.parse import urlencode
import urllib.error
import urllib.request
from types import SimpleNamespace
from typing import Literal

# browser-use and its dependencies log to stdout; the result line must be the only stdout output.
RESULT_OUT = sys.stdout
sys.stdout = sys.stderr

from browser_use import ActionResult, Agent, BrowserProfile, BrowserSession, ChatAnthropic, Tools  # noqa: E402
from browser_use.browser.watchdogs.aboutblank_watchdog import AboutBlankWatchdog  # noqa: E402
from browser_use.browser.watchdogs.default_action_watchdog import DefaultActionWatchdog  # noqa: E402
from agent_guard import is_aboutblank  # noqa: E402

# ai-browser.GOAL: Browser-use's AboutBlankWatchdog can receive a stale
# about:blank target event after the daemon has already navigated that tab to a
# data: URL.  Its loading overlay then covers the real document forever, so
# DOMSnapshot contains only the overlay and the agent sees no controls.
_aboutblank_loading_animation = AboutBlankWatchdog._show_dvd_screensaver_loading_animation_cdp

async def _show_aboutblank_animation_only(self, target_id, browser_session_label):
    if not await is_aboutblank(self.browser_session, target_id):
        return
    await _aboutblank_loading_animation(self, target_id, browser_session_label)

AboutBlankWatchdog._show_dvd_screensaver_loading_animation_cdp = _show_aboutblank_animation_only
from browser_use.browser.watchdogs.popups_watchdog import PopupsWatchdog  # noqa: E402
from browser_use.llm.exceptions import ModelProviderError  # noqa: E402
from browser_use.llm.messages import AssistantMessage, SystemMessage, UserMessage  # noqa: E402
from browser_use.llm.schema import SchemaOptimizer  # noqa: E402
from browser_use.llm.views import ChatInvokeCompletion, ChatInvokeUsage  # noqa: E402
from pydantic import BaseModel, ValidationError  # noqa: E402
import browser_use.browser.session_manager as session_manager_module  # noqa: E402
from browser_use.actor.page import Page as ActorPage  # noqa: E402
from browser_use.dom.service import DomService  # noqa: E402
from browser_use.dom.views import NodeType  # noqa: E402
from cdp_use.cdp.runtime.library import RuntimeClient  # noqa: E402
# browser-use 0.13.14 emits malformed CDP events for literal newlines and
# named Enter: the keyDown has no text (and the newline path also omits
# key/code), so contenteditables can insert a line instead of submitting.
# Normalize both forms to a real Enter keyDown with text='\r' on the focused
# target. The text on keyDown lets Chromium produce the matching keypress
# without a separate malformed char event.
_browser_use_send_keys = DefaultActionWatchdog.on_SendKeysEvent

async def on_NormalizedSendKeysEvent(self, event):
    keys = event.keys
    named_enter = keys.strip().lower() in ("enter", "return")
    if not named_enter and "\n" not in keys and "\r" not in keys:
        return await _browser_use_send_keys(self, event)
    target_id = event.target_id or self.browser_session.agent_focus_target_id
    if target_id is not None:
        cdp_session = await self.browser_session.get_or_create_cdp_session(target_id=target_id, focus=True)
    else:
        cdp_session = await self.browser_session.get_or_create_cdp_session(focus=True)

    async def dispatch_enter():
        enter = {
            "key": "Enter",
            "code": "Enter",
            "windowsVirtualKeyCode": 13,
            "nativeVirtualKeyCode": 13,
            "text": "\r",
            "unmodifiedText": "\r",
        }
        await cdp_session.cdp_client.send.Input.dispatchKeyEvent(
            params={"type": "keyDown", **enter}, session_id=cdp_session.session_id
        )
        await cdp_session.cdp_client.send.Input.dispatchKeyEvent(
            params={"type": "char", "key": "Enter", "code": "Enter", "text": "\r"},
            session_id=cdp_session.session_id,
        )
        await cdp_session.cdp_client.send.Input.dispatchKeyEvent(
            params={"type": "keyUp", **{k: v for k, v in enter.items() if k not in ("text", "unmodifiedText")}},
            session_id=cdp_session.session_id,
        )

    if named_enter:
        await dispatch_enter()
        return
    for segment in re.split(r"(\r\n|\r|\n)", keys):
        if not segment:
            continue
        if segment in ("\r\n", "\r", "\n"):
            await dispatch_enter()
        else:
            await _browser_use_send_keys(self, event.model_copy(update={"keys": segment}))

DefaultActionWatchdog.on_SendKeysEvent = on_NormalizedSendKeysEvent

# browser-use dispatches extra synthetic input/change/blur events after typing.
# Native CDP key events already update contenteditables, and the synthetic
# sequence can make Slate render the DOM text while retaining an empty editor
# value. Preserve that native event stream for contenteditable controls.
#
# Never synthesize blur for ordinary inputs: focus-managed popovers (including
# Radix) treat the bubbled blur as an outside interaction and close themselves.
async def _trigger_framework_events_without_contenteditable(self, object_id, cdp_session):
    try:
        result = await cdp_session.cdp_client.send.Runtime.callFunctionOn(
            params={
                "objectId": object_id,
                "functionDeclaration": "function() { return Boolean(this.isContentEditable); }",
                "returnByValue": True,
            },
            session_id=cdp_session.session_id,
        )
        if result.get("result", {}).get("value") is True:
            return
    except Exception:
        pass
    return await cdp_session.cdp_client.send.Runtime.callFunctionOn(
        params={
            "objectId": object_id,
            "functionDeclaration": """function() {
                this.dispatchEvent(new InputEvent('input', {
                    bubbles: true, cancelable: true, data: this.value, inputType: 'insertText'
                }));
                this.dispatchEvent(new Event('change', {bubbles: true, cancelable: true}));
                return true;
            }""",
            "returnByValue": True,
        },
        session_id=cdp_session.session_id,
    )

DefaultActionWatchdog._trigger_framework_events = _trigger_framework_events_without_contenteditable

# Direct DOM clearing leaves Slate's internal value unchanged even when an
# `input` event is dispatched. Use real select-all + Backspace events for
# contenteditables so the editor model receives the deletion.
_browser_use_clear_text_field = DefaultActionWatchdog._clear_text_field

async def _clear_text_field_for_contenteditable(self, object_id, cdp_session):
    try:
        result = await cdp_session.cdp_client.send.Runtime.callFunctionOn(
            params={
                "objectId": object_id,
                "functionDeclaration": "function() { return Boolean(this.isContentEditable); }",
                "returnByValue": True,
            },
            session_id=cdp_session.session_id,
        )
        if result.get("result", {}).get("value") is True:
            send = cdp_session.cdp_client.send.Input.dispatchKeyEvent
            await send(params={
                "type": "rawKeyDown", "key": "Control", "code": "ControlLeft",
                "windowsVirtualKeyCode": 17, "modifiers": 2,
            }, session_id=cdp_session.session_id)
            await send(params={
                "type": "keyDown", "key": "a", "code": "KeyA",
                "windowsVirtualKeyCode": 65, "modifiers": 2,
            }, session_id=cdp_session.session_id)
            await send(params={
                "type": "keyUp", "key": "a", "code": "KeyA",
                "windowsVirtualKeyCode": 65, "modifiers": 2,
            }, session_id=cdp_session.session_id)
            await send(params={
                "type": "keyUp", "key": "Control", "code": "ControlLeft",
                "windowsVirtualKeyCode": 17, "modifiers": 0,
            }, session_id=cdp_session.session_id)
            await send(params={
                "type": "keyDown", "key": "Backspace", "code": "Backspace",
                "windowsVirtualKeyCode": 8,
            }, session_id=cdp_session.session_id)
            await send(params={
                "type": "keyUp", "key": "Backspace", "code": "Backspace",
                "windowsVirtualKeyCode": 8,
            }, session_id=cdp_session.session_id)
            return True
    except Exception:
        pass
    return await _browser_use_clear_text_field(self, object_id, cdp_session)

DefaultActionWatchdog._clear_text_field = _clear_text_field_for_contenteditable

# Code editors (CodeMirror 5 and 6, Monaco, Ace) keep their text in a model
# behind a hidden textarea or contenteditable. browser-use's input clears that
# proxy's DOM value, which leaves the editor's text in place (new text is
# appended), and types character by character, so auto-closed brackets and
# quotes corrupt the text. Inside an editor: focus its input surface, select
# all and delete with the editor's own key bindings, insert the text with one
# Input.insertText (no keypress, so nothing is auto-closed) and report the
# editor's own value back to the model.
CODE_EDITOR_ROOT = ".CodeMirror, .cm-editor, .monaco-editor, .ace_editor"
FOCUS_CODE_EDITOR_JS = """function() {
  const surface = this.classList.contains('CodeMirror') ? this.querySelector('textarea, [contenteditable="true"]')
    : this.classList.contains('cm-editor') ? this.querySelector('.cm-content')
    : this.querySelector('textarea.inputarea, .native-edit-context, textarea.ace_text-input, textarea');
  this.scrollIntoView({block: 'nearest'});
  if (this.CodeMirror) this.CodeMirror.focus(); else if (surface) surface.focus();
  return {focused: this.contains(document.activeElement), mac: /Mac|iPhone|iPad/.test(navigator.platform)};
}"""
READ_CODE_EDITOR_JS = """function() {
  try {
    if (this.CodeMirror) return this.CodeMirror.getValue();
    if (this.env && this.env.editor) return this.env.editor.getValue();
    const content = this.querySelector('.cm-content');
    const view = content && content.cmView && content.cmView.view;
    if (view) return view.state.doc.toString();
    const monaco = window.monaco && window.monaco.editor && window.monaco.editor.getEditors
      && window.monaco.editor.getEditors().find((e) => this.contains(e.getDomNode()) || e.getDomNode().contains(this));
    if (monaco) return monaco.getValue();
  } catch (e) {}
  return Array.from(this.querySelectorAll('.CodeMirror-line, .cm-line, .view-line, .ace_line'),
    (line) => line.textContent.replace(/\\u200b/g, '').replace(/\\u00a0/g, ' ')).join('\\n');
}"""
_browser_use_input_text = DefaultActionWatchdog._input_text_element_node_impl

async def _input_text_into_code_editor(self, element_node, text, clear=True, is_sensitive=False):
    cdp_session = await self.browser_session.cdp_client_for_node(element_node)
    send, sid = cdp_session.cdp_client.send, cdp_session.session_id
    root_id = None
    try:
        node = await send.DOM.resolveNode(params={"backendNodeId": element_node.backend_node_id}, session_id=sid)
        found = await send.Runtime.callFunctionOn(params={
            "objectId": node["object"]["objectId"],
            "functionDeclaration": "function(selector) { return this.closest ? this.closest(selector) : null; }",
            "arguments": [{"value": CODE_EDITOR_ROOT}],
        }, session_id=sid)
        root_id = found.get("result", {}).get("objectId")
    except Exception:
        pass
    if not root_id:
        return await _browser_use_input_text(self, element_node, text, clear=clear, is_sensitive=is_sensitive)

    focus = await send.Runtime.callFunctionOn(params={
        "objectId": root_id, "functionDeclaration": FOCUS_CODE_EDITOR_JS, "returnByValue": True,
    }, session_id=sid)
    state = focus.get("result", {}).get("value") or {}

    async def key(kind, key, code, vk, modifiers=0):
        await send.Input.dispatchKeyEvent(params={
            "type": kind, "key": key, "code": code, "windowsVirtualKeyCode": vk,
            "nativeVirtualKeyCode": vk, "modifiers": modifiers,
        }, session_id=sid)

    if clear:
        mod_key, mod_code, mod_vk, mod = ("Meta", "MetaLeft", 91, 4) if state.get("mac") else ("Control", "ControlLeft", 17, 2)
        await key("rawKeyDown", mod_key, mod_code, mod_vk, mod)
        await key("rawKeyDown", "a", "KeyA", 65, mod)
        await key("keyUp", "a", "KeyA", 65, mod)
        await key("keyUp", mod_key, mod_code, mod_vk)
        await key("rawKeyDown", "Backspace", "Backspace", 8)
        await key("keyUp", "Backspace", "Backspace", 8)
    if text:
        await send.Input.insertText(params={"text": text}, session_id=sid)
    if is_sensitive:
        return None
    await asyncio.sleep(0.1)
    read = await send.Runtime.callFunctionOn(params={
        "objectId": root_id, "functionDeclaration": READ_CODE_EDITOR_JS, "returnByValue": True,
    }, session_id=sid)
    value = read.get("result", {}).get("value")
    logging.getLogger("bb.goal").warning(
        "[bb] code editor input: focused=%s typed=%d chars editor=%s chars matches=%s",
        state.get("focused"), len(text), len(value) if isinstance(value, str) else "?", value == text,
    )
    if not state.get("focused"):
        value = f"(the code editor did not take keyboard focus) {value}"
    return {"actual_value": value}

DefaultActionWatchdog._input_text_element_node_impl = _input_text_into_code_editor


# ai-browser.INPUT.1: formatted fields (a card number in groups of four, an
# MM/YY expiry, a phone number) rewrite their value from the site's own script
# as keys arrive. A controlled field whose formatted value lands a render after
# the keystroke throws away keys typed in between: browser-use types a key every
# few milliseconds, so Bright Data's card number kept 15 of 16 digits once it was
# retyped, and its expiry, which adds the "/" itself, turned "12/34" into
# "12//34". After the normal input, read the field's value back (never reported
# for a secret); when it doesn't hold the text, clear it with real keys, wait for
# it to settle and type again one key at a time, slowly, with the text's
# separators left out when the field doubled them, then once more slower still.
VERIFIED_INPUT_TYPES = {"", "text", "tel", "number", "password", "email", "search", "url"}
VERIFIED_INPUT_MAX = 64
VERIFIED_INPUT_DELAYS = (0.06, 0.2)
READ_INPUT_JS = "function() { return typeof this.value === 'string' ? this.value : null; }"
DOUBLED_SEPARATOR = re.compile(r"[^\w\s]{2,}|\s{2,}")


def _alnum(text):
    return "".join(ch for ch in text if ch.isalnum()).casefold()


def typed_matches(value, text):
    """The field holds the text, allowing for separators its formatter adds."""
    if not isinstance(value, str):
        return False
    if value == text:
        return True
    return bool(_alnum(text)) and _alnum(value) == _alnum(text) and \
        len(DOUBLED_SEPARATOR.findall(value)) <= len(DOUBLED_SEPARATOR.findall(text))


def verified_input_eligible(element_node, text, clear):
    if not clear or not text or "\n" in text or len(text) > VERIFIED_INPUT_MAX:
        return False
    if (element_node.tag_name or "").lower() != "input":
        return False
    attrs = element_node.attributes or {}
    if (attrs.get("type") or "").lower() not in VERIFIED_INPUT_TYPES:
        return False
    # A field too short for the text can never hold it: retrying only wastes time.
    maxlength = attrs.get("maxlength")
    return not (maxlength and maxlength.isdigit() and len(_alnum(text)) > int(maxlength))


def retype_attempts(text, value):
    """(text to type, delay between keys) for each retry, best guess first."""
    stripped = _alnum(text)
    variants = [text] if stripped == text or not stripped else [text, stripped]
    if len(variants) > 1 and isinstance(value, str) and DOUBLED_SEPARATOR.search(value) and not DOUBLED_SEPARATOR.search(text):
        variants.reverse()
    return [(variants[0], VERIFIED_INPUT_DELAYS[0]), (variants[-1], VERIFIED_INPUT_DELAYS[1])]


async def _read_settled_value(send, sid, object_id, timeout=1.0):
    """The field's value once it stopped changing (formatters land a render late)."""
    deadline = time.monotonic() + timeout
    last = object()
    while True:
        res = await send.Runtime.callFunctionOn(params={
            "objectId": object_id, "functionDeclaration": READ_INPUT_JS, "returnByValue": True,
        }, session_id=sid)
        value = res.get("result", {}).get("value")
        if value == last or time.monotonic() >= deadline:
            return value
        last = value
        await asyncio.sleep(0.08)


async def _retype_slowly(self, element_node, cdp_session, object_id, text, delay):
    send, sid = cdp_session.cdp_client.send, cdp_session.session_id
    await self._focus_element_simple(backend_node_id=element_node.backend_node_id, object_id=object_id,
                                     cdp_session=cdp_session, input_coordinates=None)
    mac = (await send.Runtime.evaluate(params={"expression": "/Mac|iPhone|iPad/.test(navigator.platform)",
                                               "returnByValue": True}, session_id=sid)).get("result", {}).get("value")
    mod_key, mod_code, mod_vk, mod = ("Meta", "MetaLeft", 91, 4) if mac else ("Control", "ControlLeft", 17, 2)

    async def key(kind, key, code, vk, modifiers=0, text=None):
        params = {"type": kind, "key": key, "code": code, "windowsVirtualKeyCode": vk, "modifiers": modifiers}
        if text is not None:
            params["text"] = text
        await send.Input.dispatchKeyEvent(params=params, session_id=sid)

    # Real select-all + Backspace: the site's own input handler sees the
    # deletion, so a controlled field's state empties too.
    await key("rawKeyDown", mod_key, mod_code, mod_vk, mod)
    await key("rawKeyDown", "a", "KeyA", 65, mod)
    await key("keyUp", "a", "KeyA", 65, mod)
    await key("keyUp", mod_key, mod_code, mod_vk)
    await key("rawKeyDown", "Backspace", "Backspace", 8)
    await key("keyUp", "Backspace", "Backspace", 8)
    if await _read_settled_value(send, sid, object_id):
        await self._clear_text_field(object_id=object_id, cdp_session=cdp_session)
        await _read_settled_value(send, sid, object_id)
    for char in text:
        modifiers, vk, base_key = self._get_char_modifiers_and_vk(char)
        code = self._get_key_code_for_char(base_key)
        await key("keyDown", base_key, code, vk, modifiers, text=char)
        await key("keyUp", base_key, code, vk, modifiers)
        await asyncio.sleep(delay)
    return await _read_settled_value(send, sid, object_id)


async def _input_text_verified(self, element_node, text, clear=True, is_sensitive=False):
    result = await _input_text_into_code_editor(self, element_node, text, clear=clear, is_sensitive=is_sensitive)
    object.__setattr__(self.browser_session, "_bb_input_note", None)
    if not verified_input_eligible(element_node, text, clear):
        return result
    cdp_session = await self.browser_session.cdp_client_for_node(element_node)
    send, sid = cdp_session.cdp_client.send, cdp_session.session_id
    try:
        node = await send.DOM.resolveNode(params={"backendNodeId": element_node.backend_node_id}, session_id=sid)
        object_id = node["object"]["objectId"]
        value = await _read_settled_value(send, sid, object_id)
        if typed_matches(value, text):
            return result
        log = logging.getLogger("bb.goal")
        first = value
        for attempt, (typed, delay) in enumerate(retype_attempts(text, value), start=1):
            value = await _retype_slowly(self, element_node, cdp_session, object_id, typed, delay)
            ok = typed_matches(value, text)
            # Lengths and outcome only: the value may be a secret.
            log.warning("[bb] formatted input retry %d: typed %d chars (separators %s) at %.2fs/key, field %s chars, matches=%s",
                        attempt, len(typed), "kept" if typed == text else "left out", delay,
                        len(value) if isinstance(value, str) else "?", ok)
            if ok:
                break
    except Exception as exc:
        logging.getLogger("bb.goal").warning("[bb] formatted input check failed: %s: %s", type(exc).__name__, exc)
        return result
    if isinstance(result, dict) and "actual_value" in result:
        result["actual_value"] = value
    elif not is_sensitive and isinstance(value, str):
        result = {**(result or {}), "actual_value": value}
    if is_sensitive:
        # ai-browser.INPUT.2: the model hears what happened, never the value.
        shown = len(_alnum(value)) if isinstance(value, str) else 0
        wanted = len(_alnum(text))
        if typed_matches(value, text):
            note = ("The field did not take the value at first (it reformats keys as they arrive); it was cleared and "
                    "typed again slowly and now holds it. Do not type it again.")
        else:
            note = (f"The field still does not hold the value after it was cleared and typed again slowly: it shows "
                    f"{shown} of {wanted} letters and digits"
                    f"{' (it had ' + str(len(_alnum(first))) + ' after the first try)' if isinstance(first, str) else ''}. "
                    "Typing it again the same way will not help; report it.")
        object.__setattr__(self.browser_session, "_bb_input_note", note)
    return result

DefaultActionWatchdog._input_text_element_node_impl = _input_text_verified


# A second CDP session created by browser-use's actor API used to enable
# Runtime, which exposes the debugger attachment to Turnstile. Goal actions
# already use the daemon's isolated-world driver, so actor sessions only need
# Page/DOM/Network domains.
async def _ensure_actor_session_without_runtime(self):
    if not self._session_id:
        result = await self._client.send.Target.attachToTarget(
            params={"targetId": self._target_id, "flatten": True}
        )
        self._session_id = result["sessionId"]
        await asyncio.gather(
            self._client.send.Page.enable(session_id=self._session_id),
            self._client.send.DOM.enable(session_id=self._session_id),
            self._client.send.Network.enable(session_id=self._session_id),
        )
    return self._session_id

ActorPage._ensure_session = _ensure_actor_session_without_runtime
_LIVE_TOTP_KEYS = set()
_LIVE_TOTP_URL = None
_LIVE_TOTP_TOKEN = None

def configure_live_totp(job):
    global _LIVE_TOTP_KEYS, _LIVE_TOTP_URL, _LIVE_TOTP_TOKEN
    daemon = job.get("daemon") or {}
    if job.get("totpHint"):
        _LIVE_TOTP_KEYS = {"totp_code"}
        query = urlencode({"tabId": daemon.get("tabId") or "", "threadId": daemon.get("threadId") or ""})
        _LIVE_TOTP_URL = f"{daemon.get('baseUrl', '')}/totp-code?{query}"
        _LIVE_TOTP_TOKEN = daemon.get("token")

def fetch_live_totp():
    request = urllib.request.Request(_LIVE_TOTP_URL, headers={"x-ai-browser-token": _LIVE_TOTP_TOKEN or ""})
    # The daemon may hold the request until the next TOTP window (single use,
    # or too little time left in the current one): up to one period.
    with urllib.request.urlopen(request, timeout=75) as response:
        payload = json.loads(response.read().decode("utf-8"))
    code = payload.get("code")
    if not isinstance(code, str) or not code.isdigit():
        raise RuntimeError("AI Browser did not return a valid TOTP")
    return code

from browser_use.tools.registry.service import Registry  # noqa: E402
_original_replace_sensitive_data = Registry._replace_sensitive_data
def _replace_sensitive_data_with_live_totp(self, params, sensitive_data, current_url=None):
    # browser-use calls this for every action while any secret is set. Fetch a
    # code only for the action that types it: each fetch consumes the code and
    # may block until the next TOTP window, and fails once the TOTP expired.
    referenced = [key for key in _LIVE_TOTP_KEYS if key in sensitive_data and key in params.model_dump_json()]
    for key in referenced:
        sensitive_data[key] = fetch_live_totp()
    return _original_replace_sensitive_data(self, params, sensitive_data, current_url)
Registry._replace_sensitive_data = _replace_sensitive_data_with_live_totp



import browser_use.browser.session_manager as session_manager_module  # noqa: E402


class TargetBoundSessionManager(session_manager_module.SessionManager):
    """Keep one browser-use process scoped to the daemon tab it was given.

    The browser-use CDP client is connected to the browser-wide endpoint.  Its
    normal SessionManager therefore discovers and auto-attaches every page in
    that browser, including pages being driven by other goals.  Besides noisy
    tab-created events, that lets focus recovery switch an agent to another
    goal's page.  A goal has no useful reason to own any page other than its
    daemon target, so filter the manager at the attach boundary.
    """
    @classmethod
    def bind(cls, browser_session, target_id, resolve_target=None):
        object.__setattr__(browser_session, "_bb_goal_target_id", target_id)
        object.__setattr__(browser_session, "_bb_goal_targets", {target_id})
        object.__setattr__(browser_session, "_bb_goal_frame_ids", set())
        object.__setattr__(browser_session, "_bb_goal_resolve_target", resolve_target)

    def _owned(self, target_id):
        """The goal tab, its OOPIFs, and popups it opened belong to this goal."""
        owned = getattr(self.browser_session, "_bb_goal_targets", None)
        return owned is None or target_id in owned

    async def _refresh_goal_frame_ids(self):
        """Cache frame IDs in owned pages so OOPIF attach events stay tab-scoped.

        TargetInfo.parentFrameId is the only relationship Chrome exposes when an
        out-of-process iframe target is attached.  Frame IDs are unique to a
        page's frame tree, so matching that field against the goal page (and any
        already-owned child frame) keeps the browser-wide auto-attach connection
        isolated from other tabs.
        """
        frame_ids = set()
        owned = getattr(self.browser_session, "_bb_goal_targets", set())
        cdp_client = self.browser_session._cdp_client_root
        if cdp_client is None:
            return
        for target_id in tuple(owned):
            session = self._get_session_for_target(target_id)
            if session is None:
                continue
            try:
                tree = await cdp_client.send.Page.getFrameTree(session_id=session.session_id)
            except Exception:
                continue

            def collect(node):
                frame = node.get("frame", {})
                frame_id = frame.get("id")
                if frame_id:
                    frame_ids.add(frame_id)
                for child in node.get("childFrames", []) or []:
                    collect(child)

            collect(tree.get("frameTree", {}))
        object.__setattr__(self.browser_session, "_bb_goal_frame_ids", frame_ids)

    async def _owns_iframe(self, info):
        target_id = info.get("targetId")
        if self._owned(target_id):
            return True
        parent_frame_id = info.get("parentFrameId")
        if not parent_frame_id:
            return False
        frame_ids = getattr(self.browser_session, "_bb_goal_frame_ids", set())
        if parent_frame_id not in frame_ids:
            await self._refresh_goal_frame_ids()
            frame_ids = getattr(self.browser_session, "_bb_goal_frame_ids", set())
        return parent_frame_id in frame_ids

    def _allowed_target(self):
        return getattr(self.browser_session, "_bb_goal_target_id", None)


    async def _focus(self, target_id):
        try:
            await self.browser_session.get_or_create_cdp_session(target_id, focus=True)
        except Exception as exc:
            self.logger.debug(f"[SessionManager] focus {target_id[:8]} failed: {exc}")

    async def _handle_target_attached(self, event):
        info = event.get("targetInfo", {})
        target_id = info.get("targetId")
        owned = getattr(self.browser_session, "_bb_goal_targets", None)
        is_popup = owned is not None and info.get("type") == "page" and info.get("openerId") in owned
        is_iframe = info.get("type") == "iframe"
        if is_popup:
            owned.add(target_id)
        elif is_iframe and await self._owns_iframe(info):
            owned.add(target_id)
        if not self._owned(target_id):
            # Auto-attach is enabled on the browser-wide CDP connection.  Drop
            # this connection immediately so this runner does not retain or
            # observe another goal's page or iframe.
            try:
                await self.browser_session._cdp_client_root.send.Target.detachFromTarget(
                    params={"sessionId": event["sessionId"]}
                )
            except Exception:
                pass
            return
        await super()._handle_target_attached(event)
        if is_iframe:
            # The frame tree includes descendants of this OOPIF.  Refresh now
            # so a nested cross-origin iframe can be admitted without a race.
            await self._refresh_goal_frame_ids()
        if is_popup:
            await self._refresh_goal_frame_ids()
            self.logger.warning(f"[bb] goal popup attached {target_id[:8]} {info.get('url', '')[:60]}")
            # A sign-in popup is where the flow continues; drive it until it closes.
            asyncio.get_running_loop().create_task(self._focus(target_id))

    async def _handle_target_info_changed(self, event):
        if not self._owned(event.get("targetInfo", {}).get("targetId")):
            return
        await super()._handle_target_info_changed(event)

    async def _handle_target_detached(self, event):
        target_id = event.get("targetId")
        if target_id and not self._owned(target_id):
            return
        await super()._handle_target_detached(event)

    async def _initialize_existing_targets(self):
        """Attach only the goal target and popups it opened, not every browser page."""
        cdp_client = self.browser_session._cdp_client_root
        assert cdp_client is not None
        allowed = self._allowed_target()
        targets_result = await cdp_client.send.Target.getTargets()
        infos = targets_result.get("targetInfos", [])
        owned = {allowed}
        # A sign-in popup left open by the previous goal on this tab continues here.
        while True:
            more = {t["targetId"] for t in infos if t.get("type") == "page" and t.get("openerId") in owned} - owned
            if not more:
                break
            owned |= more
        existing_targets = [target for target in infos if not allowed or target.get("targetId") in owned]
        target_ids = []
        for target in existing_targets:
            target_id = target["targetId"]
            try:
                await cdp_client.send.Target.attachToTarget(
                    params={"targetId": target_id, "flatten": True}
                )
                target_ids.append(target_id)
            except Exception as exc:
                self.logger.debug(
                    f"[SessionManager] Failed to attach goal target {target_id[:8]}...: {exc}"
                )

        # _handle_target_attached runs as an event task.  Wait until the one
        # allowed target has been indexed before BrowserSession.start returns.
        deadline = asyncio.get_running_loop().time() + 2.0
        while target_ids and asyncio.get_running_loop().time() < deadline:
            ready = True
            for target_id in target_ids:
                session = self._get_session_for_target(target_id)
                target = self._targets.get(target_id)
                if not session or (target and target.target_type in ("page", "tab")
                                   and getattr(session, "_lifecycle_events", None) is None):
                    ready = False
                    break
            if ready:
                break
            await asyncio.sleep(0.05)
        await self._refresh_goal_frame_ids()

    async def _recover_agent_focus(self, crashed_target_id):
        # Never recover by selecting another runner's page. A popup whose CDP
        # session was swapped (cross-process navigation) keeps focus; a closed
        # popup returns focus to the goal tab. The daemon can recreate a tab
        # after a renderer/CDP timeout, so resolve that replacement before
        # giving up on the goal focus.
        goal = self._allowed_target()
        focus = self.browser_session.agent_focus_target_id
        if focus == crashed_target_id:
            self.browser_session.agent_focus_target_id = focus = None
        self.logger.warning(f"[bb] focus lost on {crashed_target_id[:8]} (goal {str(goal)[:8]})")
        if not goal:
            return
        if crashed_target_id != goal and focus is not None:
            return
        resolver = getattr(self.browser_session, "_bb_goal_resolve_target", None) if crashed_target_id == goal else None


        async def focus_owned(target_id):
            """Reattach a goal page if Chrome swapped its renderer session."""
            attached = False
            for attempt in range(20):
                if self._get_session_for_target(target_id):
                    await self._focus(target_id)
                    return True
                try:
                    infos = (await self.browser_session._cdp_client_root.send.Target.getTargets()).get("targetInfos", [])
                except Exception:
                    infos = []
                if any(t.get("targetId") == target_id for t in infos):
                    if not attached:
                        try:
                            await self.browser_session._cdp_client_root.send.Target.attachToTarget(
                                params={"targetId": target_id, "flatten": True}
                            )
                        except Exception:
                            pass
                        attached = True
                else:
                    return False
                await asyncio.sleep(0.1)
            return False

        # During an app -> Auth0 renderer swap Chrome may briefly remove the
        # old CDP session, or replace the page target altogether. Re-read the
        # daemon's tab authority while waiting, and explicitly reattach when
        # the target still exists but its auto-attach event raced recovery.
        for _ in range(15):
            candidate = goal
            if resolver is not None:
                try:
                    candidate = await asyncio.to_thread(resolver, crashed_target_id)
                except Exception:
                    candidate = goal
            if candidate and candidate != crashed_target_id:
                owned = getattr(self.browser_session, "_bb_goal_targets", set())
                owned.discard(crashed_target_id)
                owned.add(candidate)
                object.__setattr__(self.browser_session, "_bb_goal_target_id", candidate)
            if candidate and await focus_owned(candidate):
                if candidate != crashed_target_id:
                    self.logger.warning(f"[bb] focus recovered on replacement goal target {candidate[:8]}")
                return
            await asyncio.sleep(0.2)
        getattr(self.browser_session, "_bb_goal_targets", set()).discard(crashed_target_id)
        await self._focus(candidate or goal)


# BrowserSession imports SessionManager from this module during start().
session_manager_module.SessionManager = TargetBoundSessionManager

# Actions that run JavaScript in the page's main world (detectable) or touch tabs other threads own.
EXCLUDED_ACTIONS = ["evaluate", "find_elements", "search_page", "close", "upload_file"]
IRREVERSIBLE_WORDS = re.compile(
    r"\b(pay|purchase|buy|order|checkout|place|book|reserve|confirm|send|post|publish|submit|delete|remove|"
    r"cancel|unsubscribe|transfer|sign ?up|register|subscribe|donate|apply)\b",
    re.I,
)
SEARCH_FIELD = re.compile(r"search|query|\bq\b", re.I)


def disable_handler(watchdog, name):
    """Replace a watchdog event handler with a no-op (browser-use registers handlers by name)."""
    assert hasattr(watchdog, name), f"browser-use changed: {watchdog.__name__}.{name} is gone"

    async def noop(self, event):
        return None

    noop.__name__ = noop.__qualname__ = name
    setattr(watchdog, name, noop)


# browser-use's fallback dispatches mouse-wheel input through the parent page
# session. Chrome can wait indefinitely on that session for an OOPIF, blocking
# the event bus; send the gesture to the iframe's own CDP target instead.
def _patch_cross_origin_iframe_scrolling():
    """Scroll OOPIF content through its target session, not the parent page."""
    original = DefaultActionWatchdog._scroll_element_container

    async def scroll_element_container(self, element_node, pixels):
        if element_node.tag_name and element_node.tag_name.upper() == "IFRAME" and element_node.frame_id:
            manager = self.browser_session.session_manager
            target_id = element_node.frame_id
            target = manager.get_target(target_id) if manager else None
            if not target or target.target_type != "iframe":
                try:
                    frame_info = await self.browser_session.find_frame_target(element_node.frame_id)
                    target_id = frame_info.get("frameTargetId") if frame_info else None
                    target = manager.get_target(target_id) if manager and target_id else None
                except Exception:
                    target_id, target = None, None
            if target and target.target_type == "iframe":
                try:
                    cdp_session = await self.browser_session.get_or_create_cdp_session(
                        target_id=target_id, focus=False
                    )
                    metrics = await cdp_session.cdp_client.send.Page.getLayoutMetrics(
                        session_id=cdp_session.session_id
                    )
                    viewport = metrics.get("cssLayoutViewport") or metrics.get("layoutViewport") or {}
                    await cdp_session.cdp_client.send.Input.synthesizeScrollGesture(
                        params={
                            "x": viewport.get("clientWidth", 1) / 2,
                            "y": viewport.get("clientHeight", 1) / 2,
                            "xDistance": 0,
                            "yDistance": -pixels,
                            "speed": 50000,
                        },
                        session_id=cdp_session.session_id,
                    )
                    self.logger.debug(f"📜 Scrolled cross-origin iframe target {target_id[:8]} by {pixels}px")
                    return True
                except Exception as exc:
                    self.logger.debug(f"Cross-origin iframe scroll failed: {type(exc).__name__}: {exc}")
        return await original(self, element_node, pixels)

    DefaultActionWatchdog._scroll_element_container = scroll_element_container


_patch_cross_origin_iframe_scrolling()


_HIT_MATCH_JS = """
function(hit) {
  if (!hit) return false;
  const el = hit.nodeType === 1
    ? hit
    : (hit.parentElement || (hit.getRootNode && hit.getRootNode().host) || null);
  if (!el) return false;
  const composedContains = (ancestor, descendant) => {
    for (let cur = descendant, steps = 0; cur && steps < 64; steps++) {
      if (cur === ancestor) return true;
      cur = cur.assignedSlot || cur.parentNode || cur.host || null;
    }
    return false;
  };
  if (this === el || composedContains(this, el) || composedContains(el, this)) return true;

  const root = this.getRootNode ? this.getRootNode() : (this.ownerDocument || document);
  if (this.tagName === 'INPUT' && this.id && root && root.querySelector) {
    const assocLabel = root.querySelector('label[for="' + CSS.escape(this.id) + '"]');
    if (assocLabel && (assocLabel === el || composedContains(assocLabel, el))) return true;
  }
  if (this.tagName === 'INPUT') {
    for (let ancestor = el, i = 0; i < 4 && ancestor; i++, ancestor = ancestor.parentElement) {
      if (ancestor.tagName === 'LABEL' && composedContains(ancestor, this)) return true;
    }
  }
  if (this.tagName === 'LABEL') {
    if (this.htmlFor && el.tagName === 'INPUT' && el.id === this.htmlFor) return true;
    if (el.tagName === 'INPUT' && composedContains(this, el)) return true;
  }

  // Custom-styled radios/checkboxes (Material Web <mwc-radio>, MUI, AntD)
  // overlay a transparent (opacity: 0) native <input type="radio|checkbox">
  // over sibling visual elements (circles, checkmarks) inside one small control
  // wrapper. A real mouse click on the visual element lands on that native
  // input — which is the intended control, not an occluding overlay.
  if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')) {
    const cs = getComputedStyle(el);
    const elRoot = el.getRootNode ? el.getRootNode() : null;
    if (Number(cs.opacity) === 0 && elRoot && elRoot === root) {
      const STOP = new Set(['BODY', 'HTML', 'MAIN', 'FORM', 'DIALOG', 'SECTION', 'ARTICLE', 'NAV', 'HEADER', 'FOOTER']);
      for (let anc = this.parentElement, i = 0; i < 3 && anc; i++, anc = anc.parentElement) {
        if (STOP.has(anc.tagName)) break;
        if (anc.contains(el)) return true;
      }
    }
  }
  return false;
}
"""

_IN_CLICK_IMPL = contextvars.ContextVar("_bb_in_click_impl", default=False)


# Material Web (<mwc-radio>, <mwc-checkbox>), MUI, AntD, AWSUI, and similar
# custom-styled controls render the real interactive <input type="radio|checkbox">
# at opacity: 0 directly over custom visual graphics (pointer-events: auto,
# full clickable bounds). browser-use 0.13.14 treats opacity <= 0 as invisible,
# dropping the labeled radio/checkbox input from the DOM tree and leaving only
# unlabeled wrapper divs. Keep genuinely interactive opacity: 0 radio/checkbox
# inputs visible while still honoring display:none, visibility:hidden,
# pointer-events:none, aria-hidden, AX-ignored, tiny sr-only bounds, faded
# opacity:0 containers, and viewport frame intersection.
def _patch_styled_checkable_visibility():
    orig_is_visible = DomService.is_element_visible_according_to_all_parents.__func__

    def _is_visually_replaced_checkable(node):
        if node.node_type != NodeType.ELEMENT_NODE:
            return False
        if (node.tag_name or "").lower() != "input":
            return False
        attrs = node.attributes or {}
        if (attrs.get("type") or "").lower() not in ("radio", "checkbox"):
            return False
        if attrs.get("aria-hidden", "").lower() == "true":
            return False
        if node.ax_node and node.ax_node.ignored:
            return False
        snap = node.snapshot_node
        if not snap or not snap.bounds:
            return False
        if snap.bounds.width < 4 or snap.bounds.height < 4:
            return False
        styles = snap.computed_styles or {}
        if styles.get("display", "").lower() == "none":
            return False
        if styles.get("visibility", "").lower() == "hidden":
            return False
        if styles.get("pointer-events", "").lower() == "none":
            return False
        try:
            if float(styles.get("opacity", "1")) > 0:
                return False
        except (ValueError, TypeError):
            return False
        anc = node.parent_node
        while anc is not None:
            anc_styles = anc.snapshot_node.computed_styles if anc.snapshot_node else None
            if anc_styles:
                try:
                    if float(anc_styles.get("opacity", "1")) <= 0:
                        return False
                except (ValueError, TypeError):
                    pass
            anc = anc.parent_node
        return True

    @classmethod
    def is_element_visible_with_styled_checkables(cls, node, html_frames, viewport_threshold=1000):
        if orig_is_visible(cls, node, html_frames, viewport_threshold):
            return True
        if not _is_visually_replaced_checkable(node):
            return False
        styles = node.snapshot_node.computed_styles
        prev_opacity = styles.get("opacity")
        styles["opacity"] = "1"
        try:
            return orig_is_visible(cls, node, html_frames, viewport_threshold)
        finally:
            if prev_opacity is None:
                styles.pop("opacity", None)
            else:
                styles["opacity"] = prev_opacity

    DomService.is_element_visible_according_to_all_parents = is_element_visible_with_styled_checkables


_patch_styled_checkable_visibility()


# browser-use 0.13.14 checks element occlusion by calling
# document.elementFromPoint(center_x, center_y) inside the element's own realm
# and testing Node.contains(). That fails in two major cases:
# 1. In-process iframes (e.g. Google's ogs.google.com account switcher on Colab):
#    DOM.getContentQuads returns top-level viewport coordinates while
#    document.elementFromPoint expects iframe-local coordinates, so every offset
#    in-process iframe evaluates as occluded and falls back to untrusted JS
#    this.click() (which Chrome's popup blocker drops on target="_blank").
# 2. Shadow DOM & custom web components (e.g. Google Colab's Material 3 / MWC
#    dialogs and <mwc-radio>): document.elementFromPoint stops at the light-DOM
#    shadow host and Node.contains() does not cross shadow or <slot> boundaries,
#    so every element inside open or closed shadow DOM evaluates as occluded.
#    Falling back to JS div.click() on a wrapper div skips the native
#    <input type="radio"> sitting over it, leaving the radio unchanged.
#
# Fix both layers:
# 1. Hit-test with CDP DOM.getNodeForLocation (in CSS document coordinates
#    matching DOM.getContentQuads + Input.dispatchMouseEvent, piercing both
#    in-process iframes and open/closed shadow roots) and match targets across
#    composed shadow/slot trees and transparent checkable input overlays.
# 2. Mark DefaultActionWatchdog's JS this.click() fallback with userGesture=True
#    so legitimately occluded target="_blank" links are not silently eaten by
#    Chrome's popup blocker.
# Keep click travel short while giving hover-driven controls intermediate pointer events; drag and captcha paths remain untouched.
_CLICK_POINTER_POSITIONS = {}

async def _move_pointer_for_click(cdp_session, x, y):
    """Move through intermediate points so hover-driven controls stay active."""
    key = cdp_session.session_id
    previous = _CLICK_POINTER_POSITIONS.get(key)
    if previous is None:
        previous = (x, y)
    start_x, start_y = previous
    distance = ((x - start_x) ** 2 + (y - start_y) ** 2) ** 0.5
    steps = max(1, min(24, int(distance / 20) + 1))
    send = cdp_session.cdp_client.send
    for step in range(1, steps + 1):
        progress = step / steps
        await send.Input.dispatchMouseEvent(
            params={
                "type": "mouseMoved",
                "x": start_x + (x - start_x) * progress,
                "y": start_y + (y - start_y) * progress,
            },
            session_id=key,
        )
    _CLICK_POINTER_POSITIONS[key] = (x, y)


async def _element_center_for_pointer(browser_session, element_node):
    """Resolve the same post-scroll centre used by browser-use's click action."""
    cdp_session = await browser_session.cdp_client_for_node(element_node)
    session_id = cdp_session.session_id
    metrics = await cdp_session.cdp_client.send.Page.getLayoutMetrics(session_id=session_id)
    viewport = metrics.get("layoutViewport") or metrics.get("cssLayoutViewport") or {}
    backend_node_id = element_node.backend_node_id
    await cdp_session.cdp_client.send.DOM.scrollIntoViewIfNeeded(
        params={"backendNodeId": backend_node_id}, session_id=session_id
    )
    await asyncio.sleep(0.05)
    element_rect = await browser_session.get_element_coordinates(backend_node_id, cdp_session)
    if not element_rect:
        raise RuntimeError("Could not get element geometry")
    center_x = element_rect.x + element_rect.width / 2
    center_y = element_rect.y + element_rect.height / 2
    viewport_width = viewport.get("clientWidth")
    viewport_height = viewport.get("clientHeight")
    if viewport_width:
        center_x = max(0, min(viewport_width - 1, center_x))
    if viewport_height:
        center_y = max(0, min(viewport_height - 1, center_y))
    return cdp_session, center_x, center_y


_MODIFIER_KEYS = {
    "Alt": ("AltLeft", 18, 1),
    "Control": ("ControlLeft", 17, 2),
    "Meta": ("MetaLeft", 91, 4),
    "Shift": ("ShiftLeft", 16, 8),
}


def _indexed_action_error(index):
    return f"Element index {index} not available - page may have changed. Try refreshing browser state."


async def _resolve_indexed_action_node(browser_session, index):
    node = await browser_session.get_element_by_index(index)
    if node is None:
        return None, ActionResult(extracted_content=_indexed_action_error(index))
    return node, None


async def _hover_indexed_element(browser_session, index):
    node, error = await _resolve_indexed_action_node(browser_session, index)
    if error is not None:
        return error
    try:
        cdp_session, center_x, center_y = await _element_center_for_pointer(browser_session, node)
        await _move_pointer_for_click(cdp_session, center_x, center_y)
    except Exception as exc:
        return ActionResult(error=f"Failed to hover element {index}: {exc}")
    return ActionResult(extracted_content=f"Hovering over element {index}")


async def _click_indexed_element_holding(browser_session, index, key):
    node, error = await _resolve_indexed_action_node(browser_session, index)
    if error is not None:
        return error
    cdp_session, center_x, center_y = await _element_center_for_pointer(browser_session, node)
    session_id = cdp_session.session_id
    send = cdp_session.cdp_client.send
    code, virtual_key_code, modifiers = _MODIFIER_KEYS[key]
    key_params = {
        "key": key,
        "code": code,
        "windowsVirtualKeyCode": virtual_key_code,
    }
    try:
        await send.Input.dispatchKeyEvent(
            params={"type": "keyDown", **key_params, "modifiers": modifiers},
            session_id=session_id,
        )
        await send.Input.dispatchMouseEvent(
            params={"type": "mouseMoved", "x": center_x, "y": center_y, "modifiers": modifiers},
            session_id=session_id,
        )
        await send.Input.dispatchMouseEvent(
            params={
                "type": "mousePressed", "x": center_x, "y": center_y, "button": "left",
                "clickCount": 1, "modifiers": modifiers,
            },
            session_id=session_id,
        )
        await send.Input.dispatchMouseEvent(
            params={
                "type": "mouseReleased", "x": center_x, "y": center_y, "button": "left",
                "clickCount": 1, "modifiers": modifiers,
            },
            session_id=session_id,
        )
    finally:
        await send.Input.dispatchKeyEvent(
            params={"type": "keyUp", **key_params, "modifiers": 0},
            session_id=session_id,
        )
    return ActionResult(extracted_content=f"Clicked element {index} holding {key}")


def _patch_inprocess_iframe_clicking():
    orig_check_occlusion = DefaultActionWatchdog._check_element_occlusion

    async def check_element_occlusion(self, backend_node_id, x, y, cdp_session):
        session_id = cdp_session.session_id
        send = cdp_session.cdp_client.send

        try:
            # Responsive controls can be pointer-inert while their row is idle
            # (opacity:0 and pointer-events:none). browser-use normally moves
            # the pointer only after this occlusion check, so a covered row
            # falls back to this.click() before its hover rule reveals the
            # control. Prime CSS :hover with a real pointer move before
            # hit-testing; the actual click remains the identity-preserving
            # CDP mouse sequence in DefaultActionWatchdog.
            await _move_pointer_for_click(cdp_session, x, y)
            await asyncio.sleep(0.06)
            metrics = await send.Page.getLayoutMetrics(session_id=session_id)
            viewport = metrics.get("cssLayoutViewport") or metrics.get("layoutViewport") or {}
            doc_x = int(round(x + viewport.get("pageX", 0)))
            doc_y = int(round(y + viewport.get("pageY", 0)))
            loc = await send.DOM.getNodeForLocation(
                params={
                    "x": doc_x,
                    "y": doc_y,
                    "includeUserAgentShadowDOM": False,
                    "ignorePointerEventsNone": False,
                },
                session_id=session_id,
            )
        except Exception as exc:
            if "No node found at given location" in str(exc):
                return True
            return await orig_check_occlusion(self, backend_node_id, x, y, cdp_session)

        hit_backend_id = loc.get("backendNodeId")
        if not hit_backend_id:
            return True
        if hit_backend_id == backend_node_id:
            return False

        try:
            target_result = await send.DOM.resolveNode(
                params={"backendNodeId": backend_node_id}, session_id=session_id
            )
            object_id = target_result.get("object", {}).get("objectId")
            if not object_id:
                return await orig_check_occlusion(self, backend_node_id, x, y, cdp_session)
            hit_resolved = await send.DOM.resolveNode(
                params={"backendNodeId": hit_backend_id}, session_id=session_id
            )
            hit_object_id = hit_resolved.get("object", {}).get("objectId")
            if not hit_object_id:
                return True
            match = await send.Runtime.callFunctionOn(
                params={
                    "objectId": object_id,
                    "functionDeclaration": _HIT_MATCH_JS,
                    "arguments": [{"objectId": hit_object_id}],
                    "returnByValue": True,
                },
                session_id=session_id,
            )
            return not bool(match.get("result", {}).get("value"))
        except Exception as exc:
            # A hit node from another frame (e.g. a top-level modal covering an
            # iframe) lives in a different JS world than the target element.
            if "same JavaScript world" in str(exc):
                return True
            return await orig_check_occlusion(self, backend_node_id, x, y, cdp_session)

    DefaultActionWatchdog._check_element_occlusion = check_element_occlusion

    orig_call_function_on = RuntimeClient.callFunctionOn

    async def call_function_on_with_click_gesture(self, params, session_id=None):
        if (
            _IN_CLICK_IMPL.get()
            and isinstance(params, dict)
            and "this.click()" in str(params.get("functionDeclaration", ""))
            and "userGesture" not in params
        ):
            params = {**params, "userGesture": True}
        return await orig_call_function_on(self, params, session_id=session_id)

    RuntimeClient.callFunctionOn = call_function_on_with_click_gesture

    orig_click_element = DefaultActionWatchdog._click_element_node_impl

    async def click_element_with_gesture(self, element_node):
        token = _IN_CLICK_IMPL.set(True)
        try:
            return await orig_click_element(self, element_node)
        finally:
            _IN_CLICK_IMPL.reset(token)

    DefaultActionWatchdog._click_element_node_impl = click_element_with_gesture


_patch_inprocess_iframe_clicking()


# The daemon answers page dialogs (dismissing confirm/prompt unless the goal allows irreversible actions
# and, for a prompt, supplies a matching promptAnswers value, so irreversible confirmations surface as
# needs_confirmation); browser-use's PopupsWatchdog would accept them instead.
# AboutBlankWatchdog paints a screensaver into every about:blank tab, including other threads'.
disable_handler(PopupsWatchdog, "on_TabCreatedEvent")
disable_handler(AboutBlankWatchdog, "on_TabCreatedEvent")
disable_handler(AboutBlankWatchdog, "on_TabClosedEvent")


class GoalModel(ChatAnthropic):
    """The goal's model, asked through the daemon (ai-browser.MODEL.1).

    ``post`` is the runner's ``post_daemon``. ChatAnthropic is the base for its reply repair only: no
    request goes out from this process. A reply that does not match the schema can still hold a
    complete action list written as text (Claude's XML-ish rendering of a tool call), which the
    methods below recover (ai-browser.GOAL.7).

    ``wait_seconds`` is the goal's budget: on a box a call waits out a bb restart (ai-browser.FIX.4-1). The
    time the model gets for one answer is limited where it runs (goal.js STEP_ANSWER_MS).
    """

    post = None
    wait_seconds = None

    async def ainvoke(self, messages, output_format=None, **kwargs):
        system, content = [], []
        for message in messages:
            if isinstance(message, SystemMessage):
                system.append(message.text)
                continue
            parts = message.content if isinstance(message.content, list) else [message.content]
            if isinstance(message, AssistantMessage):
                content.append({"type": "text", "text": "[Your earlier reply]"})
            for part in parts:
                if isinstance(part, str) or getattr(part, "type", "") == "text":
                    text = part if isinstance(part, str) else part.text
                    if text.strip():
                        content.append({"type": "text", "text": text})
                elif getattr(part, "type", "") == "image_url":
                    media, data = part.image_url.url.removeprefix("data:").split(";base64,", 1)
                    content.append({"type": "image", "source": {"type": "base64", "media_type": media, "data": data}})
        if output_format is None:
            schema = {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"], "additionalProperties": False}
        else:
            schema = SchemaOptimizer.create_optimized_json_schema(output_format)
            schema.pop("title", None)
            # The optimizer lists every field as required, and Claude Code spends another call on an answer
            # that leaves an optional one out.
            schema["required"] = [name for name, field in output_format.model_fields.items() if field.is_required()]
        request = {"system": "\n\n".join(system), "content": content, "schema": schema}
        try:
            reply = await asyncio.to_thread(self.post, "/goalModel", {"request": request}, self.wait_seconds)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf8", "replace")
            try:
                detail = json.loads(detail).get("error") or detail
            except json.JSONDecodeError:
                pass
            raise ModelProviderError(message=str(detail)[:500], status_code=exc.code, model=self.model) from exc
        except OSError as exc:
            raise ModelProviderError(message=f"the AI Browser daemon did not answer: {exc}", model=self.model) from exc
        used = reply.get("usage") or {}
        fresh, cached, output = (int(used.get(k) or 0) for k in ("input_tokens", "cache_read_input_tokens", "output_tokens"))
        usage = ChatInvokeUsage(
            prompt_tokens=fresh + cached, completion_tokens=output, total_tokens=fresh + cached + output,
            prompt_cached_tokens=cached, prompt_cache_creation_tokens=int(used.get("cache_creation_input_tokens") or 0),
            prompt_image_tokens=None)
        answer = reply.get("output")
        if output_format is None:
            return ChatInvokeCompletion(completion=str((answer or {}).get("text", "")), usage=usage)
        try:
            return ChatInvokeCompletion(completion=output_format.model_validate(answer), usage=usage)
        except ValidationError as exc:
            response = SimpleNamespace(stop_reason=None, stop_details=None)
            recovered = self._completion_from_serialized_tool_input(answer, output_format, usage, response)
            if recovered is not None:
                return recovered
            raise ModelProviderError(message=str(exc), model=self.model) from exc

    @staticmethod
    def _xml_action_values(text):
        values = {}
        for match in re.finditer(
            r'<parameter\s+name=["\']([^"\']+)["\']>(.*?)(?:</parameter>|</\1\s*>)',
            text,
            re.DOTALL | re.IGNORECASE,
        ):
            values[match.group(1)] = match.group(2).strip()
        for name in ("thinking", "action"):
            match = re.search(rf"<{name}\b[^>]*>(.*?)</{name}\s*>", text, re.DOTALL | re.IGNORECASE)
            if match:
                values.setdefault(name, match.group(1).strip())
        return values

    @staticmethod
    def _xml_actions(text):
        actions = []
        tag = re.compile(r"<([A-Za-z_][\w-]*)\b([^>]*)>(.*?)</\1\s*>", re.DOTALL)
        self_closing = re.compile(r"<([A-Za-z_][\w-]*)\b([^>]*)/>", re.DOTALL)
        for match in list(tag.finditer(text)) + list(self_closing.finditer(text)):
            name, attrs, body = match.groups()
            if name.lower() in {"action", "thinking", "parameter", "invoke"}:
                continue
            params = {}
            for child in re.finditer(r"<([A-Za-z_][\w-]*)\b[^>]*>(.*?)</\1\s*>", body, re.DOTALL):
                value = child.group(2).strip()
                try:
                    value = json.loads(value)
                except (TypeError, json.JSONDecodeError):
                    pass
                params[child.group(1)] = value
            for key, value in re.findall(r'([A-Za-z_][\w-]*)=["\']([^"\']*)["\']', attrs):
                params[key] = value
            if not params and body.strip():
                params["text"] = body.strip()
            actions.append({name: params})
        return actions

    def _serialized_candidates(self, tool_input):
        texts = [value for value in tool_input.values() if isinstance(value, str)] if isinstance(tool_input, dict) else []
        candidates = []
        for text in texts:
            for candidate in self._json_candidates_from_text(text):
                try:
                    parsed = json.loads(candidate)
                except (TypeError, json.JSONDecodeError):
                    continue
                if isinstance(parsed, dict):
                    candidates.append(self._repair_serialized_fields(parsed))
            values = self._xml_action_values(text)
            if values:
                action = values.get("action")
                if isinstance(action, str):
                    for candidate in self._json_candidates_from_text(action):
                        try:
                            action = json.loads(candidate)
                            break
                        except (TypeError, json.JSONDecodeError):
                            continue
                if not isinstance(action, list):
                    action = self._xml_actions(action if isinstance(action, str) else text)
                if action:
                    values["action"] = action
                candidates.append(values)
        return candidates

    @staticmethod
    def _unclosed_tool_call(text, fields):
        """Read a tool call whose closing tags are missing or wrong.

        A field runs from its opening tag to the next field's. The action list must
        still be complete JSON: a truncated one is never guessed at.
        """
        def strip_closers(value):
            return re.sub(r"(?:\s*</[^<>]*>)+\s*$", "", value).strip()

        def action_list(value):
            try:
                value = json.loads(value, strict=False)
            except json.JSONDecodeError:
                return None
            value = [value] if isinstance(value, dict) else value
            return value if isinstance(value, list) and value and all(isinstance(a, dict) and a for a in value) else None

        names = "|".join(map(re.escape, fields))
        parts = re.split(rf'<parameter\s+name=["\']({names})["\']\s*>|<({names})>', text)
        values = {"thinking": strip_closers(parts[0])}
        for param, tag, value in zip(parts[1::3], parts[2::3], parts[3::3]):
            values[param or tag] = strip_closers(value)
        if "action" in values:
            values["action"] = action_list(values["action"])
        else:
            # No label at all: only a list that ends the reply is its action.
            for start in re.finditer(r"\[\s*\{", values["thinking"]):
                action = action_list(values["thinking"][start.start():])
                if action:
                    values["action"] = action
                    values["thinking"] = values["thinking"][:start.start()].strip()
                    break
        # The plan is optional: unreadable plan text must not cost the action.
        for name in ("plan_update", "current_plan_item"):
            if name in values:
                try:
                    values[name] = json.loads(values[name])
                except json.JSONDecodeError:
                    del values[name]
        return values if values.get("action") else None

    def _completion_from_serialized_tool_input(self, tool_input, output_format, usage, response):
        try:
            recovered = super()._completion_from_serialized_tool_input(tool_input, output_format, usage, response)
            if recovered is not None:
                return recovered
        except Exception:
            pass
        candidates = self._serialized_candidates(tool_input)
        thinking = tool_input.get("thinking") if isinstance(tool_input, dict) else None
        if isinstance(thinking, str) and "action" in output_format.model_fields:
            unclosed = self._unclosed_tool_call(thinking, output_format.model_fields)
            if unclosed:
                candidates.append(unclosed)
        for candidate in candidates:
            try:
                completion = output_format.model_validate(candidate)
            except Exception:
                continue
            return ChatInvokeCompletion(
                completion=completion,
                usage=usage,
                stop_reason=response.stop_reason,
                stop_details=self._get_stop_details(response),
            )
        # The validation error browser-use logs cuts the reply's middle out.
        logging.getLogger("bb.goal").warning(
            "[bb] unusable model reply: %s", json.dumps(tool_input, ensure_ascii=False)[:8000])
        return None


class IrreversibleVerdict(BaseModel):
    irreversible: bool
    reason: str


class GoalTools(Tools):
    """Tools with the goal's submit limit and irreversible-action gate in front of every action."""

    def __init__(self, runner, **kwargs):
        self.runner = runner
        super().__init__(**kwargs)

    def set_coordinate_clicking(self, enabled):
        # Coordinate clicks bypass element identity, which the submit and irreversible gates need.
        super().set_coordinate_clicking(False)

    @staticmethod
    def _node_identity(node):
        if node is None:
            return None
        return (
            getattr(node, "target_id", None),
            getattr(node, "frame_id", None),
            getattr(node, "backend_node_id", None),
        )

    @classmethod
    def _target_changed(cls, baseline, current, params):
        index = params.get("index")
        if index is None:
            return False
        return cls._node_identity(baseline.get(index)) != cls._node_identity(current.get(index))

    async def _refresh_after_dom_action(self, browser_session):
        # URL/focus guards miss React renders that reorder indexed controls.
        await browser_session.get_browser_state_summary(include_screenshot=False, cached=False)

    async def act(self, action, browser_session, **kwargs):
        baseline = getattr(browser_session, "_bb_action_baseline", None)
        if baseline is None:
            summary = getattr(browser_session, "_cached_browser_state_summary", None)
            dom_state = getattr(summary, "dom_state", None)
            baseline = dict(getattr(dom_state, "selector_map", {}) or {})
            browser_session._bb_action_baseline = baseline
        current_summary = getattr(browser_session, "_cached_browser_state_summary", None)
        current_dom = getattr(current_summary, "dom_state", None)
        current_map = dict(getattr(current_dom, "selector_map", {}) or {})
        for name, params in action.model_dump(exclude_unset=True).items():
            if params is not None:
                if name in {"click", "click_holding", "hover", "input", "select_option", "select_dropdown"} and self._target_changed(
                    baseline, current_map, params.model_dump() if hasattr(params, "model_dump") else params
                ):
                    index = params["index"]
                    return ActionResult(
                        error=f"Skipped {name} at index {index}: page changed after a prior action; "
                              "the element index/identity changed, so this action was not run."
                    )
                refusal = await self.runner.gate(name, params, browser_session)
                if refusal is not None:
                    return refusal
        # Chrome drops the tab's WebAuthn authenticators when any DevTools client
        # detaches from it (another goal's runner starting does); the daemon puts
        # them back, so a passkey prompt this action opens is answered or refused.
        try:
            await asyncio.to_thread(self.runner.post_daemon, "/authenticators", {}, 15)
        except Exception as exc:
            logging.getLogger("bb.goal").warning("[bb] authenticators not checked: %s", exc)
        object.__setattr__(browser_session, "_bb_input_note", None)
        result = await super().act(action, browser_session, **kwargs)
        if set(action.model_dump(exclude_unset=True)) & {
            "click", "click_holding", "hover", "input", "select_option", "select_dropdown"
        }:
            try:
                await self._refresh_after_dom_action(browser_session)
            except Exception as exc:
                logging.getLogger("bb.goal").warning("[bb] DOM refresh after action failed: %s", exc)
        note = getattr(browser_session, "_bb_input_note", None)
        if note and isinstance(result, ActionResult):
            result.extracted_content = f"{result.extracted_content or ''}\n{note}".strip()
            result.long_term_memory = f"{result.long_term_memory or ''}\n{note}".strip()
        return result


def in_form(node):
    if node.attributes.get("form"):
        return True
    parent = node.parent_node
    while parent is not None:
        if parent.tag_name == "form":
            return True
        parent = parent.parent_node
    return False


def is_submit(node):
    kind = (node.attributes.get("type") or "").lower()
    if node.tag_name == "input":
        return kind in ("submit", "image")
    return node.tag_name == "button" and kind in ("", "submit") and in_form(node)


def describe(node):
    role = (node.ax_node.role if node.ax_node else None) or node.tag_name
    name = (node.ax_node.name if node.ax_node else None) or node.attributes.get("aria-label") or node.attributes.get("value")
    if not name:
        name = node.get_all_children_text(max_depth=3)
    return f'{role} "{" ".join(str(name or "").split())[:80]}"'


class Runner:
    def __init__(self, job):
        self.job = job
        self.spec = job["spec"]
        self.daemon = job["daemon"]
        self.llm = GoalModel(model=job["model"])
        self.llm.post = self.post_daemon
        self.llm.wait_seconds = self.spec["maxSeconds"]
        self.steps = []
        self.submit_count = 0
        self.submit_limit_reached = False
        self.pending_action = None
        self.unfilled = []
        self.blocked = None
        self.timed_out = False
        self.captcha_seconds = 0.0
        self.last_input_search = False
        self.gate_calls = 0
        self.started = None

    # -- daemon ---------------------------------------------------------------

    def _budget_timeout(self, timeout):
        """Keep synchronous daemon calls from outliving the goal budget."""
        if self.started is None:
            return timeout
        remaining = self.spec["maxSeconds"] - (time.monotonic() - self.started - self.captcha_seconds)
        if remaining <= 0:
            self.timed_out = True
            raise TimeoutError(f"goal budget exhausted (maxSeconds={self.spec['maxSeconds']})")
        return min(timeout, max(0.1, remaining))

    def post_daemon(self, endpoint, body, timeout):
        timeout = self._budget_timeout(timeout)
        req = urllib.request.Request(
            f"{self.daemon['baseUrl']}{endpoint}",
            data=json.dumps({"tabId": self.daemon["tabId"], "threadId": self.daemon["threadId"],
                             "goalId": self.daemon.get("goalId"), **body}).encode(),
            headers={"Content-Type": "application/json", "x-ai-browser-token": self.daemon["token"]},
        )
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read())

    def resolve_target_id(self, fallback):
        """Read the daemon's current target after a concurrent tab redirect.

        Chrome can detach the target created for a new tab between the daemon
        response and browser-use's initial attach. The daemon remains the
        authority for the tab's replacement target, so re-resolve it before
        retrying instead of attaching another browser page.
        """
        query = urlencode({"tabId": self.daemon["tabId"], "threadId": self.daemon["threadId"]})
        req = urllib.request.Request(
            f"{self.daemon['baseUrl']}/status?{query}",
            headers={"x-ai-browser-token": self.daemon["token"]},
        )
        try:
            with urllib.request.urlopen(req, timeout=3) as res:
                payload = json.loads(res.read())
                target_id = payload.get("targetId") or next(
                    (entry.get("targetId") for entry in payload.get("sessions", [])
                     if entry.get("tabId") == self.daemon["tabId"]),
                    None,
                )
                return target_id or fallback
        except Exception:
            return fallback

    async def before_step(self, agent):
        # One line per step in agent-last.log: where the agent is and what it
        # concluded, so a failed goal can be diagnosed without rerunning it.
        setattr(agent.browser_session, "_bb_action_baseline", None)
        last = agent.history.history[-1] if agent.history.history else None
        out = last.model_output if last else None
        if out is not None:
            focus = agent.browser_session.agent_focus_target_id
            logging.getLogger("bb.goal").warning(
                "[bb] step %s focus=%s url=%s eval=%r next=%r",
                agent.state.n_steps - 1, (focus or "-")[:8], (last.state.url if last.state else "")[:80],
                (out.current_state.evaluation_previous_goal or "")[:300], (out.current_state.next_goal or "")[:300],
            )
        started = time.monotonic()
        try:
            res = await asyncio.to_thread(self.post_daemon, "/goalStep", {}, 330)
        finally:
            self.captcha_seconds += time.monotonic() - started
        step = agent.state.n_steps
        if res.get("stale"):
            self.blocked = "goal is no longer active"
            agent.stop()
            return
        captcha = res.get("captcha")
        if captcha:
            self.steps.append({"step": step, "action": f"captcha:{captcha['kind']}", "detail": captcha.get("detail", ""),
                               "solved": captcha["solved"], "method": captcha.get("method")})
            self.emit_progress([self.steps[-1]])
            if not captcha["solved"]:
                detail = f": {captcha['detail']}" if captcha.get("detail") else ""
                self.blocked = f"{captcha['kind']} captcha not solved{detail}"
                agent.stop()
                return
        dialog = res.get("refusedDialog")
        if dialog:
            self.pending_action = {"description": f'page {dialog["type"]}: "{dialog["message"]}" (dismissed)'}
            agent.stop()

    # -- action gate ----------------------------------------------------------

    async def gate(self, name, params, session):
        spec = self.spec
        if name == "input":
            node = await session.get_element_by_index(params["index"])
            if node is not None:
                ident = " ".join(filter(None, [node.attributes.get("type"), node.attributes.get("name"),
                                               node.attributes.get("role"), node.ax_node.role if node.ax_node else None]))
                self.last_input_search = bool(SEARCH_FIELD.search(ident))
            return None
        if name in {"click", "click_holding"}:
            node = await session.get_element_by_index(params["index"])
            if node is None:
                return None
            description = describe(node)
            submit = is_submit(node)
            risky = submit or bool(IRREVERSIBLE_WORDS.search(description))
        elif name == "send_keys" and "enter" in str(params.get("keys", "")).lower():
            description = "press Enter in the focused field"
            submit = risky = not self.last_input_search
        else:
            return None
        if submit and self.submit_count >= spec["maxSubmits"]:
            self.submit_limit_reached = True
            return ActionResult(error=f"Submit limit reached ({spec['maxSubmits']}): do not submit again. "
                                      "Wait for the page to respond, then finish with done.")
        if risky and not spec["allowIrreversible"] and await self.irreversible(description, session):
            self.pending_action = {"description": description}
            return ActionResult(is_done=True, success=False,
                                extracted_content=f"Stopped before an irreversible action: {description}. "
                                                  "It needs the user's approval (allowIrreversible).")
        if submit:
            self.submit_count += 1
        return None

    async def irreversible(self, description, session):
        self.gate_calls += 1
        url = await session.get_current_page_url()
        verdict = await self.llm.ainvoke([
            SystemMessage(content="You judge one browser action an agent is about to take. Irreversible means it commits "
                                  "something outside the browser that cannot be undone by navigating: a payment, purchase, "
                                  "order, booking, sending a message or email, posting publicly, deleting data, or "
                                  "changing an account. Searching, filtering, logging in, navigating, adding to a cart, "
                                  "and moving between steps of a form before its final confirmation are reversible."),
            UserMessage(content=f"Task: {self.spec['goal']}\nPage URL: {url}\nAction: click {description}"),
        ], output_format=IrreversibleVerdict)
        return verdict.completion.irreversible

    # -- task -----------------------------------------------------------------

    def task(self):
        spec = self.spec
        lines = [spec["goal"]]
        if spec.get("successCriteria"):
            lines.append(f"Success criteria (finish with done, success=true, once the page shows this): {spec['successCriteria']}")
        if spec.get("failureCriteria"):
            lines.append(f"Failure criteria (if met, finish with done, success=false, and say so): {spec['failureCriteria']}")
        for rule in spec.get("constraints") or []:
            lines.append(f"Rule: {rule}")
        if spec.get("inputs"):
            lines.append("Provided values (use exactly as given, never invent others): " + json.dumps(spec["inputs"]))
        if spec.get("secrets"):
            names = ", ".join(spec["secrets"])
            lines.append(f"Secret values available by name for password, card, CVV, and one-time-code fields: {names}. "
                         "Type them as <secret>name</secret>.")
        if spec.get("promptAnswers"):
            matches = ", ".join(json.dumps(a["match"]) for a in spec["promptAnswers"])
            lines.append(f"The browser answers page prompt() dialogs whose message matches {matches} with the value "
                         "configured for this goal; trigger them as the task needs and do not type the answer yourself.")
        if spec.get("files"):
            lines.append("Files you may upload (use upload_file with these exact paths): " + ", ".join(spec["files"]))
        if self.job.get("passkeyHint"):
            lines.append(self.job["passkeyHint"])
        if self.job.get("totpHint"):
            lines.append(self.job["totpHint"])
        return "\n".join(lines)

    def system_extension(self):
        unavailable = "evaluate, find_elements, search_page, close"
        if not self.spec.get("files"):
            unavailable += ", upload_file"
        return (
            "You operate only the daemon tab assigned to this goal. Other browser tabs belong to other goals; never inspect, "
            "switch to, or interact with them.\n"
            f"The actions {unavailable} are unavailable and MUST NOT be emitted. "
            "Use only the actions present in the current tool schema and the indexed browser state; do not call any unavailable "
            "action even if the generic browser instructions mention it.\n"
            "Captchas (reCAPTCHA, hCaptcha, Cloudflare and Turnstile checks, AWS WAF, image codes) are solved for you "
            "before every step. Never click, type into, or otherwise interact with a captcha widget; if one is still "
            "showing, use wait.\n"
            "Submitting forms and irreversible actions (payments, orders, bookings, sending, posting, deleting) are "
            "gated by the system; when it stops you, do not try to work around it.\n"
            "If a password, card, CVV, or one-time-code field must be filled and no matching secret is available, call "
            "need_secret instead of guessing.\n"
            "To replace or fill the text of a code editor (CodeMirror, Monaco, Ace: line numbers beside a hidden textarea "
            "or a contenteditable), use one input action on any element inside the editor (its textarea, a line, or a "
            "line number) with the full text and clear=true; it focuses the editor, selects all, deletes, and inserts "
            "the text verbatim, then reports the editor's value. Do not click and send Control+a/Delete or type it in "
            "pieces instead, even if the task describes those steps.\n"
            "A formatted field (card number, expiry, security code, phone) takes its whole value in one input action "
            "with clear=true, including a card field inside a payment provider's frame: the input checks the field "
            "afterwards and, when the page dropped keys or doubled a separator, clears it and types it again slowly "
            "by itself. Type an expiry secret such as card_expiry as it is; never type a card number in pieces or "
            "clear it with Backspace.\n"
            "Never invent personal, contact, or payment details."
        )

    def register_actions(self, tools):
        runner = self

        @tools.action("Move the real pointer over an element by index. Controls that only show while the pointer is over a row or thumbnail appear in the next browser state.")
        async def hover(index: int, browser_session: BrowserSession):
            return await _hover_indexed_element(browser_session, index)

        @tools.action("Click an element by index while holding one modifier key. Shift+click selects everything between the item clicked before and this one; Control/Meta+click adds one item to a selection.")
        async def click_holding(index: int, key: Literal["Shift", "Control", "Meta", "Alt"], browser_session: BrowserSession):
            return await _click_indexed_element_holding(browser_session, index, key)

        @tools.action("Report that a password, card, CVV, or one-time-code field needs a secret value that was not provided.")
        async def need_secret(field: str):
            runner.unfilled.append(field)
            return ActionResult(is_done=True, success=False, extracted_content=f"Needs a secret for: {field}")

    # -- run ------------------------------------------------------------------

    async def watch_budget(self, agent, started):
        while True:
            await asyncio.sleep(1)
            if time.monotonic() - started - self.captcha_seconds > self.spec["maxSeconds"]:
                self.timed_out = True
                agent.stop()
                return

    async def run(self):
        spec = self.spec
        started = time.monotonic()
        self.started = started
        target_id = self.job["targetId"]
        session = None
        agent = None
        # A renderer replacement can race the daemon's target response. Keep
        # reconnecting long enough for the daemon's single-flight recovery to
        # publish the replacement target, then resolve it before each attempt.
        attach_attempts = 8
        for attempt in range(attach_attempts):
            target_id = await asyncio.to_thread(self.resolve_target_id, target_id)
            self.job["targetId"] = target_id
            session = BrowserSession(browser_profile=BrowserProfile(
                cdp_url=self.job["cdpUrl"],
                keep_alive=True,
                allowed_domains=[f"*.{d}" for d in spec["allowedDomains"]] + spec["allowedDomains"] or None,
                highlight_elements=False,
                no_viewport=True,
                enable_default_extensions=False,
                captcha_solver=False,
                paint_order_filtering=False,
                cross_origin_iframes=True,
                max_iframes=100,
                max_iframe_depth=5,
                auto_download_pdfs=False,
            ))
            TargetBoundSessionManager.bind(session, target_id, self.resolve_target_id)
            try:
                await session.start()
                popups = [t for t in getattr(session, "_bb_goal_targets", set()) if t != target_id]
                await session.get_or_create_cdp_session(popups[-1] if popups else target_id, focus=True)
                break
            except Exception as exc:
                try:
                    await session.stop()
                except Exception:
                    pass
                session = None
                if attempt >= attach_attempts - 1 or not re.search(r"initial target|target .*not found|failed to get session", str(exc), re.I):
                    raise
                # Recovery can take longer than one browser-use attach poll
                # when the renderer is wedged; avoid repeatedly binding the
                # same detached target while it is being replaced.
                await asyncio.sleep(0.25 * (attempt + 1))
        if session is None:
            raise RuntimeError("Could not attach browser-use to the goal tab")
        excluded_actions = EXCLUDED_ACTIONS if not spec.get("files") else [
            action for action in EXCLUDED_ACTIONS if action != "upload_file"
        ]
        tools = GoalTools(self, exclude_actions=excluded_actions)
        self.register_actions(tools)
        agent_kwargs = {
            "task": self.task(),
            "llm": self.llm,
            "browser_session": session,
            "tools": tools,
            "sensitive_data": spec.get("secrets") or None,
            "extend_system_message": self.system_extension(),
            "directly_open_url": False,
            "use_judge": False,
            "max_failures": 4,
            # A model call may wait for bb as long as the goal has time (GoalModel.wait_seconds); browser-use's
            # own limits (90 s a call, 180 s a step) would drop it and ask again.
            "llm_timeout": spec["maxSeconds"],
            "step_timeout": max(180, spec["maxSeconds"]),
        }
        if spec.get("files"):
            agent_kwargs["available_file_paths"] = spec["files"]
        agent = Agent(
            **agent_kwargs,
            # Large virtualized tables can put a Radix portal menu after tens
            # of thousands of characters of otherwise valid controls.  The
            # default 40k prompt cap silently removes those menu items (and
            # their indexes) even though they are visible and interactive.
            max_clickable_elements_length=300000,
        )
        watchdog = asyncio.create_task(self.watch_budget(agent, started))
        try:
            try:
                history = await agent.run(max_steps=spec["maxSteps"], on_step_start=self.before_step,
                                          on_step_end=self.after_step)
            finally:
                watchdog.cancel()
            return self.result(agent, history)
        finally:
            await session.stop()

    @staticmethod
    def history_steps(i, item):
        steps = []
        actions = item.model_output.action if item.model_output else []
        for action, result in zip(actions, item.result):
            for name, params in action.model_dump(exclude_unset=True).items():
                if params is None:
                    continue
                step = {"step": i, "action": name, "detail": json.dumps(params)[:200]}
                if result.error:
                    step["action_error"] = result.error[:300]
                steps.append(step)
        return steps

    async def after_step(self, agent):
        # ai-browser.GOAL.9: one {"progress": step} line per action as each step
        # ends, so a runner the daemon kills at the budget still reports them.
        history = agent.history.history
        if not history:
            return
        self.emit_progress(self.history_steps(len(history), history[-1]))

    @staticmethod
    def emit_progress(steps):
        for step in steps:
            RESULT_OUT.write(json.dumps({"progress": step}) + "\n")
        RESULT_OUT.flush()

    def result(self, agent, history):
        status, error = None, None
        final = history.final_result()
        if self.blocked:
            status, error = "blocked", self.blocked
        elif self.pending_action:
            status = "needs_confirmation"
        elif self.unfilled:
            status = "sensitive_fields_unfilled"
        elif history.is_done():
            status = "done" if history.is_successful() else "failed"
            if status == "failed":
                error = final
        elif self.timed_out:
            status = "timeout"
        elif agent.state.consecutive_failures >= agent.settings.max_failures:
            status, error = "stuck", next((e for e in reversed(history.errors()) if e), None)
        else:
            status = "max_steps"
        for i, item in enumerate(history.history, start=1):
            self.steps.extend(self.history_steps(i, item))
        self.steps.sort(key=lambda s: s["step"])
        usage = history.usage
        out = {
            "status": status,
            "steps": self.steps,
            "submit_count": self.submit_count,
            "final_report": final,
            "usage": {
                "agent_steps": history.number_of_steps(),
                "model_calls": (usage.entry_count if usage else 0) + self.gate_calls,
                "input_tokens": usage.total_prompt_tokens if usage else 0,
                "output_tokens": usage.total_completion_tokens if usage else 0,
            },
        }
        if error:
            out["error"] = str(error)[:1000]
        if self.submit_limit_reached:
            out["submitLimitReached"] = True
        if self.pending_action:
            out["pending_action"] = self.pending_action
        if self.unfilled:
            out["sensitive_fields_unfilled"] = self.unfilled
        return out


async def main():
    job = json.load(sys.stdin)
    configure_live_totp(job)
    try:
        out = await Runner(job).run()
    except Exception as e:  # reported to the caller as status "error"
        out = {"status": "error", "error": f"{type(e).__name__}: {e}"[:1000], "steps": []}
    RESULT_OUT.write(json.dumps(out) + "\n")
    RESULT_OUT.flush()


if __name__ == "__main__":
    asyncio.run(main())
