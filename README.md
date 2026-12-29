# AI Browser for bb

A plugin for [bb](https://github.com/get-bb/bb) that gives a thread a real
Chrome, shown live in the side panel. An agent describes the work as a goal
(what to do, when to stop, which values to use) and a
[browser-use](https://github.com/browser-use/browser-use) agent operates the
page. The calling agent never clicks or types, and it reads back a structured
result.

## What you need

- bb 0.41 or later, on Linux or macOS.
- Claude Code installed on the machine that runs bb, and a Claude account in
  bb's Account Pooler (`bb pool status`). Every model call runs the `claude`
  program on that account; the plugin has no API key of its own.
- [`uv`](https://docs.astral.sh/uv/), which builds the runner's Python
  environment on the first goal.

## Install

```sh
bb plugin install git:https://github.com/bottlebrushes/bb-plugin-ai-browser.git@main
```

## Use

```sh
bb ai-browser goal "Report the page title and stop." https://example.com
```

`bb ai-browser --help` lists the commands. The goal spec, results, captchas,
passkeys and one-time codes are documented in
[`skills/ai-browser/SKILL.md`](skills/ai-browser/SKILL.md), which bb gives to
every thread.

## What it does to keep a goal in bounds

- A goal stops before paying, sending, posting or deleting, unless it was
  started with `allowIrreversible`.
- `maxSubmits` (default 1) limits form submissions. Further ones are refused
  and the result says `submitLimitReached`.
- Values in `secrets` are typed into the page and never shown to a model.
- `files` names up to 10 local files (25 MB each) that the goal may upload.
- A model call can't act on your machine: Claude Code runs with no tools, an
  empty home and none of bb's environment. Text on a web page that names a
  local file doesn't make it read one, and each Claude Code version is checked
  for that before it is used.

Use it on sites and accounts you are allowed to automate. You are responsible
for following their terms.

## Browsers on other machines

A thread on a boat sandbox (a "box") can run Chrome on that box. Set
`boxBrowser` to `on`, or to `threads` with thread ids in `boxBrowserThreads`.
Passkeys, live one-time codes and `egress` always use the bb server's browser
(`--where=server`).

## Develop

```sh
npm install && npm install --prefix daemon
node --experimental-strip-types --test test/*.test.ts
npm test --prefix daemon
```

Tests that need Chrome, `claude` or the Python environment are skipped where
those are missing. The requirements are in
[`features/bb/ai-browser.feature.yaml`](features/bb/ai-browser.feature.yaml),
and [`docs/internals.md`](docs/internals.md) explains how it works inside.

`main` changes only through pull requests. `scripts/check-public.sh` refuses
secrets, personal data and private addresses. Commit with your GitHub no-reply
address, and turn on "Keep my email addresses private" in your GitHub settings,
which merge commits follow. `.github/workflows/sync-fork.yml`
keeps the traxy-ai fork at this repository's `main`.

## Licence

[MIT](LICENSE)
