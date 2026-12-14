# Paseo Plus

English | [简体中文](README.zh-CN.md)

Paseo Plus is a trusted plugin bundle for [Paseo](https://paseo.sh) (`>=0.19.1`) that adds workspace navigation, prompt workflows, live token-speed telemetry, session model fingerprinting, and a Software Factory multi-role delivery pipeline.

## Features

- **Grouped collapsible sidebar view**: Switch to the grouped projects view under **Settings → Sidebar → Sidebar view** for top **Unread**, **Running**, **Recent**, and **Pinned** sections, quick workspace archiving with undo grace time, recursive `/` name-prefix or `rootPath` multi-level folder trees, a collapsible idle-project drawer (projects with no unpinned workspaces), live search, and per-device persisted collapse state (`scope: "device"`).
- **Child repository picker**: Select a child Git repository directly inside a non-Git directory project (or its `app` / `apps` subdirectory) with local or worktree isolation on the New workspace screen.
- **Worktree root location**: Configure the default Paseo worktree root directory from the Worktree Location settings screen (requires a manual daemon restart after changing).
- **Prompt bookmarks** save reusable templates in `prompt-bookmarks.json`. Insert a template from the composer. Uninstalling the plugin keeps saved templates.
- **Temporary credentials** let you insert a reference from the composer or `/secret`. Review each command, file write, or temporary file request in the same panel before it can use the referenced fields.
- **Next Prompt** suggests follow-up prompts after each turn or when you run `/next`. Choose a supported command-line tool or an OpenAI-compatible HTTP endpoint in settings.
- **Live Token & Speed dashboard** compares output speed over 30 or 60 minutes and shows token usage for today and the past 7, 30, or 90 days. It also shows hourly usage and quota history across providers.
- **Session Fingerprint** compares the declared model with runtime and provider log records. It maintains a 14-day baseline of timing and token statistics.
- **Software Factory** registers a direct **Software Factory** provider in the New workspace **What to launch** picker and adds a workspace pipeline board, team roster, sidebar overview screen, workspace status badges, and `/factory` command. Runs flow through intake, design analysis, implementation, testing with bounded automatic rework loops, internal delivery, a mandatory release confirmation gate, pull request review, and a mandatory merge and worktree cleanup gate using your configured Paseo agent profiles.

## Installation

Install from GitHub on a Paseo daemon with plugins enabled:

```sh
paseo plugin install github:poyokon/paseo-plus
```

Or install from a local clone for development:

```sh
git clone https://github.com/poyokon/paseo-plus.git
cd paseo-plus
npm ci --ignore-scripts
npm run check
paseo plugin install "$PWD"
```

After editing a local checkout, run `npm run check` and reload the plugin:

```sh
paseo plugin reload paseo-plus
```

## Development & Verification

Requires Node.js `>=22` (CI validates on Node 24):

```sh
npm ci --ignore-scripts
npm run check
```

Repository layout:

- `index.client.tsx` and `client/`: Cross-platform React Native UI contributions (desktop, web, iOS, Android). Must not import `server/` or `node:*` modules.
- `index.server.ts` and `server/`: Daemon-side RPC handlers, subscriptions, lifecycle hooks, parsers, and local storage. Must not import `client/`, `react`, or `react-native`.
- `shared/`: Zod contracts, settings schemas, and plain constants shared by both runtimes.

## Local Data & Privacy

- The daemon stores `prompt-bookmarks.json`, `live-speed.json`, `token-stats.json`, `quota-history.json`, `session-fingerprint.json`, and `factory-runs.json` in the `.paseo-plus` folder under the daemon user's home directory. Set `PASEO_PLUS_DATA_DIR` to choose a different location. Host and device preferences use Paseo's plugin settings.
- The daemon encrypts temporary credential values in memory with per-entry keys. Names and field names appear in chat. Keep them non-sensitive. Values expire after 15 minutes by default. Revocation, session close, archive, and plugin unload remove the entries.
- Approve only trusted operations. An approved process receives plaintext via its environment or standard input and can store or transmit it. Output filtering is best effort. Temporary files are cleaned up by the running plugin. Explicitly saved files persist after revocation. Optional one-time reading exposes plaintext to the conversation and its history.
- Session fingerprinting stores numeric timing/token summaries and attribution metadata only; prompt and assistant text are never persisted by the fingerprint engine.
- Next Prompt is enabled by default. It sends recent conversation excerpts to the backend selected in settings (default `antigravity-cli`) after redacting common credential patterns and configured API keys. Provider quota refreshes use Paseo's host provider usage API.
- Note: Plugin settings screen and sidebar labels currently render in Simplified Chinese in the Paseo UI.
- Do not commit credentials, personal paths, or private operational records to this repository.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
