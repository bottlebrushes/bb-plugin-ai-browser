---
name: ai-browser
description: Hand website tasks to the browser-use agent, the only operator of an in-app browser shown live in bb's side panel. Use when you need to browse, log in, fill forms, buy, or extract data from websites — send a structured goal spec (goal, criteria, rules, inputs, secrets, allowed domains, extraction schema); the agent drives the tab and captchas are solved for it. Supports parallel browser instances across side-panel tabs locked to the current thread.
---

# AI Browser (side-panel browser operated by a browser-use agent)

A [browser-use](https://github.com/browser-use/browser-use) agent (Claude Sonnet, through Claude Code on the account set up in bb) is the browser's only operator. Agents never click, type, or navigate; they describe the work as a structured spec and the browser-use agent drives the thread's side-panel tab step by step. Agents may read the current page (see Reading pages). The user watches every step live and can still use the panel by hand between goals.

When a goal fails on the AI Browser itself, fixing it is your job, done at once and without asking anyone: see [When the AI Browser fails](#when-the-ai-browser-fails). An `aborted` goal is such a failure unless you cancelled it yourself.

Call `ai_browser_close` (`bb ai-browser close <tab-id>`) for each tab when done. Keep a tab only while chaining goals or reads. Goal popups close when the goal ends. A thread's tab expires after 10 minutes without a goal, read or human input. Watching the stream does not keep it alive.

## Goal spec

`ai_browser_goal({...spec, tabId?, newTab?})` — CLI: `bb ai-browser goal ["<goal>"] [startUrl] [--spec=<json> | --spec-file=<path>] [--tab-id=<id>] [--new] [--max-steps=<n>] [--max-submits=<n>] [--max-seconds=<n>] [--max-chars=<n>] [--allow-irreversible] [--captcha=auto|off]` (exit 0 = done, 2 = not finished). Positional arguments and flags override the spec file. `--spec-file` is read on this thread's machine, relative to the directory you run the command in; if that read fails, the error names the machine: pass the same spec inline with `--spec="$(cat <path>)"`. The CLI doesn't read stdin.

| Field | Meaning |
| --- | --- |
| `goal` (required) | What to accomplish, with a stopping point ("add the 15:00 ticket to the cart and stop on the cart page"). |
| `startUrl` | Page to open first; omit to continue from the tab's current page. |
| `successCriteria` | What the finished page shows ("the cart lists 2 tickets"). The agent finishes with `done` once it sees it. |
| `failureCriteria` | A dead end ("the date is sold out"). The agent stops with `failed`. |
| `constraints` | Rules the agent follows ("pick the cheapest fare", "do not create an account"). |
| `inputs` | Named values the agent types or selects verbatim (`{"email": "a@b.c", "city": "Paris"}`). |
| `secrets` | Named values for password, card, CVV, or one-time-code fields. The models see only the names (browser-use `sensitive_data`); values are typed into the page and redacted (as `[secret:<name>]`) from everything the daemon returns. |
| `allowedDomains` | Hosts the agent may visit (subdomains included). Navigation elsewhere is refused. |
| `extract` | `{instruction, schema?}`: after the goal finishes with `done`, structured data from the final page and the agent's report is returned as `data` (shaped by the JSON Schema when given). |
| `allowIrreversible` | Allow paying, ordering, booking, sending, posting, deleting (default false). |
| `promptAnswers` | Answers for the page's `window.prompt()` dialogs (requires `allowIrreversible`): `[{"match": "<substring or \"/regex/flags\" of the prompt message>", "value": "<text>"}]`, or `"secret": "<secrets name>"` instead of `value`. Matching is case-insensitive; the first match answers. Prompts without a match are dismissed (`needs_confirmation`). `dialogs` reports an answered prompt with `accepted: true`, never the answer. |
| `proxy` | Network path for a new tab (applied only when opening a fresh tab: `newTab: true` or `--new`): a proxy URL (for example `socks5://127.0.0.1:1110` or `http://user:pass@host:port`), `"egress"` for the configured Tailscale exit node, or `"direct"` to skip the egress default. `bb ai-browser egress status` shows whether the egress is configured, online and its public IP; `bb ai-browser egress enable <exit-node> [--default]` turns it on and `disable` turns it off. |
| `captcha` | `auto` (default) solves captchas; `off` stops with `blocked`. |
| `maxSubmits` | Maximum submit actions (clicks on form submit buttons or submit inputs, and Enter after typing into a non-search field); integer >= 1, default 1. Further submits are refused deterministically and reported with `submitLimitReached`. |
| `maxSteps` / `maxSeconds` / `maxChars` | Budgets: steps (default 24, max 60), wall clock (default 180 s, max 270 s), final page text (default 6000; max 200000). |

`newTab` is a target option (`true` opens a fresh side-panel instance); it is also accepted in JSON passed through `--spec`/`--spec-file`. The CLI `--new` flag overrides the target to a fresh instance. `maxSeconds` must be an integer from 10 through 270; values above 270 are rejected.

Write one concrete goal per call and chain calls. Never put secret values in `goal`; fetch them through the Bitwarden skill and pass them in `secrets`.

The agent also has `hover(index)` to move the real pointer over a row or thumbnail so hover-only controls appear in the next browser state, and `click_holding(index, key)` for a real modifier click (`Shift`, `Control`, `Meta`, or `Alt`). `Shift` selects a range and `Control`/`Meta` adds an item to an existing selection.

To replace the text of a code editor (CodeMirror, Monaco, Ace: a JSON/YAML manifest editor with line numbers), put the text in `inputs` and ask for "one input action into the editor with the full `<name>` text (clear=true)"; don't spell out click, Ctrl+A, Delete or typing. That action selects all, deletes and inserts the text verbatim through the editor itself, and its result shows the editor's value.

## Result

`status`, per-step `action`/`detail` (browser-use actions plus `captcha:<kind>` entries), the agent's own final answer as `report`, `final_url`, final `page` text, `usage` (model, agent steps, model calls, input/output tokens, captcha solver turns), plus `data`/`extract_error`, `pending_action`, `dialogs`, `sensitive_fields_unfilled`, and `passkey` (see Passkeys) when relevant.

- `done`: finished.
- `failed`: the failure criteria were met or the agent could not finish (`error` holds its explanation).
- `needs_confirmation`: stopped before an irreversible action (a submit or a pay/order/send/delete-style click that a Claude check judged irreversible), or the page asked `confirm()`/`prompt()` and the daemon refused it. `confirm()` is accepted when the goal was started with `allowIrreversible=true`, and a `prompt()` is answered when such a goal also has a matching `promptAnswers` entry (for example a "type the name to confirm deletion" prompt); rerun with these only when the user approved the action.
- `stuck` / `max_steps` / `timeout`: rerun with a narrower goal, clearer criteria, or more `inputs`.
- `blocked`: a captcha could not be solved, or Cloudflare blocked the connection outright (`error` explains).
- `sensitive_fields_unfilled`: the page needs a password/card/OTP value and no matching `secrets` were given; rerun with them.
- `aborted` / `error`: the AI Browser stopped the goal itself; `error` names the cause. Unless you cancelled the goal yourself with `bb ai-browser cancel`, this is a plugin bug, never a reason to give up or ask the user: follow [When the AI Browser fails](#when-the-ai-browser-fails).

Every result carries `goalId`. A goal keeps running if your call drops or bb restarts; get its result with `bb ai-browser result --wait` (your thread's latest goal; or `result <goalId> --wait`; tool `ai_browser_result`) instead of running it again. Results are kept 30 minutes. Stop a goal with `bb ai-browser cancel <goalId>` (tool `ai_browser_cancel`).

## When the AI Browser fails

A goal fails on the AI Browser when the plugin stops it, not the site:

- it ends `aborted` or `error` and you did not cancel it, above all with no steps (`steps: []`);
- its tab or browser instance is gone afterwards, or Chrome did not start;
- the agent can't navigate, can't see or fill a field, or loops on the wrong control;
- a CLI command, tool or spec option misbehaves.

A site refusing a login, a page answering no, or a captcha that ends `blocked` is not a plugin failure.

When one happens, without asking anyone:

1. **Don't work around it or hand it on.** No other tool or flow in its place, no "rerun and hope", no asking the user whether to report it or to do the step for you.
2. **Spawn a subagent to fix the plugin.** Give it the goal spec (secret values removed), the result JSON, and the output of `bb ai-browser logs --goal=<goalId>` (tool `ai_browser_logs`). Its job:
   - reproduce the failure on its own machine;
   - fix it in https://github.com/bottlebrushes/bb-plugin-ai-browser on a branch, with a test that fails before the fix;
   - open a pull request and merge it to `main`. From a box, use the REST merge endpoint: `gh api -X PUT repos/bottlebrushes/bb-plugin-ai-browser/pulls/<n>/merge -f merge_method=merge`;
   - report the merge commit.
3. **Only a merged fix counts.** A fix that is uncommitted, only in a local copy, or only on one machine does not count. A merge to `main` reaches every machine: the bb server installs the plugin from `main` and updates on each merge, and running goals finish first.
4. **Retry the goal** once the fix is merged. Carry on with the rest of the task meanwhile.

`bb ai-browser logs [--goal=<goalId>] [--tail=<n>]` prints the daemon log (a `goal.start` and `goal.end` line per goal, with its cause) from the machine where the goal ran (the bb server or its box), and the goal's own log (the runner's output and how the goal ended).
Goals on boat boxes use that box's Chrome when `boxBrowser` is `on`, or when
`boxBrowser` is `threads` and the thread is listed in `boxBrowserThreads`.
Use `where: "server"` in a goal spec or `--where=server` for the bb server's
browser. Passkeys, live TOTP and vault secrets (cards, passwords) are server-only; requests for a box tab are
refused and tell you to use `--where=server`. `bb ai-browser where` says where this
thread's browser runs and why.

While a goal runs, the tab is locked: other goals and navigation for it get an error and side-panel input is ignored. Goals in different tabs can run at the same time.

## Captchas

The agent is told never to touch captcha widgets; before each of its steps the daemon handles any showing widget:

1. Free steps, no model: wait (managed Turnstile and Cloudflare interstitials often clear by themselves), then click the checkbox like a person.
2. A separate Claude Opus session (`claude-opus-5-5`) takes over, on the Claude account set up in bb. It gets a fresh screenshot of the widget every turn, and acts through click, drag, type, and wait until the widget passes (up to 20 turns). This covers image grids, point and drag puzzles, sliders, Arkose/FunCaptcha, and anything new. Needs the Account Pooler with a Claude account (`bb pool status`) and Claude Code on the bb server.

No third-party solving service is involved. Unsolvable: a Cloudflare "you have been blocked" page and Google's "Try again later" lockout (no challenge is offered), or a widget Opus gives up on; these end with `blocked`. The goal's `maxSeconds` clock stops while a captcha is solved; each captcha gets its own 300-second budget.

A Turnstile widget counts as passed once the page holds its token or the widget shows its success banner, so a solved widget that stays on screen (sites that render it with `response-field: false`) no longer blocks the page.

Captchas drawn in the page itself (no widget iframe), such as Binance's "BCaptcha" (`Please select all images with ...` / `Verify`), are detected from the page DOM: the modal, its tile grid, and its Verify button. They are kept out of the agent's snapshot so the agent can never press Verify itself, and they count as passed once the modal is gone or its "Success!" strip slides in; a "Please try again!" strip starts a new round. Other in-page vendors with a `.bcap`/`.bs`/`captcha` modal and a Verify button take the same path. Binance slides its modal in and swaps the grid between rounds, so detection and the solver wait for a settled, full-size box, and an unmeasured or mostly-off-screen box is screenshotted as the whole viewport instead of aborting with "widget is off screen".

## Passkeys

For a site that asks for a passkey stored in Bitwarden, arm the tab before the sign-in goal:

```bash
bb bitwarden request-passkey https://accounts.google.com "<purpose>" [--id <item-id>] [--tab-id <tab>] [--minutes 10]
```

The owner approves the item on a card (always, even under blanket Bitwarden access). The passkey then goes from the vault straight into a WebAuthn virtual authenticator on this thread's active tab (or `--tab-id`); the command prints only the item, `rpId`, user name, tab, and `expiresAt`, never the key. The tab answers the next passkey prompt for that `rpId` by itself, without a dialog, then forgets the passkey; it also forgets it at `expiresAt`, when another passkey is armed, or when the tab closes. A prompt that was already open before arming is not answered: reload that page (rerun the goal with the same `startUrl`). Then run the sign-in goal on that tab: the agent is told a passkey is ready and picks the site's passkey option. The goal result's `passkey.state` (`used`, `armed`, `expired`) and `bb ai-browser status` show what happened, and `passkey.note` explains it: still `armed` after the site reported a passkey error most likely means the site asked for other credentials, so that vault passkey is probably not registered for the account; use another sign-in option instead of retrying. Pages with passkey autofill (conditional UI) may sign in as soon as they load.
### TOTP

A 2FA sign-in takes one Bitwarden request. With this thread's AI Browser tab open (e.g. after a goal that loaded the sign-in page), request the login:
```bash
bb bitwarden request <https-origin> "<purpose>" --type login [--id <item-id>] [--tab-id <tab>] [--minutes 1-30, default 10]
```
If the item has a TOTP seed, the same approval also puts the seed into the tab's in-memory slot; the output's `totpLive: { tabId, armedUntil, secret: "totp_code" }` confirms it (the seed is never shown to the agent, goal result, status, or logs). Then run the whole sign-in as one goal on that tab:
```json
{"secrets":{"username":"…","password":"…","totp_code":"live TOTP"}}
```
The daemon computes the code at the moment it types `totp_code` (URI algorithm, digits, period; default SHA1/6/30s), waits for the next window when less than five seconds remain and does not reuse a code within one window, and forgets the seed at `armedUntil`, on replacement, or on tab close. `bb ai-browser status` reports only armed state and expiry. Do not type the `totp` value from the request output in the browser: it is computed at hand-out and may be stale by the time the code step appears.

### Cards and other vault secrets

Never put a card's number or security code in a goal spec yourself: the vault hands them to the tab. With this thread's AI Browser tab open (on a box, a `--where=server` tab), request the card:
```bash
bb bitwarden request "<card item>" "<purpose>" --type card [--id <item-id>] [--tab-id <tab>] [--minutes 1-30, default 10]
```
After the owner approves, the number, code, expiry and holder go into the tab's in-memory secret slot; the output shows only `brand`, `last4`, `expMonth`, `expYear`, `cardholderName` and `secretsLive: { tabId, armedUntil, secrets: ["card_number", "card_code", "card_exp_month", "card_exp_year", "card_expiry", "cardholder_name"] }`. Then run the payment goal on that tab and name the fields in `secrets` with the placeholder `"@vault"`; the tab types the vault's value for each:
```json
{"secrets":{"card_number":"@vault","card_code":"@vault","card_exp_month":"@vault","card_exp_year":"@vault","card_expiry":"@vault","cardholder_name":"@vault"}}
```
`card_exp_month` is two digits (`04`), `card_exp_year` four (`2028`), `card_expiry` is `MM/YY` for single expiry fields. A `"@vault"` name the tab doesn't hold (expired, never armed) fails the goal at once instead of being typed. The held names are added even when the spec omits them, and the result's `vaultSecrets` lists what the tab held. A login requested with `--tab-id` works the same way: its password goes to the slot as `password`, hidden custom fields as `field_<name>`, and none is printed. The tab forgets the values at `armedUntil` or when it closes; request again to re-arm.

Card fields: ask for one input action per field with the whole secret (`card_number`, `card_expiry` as it is, `card_code`), not typing in pieces or clearing with Backspace, also when the fields sit in a payment provider's frame (Stripe Elements). Many card forms format the value as keys arrive (groups of four, an `MM/YY` that adds the `/` itself); each input checks the field afterwards and, when the page dropped keys or doubled the `/`, clears it and types it again slowly by itself. The agent is told when that happened and whether the field now holds the value, never the value. A goal that ends, also at `maxSeconds` (`timeout`), keeps its tab and the tab's armed secrets: run the next goal on the same `--tab-id` before the tab's 10 idle minutes or `armedUntil` run out, whichever comes first. A timed-out goal still returns the steps it finished.

To fill an OTP field without a goal (or re-arm after `armedUntil`), `bb bitwarden request-totp <origin> "<purpose>" --tab-id <tab> [--id <item-id>]` types a fresh code (at least 10 s left) into the page's one-time-code field (`autocomplete="one-time-code"`, an OTP-named field, or split digit boxes) and re-arms the tab; it does not navigate or submit, and refuses while a goal runs on that tab. Output: `code`, `expiresAt`, `tabId`, `filled` (`fillError` if no OTP field was found), `armedUntil`.

## Reading pages

`ai_browser_read({tabId?, maxChars?})` or `bb ai-browser read [--tab-id=<id>] [--max-chars=<n>] [--where=server]`: the current page's `url`, `title`, visible `content` text (default cap 20000 characters, with `truncated`/`true_length`), the text of embedded `frames`, and `goalRunning`. Strictly read-only: it never navigates, clicks, types, or opens a tab (no tab → error), runs in an isolated world the page cannot observe, and works while a goal is running. Use it to check a page between goals; to change the page, run a goal. Typed field values (including secrets) are not part of the page text. For structured data, prefer a goal's `extract`.

## Tabs

- List the thread's instances: `ai_browser_tabs()` or `bb ai-browser tabs` (`--where=server` from a box thread lists its bb server tabs; `read`, `events` and `status` take it too, and every option that takes a value accepts `--option value` as well as `--option=value`)
- Close an instance: `ai_browser_close(tabId="...")` or `bb ai-browser close <tab-id>`
- Status: `bb ai-browser status [--tab-id=<id>]`; re-attach tabs to the side panel: `bb ai-browser sync`
- UI toolbar: `+ New Tab` in any browser header, or `Alt+Enter` in the address bar, opens a URL in a new side-panel tab.

## Setup and background service

- Goals run [browser-use](https://github.com/browser-use/browser-use) (`daemon/agent.py`) in a Python venv the daemon builds with `uv` at `~/.patchright-browser/agent-venv` from `daemon/agent-requirements.txt` (pinned version; rebuilt when the file changes). It attaches to the daemon's Chrome over CDP and drives only the goal's tab. Main-world JavaScript actions (`evaluate`, `find_elements`, `search_page`) are disabled so pages cannot observe the agent. The agent, the irreversible-action check, extraction, and captcha solving all use bb's Claude subscription through the Account Pooler (`bb pool status`); no API key is needed.
- The browser is real Google Chrome (installed under `~/.patchright-browser/google-chrome` on Linux when no system Chrome exists, refreshed every 14 days), running under Xvfb with a 1920×1080 screen (2× scale) and a 32 px top-panel work area, in dark mode. WebGL renders through Mesa's OpenGL (llvmpipe on GPU-less hosts, like a Linux desktop without vendor drivers); without Mesa GLX it falls back to SwiftShader. Its timezone follows the public IP's location (`AI_BROWSER_TZ` overrides).
- The plugin auto-starts the daemon on loopback (default port 39482; 39480 while the old service drains). Every request needs the token in `~/.patchright-browser/token`.
- Chrome stops when empty or idle for 15 minutes. A daemon restart reaps its old Chrome processes on Linux, not their saved tabs. Archived and deleted threads lose their tabs.
- Daemon environment defaults: `AI_BROWSER_TAB_IDLE_MS=600000`, `AI_BROWSER_BROWSER_IDLE_MS=900000`, `AI_BROWSER_SWEEP_MS=15000`. Per browser: `AI_BROWSER_MAX_TABS=12`, `AI_BROWSER_MAX_RENDERERS=32`, `AI_BROWSER_MAX_PROCESSES=64`, `AI_BROWSER_MAX_THREADS=800`. Tab pressure evicts the oldest idle tab first. The watchdog stops runaway browsers.
- In remote environments (e.g. mobile/web on getbb.app), servers the browser should reach must be on localhost or exposed via `bb connect expose <port>`.
