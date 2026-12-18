Paseo Plus adds sidebar project organization, workspace creation helpers, prompt tools, live token and speed telemetry, session model fingerprinting, and a Software Factory pipeline orchestrator to Paseo.

## How it works

The server runtime subscribes to Paseo agent and workspace hooks, registers a direct Software Factory provider, reads local provider transcripts and usage data on the daemon host, and exposes typed RPCs and event streams to the client UI. The client runtime registers a custom sidebar view, a full-screen telemetry dashboard, a Software Factory workspace panel, hub screen, timeline card, and sidebar row badges, agent panels, composer pills, New workspace fields, settings screens, Command Center items, and the `/next`, `/secret`, and `/factory` slash commands using cross-platform React Native components.

## Setup

Paseo Plus requires Paseo `>=0.19.1` on both the daemon and the app.

- **Sidebar view**: Open **Settings → Sidebar → Sidebar view** and choose the grouped projects view.
- **Worktree location**: Open **Settings → Plugins → Worktree Location** to change the default worktree root directory. Restart the Paseo daemon manually after changing this path.
- **Prompt bookmarks**: Manage reusable templates under **Settings → Plugins → Prompt Bookmarks** or from the composer pill.
- **Temporary credentials** are available from the composer or `/secret` in interactive sessions. Name the entry without sensitive information. Only its label, field names, and references belong in the prompt. Review each requested command and file operation in the panel.
- **Next Prompt**: Configure a prediction backend, model, optional API key, and trigger behavior under **Settings → Plugins → Next Prompt**.
- **Auto Review** defaults to native Codex Guardian for interactive Gemini Auto sessions. A signed-in Codex CLI is required. Use **Settings → Plugins** to disable review, select a model directly or configure fallback. Missing methods and supported list tools without a native mapping use the fallback by default (`gpt-6.3-astra`, medium). Denials and runtime failures never trigger fallback.
- **Session Fingerprint**: Configure monitored targets under **Settings → Plugins → Session Fingerprint** and record their behavior baselines from the dashboard. Open the session detail panel from the agent Command Center.
- **Software Factory**: Choose **Software Factory** under **What to launch** on the New workspace screen (or open the workspace panel via the header button, Command Center, or `/factory`). Configure default templates, gate policy, rework caps, and role-to-profile mappings under **Settings → Plugins → Software Factory**.

Name the factory separately on the board, or use `Factory name: Search` on the first line of a provider prompt and put the task on the next line. Workers run in the background. The board preselects local check authorization. For direct launches, select the mode that authorizes local Git checks and tests. This allows Gemini Auto workers to request review of individual supported checks during implementation, testing and rework. Tests execute project code, so use this only in trusted workspaces. Release and merge still require confirmation.

## Capabilities, data, and limits

- **Data storage** uses the `.paseo-plus` folder in the daemon user's home directory unless you specify `PASEO_PLUS_DATA_DIR`. It stores `prompt-bookmarks.json`, `live-speed.json`, `token-stats.json`, `quota-history.json`, `fingerprint-probes.json`, and `factory-runs.json`. The plugin reads provider session logs and daemon settings to calculate token statistics, map agent profiles, and manage the worktree root.
- **External network calls** occur when Next Prompt sends redacted conversation excerpts to your selected backend. This feature is on by default and uses `antigravity-cli` unless you select another supported command-line tool or an OpenAI-compatible HTTP endpoint. Provider quota refreshes use Paseo's host provider usage API.
- **Permission review** sends up to four adjacent user instructions for continued checks, selected tool facts, operation arguments, working directory and relevant file or Git metadata to the active reviewer and uses Codex quota. Sensitive-pattern detection is limited. Eligible requests include local checks, tests, Paseo tab, provider and model lists and explicitly authorized GitHub feature branch pushes or PR creation. The latter two can run outside the sandbox. The plugin can approve or deny a single request. Ambiguity, errors and timeouts leave the prompt open. Existing grants remain in effect. Refresh the review settings to inspect the last 50 redacted outcomes held in memory. Repeated denials switch that turn to manual approval.
- **Privacy**: The fingerprint probe file contains numeric feature vectors and probe summaries. It excludes response text and credentials.
- **Credential handling** uses per-entry AES-256-GCM keys in the daemon process. The vault and its keys share a process. Entries expire after 15 minutes by default and are removed on revocation, session close, archive, or plugin unload. Direct plaintext reading requires explicit opt-in and consumes the entry.
- **Approved operations** can send plaintext to a process, which may transmit or retain it. Output redaction is best effort. File operations write plaintext. The running plugin removes expired temporary files, but a crash can leave files behind. User-selected persistent files survive revocation. Review the destination and template before confirming.
- **Limits**: Changing the default worktree location edits daemon configuration and requires a manual daemon restart to take effect. Device-scoped sidebar collapse preferences are stored per client device and do not sync across devices. Plugin UI labels currently render in Simplified Chinese.
