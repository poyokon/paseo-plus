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
- **Auto Review** lets you toggle permission review for Gemini Auto, select a backend and configure fallback under **Settings → Plugins**.
- **Live Token & Speed dashboard** compares output speed over 30 or 60 minutes and shows token usage for today and the past 7, 30, or 90 days. It also shows hourly usage and quota history across providers.
- **Session Fingerprint** compares the declared model with runtime and provider log records. It maintains a 14-day baseline of timing and token statistics.
- **Software Factory** registers a direct **Software Factory** provider in the New workspace **What to launch** picker and adds a workspace pipeline board, team roster, sidebar overview screen, workspace status badges, and `/factory` command. Runs flow through intake, design analysis, implementation, testing with bounded automatic rework loops, internal delivery, a mandatory release confirmation gate, pull request review, and a mandatory merge and worktree cleanup gate using your configured Paseo agent profiles.

Name the factory separately on the board, or use `Factory name: Search` on the first line of a provider prompt and put the task on the next line. Workers run in the background. The board preselects local check authorization. For direct launches, select the mode that authorizes local Git checks and tests. This allows Gemini Auto workers to request review of individual supported checks during implementation, testing and rework. Tests execute project code, so use this only in trusted workspaces. Release and merge still require confirmation.

## Auto Review for Gemini Auto

Review is enabled by default for interactive top-level Antigravity sessions running Gemini in Auto mode. Each host saves its own settings. The reviewer uses a signed-in Codex CLI and consumes its quota. Native Guardian is the default. You can select a separate model directly or use it as a fallback (initially `gpt-6.3-astra` with medium reasoning). Turning review off cancels outstanding reviews.

Only new pending permissions reach the hook. Native grants stay in effect. You can still answer a prompt while review is running. The plugin can allow a single request or deny it on a Guardian rejection or an explicit violation of your instructions. It never adds a standing grant. Ambiguous authorization, missing evidence, unrecognized actions, failures and the 18-second timeout leave the request for you.

- Sandboxed checks include selected Git queries, version checks and simple single-path commands such as `head -n 20 src/main.ts`. For pathless checks, give the exact command or a direct request for repository status, local changes or the current working directory. A named target cannot authorize a workspace-wide listing or diff. Specify the exact command or name the path in a direct request such as `read src/main.ts`. Low or unknown Guardian authorization leaves the request pending. Paths must stay under the workspace root. Git checks require the repository root to match the workspace. The plugin checks file metadata and rejects symlinks. Tests execute project code and need a direct request. Package scripts are checked against a small set of known forms. Use only in trusted workspaces.
- The only MCP operations eligible are Paseo's `browser_list_tabs`, `list_providers` and `list_models` for a named provider. The server, tool and arguments must agree with the request and user intent. Other browser actions, grants, self-approval, credential tools, compound commands, destructive operations and unknown actions stay manual.
- Request publication directly in this turn, for example `push the current branch` or `create a PR into main`. A normal feature push to a single GitHub `origin` or `gh pr create` with explicit `--base`, `--head`, `--title` and `--body` can run outside the sandbox. Review checks the checked-out branch, commit, cached default branch, changed paths and destination before and after review. A combined push and PR request binds both actions to the same named branch. An existing upstream must track that branch on origin. PRs must target that default branch and have a matching remote-tracking head. No fetch runs. Local refs may be stale, path checks cannot detect every secret, and changes after the last check are possible.
- A bare `continue` can carry a read-only check across at most four adjacent turns. A new task gets no inherited authority. Revocation, conflicting instructions, missing client evidence and suspected injection leave the prompt open. Assistant suggestions, other agents and tool output cannot grant permission. At most six structured tool results supply supporting facts. Checks without a working directory are marked unverified and cannot establish a Git target. Checks from a different directory, raw output and hidden reasoning are excluded.
- Open **Settings → Plugins → Auto Review** and refresh the history for the last 50 in-memory outcomes on this host. Entries show local session and turn numbers, review backend, operation class, checks, risk and a fixed reason. Unloading clears history. An explicit command prohibition can trigger a one-time denial with instructions to find a safer alternative or stop and ask. After three consecutive denials or ten in the last 50 reviews in one turn, remaining requests in that turn stay manual. The plugin waits for a matching host resolution. A missing receipt leaves the outcome unconfirmed and pauses review for that turn. The plugin does not interrupt the session or retry uncertain replies.

The plugin calls the experimental `thread/guardianReview` method on Codex App Server for eligible commands. Codex manages the native reviewer. The model and reasoning controls apply only to separate model reviews. The plugin reuses an ephemeral read-only thread within one session and turn while instructions and working directory match. It closes idle threads after 60 seconds. Review does not run the proposed command.

Fallback is on by default. The plugin checks support during the request. An explicit missing method or a supported Paseo list operation without a native mapping can trigger one separate model review within the same 18-second deadline. With fallback disabled these requests stay manual. A Guardian denial is final for that request. Timeouts, invalid replies and connection errors never trigger a second review. Disabling review restores normal handling for new requests. Sent replies cannot be recalled.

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
- Auto Review sends the selected user instructions, structured check results, operation arguments (including the full PR body when applicable), working directory and relevant file or Git metadata to the active Codex reviewer in an ephemeral read-only session. The plugin skips common credential patterns and keeps this content and model responses out of its logs. Detection is limited. Disable review before handling sensitive information.
- Note: Plugin settings screen and sidebar labels currently render in Simplified Chinese in the Paseo UI.
- Do not commit credentials, personal paths, or private operational records to this repository.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
