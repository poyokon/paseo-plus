# Paseo Plus

English | [简体中文](README.zh-CN.md)

Paseo Plus is a trusted plugin bundle for [Paseo](https://paseo.sh) (`>=0.19.1`) that adds workspace navigation, prompt workflows, live token-speed telemetry, session model fingerprinting, and a Software Factory multi-role delivery pipeline.

## Features

- **Shared todos** Bot and regular interactive sessions share the host’s Todos page. Click a field to edit it or the title to open details and resume from the original source. The device remembers filters, grouping and sort order until reset. Pins take precedence within groups.
  - `todo_create`, `todo_capture` and `todo_update` accept `priority` (P0 urgent through P3 low), `status` (open, in_progress, blocked, done, canceled), `projectId`, `assigneeBotId`, `labels`, `dueDate` (YYYY-MM-DD) and `pinned`. Send null to clear priority, project, assignee or date, and [] for labels. Assignment never launches a Bot. Creation defaults to the current project. Capture saves the current conversation’s redacted checkpoint without archiving. Update by id also supports title, note and summary.
  - `todo_list` combines query, source, status, pinned, priority, projectId, assigneeBotId, label and dueDate. Use sort (updatedAt, createdAt, priority, dueDate or title), offset and limit. `todo_get` returns details by id. Treat stored text as reference only. `todo_complete` reopens with `done: false`. `todo_delete` requires user confirmation on the page within five minutes. Cancellation, expiry or changes prevent deletion.
- **Grouped collapsible sidebar view**: Switch to the grouped projects view under **Settings → Sidebar → Sidebar view** for top **Unread**, **Running**, **Recent**, and **Pinned** sections, quick workspace archiving with undo grace time, recursive `/` name-prefix or `rootPath` multi-level folder trees, a collapsible idle-project drawer (projects with no unpinned workspaces), live search, and per-device persisted collapse state (`scope: "device"`).
- **Child repository picker**: Select a child Git repository directly inside a non-Git directory project (or its `app` / `apps` subdirectory) with local or worktree isolation on the New workspace screen.
- **Worktree root location**: Configure the default Paseo worktree root directory from the Worktree Location settings screen (requires a manual daemon restart after changing).
- **Worktree management** lists registered projects’ Git worktrees in a dedicated sidebar page. Expand a row for ownership, sessions, Factory tasks, PR evidence and disk usage on demand. Manual cleanup archives the linked workspace and preserves session history. Batch cleanup requires verified merges. Unmerged or unverifiable merge status requires individual confirmation and keeps the branch.
- **Workspace management** under **Settings → Plugins → Workspace Management** controls supervisor-created worktrees. Have the supervisor pass `metadata={"paseo-plus.workspaceSource":"supervisor"}` to `create_workspace`. By default, new worktrees receive a title prefix and a native label. Clear the label to omit it. Hiding these rows from Recent preserves project and search access. Manual, Factory and Bot topic workspaces keep their existing behavior.
- **Bot task workspaces** appear under the Bot’s Projects and Workspaces panel and in Workspace Management. The Plus sidebar hides verified tasks, including historical tasks with an unambiguous topic. Pin to take over and suspend cleanup, then unpin to return the task. Pinning leaves running sessions intact. Failure and input notifications for new tasks link to the originating topic.
- **Completed Bot tasks** can be reviewed under Projects and Workspaces or Workspace Management. Exclude any tasks to keep before confirming. Historical tasks require manual confirmation. Worktree removal requires verified merge evidence and keeps branches. Cleanup history shows the latest 30 results from up to 200 entries on the host.
- **Local directory auto-archive** has a separate switch, off by default. New tasks need an active origin topic and at least one execution session, with all sessions closed or archived. Pinned tasks, user activity, terminals and Factory ownership prevent cleanup. Git checkouts must be clean and match the remote default branch. Local directories stay on disk.
- **Bot auto-archive** is independently opt-in. Only new branch worktrees created after opt-in can qualify. The original topic must remain active and the merged PR and worktree must pass cleanup checks. Branches are retained. Historical workspaces receive no retroactive cleanup permission.
- **Merge reminders** are sent once when a workspace is done and its current PR has merged. Automatic archival is off by default. Enabling it records ownership for new supervisor-created branches. After a plugin reload, the first workspace subscription or session event rechecks the saved creation record, parent, path, branch and settings. Turning off automatic archival revokes existing grants. Workspaces with no verified grant require manual cleanup.
- **Completed development and review tasks** have an additional opt-in. Once sessions are closed, it includes worktrees created by checking out an existing branch or PR, and tasks without a host PR. The current commit must match a merged PR head in the same repository or be reachable from the remote default branch. For a linked PR the exact merged head is required. Pinned workspaces, user conversations, local changes (including ignored files), active services, terminals and uncertain states prevent automatic cleanup.
- **Local branch cleanup** is a separate opt-in for new branches. It retains existing branches checked out for review. To review older branches, open **Worktree management** and preview unused branches on the main checkout. Select verified items and confirm within five minutes. The plugin rechecks the branch, task ownership and merge evidence, including squash merges. Only local refs change. To recover a branch, run `git branch <name> <recovery-ref>` using the ref shown in the result or listed by `git for-each-ref refs/archive/paseo-plus/`.
- **Bot topics** start with a blank draft. On the New workspace screen (⌘N on macOS), open the topic picker next to **Import session**. Search by name or role, use the arrow keys to highlight a Bot, and press Enter to select it or Escape to close. If the import button is unavailable or space is limited, use the **Bot** menu in the setup row. On compact screens, use the new topic button. The workspace composer keeps its text. Recover earlier drafts from the Bot dashboard or continue existing conversations from the sidebar.
- **Prompt bookmarks** save reusable templates in `prompt-bookmarks.json`. Insert a template from the composer. Uninstalling the plugin keeps saved templates.
- **Vaultwarden** opens under `/secret` → **Vault**. Use a trusted encrypted connection. Enter an HTTPS server, email, master password and PIN twice in the panel. Complete authenticator, email or new-device verification when prompted within two minutes. Unlock with the PIN. The Paseo host processes the master password and stores it in the Mac login Keychain. macOS may require local approval.
  - Install the Homebrew Bitwarden CLI on the host. From the repository root install the helper once with `mkdir -p ~/.local/bin && clang -fobjc-arc -framework Foundation -framework Security tools/paseo-vault.m -o ~/.local/bin/paseo-vault`. Panel enrollment uses a dedicated CLI profile. Existing terminal bindings still work. Keep the Mac signed in and Keychain accessible.
  - Five idle minutes or closing the panel locks access. Incorrect PIN attempts are spaced two seconds apart. Five failures block access for 15 minutes. Changing the PIN and signing out require the current PIN. Sign-out removes the plugin Keychain entry and dedicated login cache, preserving remote items and independent CLI accounts. Clear the clipboard after copying.
  - Search, reveal for 15 seconds, copy or add logins. The CLI decrypts items on the Mac. The panel receives summaries and individual passwords on request. Use the original vault for items requiring reauthentication. New logins default to personal storage. Verify the audience before sharing with a collection. Check uncertain results before retrying.
- **Credential requests** are available when session tools are enabled in the temporary credentials tab of `/secret`. On explicit request, the agent can call `paseo_credential_request` with public metadata. Use the chat footer card or the pending credentials button. Confirm the destination before saving. Only the result and item ID return to the agent. To grant access, select a login and confirm. The agent receives a single-use reference valid for five minutes in that session. Each command, file write or temporary file still requires separate approval. Requests expire after two minutes. Check uncertain writes before retrying.
- **Temporary credentials** let you insert a reference from the composer or `/secret`. Review each command, file write, or temporary file request in the same panel before it can use the referenced fields.
- **Session outline** shows the latest chapter below the last reply in native workspaces that support chat footers. Expand the directory for one-line summaries and choose a chapter to read its questions and answers. The footer scrolls with the chat. The collapsed view stays local. Opening the directory or outline panel can use the enabled Next Prompt backend once enough new turns have completed. Local excerpts remain available without a model. Turn the feature off in the plugin’s session outline settings. On older versions of Paseo, use `/outline` to open the panel.
- **Next Prompt** supports manual suggestions through `/next`. Automatic suggestions are opt-in. In focused mode, the client requests a prediction in the background once the conversation is focused. Scheduled Bot messages, factory notifications and replies with choices skip automatic predictions. The plugin logs aggregate exact matches among suggested prompts and subsequent user messages observed during prediction reads. Counts reset on reload. Focused predictions wait another 1.5 seconds and skip nonempty drafts. Three consecutive observed nonmatches pause automatic suggestions for that conversation for 10 minutes. Run `/next` to resume immediately.
- **Quick Choices** renders fenced `choices` JSON. A completed Chinese decision table with sequential A/B options and an explicit selection cue also renders as buttons.
- **Auto Review** lets you toggle permission review for Gemini Auto, select a backend and configure fallback under **Settings → Plugins**.
- **Live Token & Speed dashboard** compares output speed over 30 or 60 minutes and shows token usage for today and the past 7, 30, or 90 days. It also shows hourly usage and quota history across providers.
- **Session Fingerprint** runs scheduled random-number probes against local behavior baselines. Configure a target in plugin settings, then record its baseline from the dashboard.
- **Software Factory** adds a workspace pipeline board, sidebar overview screen, workspace status badges, settings screen, and `/factory` command, and lets an interactive supervisor conversation delegate background delivery runs. Using your configured Paseo agent profiles for the `planner`, `builder`, and `reviewer` slots, runs cover planning, isolated Git worktree implementation (or non-Git `ops-local` tasks), allowlisted host-executed checks, optional Preview environments, independent review with bounded automatic rework, and human acceptance, including multi-repository runs and project group presets.

### Supervisor conversation workflow

To follow a task in the same chat, confirm your plan and tell the supervisor, “Send this to the factory and stop for my acceptance.” You can then ask for progress or pause the task to change the requirements.

`/factory` remains a workspace shortcut. If the host does not identify the originating chat in that workspace, follow the task in the factory panel. The task will not send notifications to the current chat.

- **On-demand engineering skills** Plus Bots and enabled upstream Bots can call `bot_read_engineering_skill` for goal or scope decisions (`project-goals`) and disputed assumptions, recurrent defects or performance evidence (`empirical-research`). Scheduled checks skip this tool. After routing, the factory uses task keywords and the assigned role to select planning guidance, `design-principles` for architecture, implementation and review decisions, and research guidance for verification. It reevaluates each new dispatch, including rework and review shards. Receipt reminders add nothing.
- **Skill source and visibility** Only local user entries at `~/.agents/skills/<name>/SKILL.md` qualify. Selected bodies go to the assigned provider in the tool response or task message. Keep private data out of these files. A `loaded` or `unavailable` marker reports whether the host could read the entry. It cannot verify model use. Skills grant no permissions and leave the plan, routing and delivery limits unchanged.
- **Adaptive routing** is enabled by default for new runs in Software Factory settings. Manual slot bindings pin the profile and effort. High-risk or complex tasks require a lead profile under automatic routing. Operations tasks can also use an operations profile. Automatic review requires a separate QA or review profile. Even with a manual binding, the builder profile, supervisor and advisor cannot serve as reviewer. A review identifying a reasoning defect can raise effort by one supported level per rework round, up to XHigh. Switching effort starts a verified session with the same model in the existing workspace. Below 10% remaining quota, the factory keeps the current effort. Automatic slots with no configured effort start at Medium or lower. Dispatch stops if a suitable level cannot be verified at low quota or if quota runs out. Missing, stale or ambiguous quota appears as unknown. Optional critical-task advice requires a separate Plan-mode advisor profile and is off by default. Advisor findings still require independent review, and unresolved blockers carry forward. For recovered sessions, elapsed time includes the interruption up to host confirmation. The last 60 dispatches include the latest usage snapshot reported by the host. These snapshots are unsuitable for cumulative billing.
- **Supervisor delegation**: Discuss requirements and design options in a normal interactive Paseo conversation, then delegate execution with `factory_launch_autopilot`. Delegated runs are bound to the originating conversation and workspace. The supervisor checks live progress and revisions via `factory_autopilot_status` (defaulting to the current conversation, with optional `scope: "terminal"` and `archived` filtering to inspect terminal runs across all sessions and board history), lists configured Docker environments and project groups via `factory_list_docker_envs`, sends revision-checked control actions (`pause`, `resume`, `retry`, `stop`, `approve`, `change`, `accept`) via `factory_control`, and batch-archives or restores terminal runs (`done`/`canceled`, 1–50 IDs) via `factory_archive_runs`. After launch, the assistant emits a standalone ```` ```factory ```` fenced block containing strict JSON `{"runId":"<runId>"}` so compatible clients can render an inline live card alongside a conversation composer pill and a shortcut to the Software Factory board.
- **Preview boundary by default**: Delegated runs default to `stopAt: "preview"`. They execute isolated worktree setup, coding, allowlisted host checks, optional Preview deployment, and independent review, then pause in review for user acceptance without opening a pull request, merging, or deleting the worktree.
- **Separate PR and merge authorization**: Internal independent review (`reviewer` slot) runs locally before pushing and does not perform or promise a formal remote PR review. Opening or updating a pull request (`stopAt: "pr"`) runs only when explicitly requested by the user and stops after creating the PR on GitHub or Gitea without merging. Automatic PR merging and cleanup (`stopAt: "merge"`) require both explicit user authorization and auto-merge enabled in Software Factory settings, and proceed only after remote PR CI checks pass: new GitHub runs require the merge to match the expected head commit, and Gitea stops for manual handling when merge cannot be bound to a verified commit. Direct local merges (`merge-local`) are blocked for conversation-bounded `stopAt` runs. Staging deployment (`factory_deploy_staging`) is separate and requires its own explicit request.
- **Acceptance and rework**: At plan confirmation or acceptance, inspect pending questions, host verification results, changed files, preview links, and internal review findings (blockers, unverified items, and advisories). Safe acceptance saves the local commit on the isolated branch (`keep-branch`) or archives the report (`complete-report`) and releases Preview. With cleanup enabled, the factory removes a verified, clean, idle worktree and archives its workspace. It keeps the local branch without merging or pushing. Explicit requests to keep the worktree take precedence. Requesting changes or rework (during `build` or `review`, with feedback or selected advisories) increments `requirementRevision`, appends confirmed constraints, invalidates stale build, check, and review evidence, and returns the run to `builder` for fresh implementation and verification. To retain the working directory during conversational acceptance, pass `keepWorktree: true` to `factory_control` with `action: "accept"`.
- **Milestone notifications**: Conversation milestone notices cover `needs_decision`, `ready_for_acceptance`, `blocked`, and `completed` events. Notices stay brief, deduplicate by `(originAgentId, runId, revision, event)`, redact credentials, local paths, and raw logs, and persist in a retryable queue to avoid duplicate delivery on recovery.
- **Natural-language fallback on older hosts**: If a host does not render inline ```` ```factory ```` cards or support the declarative composer pill API (which falls back to the imperative composer pill API when available), users can still check status and control runs in natural language inside the supervisor conversation (via `factory_autopilot_status` and `factory_control` with `expectedRevision`) or use the Software Factory workspace board and sidebar overview.

## Bots panel

In Docker Preview, open **Bots** in the sidebar to try the same panel with four sample Bots. The container seeds them only when `PREVIEW_MODE=true` and `bots.json` is missing.

Select **Bots** in the host sidebar to open the panel. Pinned Bots appear first in the panel. All groups start expanded. The panel remembers which groups you collapse for each host. Searching temporarily expands matching groups.

Search the list by name, role or topic. Select a name to resume the latest available conversation, the arrow to expand its topics, **+** for a draft, or **…** for the profile, pin and edit actions. Hover or focus the row to reveal actions. Touch layouts keep them visible. In the profile you can search topics and generate an avatar.

The chat display menu defaults to folding consecutive tool calls. Full and collapsed-turn views are also available. The preference is shared across Bots on this device. Expand one group or all groups. Failures, cancellations, running tools and approval prompts remain visible. On supported hosts, Follow Paseo embeds the native conversation with the host’s own labels and folding rules. Search and bookmarks still use messages loaded by Bots.

Expand the dispatch bar above the input to see the current topic’s visible child sessions, models and status. Select a child to open it. Outgoing messages appear immediately. If delivery is uncertain, check the receipt before trying again. In an empty input without attachments, press ↑ or ↓ to browse loaded prompts from this topic. Editing a prompt ends recall.

Use the branch button on a completed user or assistant message to start a separate draft. In Follow Paseo, choose a fork point first. Forks start with the original model and reasoning level. Permissions reset to a safe mode. Review the quoted text before sending to another provider, even with automatic masking of common credentials. Expand the Bot to resume drafts, including forks, or check a pending delivery. Drafts follow the Bot list search and collapse with their group. Each row shows the status and first line of text or an image count for image-only drafts. The draft you edit stays highlighted. Empty new drafts stay hidden. Starting a new topic leaves the quote behind. Input history recalls only your new instruction. Long histories may be shortened with a warning. The draft includes image counts and leaves files, tool activity and approvals in the original topic. After sending, use the original topic button to return while that topic remains available.

The chat gear opens searchable settings for identity, model and permissions, workspace, memory, inspections, Factory tasks and topic history. On desktop, drag a divider to resize the list or settings. At 840 px and above, settings open beside the chat. At 600–839 px they open in a drawer. Narrow or compact layouts use separate views. Closing settings keeps the conversation and its input in place.

New topics and replies share a composer. On desktop web, **Enter** sends and **Shift+Enter** adds a line. Select a model for the topic. An existing topic uses its own model selector when the host exposes a matching composer and model catalog. Type `/` in a connected conversation or search skills and commands in settings. Quotes and structured choices fill the draft for review. Search and bookmarks work on loaded messages. Load older messages for more history. Bookmarks retain up to 500 message identifiers for this plugin session. Unsent replies stay in memory per host, Bot and topic.

Sending the first message creates the topic in place. Delivery confirmation clears the draft. If you reopen the draft while sending or checking delivery and stay there, the new topic opens on confirmation. If you switch away or select another topic, your selection takes priority. Sending during a run queues the message. If delivery is unclear, check the receipt before trying again. The attachment action on a new topic creates a native conversation and transfers the draft for review. Use the native conversation for attachment selection, approvals, stopping a run, detailed tool output and model control when unavailable here.

The host keeps first-message and attachment receipts for open topics (up to 12 per Bot). When a topic ends, the next successful store transaction replaces its sent or ready receipt with a private draft ID on the existing history entry. Replaying or checking a closed draft is rejected, even after a restart. Creating and unconfirmed sends keep their full recovery data. Existing version 1 files use the same cleanup path.

**New topic workspace** in the Bot editor's advanced settings defaults to visible. On hosts with background workspace support, opt in to reuse a private workspace for the same host, Bot, scope, directory and project. A selected default workspace supplies the location and stays untouched. Changing modes leaves existing topics in place. If support or ownership cannot be verified, creation stops. Switch back to visible mode for new topics. Closing a topic leaves a shared background workspace intact.

## White companion avatars

Save an OpenAI API key under Settings → Plugins → Bots. The host stores it in a plaintext `avatar-api-key` file (mode 0600) under the plugin data directory. Only configuration status is returned. Without a saved key, the plugin checks `PASEO_PLUS_AVATAR_API_KEY` in the Paseo daemon environment. It falls back to `OPENAI_API_KEY`. In the Bot editor, optionally describe an accessory and generate a preview. Each generation sends the role title, accessory description and accent color to OpenAI Images (`gpt-image-2.6-flare`) and may incur charges. Keep sensitive information out of these fields.

Choosing a preview writes the image to `bot-avatars/` under the plugin data directory. Save the Bot to switch avatars. Canceling the edit keeps the image file.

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

## ACP providers

Open **Settings → Plugins → ACP Providers** on the target host. The built-in DeepSeek Harness preset uses `dsh --profile acp` with Flash and Pro models. Install and configure the CLI separately. An existing host provider with the same ID and an `extends` field takes precedence. Plus leaves it untouched, including when you disable the preset.

Use a unique ID, an executable and one argument per line. Enable only trusted commands, as discovery can run the executable. Leave models empty for ACP discovery or enter a JSON array such as `[{"id":"fast","label":"Fast","isDefault":true}]` using IDs supported by the CLI. Bundled icons use native registration. Custom monochrome SVG path data uses a 24 × 24 view box and replaces the fallback robot in the desktop and web model picker only.

Run `paseo plugin reload paseo-plus` when sessions are idle to apply changes. Plus stores settings and optional keys in plaintext in `acp-providers.json` (mode 0600) in its data directory. Protect the directory and backups. The configured environment variable passes the key to the CLI. The settings page never returns saved keys. Keep secrets out of commands, arguments and model data.

## Installation

Install from GitHub on a Paseo daemon with plugins enabled:

```sh
paseo plugin install github:poyokon/paseo-plus --ref '<verified-full-commit-SHA>'
```

Replace the placeholder with the full SHA of a commit independently verified and available on GitHub. Schedule local updates separately from merges. For existing installations, see [safe updates, migration, and rollback](docs/local-plugin-updates.md).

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

For local iterations, preview the selection with `npm run test:changed -- --list`, then run `npm run test:changed`. The selector uses the merge base with the local `origin/main` reference (falling back to `main`) and includes staged, unstaged and untracked files. Pass `-- --base HEAD` for uncommitted work only or `-- --base <ref>` to select another baseline. It does not fetch.

| Command | Scope |
| --- | --- |
| `npm run test:ui` | Client tests and the dashboard rendering suite |
| `npm run test:factory-ui` | Factory screens and client models |
| `npm run test:sidebar` | Sidebar views and state |
| `npm run test:bots` | Bot client, column widths 0–2560, composer, receipts, contracts, background workspaces, inspections and Factory bridge |
| `npm run test:shared` | Shared contracts and helpers |
| `npm run test:git` | Files that exercise real Git repositories and worktrees |

These groups run at most two test files in parallel and accept `-- --list`. Selection combines module rules with local imports, including consumers of shared code. Changes to dependencies, test infrastructure or unknown paths trigger the full test suite, as does a missing default baseline. A clean comparison runs no tests. Keep registering new files in `scripts.test` and run `npm run check` before a PR for type checking and the full suite.

Repository layout:

- `index.client.tsx` and `client/`: Cross-platform React Native UI contributions (desktop, web, iOS, Android). Must not import `server/` or `node:*` modules.
- `index.server.ts` and `server/`: Daemon-side RPC handlers, subscriptions, lifecycle hooks, parsers, and local storage. Must not import `client/`, `react`, or `react-native`.
- `shared/`: Zod contracts, settings schemas, and plain constants shared by both runtimes.

## Local Data & Privacy

- The daemon stores `prompt-bookmarks.json`, `live-speed.json`, `token-stats.json`, `quota-history.json`, `fingerprint-probes.json`, and `factory-runs.json` in the `.paseo-plus` folder under the daemon user's home directory. Set `PASEO_PLUS_DATA_DIR` to choose a different location. Host and device preferences use Paseo's plugin settings.
- The daemon encrypts temporary credential values in memory with per-entry keys. Names and field names appear in chat. Keep them non-sensitive. Values expire after 15 minutes by default. Revocation, session close, archive, and plugin unload remove the entries.
- Approve only trusted operations. An approved process receives plaintext via its environment or standard input and can store or transmit it. Output filtering is best effort. Temporary files are cleaned up by the running plugin. Explicitly saved files persist after revocation. Optional one-time reading exposes plaintext to the conversation and its history.
- Session fingerprinting stores numeric feature vectors and probe summaries. The probe history excludes response text and credentials.
- Next Prompt is enabled by default. It sends recent conversation excerpts to the backend selected in settings (default `antigravity-cli`) after redacting common credential patterns and configured API keys. Provider quota refreshes use Paseo's host provider usage API.
- Auto Review sends the selected user instructions, structured check results, operation arguments (including the full PR body when applicable), working directory and relevant file or Git metadata to the active Codex reviewer in an ephemeral read-only session. The plugin skips common credential patterns and keeps this content and model responses out of its logs. Detection is limited. Disable review before handling sensitive information.
- Note: Plugin settings screen and sidebar labels currently render in Simplified Chinese in the Paseo UI.
- Do not commit credentials, personal paths, or private operational records to this repository.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
