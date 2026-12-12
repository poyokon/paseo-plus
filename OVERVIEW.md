Paseo Plus adds sidebar project organization, workspace creation helpers, prompt tools, live token and speed telemetry, and session model fingerprinting to Paseo.

## How it works

The server runtime subscribes to Paseo agent and workspace hooks, reads local provider transcripts and usage data on the daemon host, and exposes typed RPCs and event streams to the client UI. The client runtime registers a custom sidebar view, a full-screen telemetry dashboard, an agent panel, composer pills, New workspace fields, settings screens, Command Center items, and the `/next` slash command using cross-platform React Native components.

## Setup

Paseo Plus requires Paseo `>=0.19.1` on both the daemon and the app.

- **Sidebar view**: Open **Settings → Sidebar → Sidebar view** and choose the grouped projects view.
- **Worktree location**: Open **Settings → Plugins → Worktree Location** to change the default worktree root directory. Restart the Paseo daemon manually after changing this path.
- **Prompt bookmarks**: Manage reusable templates under **Settings → Plugins → Prompt Bookmarks** or from the composer pill.
- **Next Prompt**: Configure a prediction backend, model, optional API key, and trigger behavior under **Settings → Plugins → Next Prompt**.
- **Session Fingerprint**: Adjust verification and baseline options under **Settings → Plugins → Session Fingerprint**, or open the panel from the agent Command Center.

## Capabilities, data, and limits

- **Data storage** uses the `.paseo-plus` folder in the daemon user's home directory unless you specify `PASEO_PLUS_DATA_DIR`. It stores `prompt-bookmarks.json`, `live-speed.json`, `token-stats.json`, `quota-history.json`, and `session-fingerprint.json`. The plugin reads provider session logs and daemon settings to calculate token statistics and manage the worktree root.
- **External network calls** occur when Next Prompt sends redacted conversation excerpts to your selected backend. This feature is on by default and uses `antigravity-cli` unless you select another supported command-line tool or an OpenAI-compatible HTTP endpoint. Provider quota refreshes use Paseo's host provider usage API.
- **Privacy**: The session fingerprint engine persists numeric timing/token summaries and attribution metadata only and never writes prompt or response text to disk.
- **Limits**: Changing the default worktree location edits daemon configuration and requires a manual daemon restart to take effect. Device-scoped sidebar collapse preferences are stored per client device and do not sync across devices. Plugin UI labels currently render in Simplified Chinese.
