# How the AI Browser works

## Goal runner, captchas and passkeys

Goals run [browser-use](https://github.com/browser-use/browser-use)
(`daemon/agent.py`) as a child process of the daemon, attached to the daemon's
Chrome over CDP and driving only the goal's tab. The daemon builds its venv at
`~/.patchright-browser/agent-venv` with `uv` from `daemon/agent-requirements.txt`
(an exact pin) and rebuilds it whenever that file changes; the stderr of the
last run is in `~/.patchright-browser/agent-last.log`. `agent.py` adds the spec
contract on top of browser-use: the submit limit and irreversible-action gate
in front of every action, secrets as browser-use `sensitive_data`, the
`maxSeconds` budget (captcha time excluded), and status mapping. The runner
allows up to 300,000 characters of interactive DOM state so controls in a
portal-rendered menu are not truncated behind a large virtualized table. It
disables browser-use's main-world JavaScript actions and its dialog and
about:blank watchdogs, which would paint into other threads' tabs. The daemon
accepts alert/beforeunload dialogs, and accepts `confirm()` only for a goal
started with `allowIrreversible=true`. It answers a `prompt()` only for such a
goal and only when the spec's `promptAnswers` holds a matching entry
(`[{"match": "New Account Default", "value": "New Account Default"}]`; `match`
is a case-insensitive substring of the prompt message or a `"/regex/flags"`,
and `{"match", "secret": "<name>"}` answers with a `secrets` value); the first
match answers, and the result's `dialogs` lists it with `accepted: true` but
never the answer. Otherwise it dismisses confirm/prompt so
the goal stops with `needs_confirmation`. The browser-use version changes only
with the pin in that file.

Links to external apps (`slack://`, `zoommtg://`, `mailto:` and any other
non-web scheme) are cancelled in every tab by a `navigate` listener in the
daemon's isolated world, and recorded as a `blocked` DOM event. Left alone,
Chrome answers them with its "Open xdg-open?" dialog: browser UI that no
screenshot or DOM snapshot shows, which swallows every mouse and key event
sent to the tab until answered, so the agent's clicks silently do nothing.

A live TOTP (`bb bitwarden request-totp`) is fetched only for the action that
types the `totp_code` secret. Each fetch consumes the code (a second one waits
for the next 30 s window) and fails once the TOTP expires, so fetching it on
every action slowed each step by up to 30 s and then failed every action.

An `input` action on any element inside a code editor (CodeMirror 5 or 6,
Monaco, Ace: the hidden textarea, a line, or a line number) replaces the
editor's text instead of typing into its hidden input. `agent.py` focuses the
editor's input surface, sends select-all (Ctrl+A, or Cmd+A on a Mac platform)
and Backspace through the editor's own key bindings, inserts the text with one
`Input.insertText` (no keypress, so the editor auto-closes no bracket or
quote), and reports the editor's own value back. browser-use's default path
cleared only the hidden textarea's value, so new text was appended to the old
manifest, and clicks on line numbers or the hidden textarea never gave the
editor focus, so Ctrl+A selected the whole page. Goals should ask for "one
input action into the editor with the full text", not click + Ctrl+A + Delete.

Formatted single-line fields (a card number in groups of four, an `MM/YY`
expiry, a phone number) rewrite their value from the site's script as keys
arrive. A controlled field whose formatted value lands a render after the
keystroke drops keys typed in between, and browser-use types a key every few
milliseconds: Bright Data's card number kept 15 of 16 digits once retyped, and
its expiry, which adds the `/` itself, turned `12/34` into `12//34`. After each
`input` into an `<input>` (clear=true, at most 64 characters), `agent.py` reads
the field back once it stops changing. When it doesn't hold the text (only
separators the formatter adds may differ), it clears the field with real
select-all and Backspace keys, waits for it to settle and types again one key
every 60 ms (the text's separators left out first when the field doubled them),
then once more at 200 ms. This works the same inside a cross-origin frame
(Stripe Elements). For a secret the model gets only a note that the field was
retyped and whether it now holds the value (or how many letters and digits it
shows); the runner's log holds lengths and outcomes only.

The runner prints each finished step as a `{"progress": step}` line before
its result line. The daemon kills the runner at `maxSeconds` plus captcha time
with no grace period (a model call can be mid-flight), and then builds the
result's `steps` from those lines, so a timed-out goal reports what it did.
A goal's end never closes its tab; `daemon.log` has a `tab.close` entry with
the cause of every close (idle timeout, eviction, a caller's close, thread
cleanup, a page target that was gone).

The browser daemon (`daemon/`, copied to `~/.patchright-browser` and restarted
by `server.ts` whenever a bundled daemon file is newer) handles captchas
before each agent step (`POST /goalStep` → `daemon/captcha.js`). A Cloudflare Turnstile widget
counts as passed once the page holds a `cf-turnstile-response` token or the
widget's frame shows its success banner (read from the closed shadow root on
the frame's `<body>`). Sites that render Turnstile with `response-field: false`
keep the token in script only and leave the solved widget on screen; before
this check, such a page blocked every goal.

Captchas drawn in the page itself carry no widget iframe: Binance's "BCaptcha"
renders a `.bcap-modal` with a prompt line, a 3×3 tile grid and a Verify
button directly in the top document. `detect` probes the page DOM for that
widget (and for other vendors' `.bs-*` modal / captcha-named containers with a
Verify button and a tile grid), reports `kind: "image_grid"`, and the Opus
solver works on a screenshot of the modal's own box. The widget's controls are
filtered out of the driver's snapshot, so the agent can never press Verify
itself. It counts as passed when the modal is gone or its success strip is
shown (`bottom` back inside the modal), while its error strip ("Please try
again!") keeps the challenge open for the next round.

Binance slides that modal in and swaps the grid between rounds, so detection
and the solver wait for a settled, full-size box instead of measuring the
widget mid-animation, and an unmeasured or mostly-off-screen box is captured as
the whole viewport (coordinates still map through the clip) rather than aborting
with "widget is off screen".

If a page renderer disappears while Chrome remains reachable, a CDP timeout
causes the daemon to perform one single-flight recovery per tab: it closes the
old websocket and target, recreates that target, reattaches the session, restores
the previous URL, and waits for the document to load before retrying the
operation. Concurrent timeout reports share that recovery instead of creating
competing targets and leaking CDP clients. This keeps a renderer-less tab from
becoming a permanent timeout.

The stdio MCP bridge has a 30-second request deadline, while a goal may run
for longer (`maxSeconds` can be up to 270). For long goals, use the CLI with
a spec file so the command can remain open for the complete run:
`bb ai-browser goal --spec-file=<path>`.

Vault secrets (`daemon/secrets.js`): the Bitwarden broker's `request`
for a card (or a login with `--tab-id`) sends the item's hidden values to the
`armSecrets` RPC, which puts them in the tab's in-memory `SecretSlot` under
names such as `card_number`. `runGoal` merges the slot into the spec's
`secrets` before it builds the redactor, so the agent types them by name
(`<secret>card_number</secret>`) and every returned text redacts them. The
slot never returns a value: `status()` lists names and expiry. Before it, the
broker printed a card's number and code to the agent that asked for it.

Passkeys (`daemon/passkey.js`): the Bitwarden broker's
`bb bitwarden request-passkey` sends an approved item's passkey to the
`armPasskey` RPC, which arms the thread's tab with WebAuthn virtual
authenticators holding that one credential, one per transport, so a prompt that
lists the passkey as `hybrid` or `usb` only is answered too. The tab answers the
next passkey prompt for the credential's `rpId`, then the credential is removed
(also on timeout, replacement, or tab close). The private key is never logged,
stored, or returned. `bb ai-browser status` and goal results report
`passkey.state`; a goal's `passkey.note` says whether a prompt used the passkey.
Still `armed` after a site's passkey error most likely means the site asked only
for other credentials: the vault's passkey is probably not registered for that
account.

While no passkey is armed, every tab holds empty virtual authenticators, one
per transport (Chrome asks only those a prompt's transports allow). They hold no
credential and fail user verification, so a site's passkey prompt
(`navigator.credentials.get()` or `create()`) is refused at once with
`NotAllowedError`, as when a person cancels it, and the site's password or
other fallback works. Without them Chrome shows its own passkey dialog, which no
screenshot shows and nothing can dismiss: GitHub's "Confirm access" then sat
on "Waiting for input from browser interaction..." and ignored every click.
An armed passkey signs a clock-based counter (seconds since 2020, never below
the vault's counter or the previous arm's). Bitwarden keeps its passkeys' counter at 0, so arming
that value signed 1 on every use; after the first use a relying party holds 1
and refuses any later assertion that does not exceed it (GitHub's sudo did).
Chrome drops a tab's virtual authenticators, an armed passkey included, whenever
any DevTools client detaches from the tab. browser-use does that to every tab
of the browser when a goal starts (auto-attach, then detach from tabs it does
not own) and to its own tab when the goal ends; GitHub's "Use passkey" then
opened Chrome's own dialog and hung. The daemon keeps an armed passkey in
memory until it is used or expires, and puts the authenticators back before
every goal action (`POST /authenticators` from `agent.py`) and at goal start and
end.

Tests (headless Chrome from `~/.patchright-browser/google-chrome`, or
`CHROME_PATH`): `cd daemon && npm test`. The Turnstile tests use an offline
fixture widget; `AI_BROWSER_LIVE_TESTS=1` adds the real widget with
Cloudflare's test site keys.

## Model calls of a box's goal

A box holds no Claude credential, so the bb server runs its goals' model calls.
The browser process on the box is the only part that keeps running while bb
restarts or the plugin updates, so everything a goal waits for is held there:

- `daemon/held-calls.js` keeps each model call until it is answered, its caller
  gives up (at the goal's budget), or the goal ends.
- The bb server (`box-goals.ts`) collects a call with `POST /modelCalls`, naming
  the calls it is already running, and answers it with `POST /modelAnswer`. The
  request waits up to 20 seconds in the browser process for a call to come. A
  server that restarted is running none, so it gets every open call again. A
  second answer to a call is ignored.
- The server names a goal and records it in the plugin's storage before it
  starts it, goes on with every recorded goal when the plugin loads, and
  forgets a goal once the box says it has ended or doesn't know it. A box it
  can't reach is tried again when its machine reconnects, and otherwise after 1
  to 30 seconds, until 15 minutes after the goal's budget.

The time one answer may take (90 seconds for a step) counts from the moment
Claude Code starts on the bb server, not while the call waits.

A browser process from before this stays on a box while a tab is open there.
`/createTab` tells the server which kind it is. The older one asks for its
model calls through `hostproxy.ts` in the plugin's host worker, with a token
per goal, and its goals end when bb restarts.

## Proxies and egress

- The `ai_browser_goal` spec also accepts an optional `proxy` server URL. When supplied for a new tab, the daemon starts or reuses one isolated Chrome process for that proxy, with a persistent profile under `~/.patchright-browser/proxy-*`, a process-level proxy, WebRTC egress isolation, and a timezone aligned with the proxy's public IP. Tabs without `proxy` retain the default Chrome process. For example, use `{ "newTab": true, "proxy": "socks5://127.0.0.1:1110" }` to open a fresh tab through a local SOCKS5 proxy.
- Optional egress: `bb ai-browser egress enable <exit-node>` makes the daemon run its own userspace `tailscaled` (state under `~/.patchright-browser/egress/`, config in `~/.patchright-browser/egress.json`) that sends traffic out through that Tailscale exit node and exposes it only as SOCKS5 on `127.0.0.1:1055`. Userspace networking adds no interface, routes or DNS changes, so nothing else on the host uses the exit node. Tabs opt in with `"proxy": "egress"`; `--default` routes every new tab through it (`"proxy": "direct"` opts out). Before a tab uses it, the daemon checks the exit node is online and that the proxy's public IP differs from the host's, and refuses otherwise. A first-time node prints a Tailscale approval URL. `egress disable` stops the tunnel, so egress tabs fail instead of falling back to the host network.

## Browser events

Each tab keeps a redacted ring buffer of the latest 200 warning/error entries
the CDP Log domain reports, XHR/fetch responses, and short-lived alert,
status, Snackbar, and toast DOM messages. The daemon never sends
`Runtime.enable` (pages detect it as an attached debugger), so console API
calls and uncaught exceptions appear only when the Log domain reports them.
Goal results include events observed during that goal. Inspect the current tab
from the CLI with:

```sh
bb ai-browser events [--tab-id=<id>] [--since=<milliseconds-ago>]
```

Network event URLs redact query values and error response bodies are capped at
500 bytes. Values supplied through `secrets` are redacted from all event text,
URLs, and bodies.
