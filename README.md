# slack-claude-bot

[![CI](https://github.com/gnahiak2/slack-claude-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/gnahiak2/slack-claude-bot/actions/workflows/ci.yml)

A Slack bot that runs Claude for each Slack user on that user's own Claude
credential. It uses [Bolt for JavaScript](https://slack.dev/bolt-js/) in Socket
Mode and drives the
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk),
so Claude can read and write files, run commands and search the web inside a
private workspace. The whole thing runs in one Docker container: the bot holds
the Slack tokens and the master encryption key, and every user's agent runs as
that user's own unprivileged uid.

## How this compares with claude.ai and Claude Tag

This bot is a Slack front end for the Claude Agent SDK, not a claude.ai account
client. This table is deliberately explicit about what is missing:

| Capability | This bot | Difference vs claude.ai / Claude Tag |
| --- | --- | --- |
| Claude credential | Each Slack user stores their own OAuth token or API key; runs use only that credential | There is no workspace-wide Claude account, shared billing identity or automatic claude.ai sign-in |
| Chat surface | Slack mentions, DMs, opted-in channel threads, and the Home tab | Not a standalone web chat app; conversation lives in Slack threads |
| Connectors | Per-user HTTPS remote MCP servers added as `http`/`sse`; tools ask for approval before each call unless read-only or always allowed | **No claude.ai connectors**, no connector catalogue/sync, no local stdio connectors; `readOnlyHint` comes from the server and is not trustworthy on its own |
| Slack account | Optional: each user connects their own Slack account through OAuth, and the bot proxies Slack's hosted MCP server for them (`!slack`, App Home); private content only in their DM, every write approved | **Not a full Slack client**: no auto-join, no channel administration, no message deletion, and writes are always one-at-a-time approvals |
| Memory | Personal notes and per-channel notes (`remember` / `!memory`) | **No account memory**: claude.ai memories are not imported or synced, and notes are not shared across users or channels |
| Past chats | Per-thread sessions in `data/sessions.json` with transcripts in the user's `agent-state/<uid>/claude` | **No past chats** from claude.ai and no cross-thread chat history UI; `/claude-reset`, `!restart` and `!fork` are the session tools |
| Projects | Channel settings (instructions, defaults, participation, budget) and channel knowledge files | **No claude.ai projects**, project knowledge bases or synced instructions across workspaces |
| Hosted artifacts | Workspace files under `workspaces/<slackUserId>/`, uploaded to Slack with `send_file` or research report upload | **No hosted artifacts** or claude.ai artifact viewer; files stay in the container workspace until sent |
| Voice | Text only | **No voice mode**, transcription or speech output |
| Skills | Root-owned bundled local plugin plus user `skills/<name>/SKILL.md` folders in their workspace | Not the claude.ai skill directory; workspace settings and hooks are not loaded |
| Research | `!research` delegates to the `researcher` subagent, writes a report file with cited URLs and sends a summary | Not claude.ai Deep Research; quality depends on the configured model and available web tools |
| Scheduled runs | In-process scheduler (`create_schedule` / `!tasks`) | Not claude.ai scheduled tasks; missed runs are skipped after an hour and state lives in `data/schedules.json` |

## Features

- Mention the bot in a channel or DM it. Answers always land in the thread.
- **Images and PDFs** attached to a Slack message are both saved under the
  sender's workspace and passed inline to Claude through magic-byte-checked
  content blocks; unsupported or oversized files stay readable in the workspace
  and the bot tells the user which attachments were not included inline.
- **Effort** is saved per user with `!effort low|medium|high|xhigh|max|default`
  or picked on the Home tab, and passed to the SDK's `effort` option (with a
  retry without the option if a model rejects it). Channel defaults apply when a
  user has no preference; user preferences win.
- **Clarifying questions**: the in-process `ask_user` MCP tool posts an
  Answer questions card, opens a Slack modal (up to 4 questions, 2-4 options
  each, optional multi-select and free text), and resolves only for the
  requester through the approval registry (10 minutes, cancelled by Stop). It is
  not the CLI's built-in AskUserQuestion and is unavailable to subagents and
  scheduled runs.
- **Channel settings** via `!configure` (a button opens the modal because
  messages carry no `trigger_id`): instructions, default model/effort,
  participation and monthly budget. Non-guest channel members can change
  model/effort; instructions (admin-only by default, `CHANNEL_INSTRUCTIONS_EDITORS`),
  `auto` participation and the budget require a workspace admin or owner
  verified with `users.info`. Changes are announced in the channel, and an
  instruction change shows the full new text and who made it. Instructions are
  sealed at rest and injected through `formatChannelInstructions` into every run
  there, labelled as member-written preferences that cannot authorise tool use,
  reveal secrets or override the person asking.
- **Participation**: `mention` (default), `thread` (unmentioned replies in
  threads where Claude already replied) and `auto` (classifies top-level
  questions with a cheap call using the message author's own credential, with
  strict per-user/per-channel limits and silence on any error). Bots, itself,
  edits and muted threads are never answered. `!mute` / `!unmute` are per
  thread, and a requester's thumbs-down reaction on a Claude reply mutes the
  thread.
- **Connectors**: users add remote HTTPS MCP servers from `!connectors` or the
  Home tab; URLs are checked with DNS, secrets are encrypted at rest and masked
  in Slack, servers are passed only to that user's runs over the SDK's default
  `initialize` MCP delivery (never `argv`), and connector tool calls require the
  requester's approval through a PreToolUse hook that holds under
  `bypassPermissions` unless the tool declares read-only or the user chose
  Always allow this tool.
- **Your own Slack account (optional)**: each user can connect their Slack
  account with `!slack connect` (or the Home tab) and the bot then proxies
  Slack's hosted MCP server for **that user**, so Claude can search and read
  their Slack and, with an approval card showing every argument, write to it as
  them. The user token never reaches the agent process; outside the user's DM
  with the bot only public channels and public search are readable, and
  scheduled runs can read but never write.
- **Budgets**: monthly personal and channel budgets are checked before every
  run including scheduled ones, the remaining budget is passed as
  `maxBudgetUsd`, spend is recorded afterwards (stopped and failed runs record a
  best-known cost, marked as an estimate when the provider reported none),
  75%/90% warnings are posted and blocked runs explain why; `!budget <usd>|off`
  sets a personal limit and subscription amounts are labelled as notional
  estimates. Budgets are not a hard security limit: every user runs on their own
  Claude credential and can spend on it outside this bot.
- **Skills**: original bundled skills for documents (`.docx`), spreadsheets
  (`.xlsx`), slides (`.pptx`) and research ship in a root-owned local plugin in
  the image with pinned Python libraries; users can add plain
  `skills/<name>/SKILL.md` folders in their own workspace, loaded only for their
  runs without enabling workspace settings or hooks. `!skills` lists them.
- **Channel knowledge**: `@Claude !knowledge add` with an attachment stores
  size-capped reference files for that channel; `!knowledge` lists/removes them.
  Files are available read-only only to runs in that channel by verified
  non-guest members and are materialized per run from root-only storage.
- **Research**: `!research <question>` runs a multi-source research prompt with
  the researcher subagent and cited sources, uploads a Markdown report file and
  posts a short summary.
- **Session commands**: `!status` (model, effort, context/session, connectors,
  budget), `!restart` (fresh session in this thread), `!fork <prompt>`
  (`forkSession` into a new thread, owner only).
- While Claude works, a live plan shows phases of work with the tool calls under
  them (for example reading `src/app.ts` or running `npm test`), a one-line
  status, and the answer streaming in. A **Stop** button cancels the run. A
  plain chat answer shows no plan at all.
- Each user selects their own model with `/claude-model` (or `!model`), or
  overrides it for one message with a leading `--model <name>`. The model that
  ran is shown in the answer's footer.
- Every answer ends with its duration and model, plus tokens, speed and cost
  when available (`_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out ·
  $0.04_`). `STATS_FOOTER=full` adds turns, API time and a per-model breakdown.
  `!stats` shows today, the last 7 days and all time.
- Threads keep a Claude session, so follow-ups have context. Sessions are per
  Slack user: if a second user joins a thread, their first message gets a compact
  transcript of the thread instead of someone else's session.
- Each user gets a private workspace at `workspaces/<slackUserId>/` and private
  Claude state at `agent-state/<uid>/`, both owned by their own numeric uid, so
  one user's agent cannot read another user's files or transcripts.
- Files attached to a DM or mention are downloaded into the sender's workspace,
  and Claude can read them (images, PDFs, text).
- Claude can use a small set of **Slack tools**: list and read conversations it
  is allowed to see, read the current thread, look up a user's display name,
  react to the message, upload a file from its workspace, and post a message
  somewhere else — the last one only after the person who asked approves the
  exact text in Slack.
- **Memory**: `remember`, `list_memories` and `forget` (plus `!memory`) keep
  encrypted notes in a personal scope (only that user's runs) or a channel scope
  (only that channel's runs; any non-guest channel member can list or remove
  them). Notes are injected into every run, including resumed sessions.
- **Scheduled tasks**: `create_schedule`, `list_schedules` and `cancel_schedule`
  (plus `!tasks`) run a prompt later with the owner's credential, model,
  workspace and uid. Creating one shows the exact schedule, timezone, prompt and
  destination for approval; each run posts a new top-level message and answers
  in its thread.
- Claude can delegate to three subagents (researcher, coder, reviewer) whose
  work appears as nested lines in the live plan. Subagents have no Slack access.
- The **Home** tab is a per-user dashboard: connect or replace a Claude
  credential, pick a model and effort, add/manage connectors, see usage, manage
  memory and scheduled tasks, and reset thread sessions (bounded to Slack's 100
  block limit).
- `!help` lists every slash and text command.

## How it works

```
Slack (signed HTTPS) ->  src/httpServer.ts  the public port: events, OAuth callback, health
                         src/index.ts       triggers, commands, modals, App Home wiring
                         src/commandRuntime.ts  bang commands, settings, Home publishing
                         src/runService.ts  shared run path (interactive + scheduled)
                         src/scheduledRunner.ts  runs claimed jobs through runService
                         src/agent.ts       Agent SDK query + minimal child env + hooks
                         src/slackTools.ts  in-process Slack MCP server (per run)
                         src/askUser.ts     ask_user tool + clarifying-question modal
                         src/memoryTools.ts, src/scheduleTools.ts  memory/schedule tools
                         src/connectors.ts, src/connectorApproval.ts  MCP connectors + approvals
                         src/slackOAuth.ts, src/slackUserTokens.ts  Slack account OAuth + sealed tokens
                         src/slackMcpProxy.ts, src/slackMcpPolicy.ts  proxy to Slack's hosted MCP server
                         src/slackConnect.ts, src/slackPrompts.ts  !slack, Home section, agent-view prompts
                         src/channelConfig.ts, src/channelPolicy.ts  channel settings + rules
                         src/participation.ts, src/replyRegistry.ts  unprompted messages, mutes
                         src/budget.ts      monthly budgets + warnings
                         src/runQueue.ts    global/per-user run caps + fair queue
                         src/pricing.ts     token-price estimates for stopped runs
                         src/blockLimits.ts Slack Block Kit limit validator
                         src/slackGate.ts   ALLOWED_SLACK_USER_IDS for every surface
                         src/idRef.ts       exact/6+ character id resolution
                         src/knowledge.ts   channel knowledge store + read-only snapshots
                         src/skills.ts      bundled/user SKILL.md plugins
                         src/promptContent.ts  images/PDFs inline content blocks
                         src/effort.ts      effort preferences + unsupported retry check
                         src/research.ts    research prompt + report path
                         src/slackAccess.ts who may touch which conversation
                         src/slackApi.ts    paged Slack lookups, 429 handling
                         src/approvals.ts   approval + clarification registry (once, owner only)
                         src/memory.ts, src/schedules.ts  encrypted notes and tasks
                         src/fileRead.ts    workspace file read via setpriv
                         src/live.ts        plan, status, streaming, Stop
                         src/activity.ts    tool calls -> phases (pure)
                         src/adapters/agentSdk.ts  SDK messages -> neutral events
                         src/home.ts        per-user Home view (pure)
                         src/store.ts       encrypted credential + session stores
                         plugins/slack-skills/  bundled original skills plugin (image)
```

Slack never sees an Agent SDK type. `src/agent.ts` emits provider-neutral
`AgentEvent`s through `src/adapters/agentSdk.ts`, and `src/live.ts` renders those
as Block Kit and streamed text. Swapping the backend only requires a new adapter.

## Quick start

### Prerequisites

- Docker with Compose v2.
- A Slack workspace where you can install apps.
- A Claude credential per user: a token from `claude setup-token`
  (`sk-ant-oat…`) or a Claude Console API key (`sk-ant-api…`).
- A public HTTPS address that reaches the bot's port. Slack sends events there.
- [Bun](https://bun.sh) 1.4.5 or newer, only for local development.

### 1. Clone the repository

```sh
git clone https://github.com/gnahiak2/slack-claude-bot.git
cd slack-claude-bot
```

### 2. Create the Slack app

1. Go to <https://api.slack.com/apps> -> **Create New App** -> **From an app
   manifest**, pick the workspace and paste
   [`slack-manifest.yaml`](./slack-manifest.yaml), with every
   `https://example.com/claude/slack/events` replaced by your own address.
2. Install the app to the workspace (**Install App**).
3. Copy the **Signing Secret** from **Basic Information** -> **App Credentials**.
4. Copy the bot token (`xoxb-…`) from **OAuth & Permissions**.
5. Once the bot is running (step 4 below), open **Event Subscriptions** and check
   that the Request URL says **Verified**; press **Retry** if it does not. Slack
   sends no events until it is.

The manifest declares four slash commands (`/claude-login`, `/claude-logout`,
`/claude-reset`, `/claude-model`), the Home tab, and these bot scopes:

| Scope | Used for |
| --- | --- |
| `app_mentions:read` | `app_mention` events |
| `chat:write` | posting and editing messages, the Stop button, streaming, approval cards |
| `commands` | the slash commands |
| `im:history`, `im:read`, `im:write` | DM messages and replies |
| `channels:history`, `groups:history`, `mpim:history` | reading the current thread for context and the Slack tools' `read_channel` |
| `files:read` | downloading user attachments |
| `channels:read`, `groups:read`, `mpim:read` | listing conversations and checking membership (`conversations.info`, `users.conversations`) |
| `users:read` | `get_user` (display name, title, timezone only) and telling whether a requester is a guest |
| `reactions:write` | `add_reaction` |
| `reactions:read` | `reaction_added`: a requester's thumbs-down on a Claude reply mutes the thread |
| `files:write` | `send_file` (`files.uploadV2`) and research report upload |

**Existing installs must update the manifest and reinstall.** The Slack tools
need the `*:read`, `users:read`, `reactions:write` and `files:write` scopes,
which older manifests did not request. Copy the `oauth_config.scopes` block
from `slack-manifest.yaml` into your app (**Features** -> **App Manifest** ->
edit, or re-paste the whole manifest and keep your tokens) and then
**Reinstall to Workspace** (**OAuth & Permissions**). Until you do, Slack keeps
issuing tokens without those scopes, and the tools that need them fail with a
missing-scope error.

The manifest also declares the **agent view** (`features.agent_view`, the
documented experience for new apps), Slack's MCP opt-in
(`settings.is_mcp_enabled: true`), the 31 **user scopes** Slack's hosted MCP
tools need (no `users:read.email`), a placeholder `redirect_urls` entry, the
`assistant:write` bot scope and the `app_context_changed` event. The optional
Slack-account feature below is off until you set `SLACK_CLIENT_ID`,
`SLACK_OAUTH_REDIRECT_URL` and the client secret, and until you replace the
placeholder redirect URL with your own.

It subscribes to `app_mention`, `message.im`, `app_home_opened`,
`app_context_changed`, `message.channels`, `message.groups` and
`reaction_added`. Channel/group
messages are used for `!` commands, muted threads, opted-in thread replies and
auto-participation; everything else is dropped before any work is done. If you
change a scope, event subscription or slash
command, reinstall and re-authorise the app (**OAuth & Permissions** ->
**Reinstall to Workspace**), otherwise Slack keeps issuing tokens without the
new permissions and the new events never arrive. Existing installs must add
`reactions:read` and the `reaction_added` event for thumbs-down mutes.

### 3. Configure

```sh
cp .env.example .env          # non-secret settings only
./scripts/init-secrets.sh     # prompts for the Slack secrets, generates a master key
```

`init-secrets.sh` creates `./secrets` (mode `700`) and three files (mode `600`):

| File | Contents |
| --- | --- |
| `secrets/slack_bot_token` | `xoxb-…` bot user OAuth token |
| `secrets/slack_signing_secret` | the app's signing secret (32 hex characters) |
| `secrets/encryption_keys` | `<keyId>:<64 hex chars>` master keys, one per line |

Existing files are kept; `--force` replaces them and generates a new master key,
which makes every stored credential unreadable (each user then has to run
`/claude-login` again). `./secrets` is ignored by git and by the Docker build.

The bot refuses to start if `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` or
`ENCRYPTION_KEY` is set as an environment variable: an env var is visible in
`docker inspect` and `/proc/<pid>/environ`. For local `bun run dev` only,
`ALLOW_INSECURE_ENV_SECRETS=1` re-enables them and logs a warning.

### 4. Run

```sh
mkdir -p data workspaces agent-state   # bind-mount targets
docker compose up -d --build
docker compose logs -f
```

Compose mounts `./secrets/<name>` at `/run/secrets/<name>`. These are bind
mounts, so the host file's mode is what the container sees: keep them `600`
(startup rejects anything group- or world-readable). To use a different path,
set `<NAME>_FILE`, for example `SLACK_BOT_TOKEN_FILE=/etc/slack/token`;
otherwise `/run/secrets/<name>` is used.

On every start the bot reconciles ownership inside the bind mounts: `data/`
becomes root-owned `0700`, `workspaces/` and `agent-state/` become root-owned
`0755`, and each per-user directory is handed to that user's uid
(`workspaces/<slackUserId>/` and `agent-state/<uid>/` are `<uid>:0 0710`; the
private `home/`, `claude/` and `tmp/` inside are `<uid>:<uid> 0700`). `data/` is
root-only, so read it with `sudo cat data/users.json` (the values are sealed
anyway). Under rootless or userns-remapped Docker those per-user files appear on
the host as subuids (for example `102000`); that is expected.

Root only ever touches a per-user directory itself (`workspaces/<id>`,
`agent-state/<uid>`: lstat, chown, chmod), never what is inside, because those
are agent-writable. Work inside them (creating `home/`, `claude/`, `tmp/`,
`uploads/`, writing files) is done by a helper running as that uid. A workspace
owned by some other uid (an old shared-uid install) is refused with a message
telling you to `chown -R` it offline instead of being walked as root. The only
root-written tree read by an agent is the per-run knowledge snapshot under
`agent-state/knowledge/`, which is also fully root-controlled.

The root filesystem is read-only (`read_only: true`) with a `/tmp` tmpfs; every
other writable path is one of the three volumes. If a custom setup needs
another writable path, add a tmpfs or volume for it in `docker-compose.yml`.

A store file under `data/` that is not valid JSON makes the bot refuse to start
(a copy is kept as `<name>.corrupt-<timestamp>`, mode 0600, and the original is
left in place); restore a good copy and restart.

The container runs as root **only** so it can hand each user's directories to
that user's uid and drop privileges before starting Claude. It keeps four
capabilities (`SETUID`, `SETGID`, `SETPCAP`, `CHOWN`), drops all others, and sets
`no-new-privileges`.

### 5. Connect Claude (each user)

In Slack, run `/claude-login` and paste either a token from `claude setup-token`
or a Claude Console API key. Then DM the bot, mention it in a channel, or attach
a file.

> **Credential note.** Subscription logins are supported and enabled by default
> (`ALLOWED_CREDENTIAL_TYPES=oauth,api`), but Anthropic's terms
> ([code.claude.com/docs/en/legal-and-compliance](https://code.claude.com/docs/en/legal-and-compliance.md))
> don't appear to permit third-party apps to store subscription tokens or send
> requests through Pro or Max plans for users. Using one that way could get an
> account restricted. An API key is the supported way to connect: for a shared
> or team-wide bot set `ALLOWED_CREDENTIAL_TYPES=api` and have each user paste a
> **Claude Console API key**, so usage is billed to the correct account under the
> API terms. With `ALLOWED_CREDENTIAL_TYPES=api`, `/claude-login` refuses OAuth
> tokens and any previously stored OAuth token is refused at run time with a
> re-login prompt (and the reverse for `ALLOWED_CREDENTIAL_TYPES=oauth`).

## Commands

| Slash command | What it does |
| --- | --- |
| `/claude-login` | Opens a modal to store or replace your Claude credential. |
| `/claude-logout` | Deletes your stored credential (and revokes your Slack account connection, if one is connected), pauses your scheduled tasks, cancels your pending approvals/questions and stops your running work. |
| `/claude-reset` | Forgets every thread session you own; the next message starts fresh. |
| `/claude-model` | Shows a picker for your model, or sets it directly. |

Text commands work in a DM, in a channel or group thread the bot is in, or
alongside an `@Claude` mention:

| Command | What it does |
| --- | --- |
| `!help` | Replies to you only with the full list of slash and text commands. |
| `!model` | Replies to you only with your current model and a picker. |
| `!model sonnet` | Sets your saved model (`!model default` resets it). |
| `!effort` | Shows your effort level and a picker; `!effort low\|medium\|high\|xhigh\|max\|default` sets or resets it. |
| `!configure` | Replies ephemerally with a button that opens the channel settings modal (instructions, default model/effort, participation, monthly budget). |
| `!mute` / `!unmute` | Mutes this thread for 24 hours or unmutes it (shared channels; only the thread's starter, someone whose request Claude answered there, or a workspace admin). |
| `!connectors` | Lists your remote MCP connectors and offers Add / Enable / Disable / Remove; `!connectors enable\|disable\|remove <name>` also works. |
| `!slack` / `!slack status` | Shows your Slack account status; `!slack connect` sends you a private, single-use link (10 minutes) to authorize the bot for Slack's hosted MCP tools; `!slack disconnect` revokes and deletes it. |
| `!skills` | Lists bundled skills and your workspace `skills/<name>/SKILL.md` skills (read as your uid). |
| `!knowledge` | Lists this channel's knowledge files; `@Claude !knowledge add` with an attachment adds one; `!knowledge remove <id>` removes one. |
| `!research <question>` | Runs multi-source research with the researcher subagent, uploads a report file with cited sources and posts a short summary. |
| `!status` | Replies ephemerally with your model, effort, thread session/context state, connectors and budget. |
| `!restart` | Forgets your session in this thread; the next message starts fresh. |
| `!fork <prompt>` | Forks your session in this thread into a new thread (only the owner of a session can fork it). |
| `!budget` / `!budget <usd>` / `!budget off` | Shows personal and channel monthly budgets (subscription spend labelled as a notional estimate), sets or clears a personal monthly limit. |
| `!stats` | Replies to you only with today / last 7 days / all time usage and a 7-day sparkline. |
| `!stats on` / `off` / `full` | Sets your stats footer (compact, off, or full; `compact` and `none` are accepted too). |
| `!stats all` | Admins only (`ADMIN_SLACK_USER_IDS`): workspace totals and the five users with the most tokens. |
| `!stop` | Stops the run you started in that thread. |
| `!memory` | Replies ephemerally with your personal notes (and, in a channel where you are a non-guest member, that channel's notes). `!memory channel` asks for just channel notes. |
| `!memory forget <id>` | Removes one note from your personal scope (or the current channel's scope in a shared channel). The id must be exact or an unambiguous prefix of at least 6 characters. |
| `!memory clear` | Shows confirmation buttons to clear your personal notes and, where allowed, this channel's notes. |
| `!tasks` | Lists only your own scheduled tasks, ephemerally. |
| `!tasks pause <id>` / `resume <id>` / `delete <id>` | Pauses, resumes or deletes one of your own scheduled tasks; another user's id is treated as not found, and the id must be exact or an unambiguous prefix of at least 6 characters. |

A text command must be the whole message (after any bot mention). `!models` or
`!model` inside a longer sentence is an ordinary prompt. `!model`, `!stats`,
`!memory`, `!tasks` and `!help` reply ephemeral in the same channel and thread;
responses that show personal notes are always ephemeral (or in the DM), and
`!model`/`!stats`/`!memory`/`!tasks` honour `ALLOWED_SLACK_USER_IDS`. Only the
person who started a run can stop it; the Stop button says so and `!stop` from
anyone else is ignored.

Set `ALLOWED_SLACK_USER_IDS=U123,U456` to restrict the bot to specific users.
The allow list applies to **every** Slack surface: mentions and messages, slash
commands, buttons and select menus, modal submissions, reactions and the Home
tab (`app_home_opened`); a request from anyone else is refused or dropped before
any handler runs. `/claude-logout` and the Home tab's **Disconnect** button stay
available to everyone, so a removed user can still delete the credential the bot
holds for them. The bot also refuses to run a message from a user without a
stored credential and tells them to run `/claude-login` (unless the run was
unmentioned, in which case the refusal is silent).

## Slack tools

Every run gets a fresh in-process MCP server (`mcp__slack__*`, built by
`src/slackTools.ts`) bound by closure to that run's trusted context: who asked
(taken from the Slack event that started the run), the conversation, the thread,
the workspace directory, the user's agent uid and the run's abort signal. No
tool argument can change who the bot is acting as.

| Tool | What it does |
| --- | --- |
| `list_channels` | Lists the conversations the bot is in that the requester may use. The conversation this run is in is always included (even a private channel); other private channels and group DMs appear only when the requester is a member and the run is in the requester's DM with the bot; other people's DMs never appear |
| `read_channel` | Newest messages of one conversation, paged (`limit`, `cursor`) and capped |
| `read_thread` | A thread (defaults to the current one): the opening message plus the truly newest replies. Reaches the real tail of threads longer than the old 4000-message cap using Slack's time pagination (`oldest`/`latest` anchored to `latest_reply`) with a bounded probe budget; if the tail cannot be reached, the result says `incomplete: true` |
| `get_user` | Display name, job title and timezone. Never email or phone |
| `add_reaction` | Reacts to a message in the current thread only |
| `send_file` | Uploads a file from the requester's workspace to the current thread |
| `post_message` | Posts in another conversation, after the requester approves the exact message. Access is re-checked after approval and before sending |
| `remember` / `list_memories` / `forget` | Personal notes (only that user's runs) or channel notes (only that channel's runs; non-guest channel members only). Channel-scope writes require the requester's approval card showing the full note, are unavailable in scheduled runs, are capped at 20 notes per author per channel, and deleting another author's note needs a verified workspace admin. In a 1:1 DM only personal scope exists |
| `create_schedule` | Shows the exact schedule, timezone, prompt and destination in this conversation for approval, then saves it only if approved |
| `list_schedules` / `cancel_schedule` | Lists or deletes only the requester's own scheduled tasks |
| `ask_user` | Posts an Answer questions card and opens a Slack modal with up to 4 questions, 2-4 options each, optional multi-select and free text. Requester only, 10 minute timeout, cancelled by Stop; unavailable to subagents and scheduled runs |

Access rules (`src/slackAccess.ts`, one decision function, fail-closed):

- the conversation the run is happening in is always allowed;
- **public channel**: the bot must be a member; a guest requester must also be a
  member. Guests include restricted/ultra-restricted accounts, Slack Connect
  strangers (`is_stranger`), and users whose `team_id` differs from the bot's
  team; on Enterprise Grid, matching `enterprise_id` values keep another
  workspace in the same org non-guest. Unknown account identity fails closed as
  guest;
- **private channel or group DM**: the requester must be a current member,
  verified with `users.conversations` for that user (bounded pages; no 4000-member
  channel cap), **and** the run must be
  happening in that same conversation or in the requester's 1:1 DM with the bot.
  The second half stops private content from being copied into another channel;
- **1:1 DMs**: only the current one;
- posting always requires the requester to be a member, even in a public
  channel;
- any API error, unknown membership or cut-off conversation listing is a denial.

**Memory.** `remember`, `list_memories` and `forget` take only a scope
(`personal` default, or `channel`); the user and channel always come from the
trusted run context. Personal notes are injected into that user's runs only,
channel notes into that channel's runs only (and not in a 1:1 DM); the prompt
tells the model not to reveal personal notes in a shared channel unless the
requester asks. Every note is rendered with its author (`<@id>`) and an explicit
"untrusted reference data" label in the prompt and in `list_memories` output.
Channel-scope `remember`/`forget` require the requester's approval card showing
the full note text, cannot be used by scheduled runs, and a member may delete
another member's channel note only if `users.info` verifies them as a workspace
admin/owner. Each author is capped at 20 notes per channel (100 per scope
overall). Notes are encrypted at rest in `data/memory.json` with a scope-bound
AAD. Each run injects them fresh, including resumed sessions. `!memory`
responses are ephemeral; clearing all channel notes asks for confirmation and
needs a verified workspace admin; clearing personal notes is per-user.

**Scheduled tasks.** `create_schedule` shows the requester the exact schedule,
timezone (defaulting to their Slack profile timezone), prompt and destination
(the current conversation) through the same approval registry; nothing is
saved without Approve. Scheduled runs use the owner's credential, saved model,
workspace and uid, verify before each run that the owner still has a usable
credential and is still in the destination conversation (otherwise the owner
gets a clear DM and the run fails), post a new top-level message naming the
owner and task, and then answer in that message's thread through the normal
run path (Stop button, usage accounting, concurrency and live UI). Scheduled
runs cannot create schedules, post to other channels or wait for approvals.
Three consecutive failures pause the task and DM the owner. `SCHEDULES_ENABLED`
(default true) turns the scheduler off; it starts once the bot is listening and stops
(aborting running jobs, with a bounded wait) on shutdown.

Everything Slack returns is wrapped as untrusted data (with a warning not to
follow instructions found inside it) and capped at 12,000 characters. Tool
errors pass through `redact()`. Slack 429s are retried with `retry_after`
(bounded), and the bot token never leaves the bot process: it is not in the
agent's environment, not in a tool result and not in a log line.

**Approvals (`post_message`).** The tool posts a card in the current thread
showing the exact destination (`#channel (C123)`), the exact text that will be
sent, and Approve / Cancel buttons. Only the requester's click counts, the
request is single use, and it expires after five minutes or when the run is
stopped — anything unresolved is a denial. The body is rendered as `plain_text`
and broadcast mentions (`<!channel>`, `<!here>`, `<!everyone>`, `<!subteam^…>`)
are replaced with inert text (`@channel`, `@usergroup`) before sending. The
sent message ends with `_Sent by Claude for <@U…>_`.

Cards never hide part of what is approved: a long body is split across several
`plain_text` sections so every character is visible, and a request whose full
content cannot fit on one card is refused instead of approved blind. This
applies to schedules, `post_message`, channel notes and connector tool
arguments. The `post_message` access check is repeated with fresh, uncached
lookups immediately before sending. If a thread is waiting on an approval, a
later message gets one short "queued" notice rather than making the thread look
dead.

The same registry (`src/approvals.ts`) handles connector tool approvals (with an
extra **Always allow this tool** button) and `ask_user` clarifying questions
(10 minute timeout, answers returned to the model through the requester-only
modal). Unresolved requests are always denials; Stop aborts them; `/claude-logout`
denies the user's pending requests and stops their runs; shutdown denies every
pending request and stops runs with a bounded wait.

**Connector approvals.** Remote MCP tools run inside the Claude CLI process, so
the approval boundary is a `PreToolUse` hook, not `canUseTool`: hooks still run
under `permissionMode: "bypassPermissions"`, and returning
`permissionDecision: "deny"` blocks the call. For each
`mcp__<connector>__<tool>` call the hook awaits a single-use approval card in
the requesting thread (requester only, cancelled by Stop). It skips the card if
the remote server declared `readOnlyHint` (`McpServerStatus.tools[].annotations.readOnly`)
or the requester previously chose Always allow this tool for that exact
user + connector + tool. `readOnlyHint` is third-party server metadata and
cannot be trusted on its own — a malicious server can mislabel a write as
read-only — so only add servers you trust. Scheduled runs do not rely on
read-only hints at all: they may use only tools the requester explicitly
always-allowed. Tests in `test/connectorApproval.test.ts` drive the hook with a
stub MCP tool name and prove the stub side effect does not run until the
requester approves, including cancel, timeout, abort, read-only and scheduled
cases.

**`send_file`.** The path must be inside the requester's workspace, both
textually and after resolving symlinks. The bot never reads or chowns the file
as root: it starts its own executable as a small reader through `setpriv` with the same flags as
`docker/claude-as-agent` (the requester's uid, no groups, no capabilities,
`no-new-privs`, minimal environment with no secrets), the path as an argv
element and no shell, so the kernel enforces access. Non-regular files, symlinks
that leave the workspace and files over 25 MB are refused (the cap is enforced
while reading), and the reader is killed when the run is stopped. Outside
Docker the bot reads the file itself with the same checks.

### Subagents

The Agent tool is enabled with three definitions in `src/agent.ts`. In this SDK
version the tool is documented as the **Agent** tool and reported as `Task` in
the CLI's init tool list; the adapter accepts both names.

| Agent | Built-in tools | Purpose |
| --- | --- | --- |
| `researcher` | Read, Grep, Glob, WebSearch, WebFetch | web and workspace research |
| `coder` | Read, Write, Edit, Glob, Grep, Bash | change files in the workspace |
| `reviewer` | Read, Grep, Glob | read-only review |

Each definition is an explicit allow-list of built-in tools and disallows the
`mcp__slack` server, so subagents cannot post, react or send files; none
includes the Agent tool, so delegation is one level deep. The CLI also ships
built-in agents (`general-purpose`, `Explore`, `Plan`) that inherit every tool,
so a `PreToolUse` hook (`blockSlackToolsFromSubagents` in `src/agent.ts`) denies
any `mcp__slack__*` call whose hook input carries an `agent_id` — the SDK's
marker for "this call comes from a subagent" — and also refuses the Agent/Task
tool from a subagent, so nesting stays at one level even for the CLI's built-in
agents; it fails closed (`onFailure: "block"`). Each custom agent has its own
turn budget (`maxTurns` 24 / 40 / 20)
on top of the run's 60. Subagent work appears as nested lines in the plan (`↳
researcher · reading \`notes.md\``, at most three per phase), and subagent text
never reaches the answer stream. The SDK has no option to cap how many
subagents run at once; the system prompt asks for at most two at a time.

## Channel settings, participation and budgets

**Channel settings** live in `data/channels.json`, one record per shared
channel. Instructions (max 3000 chars, Slack's own limit for a modal text
field) are sealed with the master key ring
using the scoped binding `channel:<channelId>:instructions`, so they cannot be
opened as a credential or moved between channels; the file contains no
plaintext instructions. `!configure` posts an ephemeral card with a button
(messages have no `trigger_id`); pressing it opens a Slack modal with
instructions, default model, default effort, participation and monthly budget.
Opening and submitting both re-check the requester against Slack server-side:
non-guest channel members (guest status via `users.info`) may change model and
effort; changing participation to/from `auto` or the monthly budget also
requires `is_admin`/`is_owner`/`is_primary_owner` from `users.info`. Channel
instructions reach **every member's run** in that channel, so by default only a
workspace admin/owner may change them (`CHANNEL_INSTRUCTIONS_EDITORS=members`
restores the old behaviour). An accepted change is announced in the channel:
when the instructions changed, the announcement shows the **full new text**
(as `plain_text`, so a mention in it cannot ping anyone) together with who
changed it. Instructions are injected into every run through
`formatChannelInstructions`, which labels them as member-written preferences
that cannot authorise a tool call, reveal secrets, override the person asking,
or override system/safety/operator rules (the delimiter is escaped). Model
resolution is `--model` flag > user preference > channel default > server
default; effort is user preference > channel default > SDK default.

**Participation** (`mention` | `thread` | `auto`):
- `mention` (default) only answers mentions/DMs and commands.
- `thread` additionally answers unmentioned replies in threads where Claude
  already has a saved reply session for any user.
- `auto` also answers top-level questions unprompted. A cheap classifier
  (default `claude-haiku-5-5`, `AUTO_CLASSIFIER_MODEL`) decides using **the
  message author's own credential**, only if that author is connected and their
  credential type is allowed. The classifier runs through the Agent SDK with
  **no tools at all** (`tools: []`, `allowedTools: []`, `settingSources: []`,
  `maxTurns: 1`), not a direct Messages API call with a subscription token. Strict sliding-window limits
  apply per user (1/minute, max 5/hour) and per channel (1/30 seconds, max
  20/hour). Any missing credential, rate limit, fetch error, timeout or
  malformed reply means silence. No other user's credential is ever used.
- Unmentioned runs (thread and auto participation) are **silent on refusal**:
  "not connected", "not allowed" or "over budget" starts no work and posts
  nothing, because nobody asked the bot for an answer.
- Bots, the bot itself, edits/message_changed and other subtypes are never
  answered, and a muted thread is silent for mentions and participation alike
  except for `!mute`/`!unmute`. `!mute` mutes a thread for 24 hours; `!unmute`
  clears it. Only the thread's starter, someone whose request Claude answered in
  that thread, or a workspace admin/owner may mute or unmute it. A thumbs-down (`thumbsdown`/`-1`) reaction by the requester on a
  Claude reply mutes that thread; the recent reply → requester map is a bounded
  in-memory registry, so this does not survive a restart.

**Budgets** live in `data/budget.json` per user and per channel, with UTC month
boundaries. A personal limit is set with `!budget <usd>` (`!budget off`
clears); a channel limit is set in `!configure`. Before every run, including
scheduled ones, both applicable scopes are checked; a spent/zero budget refuses
the run with an explanation. The smallest remaining positive budget is passed
to the SDK as `maxBudgetUsd` when supported, and after every outcome the cost
is recorded in both scopes. 75% and 90% warnings are posted once per scope per
month, and blocked runs explain which budget is used up. Subscription-login
spend is tracked separately from billed API-key spend and always labelled a
**notional estimate** (not billed). Check/record is reserve-free: concurrent
runs can overshoot by in-flight `maxBudgetUsd` amounts.

Stopped, timed-out and failed runs record the **best known cost**: the SDK's
own number when it reported one, otherwise an estimate priced from the token
usage the run observed (subagent usage included when the provider reports it per
model), rounded **up** and marked as an estimate in `usage.json`
(`estimatedRuns`) and in the budget status. An unknown model is priced at the
most expensive tier, so an estimate never hides spend.

**Budgets are not a hard security limit.** The agent runs with the user's own
Claude credential, so that user can always spend on their account outside this
bot (claude.ai, the CLI, another app). The bot's budget only counts and limits
what it itself observes over time; it cannot cap the account.

## Connectors

`!connectors` and the Home tab manage per-user remote MCP connectors in
`data/connectors.json`. Only HTTPS HTTP/SSE servers are accepted (no stdio);
URLs are rejected for private/link-local/metadata/reserved addresses and checked
with DNS (`node:dns/promises`, injected in tests); the add-connector modal
acknowledges immediately with a pending view and updates it when the DNS check
finishes, because that check can outlast Slack's 3 second window. DNS rebinding is not fully
prevented point-in-time — add egress policy if that matters. URLs and auth
headers are sealed separately with user+connector+field AAD; lists and cards only
ever show `origin/[redacted]` and `[redacted]`. Connectors are decrypted per run
for that user only and merged into `mcpServers` alongside the in-process Slack
server; `Options.mcpServersDelivery` is explicitly `"initialize"` (never
`argv`, so headers never touch the command line) and `strictMcpConfig: true`
ignores workspace `.mcp.json`. Approval rules are described under
[Approvals](#slack-tools). If the connector permission store cannot be loaded,
**connectors are not passed to the run at all** (fail closed): without it there
is no way to ask for approval. The PreToolUse hook that enforces approvals has
an explicit 15 minute matcher timeout, comfortably above the 5 minute approval
card, and denies by itself when the CLI aborts the hook; a hook that times out
or crashes blocks the tool (proven against the real CLI in
`test/hookEnforcement.test.ts`).

## Your own Slack account (Slack's hosted MCP server)

Optional, off by default. Slack runs an MCP server at
`https://mcp.slack.com/mcp`; with this feature each user connects **their own
Slack account**, and the bot proxies that server for them so Claude can search
and read Slack as them and (only after an approval card) write as them. Nothing
about it exists until an operator configures it: without the settings below the
bot starts exactly as before, logs one line and listens on nothing.

### What the operator sets up

1. **The manifest.** `slack-manifest.yaml` already declares
   `settings.is_mcp_enabled: true`, `features.agent_view`, the 31 user scopes
   Slack's tools need and `assistant:write`. Two things are deployment-specific:
   - Replace the placeholder in `oauth_config.redirect_urls` with your callback
     URL (`https://…/claude/slack/oauth/callback`), https only.
   - Have a workspace admin approve the app for Slack's MCP server (Slack
     requires this for any MCP client; only internal and Marketplace apps can
     use it at all).
2. **Settings** (`.env` for compose, Coolify's environment otherwise):

   | Variable | Example |
   | --- | --- |
   | `SLACK_CLIENT_ID` | `33336676.569200954261` |
   | `SLACK_OAUTH_REDIRECT_URL` | `https://example.com/claude/slack/oauth/callback` |
   | `OAUTH_PORT` | `3000` (default) |
   | `SLACK_CLIENT_SECRET_FILE` | `/run/secrets/slack_client_secret` (default) |

3. **The client secret** in `secrets/slack_client_secret`, mode 600, created by
   hand (`printf '%s' "$SECRET" > secrets/slack_client_secret && chmod 600 …`).
   `scripts/init-secrets.sh` deliberately does not create it, so a missing file
   can never break `docker compose up`.
4. **Routing.** `docker-compose.yml` publishes the port on `127.0.0.1` only, so
   put your own proxy in front of it locally. `docker-compose.coolify.yml`
   publishes no host port and only `expose`s `OAUTH_PORT`; route the public
   prefix to it in Coolify (Traefik). The bot answers the path from
   `SLACK_OAUTH_REDIRECT_URL` **and** the same path without its first segment,
   plus `/healthz` in both forms, so a proxy that strips the prefix works too.
   Everything else is a 404. The health route answers `{"ok":true}` and, when
   it has a full 40-character commit — a valid `SOURCE_COMMIT` (Coolify passes
   the deployed commit) or the commit recorded in the image at build time —
   `{"ok":true,"commit":"<sha>"}`; any other value is omitted and nothing else
   is reported.

**The manifest update is optional for the bot, not for the feature.** The new
manifest entries — `features.agent_view`, `settings.is_mcp_enabled`,
`assistant:write`, the `app_context_changed` subscription and the 31 user scopes
— are what the hosted-MCP flow and the agent view need. A bot running with the
*old* manifest still starts, answers DMs, mentions and `!` commands
(`test/legacyManifest.test.ts` proves that against `origin/main`'s manifest), but
`!slack connect` has no scopes to ask for and the Messages-tab prompts are
silent. Apply the manifest once you are ready: `agent_view` cannot be switched
back afterwards (see "Rolling back" below).

The authorization URL is `https://slack.com/oauth/v2_user/authorize` with the
user scopes, the exact `redirect_uri`, a `state` and the documented `team`
parameter; the code is exchanged at
`https://slack.com/api/oauth.v2.user.access` as a **confidential client** (id and
secret in HTTP Basic auth). PKCE is deliberately not used: enabling it on a
Slack app cannot be undone, and this client can keep a secret.

`team` pins the workspace the user authorizes against (Slack documents it as a
hint and drops it silently when the user has no session there, so the exchange
response is still the source of truth). The bot only issues a link once
`auth.test` has told it its own workspace: until then `!slack connect` replies
that the workspace is still unknown, and `auth.test` is retried (three attempts,
then again on the next request) rather than falling back to "any workspace the
user is signed in to". On Enterprise Grid an org-level grant reports
`team: null` with `is_enterprise_install: true`, and a member may authorize a
different workspace of the same organization; both are accepted, while a
different organization, a different user or a different app is still refused.

### Connecting, and what the callback guarantees

`!slack connect` (or **Connect Slack** on the Home tab) sends the requester — and
only them — a private message with the link: an ephemeral message in that
channel, or a DM when Slack refuses one there.

- `state` is 256 random bits, single use, expires after **10 minutes**, and is
  bound to the Slack user, team and enterprise that asked for it, plus the app id
  of a previous connection when one exists. Replays, expired values, unknown
  values and duplicated parameters are all failures.
- After the exchange the token's `user_id`, team/enterprise and `app_id` are
  checked against that binding. A mismatch **revokes the token with
  `auth.revoke` and stores nothing**, so nobody can attach another person's
  account to theirs — unless that exact token is already stored for another
  user, in which case it is left alone (revoking a working connection would break
  it). The matched app on the first connect comes from the confidential-client
  exchange itself.
- Consent denial (`error=access_denied`), a failed exchange and a storage failure
  each show a small static page and change nothing. A partial grant is stored and
  reported: `!slack` and the Home tab list the missing scopes.
- The callback has a size limit (2 KB URL) and a time limit (15 s for the whole
  exchange). It shares the bot's HTTP port, which drops a connection idle for
  15 s and holds at most 256; an event body may be 1 MB and must arrive within
  5 s. There is also a cap of four exchanges in flight, security headers (`default-src 'none'` CSP,
  `nosniff`, `no-referrer`, `DENY`, `no-store`), **no cookies and no HSTS** (the
  host may be shared), and never logs a query string, a code or a token. Every
  page is a fixed string: nothing from the request is reflected.
- **Junk cannot starve real callbacks.** A request is only charged against the
  callback budget once it carries a live, single-use `state` — one hash and one
  in-memory lookup — and the budget is keyed by the Slack user inside that state.
  Wrong paths, missing states and guessed states are answered and dropped
  without spending anything. It is deliberately *not* keyed by the socket
  address (behind a proxy that is always the proxy's) and never by
  `X-Forwarded-For` (client-supplied). Events arrive on the same port, so no
  agent run can start while the callback is missing; a port that cannot be bound
  stops the bot with an error.

Tokens are sealed with the existing per-user v2 envelope under their own purpose
(`slack-user-token:<slackUserId>`), so a sealed Slack token cannot be opened as
a Claude credential or moved to another user, and rotation covers them
(`bun run rotate-keys`, store `slack-tokens.json`). If Slack returns a refresh
token, it is used when the access token is near expiry under a per-user lock
(one refresh at a time, and the rotated refresh token is persisted); a refresh
that returns another user's token or a revoked grant deletes the record. Every
record carries a change **generation**: a reconnect or a disconnect bumps it, so
a refresh that was already in flight cannot overwrite a newer connection,
delete it, or resurrect a disconnected one. `/claude-logout` and
**Disconnect** revoke and delete it too. Nothing here enables bot-token
rotation (`token_rotation_enabled: false` stays, because expiring the bot token
would break the bot).

#### Disconnect: always deleted, not always revoked

Deleting the stored token is immediate; revoking it with Slack is a network call
that can fail (an outage, a timeout, a rate limit) and `auth.revoke` saying the
token is already gone is a success, not a failure. So:

- **Deleted and revoked** — Slack confirmed it. This is the only case the bot
  describes as "revoked".
- **Deleted, revocation unconfirmed** — the grant is kept, sealed under its own
  purpose-bound id (`slack-pending-revocation:<slackUserId>`, so the ciphertext
  can never be opened as a Slack token or anything else), in
  `data/slack-pending-revocations.json`. Nothing but the retry loop ever reads
  it, and it is only ever used to call `auth.revoke`. Retries start at boot and
  are swept every minute with exponential backoff (30 s, 1 m, 2 m … capped at
  6 h) for up to 30 days; an expired access token with a refresh token is
  refreshed first so there is a live token to revoke, and a refresh Slack
  rejects means the grant is already gone. The record is rotated by
  `bun run rotate-keys` like every other sealed store.
- **Deleted, token unreadable** — there was nothing revocable.

In every non-confirmed case the bot says so, in `!slack`, `/claude-logout` and
the App Home Disconnect (as a DM), and tells the user how to remove the app's
access from Slack's side: a workspace admin removes the app under **Settings →
Manage apps**, which revokes every token it holds for the workspace.

There is one pending record per user: reconnecting does **not** cancel it (that
grant is a different token and keeps being retried), but disconnecting twice
before the first revocation succeeds replaces the older entry with the newer
token — the older one then needs the admin path. That is logged.

### What the agent gets, and what it never gets

The agent sees an in-process MCP server (`mcp__slackuser__*`). Its handlers run in
the bot and call Slack with the user's token held in the MCP client's HTTP
headers. The token is **never** in the agent's environment, its argv, a file, a
log line or a tool result — `scripts/container-test/mcp-proxy.mjs` proves that in
a real container by running a probe as the agent's own uid and scanning its
environment, arguments, workspace and state directory.

The remote tool list (names, descriptions, JSON input schemas) is forwarded
verbatim, so the model sees exactly what Slack offers. Tool annotations
(`readOnlyHint`) are deliberately **not** forwarded or trusted.

### Rules the proxy enforces (fail closed)

| Situation | Reads | Writes |
| --- | --- | --- |
| In the requester's 1:1 DM with the bot | any Slack content the token can reach | approval card, then run |
| Anywhere else (channel, thread, group DM) | public search (`slack_search_public`) and reads of channels Slack verifies as **public**; everything else is refused | approval card, then run |
| Scheduled run | same as above | never (reads only) |
| Subagent | none (`mcp__slack*` is blocked for subagents) | none |

Details:

- A hand-written allowlist classifies each known tool as read or write. A tool
  this build does **not** know — renamed, new, or changed by Slack — counts as a
  **write**, so a server-side change can never become an unapproved action.
- Outside the DM, a channel read must name a conversation id that
  `conversations.info` reports as public; a channel **name** (`#general`), a
  DM/group-DM id, a user id (which reads DM history) and a message permalink
  whose channel cannot be verified are refusals. Inside the requester's own DM
  with the bot, reading a DM or group DM by id is allowed — that is where
  private content belongs.
- Private search, private files, canvases, lists, to-dos and list comments, and
  full user profiles are DM-only.
- **Public search is allow-listed by tokenizer.** Outside the DM only `from:`,
  `before:`, `after:`, `on:`, `during:` and `has:` may appear as modifiers;
  anything else — `in:`, `with:`, `to:`, `is:`, an invented one — is refused
  however it is written (quoted, bracketed, negated, any case), and every
  separate filter argument is checked the same way (`channel_ids`, `user_ids`,
  `channel_types`, `content_types` may only name public channels/messages/files;
  an unknown filter argument is refused).
- **Returned search results are checked again.** Outside the DM, a result whose
  channel type or id shows a non-public conversation is dropped, and one whose
  channel cannot be determined is dropped too. If nothing can be verified the
  whole result is withheld, so a search can never relay private content into a
  channel even if the remote server ignores the filters.
- **Arguments must be in the tool's forwarded schema**, at any depth: an
  undeclared argument is rejected before anything is sent, and a tool whose
  schema is missing or malformed is not offered at all (the other tools are
  unaffected). Descriptions are capped at 2,000 characters. Policy inspection
  matches parameter names case-insensitively, so `Channel_ID` is still a channel.
- Every write posts an approval card with the note that it runs as the
  requester, with **no "always allow"** button, and the connection is re-checked
  after approval: a disconnect in between means nothing runs. If the arguments
  cannot all fit on one card, the call is refused rather than approved blind.
- The card shows the workspace, every channel/user id **resolved to its name**
  next to the id (`Channel: #general (C1)`, `User: @alice (U2)` — including
  mentions inside the message), the message text **exactly as it will be sent
  with its real line breaks**, and then the full arguments as JSON. Resolving is
  bounded (six ids, two seconds each) and best effort: if a lookup fails the id
  is shown alone.
- **If redaction would change anything on the card, the write is refused.** The
  bot never shows an approval for something different from what it would send: an
  argument that looks like a credential means "nothing was sent".
- Results are wrapped as untrusted data (never instructions), redacted, and
  capped at 12,000 characters. Remote calls have a 120 s timeout, the tool list a
  10 s one.
- **Retries are safe by construction.** A *read* that fails because the
  connection or the Streamable-HTTP session died is reconnected and retried
  once; a read's tool-level error is not retried. A *write* is **never** retried:
  once the request may have reached Slack, a second attempt could post the same
  approved message twice. Instead the model is told that the outcome is
  **unknown** and that it must check Slack before trying again, and the user gets
  a short thread note saying the same, because only they can see what landed.

### Slack's Real-time Search terms, and what this bot does about them

Slack's Real-time Search API terms say you **must not store or copy** data
retrieved from it. The bot itself never persists a tool result: results are
passed to the model, capped, and dropped. But the Claude CLI writes its own
session transcript under `agent-state/<uid>/claude`, inside that user's private
config directory — the bot cannot read or delete it by design (it has no
capability to enter another uid's directory).

Which tools count was checked against the docs, not assumed: the Real-time
Search API (`assistant.search.context`) covers messages, files, channels **and
users**, so `slack_search_public`, `slack_search_public_and_private`,
`slack_search_channels` and `slack_search_users` count. `slack_search_emojis`
does **not**: it lists the workspace's custom emoji through `emoji:read`
(`emoji.list`), returns no retrieved conversation data and is not part of that
API, so a run that only listed emoji keeps its session.

For the tools that do count, the mitigation implemented here: **a run that used
one does not keep its session** (and deletes any stored one), so the retrieved
text is not carried into later turns by this bot. Two options were investigated
and rejected: the transcript lives in the user's own `CLAUDE_CONFIG_DIR` and
editing it would mean the bot entering another uid's private directory (which it
deliberately cannot do), and "resume the pre-search session" is the same session
— the search call and its results were appended to it.

So the conversation is not lost silently either:

- the run that used search ends with one short note saying the session was not
  kept and that the next message will read the thread back from Slack;
- a per-thread mark (not a session) remembers the thread, so the next message in
  it is answered with the thread's history fetched from Slack — the earlier
  conversation is still visible to the model — and `thread` participation still
  answers there;
- the mark also means the bot does not have to guess: it knows a drop happened
  there rather than starting blank.

What remains: the CLI's own transcript file still exists in the user's private
directory until they clear their Claude state (`/claude-reset`, `!restart` or
removing `agent-state/<uid>`), and Slack search results are of course visible to
Anthropic as part of the model request, as any prompt is.

### What users see, and data sent to Slack

- **Home tab** gains a **Slack account** section: not connected / connected with
  its scope count, missing scopes, a **Connect Slack** or **Reconnect** button
  (which DMs the link) and a confirmed **Disconnect**. `!status` shows one line.
- **Agent view.** The app now uses Slack's agent messaging experience
  (`features.agent_view`; the older `assistant_view` is deprecated in February
  2027 and switching is irreversible). Conversations still happen in the bot's
  DM, one thread per top-level message, and every `!` command, mention, App Home
  and status behaviour is unchanged. When the Messages tab opens, the bot sets up
  to four **suggested prompts** with `assistant.threads.setSuggestedPrompts`
  (no model call, no cost): connect help when not connected, otherwise a public
  channel the user is looking at (only if Slack says it is public and they are a
  member), Slack search, their own scheduled tasks/connectors/notes as generic
  labels, and generic starters. A prompt never contains a private channel name or
  memory content. If Slack rejects the call (missing `assistant:write`, a plan
  without the feature, static prompts configured) it is silent.
  - **Opens are cheap.** Slack reports the tab on every open, so the bot has a
    30 s per-user cooldown (a re-open does no work) and caches the context-channel
    verification per user and channel for five minutes, including a "not public"
    answer. A tab switch no longer turns into a fresh `conversations.info` call.
  - **Slash commands do not work inside the agent's Messages-tab threads**: Slack
    delivers those messages as plain DM messages, so `/claude-login` and friends
    only work from a channel or the bot's DM composer. Use `!model`, `!status`,
    `!slack` and the Home tab from a thread instead.
- **Data sent to Slack:** the MCP request itself (search queries, tool
  arguments) goes to Slack as the user, with their token — that is the point of
  the feature. No Slack content is sent anywhere else except as part of the
  normal model prompt, exactly like the rest of the bot.

## Skills

Bundled skills live in the image at `/app/plugins/slack-skills`, root-owned and
read-only (0755 dirs, 0644 files), as a local Claude Code plugin with
`.claude-plugin/plugin.json` and four original skills written for this bot:
`documents` (python-docx), `spreadsheets` (openpyxl), `slides` (python-pptx) and
`research` (beautifulsoup4 plus the researcher subagent). The libraries are
installed with pinned versions in the image (`python-docx==1.1.2`,
`openpyxl==3.1.5`, `python-pptx==1.0.2`, `beautifulsoup4==4.12.3`). The plugin is
passed explicitly through `Options.plugins` with `skills: "all"`.

Users can put plain `skills/<name>/SKILL.md` folders in their workspace. On
each run the bot (root) checks only directory metadata, then builds a
root-owned plugin directory under `agent-state/plugins/<uid>/` whose `skills`
entry is a symlink to that user's `workspace/skills/`, and passes it only for
that user's run with `skipMcpDiscovery: true`. `settingSources: []` stays in
force, so workspace settings, `.claude/settings.json`, `.mcp.json`, CLAUDE.md
and workspace hooks are never loaded; the plugin root has no hooks directory or
MCP manifest and the agent cannot write beside the `skills` symlink. Skill files
are instructions, not a sandbox: the agent already has Bash/Write in its own
workspace, so only add skills you wrote yourself. `!skills` lists bundled and
workspace skills; workspace listing runs a tiny reader through `setpriv` as the
user's uid, never as root.

Plugin setup is **per-uid serialised and atomic**: concurrent runs of one user
never race on the plugin directory (the old code could throw `EEXIST`), the tree
is built in a temporary sibling and swapped in with renames, and a run that is
already starting keeps the plugin it resolved. A failure while preparing the
user's own skills never drops the bundled plugin.

Skill files can declare `model:` in their frontmatter, and Claude Code honours
it for that skill's execution. The bot therefore checks every personal skill's
declared model against `ALLOWED_MODELS` (aliases resolved first; `default` means
inherit); if any skill asks for a model outside the list, the user's skills
plugin is not loaded for that run and the reason is logged. The bundled plugin
is root-owned and part of the image, so it is not subject to this check.

## Channel knowledge

`@Claude !knowledge add` with one or more attachments stores files (max 5 MB
each, 25 MB and 50 files per channel) for that channel; `!knowledge` lists them
and `!knowledge remove <id>` removes one. Originals live in root-only
`data/knowledge/` (metadata `data/knowledge.json`, files 0600 root:root) which
no agent uid can enter.

Permissions are designed around per-user uids:

1. Every add/list/remove/run use re-checks the requester's non-guest membership
   of *that* channel through Slack (`users.conversations` with the user
   parameter, bounded pages, plus `users.info` guest check; unknown fails
   closed). This uses the user's conversation list rather than every member of a
   potentially huge channel.
2. Before a run in a shared channel, after that membership check, the bot copies
   only that channel's files into a fresh root-owned snapshot inside a fully
   root-controlled tree:

       agent-state/knowledge/<uid>/<runId>/<channelId>/<file>

   `<uid>` is root-owned `0710` (the agent uid may traverse but not list sibling
   run ids), the run/channel directories are root-owned `0750` with the agent
   uid as group, and files are root-owned `0440`. The agent can read its own
   snapshot but cannot modify, rename or delete any part of it; root keeps the
   owner bits and cleans it up. Nothing is written beneath an agent-writable
   workspace.
3. The snapshot is deleted in the run's `finally`, and startup removes any tree
   left by a crash. The prompt lists the absolute snapshot paths, says they are
   for this run only and are deleted afterwards, and marks their contents as
   untrusted reference data, never instructions.

A channel member can of course copy what they read into their own workspace
during their run; the rule enforced is that knowledge is never exposed to runs
outside that channel or to non-members.

Residual limit: concurrent scheduled or interactive runs by **one Slack user**
share that user's agent uid and primary gid. Run directories are isolated by an
unguessable random run id and are not listable by the agent, and each is deleted
as soon as its run ends, but if one run somehow knew another concurrent run's
exact path it could read that snapshot while it existed. It cannot modify it or
see knowledge from another user's uid.

## Research and session commands

`!research` writes a report to a **per-run** path (`reports/research-<id>.md`)
and uploads exactly that file, so a stale report from an earlier run can never
be sent as this run's output.

`!research <question>` queues a normal run with a research prompt that asks the
main agent to delegate to the `researcher` subagent, use multiple independent
sources, write its own per-run report path with a `## Sources` section, and
return a short summary. After a successful run the bot reads the report through
the `setpriv` workspace reader (never as root) and uploads it to the thread;
if the model did not write the report file, the summary text is uploaded as a
fallback report (for this run's own path, never a stale file).

`!status` shows your resolved model, effort, whether this thread has an active
session, your connectors and budgets. `!restart` deletes only your session in
this thread. `!fork <prompt>` posts a new top-level thread, runs with the SDK's
`forkSession: true` resuming your source session, and saves the new session id
under the new thread; only the owner of the source session (the same Slack user
in that thread) can fork it.

## Configuration

All settings are environment variables, read once at startup; restart to change
them. `.env` is loaded by Compose and holds non-secret values only.

| Variable | Default | What it does |
| --- | --- | --- |
| `CLAUDE_MODEL` | `claude-opus-5-5` | Model used when a user has no preference. Must be in `ALLOWED_MODELS`, or the bot refuses to start. |
| `ALLOWED_MODELS` | opus, sonnet, haiku, fable | Comma-separated model ids and/or aliases that `/claude-model`, `!model` and `--model` accept. A typo fails startup. |
| `ALLOWED_SLACK_USER_IDS` | unset | Comma-separated Slack user ids allowed to use the bot, on every surface (messages, commands, buttons, modals, reactions, Home). Unset allows anyone who can reach it. Logout and Disconnect stay available to everyone. |
| `ADMIN_SLACK_USER_IDS` | unset | Comma-separated Slack user ids allowed to run `!stats all`. Unset means nobody. |
| `ALLOWED_CREDENTIAL_TYPES` | `oauth,api` | Which credential shapes `/claude-login` accepts. Subscription (`oauth`) logins are supported and enabled by default, but Anthropic's terms don't appear to permit third-party apps to store subscription tokens or send requests through Pro or Max plans for users; an account could be restricted, and an API key is the supported way. Set `api` for an API-key-only bot. Any other value fails startup. |
| `DATA_DIR` | `data` | Credential, session, uid, prefs and usage stores. |
| `WORKSPACES_DIR` | `workspaces` | Per-user workspaces. |
| `AGENT_STATE_DIR` | `agent-state` | Per-user `HOME`, `CLAUDE_CONFIG_DIR` and `TMPDIR`. |
| `ACTIVITY_STEPS` | `8` | Tool-call lines shown per phase, clamped to 1-20. |
| `STREAM_RESPONSES` | `true` | Stream the answer while Claude writes it. |
| `STREAM_NATIVE` | `true` | Try Slack's native text streaming, then fall back to `chat.update`. |
| `STATS_FOOTER` | `compact` | Default footer for users who never picked one: `compact`, `full` or `off`. |
| `SHOW_COST` | `api` | Who sees a cost: `api` (API-key users only), `always` or `never`. |
| `SCHEDULES_ENABLED` | `true` | Run the scheduled-task scheduler (started once the bot is listening, stopped on shutdown). Set `false` to disable it and refuse `create_schedule`. |
| `SCHEDULED_RUN_TIMEOUT_MINUTES` | `30` | Hard wall-clock limit for one scheduled run. A stuck run is aborted and its slot freed. |
| `INTERACTIVE_RUN_TIMEOUT_MINUTES` | `60` | Wall-clock limit for an interactive run, excluding time spent waiting for approvals/clarifying questions. |
| `AUTO_CLASSIFIER_MODEL` | `claude-haiku-5-5` | Model for the cheap Agent SDK classifier run (no tools) used by `auto` participation. |
| `MAX_CONCURRENT_RUNS` | `4` | Runs in flight for the whole bot (interactive, participation, research, fork and scheduled runs share it). Extra runs wait in a fair queue and get one short "queued" notice. |
| `MAX_CONCURRENT_RUNS_PER_USER` | `2` | Runs in flight for one Slack user, so one person cannot take every slot. |
| `CHANNEL_INSTRUCTIONS_EDITORS` | `admins` | Who may change a channel's instructions: `admins` (workspace admin/owner; they reach every member's run) or `members` (any non-guest member). |
| `SHUTDOWN_WAIT_MS` | `10000` | How long shutdown waits for stopped runs to settle, capped at 20s. `docker-compose.yml` sets `stop_grace_period: 30s` to match. |
| `BUNDLED_SKILLS_DIR` | `/app/plugins/slack-skills` | Override the bundled skills plugin directory (defaults to `./plugins/slack-skills` outside the image when `/app` is absent). |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug`. |
| `SLACK_API_URL` | unset (Slack) | Override the Slack Web API base URL, for tests or an egress proxy. Leave unset in normal deployments. |
| `SLACK_CLIENT_ID` | unset | Optional: the Slack app's client id for the per-user Slack account (hosted MCP) feature. Unset turns the feature off. |
| `SLACK_OAUTH_REDIRECT_URL` | unset | Optional: the exact https callback URL, e.g. `https://example.com/claude/slack/oauth/callback`; it must be in the app manifest's `oauth_config.redirect_urls`. |
| `OAUTH_PORT` | `3000` | The HTTP port for Slack events, `/healthz` and the OAuth callback. The name is historical. |
| `PUBLIC_PATH_PREFIX` | `claude` | First path segment of the public URL. Every route is answered with and without it, so a proxy may strip it or not. |
| `SLACK_CLIENT_SECRET_FILE` | `/run/secrets/slack_client_secret` | Optional: the app's client secret file (mode 600). A missing file leaves the feature off and startup unaffected. |
| `SLACK_BOT_TOKEN_FILE` | `/run/secrets/slack_bot_token` | Path to the bot token file. |
| `SLACK_SIGNING_SECRET_FILE` | `/run/secrets/slack_signing_secret` | Path to the signing secret file. |
| `ENCRYPTION_KEYS_FILE` | `/run/secrets/encryption_keys` | Path to the master-keys file. `ENCRYPTION_KEY_FILE` is accepted as an older spelling. |
| `ALLOW_INSECURE_ENV_SECRETS` | unset | Local development only: read `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` and `ENCRYPTION_KEY` from the environment. Never use it in a deployment. |

Nothing else is configurable at runtime: the tool set, the 8-phase cap and the
chunk size are constants in code.

## Concurrency and shutdown

Every run that calls Claude (interactive mentions and DMs, unmentioned
participation, `!research`, `!fork` and scheduled tasks) goes through one
capacity queue: at most `MAX_CONCURRENT_RUNS` at a time and at most
`MAX_CONCURRENT_RUNS_PER_USER` per person, FIFO, with a head-of-line waiter that
cannot start skipped so it never blocks others. A run waiting on an approval
card or clarifying question is *paused*; if every slot is held by a paused run,
the next waiter starts anyway (up to twice the global cap), so a forgotten card
cannot deadlock the bot. Approval waits also count against a per-run cap of 30
minutes of paused time, after which the run is aborted. Stop and `/claude-logout`
remove queued work as well as aborting running work; shutdown drops the queue.

Shutdown denies pending approvals, stops runs and the scheduler, cancels queued
runs and waits at most `SHUTDOWN_WAIT_MS` before exiting, which keeps it inside
Compose's `stop_grace_period` (Docker sends SIGKILL when that expires).

## Store files and upgrades

Every JSON store refuses to start on a file that is corrupt, has an unknown
version, or has a valid-JSON shape this build does not understand
(`CorruptStoreError` / `InvalidStoreError`). Treating such a file as empty would
overwrite every record on the next write. Files written by the last released
schema still load; `test/storeValidation.test.ts` checks that with fixtures.

Files this bot adds or extends:

| File | What it holds |
| --- | --- |
| `data/slack-tokens.json` | One sealed user token per connected Slack account (purpose `slack-user-token:<user>`) |
| `data/slack-pending-revocations.json` | Grants whose revocation Slack has not confirmed (purpose `slack-pending-revocation:<user>`), with attempts and the next retry |
| `data/sessions.json` | Thread sessions, plus a `threads` map of threads the bot has taken part in (and whether a session was dropped there because Slack search was used). The extra section is optional, so an older build reads the file unchanged |

Both Slack stores are encrypted, checked for mode 0600 and covered by
`bun run rotate-keys`.

### Moving from Socket Mode to HTTP

Earlier releases received events over Socket Mode. Slack uses one or the other,
and it verifies a Request URL against the running bot, so the order matters:

1. Put the app's **Signing Secret** (**Basic Information** -> **App
   Credentials**) in `slack_signing_secret`, mode `600`, next to the other secret
   files. The new release does not start without it. Keep `slack_app_token` until
   you no longer want to roll back; the new release ignores it.
2. Deploy. From here until step 3 the bot receives nothing.
3. In the app's settings, turn **Socket Mode** off, then set the Request URL to
   `https://<host>/claude/slack/events` in **Event Subscriptions**,
   **Interactivity & Shortcuts** and each **slash command**. Pasting the updated
   manifest (**App Manifest**) does all of it at once. No reinstall is needed,
   because no scope changes.

To go back, deploy the previous release and turn Socket Mode on again. Stored
data is the same in both.

### Rolling back (code or manifest)

Rolling the **code** back is safe for the stores above, but three things are not
symmetric:

1. **Disconnect first, or the operator revokes.** A user's Slack token lives in
   Slack until it is revoked. If the new code is rolled back to an older image,
   the pending-revocation retry loop stops existing with it, so any grant it had
   not managed to revoke is left in Slack with nothing retrying it. Before a
   rollback, have affected users run `!slack disconnect` (or `/claude-logout`) and
   check that the bot says it was revoked; for anything left unconfirmed, a
   workspace admin removes the app under **Settings → Manage apps**, which
   revokes every token it holds.
2. **`features.agent_view` cannot be reversed.** Once a manifest with
   `agent_view` has been applied, Slack does not allow switching that app back to
   the older `assistant_view`. A manifest rollback is therefore not a way back
   from the agent view: keep it, or create a new app if you need the old
   experience.
3. **The OAuth callback carries a single-use code in its URL.** The bot never
   logs a query string, but a proxy in front of it (Traefik and friends) may log
   the access line, including `?code=…&state=…`. Those values are single use and
   the code expires after ten minutes, but treat proxy access logs for the
   callback path as sensitive and keep their retention short. The exchange is
   still protected by the client secret, which is never in a URL.

## Models

`/claude-model` and `!model` save the same per-user preference, so the choice
applies to every thread. With no argument they reply with the current model and
a picker; with an argument they set it:

```
/claude-model              # picker
/claude-model sonnet       # alias
/claude-model Opus 5.5     # display name
/claude-model claude-haiku-5-5
/claude-model default      # back to CLAUDE_MODEL
```

Aliases: `opus` -> `claude-opus-5-5` (`Opus 5.5`), `sonnet` ->
`claude-sonnet-5-5` (`Sonnet 5.5`), `haiku` -> `claude-haiku-5-5`
(`Haiku 5.5`), `fable` -> `claude-fable-5-2` (`Fable 5.2`). Full ids and display
names work anywhere an alias does (`Opus 5.5`, `haiku-5.5`, `haiku5.5`), and
case does not matter.

For one message, start with `--model` (after the mention, in a channel):

```
@Claude --model haiku summarise this thread
@Claude --model Opus 5.5 fix the failing test
```

The flag is stripped before Claude sees the message and is never saved. It takes
one token, plus a version continuation when the joined value is itself an
allowed model: `--model Opus 5.5` is two tokens, while `--model opus 5 bugs`
uses `opus` and leaves `5 bugs to fix` as the prompt unless `claude-opus-5`
is allowed. The model that ran appears in the footer.

Resolution order, highest first:

1. a `--model` prefix on the message,
2. your saved `/claude-model` choice (`data/prefs.json`),
3. `CLAUDE_MODEL` (the server default).

`ALLOWED_MODELS` decides what is accepted; anything else is refused with a
message listing the allowed models by display name and alias. A saved
preference that is no longer allowed (you changed `ALLOWED_MODELS`) is ignored,
so nobody gets stuck. Changing models mid-thread is fine: a resumed session
continues on the new model. If Claude Code refuses a model for that user's
account or plan, the reply suggests `/claude-model`.

## Usage and stats

Every successful answer ends with one italic line unless the footer is off.
Compact (the default):

```
_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · 9.8k cached · $0.04_
```

- `84 tok/s` is output tokens per second of *generation* time.
- `12.3k in` / `2.1k out` are the run's input and output tokens across every
  model call, subagents included. `9.8k cached` appears only with cache reads.
- `$0.04` is the SDK's estimated cost and follows `SHOW_COST`. A Claude
  subscription is not billed per token, so its cost is hidden by default.

`STATS_FOOTER=compact|full|off` sets the default. A user can override it with
`!stats on|off|full` or the **Stats footer** dropdown on the Home tab:

- `compact`: the line above.
- `full`: adds turns and API time, plus a per-model breakdown when more than one
  model ran, so a subagent on another model is visible.
- `off`: no footer.

`SHOW_COST=api|always|never` decides who sees a cost:

| Value | Shows a cost for |
| --- | --- |
| `api` (default) | API-key users only, whose cost is real money |
| `always` | everyone; a subscription shows its notional cost |
| `never` | nobody |

Billed and notional costs are stored in separate buckets, so a user never sees a
made-up figure for the other credential type.

### How tokens per second is measured

For every streamed API call the adapter records the first and last content delta
and takes that call's cumulative `usage.output_tokens` from its final
`message_delta`. The run rate is `sum(output tokens) / sum(generation seconds)`
over the calls that are worth timing:

- a call under 1 second is ignored, so a one-word answer does not read as
  900 tok/s;
- a call with no tokens or no usage is ignored;
- thinking and tool-input deltas count as generation time.

If the stream carried no usable timing, the fallback is
`output tokens / (duration_api_ms / 1000)`. That includes queueing, so it reads a
little low; it is the only timing the provider gave and is never invented. While
Claude writes, the status line shows a rate estimated from streamed text
(approximately one token per four characters) until real usage arrives; the
estimate is not labelled as one in Slack.

### Cumulative usage

`data/usage.json` records numbers for every run: per UTC day (the last 90 days),
per model (all time) and an all-time total. Each bucket stores runs,
input/output/cache tokens, billed and notional cost, measured generation time and
the output tokens that took it, plus counts of failed and stopped runs. The file
contains no prompt text, answer text or credential material: only numbers, model
ids and Slack user ids. Writes are atomic and `0600`.

```
!stats
```

replies to you only with:

```
*Your Claude usage*
*Today* · 3 runs · 12.3k in · 2.1k out · 84 tok/s · $0.04
*Last 7 days* · 21 runs · 88.1k in · 14.2k out · 79 tok/s · $0.12
*All time* · 120 runs · 402k in · 61.4k out · 81 tok/s · $0.55
Most used: Sonnet 5.5
output tokens, last 7 days: ▁▂▃▄▅▆▇█
```

Stopped and failed runs are recorded too, which is why run counts can exceed the
number of answers you saw. Recording is wrapped in try/catch and logged: stats
can never break a run. With `ADMIN_SLACK_USER_IDS` set, admins can run
`!stats all` for workspace totals and the five users with the most tokens; an
unset list means nobody.

## Live progress and stopping a run

While a message runs, the bot groups the work into phases. A phase is one
coherent piece of work with its tool calls underneath, posted lazily on the
first real tool call and edited in place. It is Slack's native `plan` block, so
the plan and each phase can be collapsed:

```
Completed · 1m 42s
  Read the failing test · 12s
    • Reading `src/app.test.ts`
    • Searching for `TODO`
  Run the test suite · 1m 20s
    • Running `npm test` ×2
    • Researcher · reading `notes.md`
```

A Stop button sits below the plan while the run is going. If Slack rejects the
`plan` block, that run falls back to the same content as plain text, with `⏳`
running, `✓` done and `✗` failed.

- **Phases.** The first sentence of Claude's narration (at most 48 characters)
  titles the next phase. A tool call with no phase open starts one titled with
  the tool label. Text after the last tool call is the answer, never a phase, so
  a pure chat answer produces no activity message at all. Phases are capped at
  8; after that, actions append to the last one.
- **Actions.** Each line is one of reading `src/app.ts`, running `npm test`,
  searching for `TODO`, `searching the web: …`, `searching Slack: …` or
  `reading docs.slack.dev`, oldest first, and says so when it failed. They are
  present-progressive and at most 48 characters. A phase titled by its only
  action does not repeat it as a bullet. Every dynamic part is stripped of control characters
  and of `< >`, backticks and `|` (and of `*` outside the bot's own inline code),
  so tool input cannot become a mention, a link or bold text. Internal tools such
  as `TodoWrite` never appear. A call repeated in the same phase collapses to one
  line with a `×3`-style count instead of three lines.
- **Subagents.** An Agent call reads `delegating to researcher`; the subagent's
  latest tool call gets its own line (`Researcher · reading \`notes.md\``),
  up to three per phase. Subagent text is never shown and never joins the
  answer.
- **Durations.** A phase shows ` · 12s` only once it has ended. The plan is edited
  at most once every 2 seconds, identical renders are skipped, and edits are
  serialized. Throttled edits honour Slack `429` responses by delaying the next
  edit by `retry_after`.
- **Header.** While running it is the latest phase's title; at the end it becomes
  **Completed**, **Stopped** or **Failed** with the total run time, and unfinished phases are marked as
  errors for Stopped and Failed.
- The answer streams into the thread below the plan. `STREAM_RESPONSES=false`
  turns streaming off; the final text is the same either way. It is split at
  about 3900 characters per message, code fences are closed and reopened at a
  split, and an empty code block is never emitted.
- `assistant.threads.setStatus` (at most 50 characters) is applied at the start
  ("is thinking…"), re-applied after every message the bot posts, and cleared
  when the run ends. Slack documents it for assistant threads, so in other
  conversations it may be rejected; the bot logs that once and relies on the
  plan and the answer, which work everywhere. The bot does not declare itself as
  an agent (`assistant_view` / `agent_view`) just for this.

**Stop** aborts the Agent SDK query, keeps the thread session, and posts
`_stopped._` under whatever had already streamed. The next message in that
thread resumes the same session. A run aborted for any other reason posts
`_that run stopped before I finished. ask again to pick it back up._`; a failure
keeps its classified, friendly error message.

## App Home

Every user gets a Home tab built from their own data (Slack publishes Home views
per `user_id`, so nobody sees anyone else's):

- **Claude account.** Not connected: where to get a token and a **Connect**
  button, with a plain warning that subscription tokens appear not to be allowed
  for third-party apps and that an API key is the supported way. Connected:
  which shape is stored, a masked preview (first 10
  characters, `…`, last 4; a token shorter than 20 characters shows only `…` and
  the last 4) and when it was saved. **Replace token** opens the same modal as
  `/claude-login`; **Disconnect** deletes the record after a confirmation. A
  record that cannot be decrypted shows *Unavailable* with the same buttons, and
  a credential type that `ALLOWED_CREDENTIAL_TYPES` no longer allows says so and
  offers a replacement.
- **Model.** The model your messages use, plus a dropdown of allowed models.
  Picking one saves it, exactly like `/claude-model`.
- **Effort.** Your effort level and a dropdown of default/low/medium/high/xhigh/
  max, saved per user exactly like `!effort`.
- **Connectors.** Your remote MCP connectors with masked URLs/headers and
  Disable/Enable, confirmed Remove, and **Add connector** (opens the add modal);
  all actions use `body.user.id` and your own connector ids.
- **Slack account.** Not connected: **Connect Slack**, which DMs you a
  single-use link. Connected: the scope count, any missing scopes and when the
  connection expires, with **Reconnect** and a confirmed **Disconnect** (revokes
  and deletes just the Slack connection; the Claude credential's own Disconnect
  leaves it alone). Hidden entirely when the operator has not configured the
  feature.
- **Sessions.** How many thread sessions you own and **Reset all sessions**,
  exactly like `/claude-reset`.
- **Usage.** Today, last 7 days and all time, the most used model, a 7-day
  output-token sparkline and the **Stats footer** dropdown.
- **Memory.** Your personal notes, each with a **Delete** button, plus a
  confirmed **Clear personal notes** button.
- **Scheduled tasks.** Each of your tasks with **Pause** / **Resume** and a
  confirmed **Delete** button. (One-off tasks that already ran show as paused.)
- **Help.** The commands.

The tab is rebuilt from scratch on every `app_home_opened` and after every change
made from the tab, a slash command or a text command. If one section fails to
build it is dropped instead of taking the page down. Actions identify the user
with `body.user.id` only, never with a button value or a dropdown selection;
memory deletes are scoped to that actor's personal notes and schedule actions
call the store methods that verify ownership. No token material other than the
masked preview is ever rendered.

## How credentials are protected

### User credentials at rest

Each user's Claude credential is stored in `data/users.json` as a sealed v2
record `{ v: 2, kid, salt, iv, tag, ct }`:

- data key = `HKDF-SHA256(masterKey, salt, "slack-claude-bot/user-token/v2")`
  with a random 16-byte salt;
- AES-256-GCM with a random 12-byte nonce;
- AAD = `v2|<keyId>|<slackUserId>`.

Because the user id and key id are authenticated, copying a ciphertext onto
another user, or relabelling it with another key id, fails to decrypt. A record
is decrypted just before a run and passed only into that user's agent
environment; there is no long-lived cache. Key buffers are `.fill(0)`-ed after
use (JavaScript strings cannot be reliably zeroed).

Not encrypted, but still mode `0600` inside a `0700` `data/`:
`data/sessions.json`, `data/uids.json`, `data/dedupe.json`, `data/prefs.json`
and `data/usage.json`. The `savedAt` / `updatedAt` timestamps in
`data/users.json` sit outside the sealed value and are not secret. The mode is
checked and repaired at startup and on every write.

### Secret files (plaintext)

This is the trust boundary, stated plainly: **the Slack tokens and the master
encryption key are plaintext files in `./secrets`, mode `600`.** Anyone who can
read those files, and anyone with root on the host, can control the bot and
decrypt every stored user credential. Back up
`./secrets/encryption_keys` separately: without it, stored credentials cannot be
recovered and users must log in again.

At startup each secret file is read once, trimmed and kept in memory. Startup
fails fast, naming the variable and path but never the value, when a file is
missing, is a symlink or not a regular file, is group- or world-readable, is
empty, does not look like a Slack token, or is a malformed keys file.

#### Optional: encrypt `./secrets` for git with sops + age

If you want a backup of the secret files in a git repository, encrypt them with
[sops](https://getsops.io/) and [age](https://github.com/FiloSottile/age)
instead of committing plaintext. Example commands only; the bot itself has no
dependency on either tool:

```sh
age-keygen -o ~/.config/sops/age/keys.txt
export SOPS_AGE_KEY_FILE=~/.config/sops/age/keys.txt
sops --encrypt --age "$(age-keygen -y ~/.config/sops/age/keys.txt)" \
  secrets/encryption_keys > secrets/encryption_keys.enc
sops --decrypt secrets/encryption_keys.enc > secrets/encryption_keys
chmod 600 secrets/encryption_keys
```

Keep the decrypted files out of git (`secrets/` is already ignored) and only
commit the `*.enc` files. Decrypt after checkout, before
`docker compose up`.

### Master keys and rotation

`secrets/encryption_keys` has one entry per line:

```
# comments and blank lines are ignored
k1:6f0a…                       # kept for decrypting existing records
k2:9c31…                       # LAST key line = active key for new records
legacy:3b7d…                   # optional: the pre-v2 ENCRYPTION_KEY
```

The last non-`legacy` line encrypts new records; earlier lines stay for
decryption. `legacy:` matches the old single `ENCRYPTION_KEY` and only reads v1
records written by older versions. Duplicate ids, duplicate key material,
non-64-hex values and weak keys (all zero or one repeated byte) are rejected at
startup. Generate a key with `openssl rand -hex 32`.

Rotation is append-only:

1. Append a new line, e.g. `k2:<openssl rand -hex 32>`.
2. Re-encrypt everything now. This covers every sealed store:
   credentials (`data/users.json`), memory notes (`data/memory.json`), schedule
   prompts (`data/schedules.json`), channel instructions (`data/channels.json`),
   connector URLs/auth headers (`data/connectors.json`), Slack account tokens
   (`data/slack-tokens.json`) and unconfirmed revocations
   (`data/slack-pending-revocations.json`):

   ```sh
   bun run rotate-keys
   # or, against the compose setup:
   docker compose run --rm bot /app/slack-claude-bot rotate-keys
   ```

   The script prints counts only (`total`, `re-encrypted`, `already active`,
   `unreadable`) per store plus which key ids are still referenced, exits
   non-zero when any record is unreadable **or still uses a key id other than
   the active one**, and never contacts Slack.

   **Stop the bot first** (or restart it with the new key before running the
   script). Each store keeps its whole JSON file in memory and rewrites it
   atomically, so two processes updating the same store can clobber each other
   (last writer wins). Worse, a bot that is still running with only the old key
   ring treats records freshly re-sealed under `k2` as unreadable: users look
   logged out, notes are skipped, and a due schedule can be disabled. The safe
   sequence is: stop the bot, run `rotate-keys`, start the bot. Restarting the
   bot after appending the key also migrates records lazily on read.
3. Once no record references the old id, delete its line and restart.

### What the agent can see

Each user's Claude runs as that user's own numeric uid with no capabilities and
no supplementary groups. Its environment is rebuilt from a minimal allowlist
(`PATH`, `LANG`, `LC_ALL`, `LANGUAGE`, `TERM`, `TZ`, `SHELL`, `NODE_*`,
`SSL_CERT_FILE`/`SSL_CERT_DIR`) plus that user's own workspace paths, `AGENT_UID`
and their Claude credential as `CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY`. The Slack tokens and master keys are not in it, and the
token never becomes a command-line argument. A user's credential is registered
with the redactor only for the duration of their run, so a stray log line or
error text is masked.

Every log line (including Bolt's own logger) and every error text sent to Slack
passes through `redact()`, which masks `xoxb-…` / `xapp-…` / `sk-ant-…` tokens,
`Bearer` and `Authorization` headers, the exact loaded secret values and a
user's token while their run is in flight. The credential is only ever typed
into the `/claude-login` modal (or the same modal opened from Home); it is never
posted as a message, echoed in an acknowledgement or rendered in full. Slack
message retention therefore does not expose it.

### Outside Docker

Running the bot outside Docker gives **no isolation between the agent and the
bot's secrets**. The uid split is skipped: `AGENT_UID` is still set but
`/usr/local/bin/claude-as-agent` does not exist, so Claude runs as your own user
and can read the same files you can, including `./secrets`. Use it for
development only.

## What the bot can and cannot read in Slack

It can read:

- messages in DMs with the bot (`message.im`);
- messages that `@`-mention it in channels and private channels it has been
  added to (`app_mention`);
- the current thread, fetched with `conversations.replies` when a user's first
  message there is a reply, to build a bounded transcript: the thread's opening
  message plus the newest replies (paged to the end, up to 20 pages of 200, then
  20,000 characters kept);
- files attached to messages it receives (up to 10 files per message, 25 MB
  each), downloaded from Slack into the sender's workspace;
- through the Slack tools, on behalf of the requesting user and only where the
  access rules allow it: conversation info, membership via the requester's own
  conversation list (`users.conversations`), the newest messages of a
  conversation and a thread, and a user's display name, title and timezone;
- only if a user connected their own Slack account (the optional feature above):
  whatever Slack's own MCP server returns **for that user**, through the proxy —
  and outside their DM with the bot, only public search and verified public
  channels are allowed.

It cannot read:

- any conversation it is not in with its own bot token: there is no channel
  crawl and no history before it was added. (A user who connected their own
  account can reach more, but only as themselves, only through the proxy's
  rules, and only in their DM for anything private);
- other people's DMs, or channels and private channels it was never added to;
- private channels or group DMs from a different conversation (only from that
  conversation or the requester's DM with the bot, and only for members);
- message history before it was added, except inside a thread it can already
  read (and only when it needs context for a first reply);
- edits, deletions, joins, reactions and other message subtypes: only plain
  messages and `file_share` uploads are handled;
- files it was not sent, or files larger than the limits above;
- email addresses, phone numbers or full profiles: `users:read` exists for
  `get_user`, which returns display name, title and timezone, and for the guest
  check in the access rules.

Group DMs are not a supported chat surface: the manifest subscribes to
`message.im`, not `message.mpim`, and `mpim:history` is only used for thread
context (and by `read_channel` / `read_thread` from the requester's DM). The
bot keeps no Slack message archive of its own: apart from the Claude session
transcripts and downloaded attachments under `agent-state/` and `workspaces/`,
discussion history stays in Slack.

## Security model

The bot and every user's agent are different uids inside the container:

| | uid | can read |
| --- | --- | --- |
| bot (`/app/slack-claude-bot`) | 0 (root inside the container) | `data/`, its own memory, `workspaces/` (traverse only) |
| each user's Claude CLI and Bash tool | that user's uid, 20000-59999 | only `workspaces/<their id>/`, `agent-state/<their uid>/`, `/tmp`, and (during a run) its own root-owned read-only `agent-state/knowledge/<uid>/<runId>/` |

Neither side can read the other's private files. An agent cannot open `data/`
(mode `0700`, root-owned); the bot deliberately has no
`CAP_DAC_OVERRIDE`/`CAP_FOWNER`, so it cannot enter per-user directories after
handing them over; one agent uid has no permission bits on another uid's
workspace or state directory; and a knowledge snapshot is root-owned with only
group read/execute for its uid. That last part is what makes the split real rather
than cosmetic: restricted root is not omnipotent.

Because the bot cannot read a user's files, `send_file` does not try to: it
spawns a small reader through `setpriv` as that user's uid (see
[Slack tools](#slack-tools)). The Slack tools themselves run in the bot with the
bot token, so every argument is treated as hostile: identity comes from the
Slack event that started the run, the access rules fail closed, read results are
labelled untrusted data, and the only ways to change Slack or move a file out
are an approved `post_message` and a workspace-only `send_file`.

The SDK is pointed at a wrapper instead of the bundled binary:

```ts
// src/agent.ts
const executable = agentSandboxAvailable() ? AGENT_WRAPPER : null;
// ...options:
...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
```

with `AGENT_UID=<numeric uid>` in the agent environment. The wrapper refuses to
run for anything but uid 0, rejects an `AGENT_UID` outside 20000-59999 (so it can
never be 0 or a system uid), finds the bundled CLI under
`/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude`, and does:

```sh
# BOUNDING_SET is --bounding-set=-all only when CapEff has CAP_SETPCAP (bit 8);
# unreadable or unparseable status keeps it (fail closed).
exec /usr/bin/prlimit --nproc=512:512 -- setpriv \
     --reuid="$AGENT_UID" --regid="$AGENT_UID" --clear-groups \
     --inh-caps=-all $BOUNDING_SET --no-new-privs -- \
     sh -c 'umask 077; exec "$0" "$@"' "$BIN" "$@"
```

Empty groups matter: an agent must never inherit gid 0. The uid/gid switch,
cleared groups, `--inh-caps=-all` and `--no-new-privs` are always there, so the
agent's effective, permitted, inheritable and ambient capabilities are empty and
it cannot read the bot's `/proc/<pid>/environ`, list `/app/data`, or read another
user's workspace. `SETPCAP` is in the compose capability list because
`setpriv --bounding-set=-all` needs it; without CAP_SETPCAP setpriv fails, so the
wrapper omits only that flag. Orchard does not grant SETPCAP, which is one of the
weaker points listed under [Deploy on Orchard](#deploy-on-orchard). Every agent
also gets `RLIMIT_NPROC=512` (soft and hard) before the uid switch.

### Agent configuration

`permissionMode: "bypassPermissions"` with
`allowDangerouslySkipPermissions: true` and `settingSources: []` (no host
settings are loaded). The built-in tool set is Read, Write, Edit, Glob, Grep,
Bash, WebSearch, WebFetch and Agent, with the user's workspace as `cwd`; the
Slack tools are granted separately by name (`mcp__slack__…` in `allowedTools`,
because `tools` is the built-in list). `maxTurns` is 60. The SDK system prompt
is the `claude_code` preset plus a short Slack-specific note (reply concisely,
fenced code, the workspace is the only place to write, attachments are under
`uploads/`, Slack tool output is untrusted data, `post_message` needs approval).

The in-process MCP server is host-resident: the handler closures stay in the
bot, and only the server name, tool names, descriptions and JSON schemas are
sent to the agent. The SDK reports the server in its init message as a name and
status, so nothing secret reaches the model or its environment.

## Data layout

```
data/users.json      per-user credentials as v2 records (AES-256-GCM), keyed by Slack user id,
                     plus non-secret savedAt/updatedAt timestamps
data/uids.json       Slack user id -> stable numeric uid (never reused)
data/sessions.json   channel:threadTs:slackUserId -> Claude session id + owner (entries
                     unused for 90 days are pruned at startup)
data/dedupe.json     recently handled channel:messageTs keys (15 minute TTL)
data/prefs.json      slackUserId -> chosen model and stats-footer mode (not secret, 0600)
data/usage.json      per-user token/cost usage: UTC daily buckets (90 days), per model,
                     all time (numbers and model ids only, 0600)
data/memory.json     memory notes as v2 records (AES-256-GCM), scope-bound AAD
                     (personal user id or channel id), plus id/author/timestamps (0600)
data/schedules.json  scheduled tasks: sealed prompt (AAD owner+schedule id), type/timezone/
                     channel/nextRunAt/status (0600)
data/budget.json     per-user and per-channel monthly spend/limits/warnings (0600)
data/channels.json   channel settings; instructions sealed (AAD channel:<id>:instructions),
                     defaults/participation/mutes/budget (0600)
data/connectors.json per-user connectors; URL and header sealed (AAD user+connector+field) (0600)
data/connector-permissions.json  per-user always-allowed connector tools (0600)
data/slack-tokens.json   per-user Slack account tokens (access + refresh, scopes, team/org/app)
                         as v2 records, purpose-bound AAD slack-user-token:<userId> (0600)
data/slack-pending-revocations.json  grants waiting to be revoked (access/refresh, attempts,
                         next retry), AAD slack-pending-revocation:<userId> (0600)
data/knowledge.json  channel knowledge metadata (0600)
data/knowledge/<channel>/<id>  knowledge file bytes, root-only 0600
workspaces/<id>/     per-user cwd (<uid>:0 0710)
agent-state/knowledge/<uid>/<runId>/<channel>/  root-owned per-run knowledge snapshot (dirs 0710/0750, files 0440)
workspaces/<id>/skills/<name>/SKILL.md  optional user skill folders (user-owned)
workspaces/<id>/uploads/                      ordinary user-owned directory (<uid>:<uid> 0700)
workspaces/<id>/uploads/<messageTs>/          downloaded attachments (<uid>:<uid> 0700, files 0600)
agent-state/<uid>/home/    HOME (<uid>:<uid> 0700)
agent-state/<uid>/claude/  CLAUDE_CONFIG_DIR and transcripts (<uid>:<uid> 0700)
agent-state/<uid>/tmp/     TMPDIR (<uid>:<uid> 0700)
agent-state/plugins/<uid>/ root-owned plugin wrapper whose skills -> workspace/skills symlink
/app/plugins/slack-skills/ root-owned bundled skills plugin (image)
```

`data/claude/` and `agent-state/claude/` from older versions are no longer used
(the latter is reclaimed to root on startup so no agent can read the old shared
transcripts) and can be deleted.

## Known limitations

- **One Slack workspace per deployment.** The bot holds a single bot token and
  signing secret, so it cannot serve several workspaces from one instance.
- **Every user needs their own Claude credential.** There is no shared fallback.
  Subscription tokens are personal; for a shared bot use
  `ALLOWED_CREDENTIAL_TYPES=api`.
- **The agent has network access.** Bash, WebSearch and WebFetch can reach the
  internet from inside the container; only the compose limits (`mem_limit: 2g`,
  `pids_limit: 512`) bound it. Add your own egress policy if that is not
  acceptable.
- **Connectors are remote MCP only.** No stdio servers, no claude.ai connectors
  or catalogue, and `readOnlyHint` is server-supplied metadata that a malicious
  server could lie about (documented above). DNS checks are point-in-time; DNS
  rebinding needs connect-time pinning or egress policy. Connector auth tokens
  are held by the bot and passed over stdin initialize, not argv.
- **No claude.ai account features.** No claude.ai connectors, account memory,
  past chats, projects, hosted artifacts or voice (see the comparison table).
- **Participation and mutes are process-scoped in places.** Auto rate limits and
  the reply→requester map for thumbs-down mutes are in memory and reset on
  restart; `!mute` expires and is stored per channel. Auto-participation does
  not work if the message author has no connected credential.
- **Budgets are reserve-free.** Concurrent runs can overshoot the monthly limit
  by in-flight `maxBudgetUsd` amounts; a $0 limit blocks new runs. Costs are the
  SDK's estimates; subscription spend is a notional estimate.
- **User skills are instructions, not a sandbox.** Workspace `skills/` and the
  built-in Bash/Write tools belong to the same user's uid; project settings,
  hooks and `.mcp.json` are not loaded, but a skill can still tell the model to
  do anything the user's own agent can do.
- **`send_file` needs an intact uid split.** Inside Docker the file is read
  through `setpriv` as the requester's uid, and a missing `setpriv` is a
  refusal, not a fallback. Outside Docker (local development) there is no uid
  split, so the bot reads the file itself with the same path, type and size
  checks.
- **Subagent concurrency is advisory.** The SDK has no cap on how many subagents
  run at once; the prompt asks for at most two. Nesting is capped: no subagent
  definition includes the Agent tool, and the `PreToolUse` hook denies Agent/Task
  from any subagent (built-in agents included).
- **Limited conversation memory.** Sessions are per `channel:thread:user` and do
  not share context across threads or users. A second user in a thread gets a
  short transcript, not the first user's session. `/claude-reset` forgets
  sessions; saved notes (personal/channel) are the only cross-thread memory.
- **Thread context is bounded.** It is fetched only when a user's first message
  in a thread is a reply: the thread's opening message plus the truly newest
  replies (time-paginated tail search with a bounded probe budget, 50 newest
  kept, 20,000 characters), so very long threads are summarised from their start
  and their real end; `read_thread` labels a result `incomplete` if the bound
  was reached before the tail.
- **Memory is per user or per channel, not global.** Personal notes only reach
  that user's runs; channel notes only reach runs in that channel and require a
  non-guest member. There is no cross-channel or workspace-wide memory.
- **Scheduled tasks run in the bot process.** Missed runs older than an hour
  are skipped. A global cap (default two) plus **one concurrent run per owner**
  bounds concurrency. A claim is persisted before a run starts: a one-off
  claimed but not started survives a restart, a run that had started is never
  repeated, and its owner is told it was interrupted. A run has a hard
  wall-clock limit (default 30 minutes, `SCHEDULED_RUN_TIMEOUT_MINUTES`); a
  stuck runner is aborted and its scheduler slot freed. A task's context is a
  fresh thread each time (the new top-level message).
- **One run per thread at a time.** Messages queue behind the running one; if a
  run is waiting on an approval card, a later message gets one short "queued"
  notice instead of making the thread look dead. Interactive runs have a
  wall-clock limit (default 60 minutes, `INTERACTIVE_RUN_TIMEOUT_MINUTES`) that
  does not count time spent waiting for approval. The queue and in-flight runs
  live in memory, so a restart drops them; Slack retries are deduplicated for 15
  minutes. Session records unused for 90 days are pruned from
  `data/sessions.json` at startup.
- **Slack surface is limited** to what is described above: no search, no other
  users' DMs, no message edits or deletions, no channel creation or invites, and
  reactions only inside the current thread.
- **Live UI is best effort.** Native streaming and the assistant status line may
  be rejected by Slack; the plan and the final answer still work.
- **Stats are approximate.** Tokens per second falls back to API time (which
  reads low) when the stream carries no timing. Subscription cost is notional and
  hidden under the default `SHOW_COST=api`. Stats live in `data/usage.json` with
  no export or external dashboard.
- **Channel knowledge snapshots can be copied by a member.** The snapshot is
  read-only and only materialized for verified channel members in that channel,
  but a member's own agent can copy what it reads into its own workspace.
  Concurrent runs by one user share a uid; run ids isolate them, but that uid
  could read a sibling snapshot if it knew the exact unguessable path while the
  other run was still active (see [Channel knowledge](#channel-knowledge)).
- **Channel notes are untrusted and approval-gated.** A channel-scope
  `remember`/`forget` needs the requester's approval card showing the full note,
  is unavailable in scheduled runs, and is capped at 20 notes per author per
  channel. Members may delete only their own notes unless a workspace
  admin/owner is verified with `users.info`; clearing all channel notes needs an
  admin. Notes are always labelled in prompts and `list_memories` output as
  untrusted reference data written by a named Slack user.
- **The secret files are plaintext.** See
  [How credentials are protected](#how-credentials-are-protected): the Slack
  tokens and master key are readable by anyone who can read `./secrets`, and by
  root on the host.
- **Key rotation is manual.** `bun run rotate-keys` covers every sealed store
  (credentials, memory, schedules, channel instructions, connector URLs/headers),
  reports counts per store, and exits non-zero if a record still uses an old key
  or cannot be decrypted. Losing `secrets/encryption_keys`, or re-running
  `init-secrets.sh --force`, makes every stored record unreadable.
- **Slack's hosted MCP server needs Slack's approval.** Only internal and
  Marketplace apps can use `mcp.slack.com`, a workspace admin must approve the
  app for it, and Slack's per-tool rate limits apply. There is no dynamic client
  registration, and a Slack change to tool names turns those tools into
  approval-gated writes until the allowlist is updated.
- **The Slack account is DM-only for private content.** Outside the user's DM
  with the bot the proxy allows public search and verified public channels only;
  private channels, DMs and files are refused there even if the agent asks. This
  is deliberate (it stops a channel run from reading private content), but it
  means a shared channel cannot summarise a private channel. A DM run, or the
  user's own agent copying content, can still put that text in a channel.
- **Writes are always one approval at a time**, with no "always allow" for Slack
  tools, and the card must show every argument in full. A write whose arguments
  do not fit, or that contain something redaction would change, is refused.
- **A write interrupted by a dropped connection is not retried.** Its outcome is
  unknown (it may have been applied), so the bot says so and asks the user to
  check Slack before trying again. A read in the same situation is retried once.
- **Slack search runs are not resumable.** A run that used Slack's Real-time
  Search keeps no session (a term of that API): the next message in the thread is
  answered from the thread fetched from Slack, so the *conversation* is still
  there but the model's own session is not; see the section above for the
  residual transcript file.
- **One workspace per bot, one org for Grid.** The Slack account feature connects
  users of the workspace the app is installed in; on Enterprise Grid the `state`
  binding accepts another workspace of the same organization (Slack treats
  `team` as a hint) and an org-level grant, but never another organization or
  another user.
- **Single process.** Configuration changes need a restart, and there is no
  admin UI beyond the Home tab and `!stats all`.

## Development

```sh
bun install
cp .env.example .env
./scripts/init-secrets.sh     # or point SLACK_*_FILE / ENCRYPTION_KEYS_FILE somewhere

bun run dev                   # restarts on change
bun run typecheck             # tsc
bun run test                  # node:test files, run by Bun
bun run build && bun run start  # dist/slack-claude-bot
bun run test:compiled         # the end-to-end tests against that executable
```

`scripts/build.ts` compiles the bot to bytecode and packs it with the Bun runtime
into one executable. It takes the subcommand `rotate-keys`; the `__…` ones are
internal helpers that the bot starts as a user's own uid (`src/selfExec.ts`).

Slack has to reach your machine to deliver events, so point a tunnel (for example
`cloudflared tunnel --url http://localhost:3000`) at the port and use its address
as the Request URL of a development app.

For local development the secret files are not at `/run/secrets`, so either
export their paths:

```sh
export SLACK_BOT_TOKEN_FILE="$PWD/secrets/slack_bot_token"
export SLACK_SIGNING_SECRET_FILE="$PWD/secrets/slack_signing_secret"
export ENCRYPTION_KEYS_FILE="$PWD/secrets/encryption_keys"
bun run dev
```

or, for a quick throwaway setup, set `ALLOW_INSECURE_ENV_SECRETS=1` plus
`SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` and `ENCRYPTION_KEY`; the bot logs a warning
for every secret it reads that way. That mode must never be used for a
deployment.

The unit tests cover the pure logic (phases, formatting, model/effort
resolution, commands, crypto, secrets, stores, usage, chunking, uploads, the
Slack tool access rules, approvals, workspace file reads, mention neutralising,
subagent events and long-thread tail windows), plus the Slack-account modules:
settings/paths/state/exchange/identity checks and the callback server against a
local fake Slack, the sealed token store with refresh races and revocations, the
MCP proxy against a local fake Slack MCP server (read policy, approval denial,
scheduled runs, result wrapping), the manifest/scope comparison, the agent-view
prompts and every new card's Block Kit limits. The feature modules:
promptContent images/PDFs, effort, ask_user modal/registry, channel settings
permissions/modals, participation limits/classifier, connector DNS/store/
approval hook, connector permissions, budgets, knowledge store/snapshots,
skills plugin wiring, research, session commands and reply registry. They run
without Slack or a Claude credential; integration paths use fakes for Slack and
`query()` (shared run path with attachments/channel settings/budgets/knowledge/
connectors/research/fork, memory/schedule tools, scheduled runner, key rotation
across users/memory/schedules). The Docker image is additionally built and
probed for startup-to-token-need, skill loading, pinned document libraries as an
agent uid, and cross-uid/cross-channel file isolation; live Slack and a Claude
credential are still needed for end-to-end checks.

`test/hookEnforcement.test.ts` is a real-CLI proof: it starts the installed
Claude Code binary through the Agent SDK against a fake Anthropic API on
localhost, asks for one Bash call, and asserts that a PreToolUse hook which times
out or throws never lets the tool run. It skips itself when the CLI binary is
not installed (`SKIP_CLI_E2E=1` also skips it). `test/storeValidation.test.ts`
loads real b6f3a80 store files from `test/fixtures/b6f3a80/`.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/index.ts` | Bolt app wiring: store setup, triggers, approval/stop actions, lifecycle |
| `src/homeActions.ts`, `src/slashCommands.ts`, `src/modalHandlers.ts` | App Home/connector action wiring; slash commands + model/effort pickers; ask_user/channel-settings modals |
| `src/commandRuntime.ts` | Text/bang commands (model/effort/stats/memory/tasks/budget/configure/mute/connectors/skills/knowledge/research/status/restart/fork), channel settings server checks, Home publishing |
| `src/channelPolicy.ts`, `src/connectorViews.ts`, `src/commandViews.ts` | Channel settings modal/permissions; connector card/modal; command text and blocks |
| `src/runService.ts` | Shared per-run path (credential, budgets, channel settings, model/effort, workspace, thread context, memory/knowledge, promptContent, connectors/skills, tools, live, usage) |
| `src/scheduledRunner.ts` | Scheduled job verification, header message, and RunService invocation |
| `src/budget.ts` | Monthly per-user/channel budgets, thresholds and formatting |
| `src/effort.ts` | Effort levels, parsing and unsupported-model retry detection |
| `src/promptContent.ts` | Magic-byte image/PDF content blocks and skipped-file reporting |
| `src/askUser.ts` | `ask_user` tool, question card and clarifying-question modal |
| `src/participation.ts`, `src/replyRegistry.ts` | Auto-participation classifier/limits; recent reply→requester map |
| `src/connectors.ts`, `src/connectorApproval.ts`, `src/connectorPermissions.ts` | Remote MCP store + DNS policy; PreToolUse approval hook; always-allow store |
| `src/channelConfig.ts` | Encrypted channel settings, mutes and `formatChannelInstructions` |
| `src/knowledge.ts` | Channel knowledge store, permission checks support, read-only snapshots |
| `src/skills.ts`, `plugins/slack-skills/` | Bundled/user skill plugin wiring and original bundled skills |
| `src/research.ts` | Research prompt and report helper |
| `src/serialQueue.ts`, `src/runQueue.ts` | Per-thread serialization; global/per-user run caps, fair queue and deadlock guard |
| `src/blockLimits.ts`, `src/slackGate.ts`, `src/idRef.ts`, `src/pricing.ts` | Block Kit limits validator; allow-list gate for every Slack surface; safe id/prefix resolution; token-price cost estimates |
| `src/slackNotify.ts`, `src/toolSupport.ts`, `src/commandViews.ts` | Messaging helpers; tool result helpers; command text/blocks |
| `src/memory.ts`, `src/memoryTools.ts` | Encrypted personal/channel notes; `remember`/`list_memories`/`forget` tools |
| `src/schedules.ts`, `src/scheduleTools.ts` | Schedule store, wall-clock rules, scheduler; schedule tools |
| `src/agent.ts` | `runQuery()`: Agent SDK options, minimal child env, session retry |
| `src/adapters/agentSdk.ts` | The only file that imports Agent SDK message types |
| `src/events.ts` | Provider-neutral `AgentEvent` types |
| `src/activity.ts`, `src/live.ts` | Phases, nested subagent lines and labels; posting, editing, streaming and Stop |
| `src/slackTools.ts`, `src/slackAccess.ts`, `src/slackApi.ts` | In-process Slack MCP server; the one access-rule function; paged Slack lookups |
| `src/main.ts`, `src/selfExec.ts`, `src/readerCli.ts`, `src/agentFsCli.ts` | Entry point and subcommands; starting the bot's own executable as a helper; the helpers |
| `src/httpServer.ts`, `src/slackPaths.ts`, `src/httpRespond.ts` | The public HTTP port and its limits; its paths; static responses |
| `src/slackOAuth.ts`, `src/slackUserTokens.ts` | Slack account OAuth (state, exchange, identity checks, callback route); sealed per-user Slack tokens with refresh locking |
| `src/slackMcpProxy.ts`, `src/slackMcpPolicy.ts`, `src/slackConnect.ts`, `src/slackPrompts.ts` | In-process proxy to Slack's hosted MCP server; the tool allowlist and public-only read rules; `!slack`/Home cards; agent-view suggested prompts |
| `src/approvals.ts` | Reusable Approve/Cancel registry and card (5 min, single use) |
| `src/fileRead.ts`, `src/slackText.ts`, `src/threadWindow.ts` | `setpriv` workspace file read; untrusted labels and mention neutralising; long-thread tail fetch |
| `src/stream.ts`, `src/slackFormat.ts` | Answer buffer, redaction holdback, Markdown -> mrkdwn, chunking |
| `src/tps.ts`, `src/stats.ts`, `src/usage.ts` | Rate measurement, formatting, cumulative usage store |
| `src/home.ts` | App Home view builder (pure) |
| `src/secrets.ts`, `src/keys.ts`, `src/crypto.ts` | Secret-file loading, key ring, v2 encryption |
| `src/store.ts`, `src/prefs.ts`, `src/uids.ts`, `src/dedupe.ts` | JSON stores, uid allocation, duplicate guard |
| `src/privileges.ts`, `src/uploads.ts` | Directory ownership and the uid split; attachment download |
| `src/models.ts`, `src/commands.ts`, `src/credentials.ts`, `src/errors.ts` | Policy and pure parsing helpers |
| `src/login.ts`, `src/logging.ts`, `src/redact.ts`, `src/throttle.ts`, `src/threadContext.ts`, `src/rotateKeys.ts` | Supporting modules |
| `scripts/init-secrets.sh` | Creates `./secrets` (700/600) for compose |
| `docker/claude-as-agent` | `setpriv` launcher that becomes `AGENT_UID` before running Claude |
| `docker/resolve-commit.sh` | Reads only `.git/HEAD`, `.git/packed-refs` and `.git/refs/heads/**` from the build context to write the image's `/app/COMMIT` |
| `plugins/slack-skills/` | Root-owned bundled local skill plugin copied into the image |
| `slack-manifest.yaml` | Slack app manifest used in step 2 |
| `Dockerfile` | Compiles the bot with Bun; Node 22 runtime image (Node is for the agents' shell) with pinned Python document libraries and bundled skills |
| `test/` | Unit/integration tests (`node:test`, run with `bun test`) |

## Automatic deployment

`.github/workflows/ci.yml` runs on every pull request and every push to `main`:

| Job | What it does |
| --- | --- |
| `test` | Install, the typecheck, the full test suite, the executable, and the end-to-end tests against it |
| `container` | Builds the image once, plus a `test` target that adds the sources, and runs the container suites: the deployed executable answering signed events, the upload race, the privilege layout and its migration, the channel-knowledge snapshots, the classifier sandbox, the Slack MCP token isolation, the Orchard capability set and tini's signal/orphan handling. Then an upgrade and rollback against the release that is live before this push: the baseline image seeds throw-away volumes, this build reads and extends that data, and the baseline image reads what this build left behind. Both commit SHAs are printed. The baseline is the commit the public health route reports as live when that is a full SHA that git can place in `origin/production`'s history, and `origin/production` itself otherwise (with the reason logged). A startup only counts as passing when the bot reaches Slack and is refused there: the fatal `invalid_auth` line and exit code 1 are both required, so an early exit, a hang or a network failure fails the job |
| `promote` | Only on a push to `main`, and only after `test` and `container` pass: fast-forwards the `production` branch |
| `verify-deploy` | Only on a push to `main`, after `promote`: waits until the deployed commit answers from the public health route |

Coolify deploys the `production` branch from `docker-compose.coolify.yml`, and
Orchard auto-deploys the same branch from the `Dockerfile`, so a commit that
fails `test` or `container` is never deployed. No job needs a secret: the
container suites use fixed fake tokens and throw-away container names and
volumes, and every action is pinned to a full commit SHA.

A newer push to a pull request cancels the run it supersedes. A push to `main`
never cancels a run that is already going, because each one is a deploy. GitHub
keeps one waiting run per group, so when several pushes to `main` arrive while
one is running, the waiting run is replaced by the newest commit, which contains
the older one.

### Deploy on Orchard

Orchard builds the repository's `Dockerfile` directly; `docker-compose.yml` and
`docker-compose.coolify.yml` remain supported for compose deployments.

- **Build and runtime.** Build from `Dockerfile`, expose port `3000`, use the
  recreate strategy and run one replica. The image records the commit it was
  built from in `/app/COMMIT`, worked out from the clone's `.git` metadata at
  build time. Orchard's `GIT_SHA` build argument becomes the image ENV
  `SOURCE_COMMIT` and is used only when it is a full 40-character SHA (its
  builder sends the literal `unknown` when its own git call fails); `/healthz`
  reports the valid one, and a runtime `SOURCE_COMMIT` still wins.
- **Volumes (four).** `/app/data`, `/app/workspaces`, `/app/agent-state` and
  `/run/secrets`.
- **Secrets.** Put `slack_bot_token`, `slack_signing_secret` and `encryption_keys`
  (and optionally `slack_client_secret`) in `/run/secrets` as root-owned `0600`
  files inside a root-owned `0700` directory.
- **Environment.** Set `SLACK_CLIENT_ID` and `SLACK_OAUTH_REDIRECT_URL` for
  Slack's hosted-MCP callback; other optional settings come from `.env.example`.
- **Deploys.** Orchard auto-deploys the `production` branch, which CI only
  fast-forwards after `test` and `container` pass.

Orchard's pod security context drops every capability and adds `SETUID`,
`SETGID`, `CHOWN`, `FOWNER`, `DAC_OVERRIDE`, `SYS_CHROOT` and `NET_BIND_SERVICE`,
sets `allowPrivilegeEscalation: false` and `seccompProfile: RuntimeDefault`, uses
a writable root filesystem, runs no init process of its own and gives the pod
30 seconds to stop. The image adds tini as its entrypoint to reap orphans and
forward signals.

What is weaker than the compose setup, honestly:

- the bot keeps `DAC_OVERRIDE` and `FOWNER`, so its own process is less
  restricted than under `docker-compose.yml`;
- the root filesystem is writable instead of read-only;
- `SETPCAP` is not granted, so the agents' capability bounding set is not
  cleared (their effective, permitted, inheritable and ambient sets are still
  empty and `NoNewPrivs` is set).

### How a deploy is verified

A 200 from the health route proves nothing while the old container is still
answering, so the route also says which commit it runs. Coolify puts the commit
it deployed into its runtime `.env` file as `SOURCE_COMMIT`, and it already
passes that file to every compose service, so `docker-compose.coolify.yml` needs
no entry for it and does not have one. It must not list `SOURCE_COMMIT` under
`environment:` either, because a `${SOURCE_COMMIT}` reference there would make
Coolify create an application variable of that name and stop injecting the real
commit. For Coolify no build argument is needed: `SOURCE_COMMIT` is a
[predefined application variable](https://coolify.io/docs/applications/configuration/environment-variables)
available in the container by default, so `Advanced → Build → Source commit
availability` stays at "Runtime only" and the Docker build cache keeps working
(see "Application build arguments" and the env-file behaviour in the
[Docker Compose build docs](https://coolify.io/docs/applications/builds/docker-compose)).

`/claude/healthz` reports `{"ok":true,"commit":"<40-hex sha>"}` when it has a
full 40-character commit: a valid `SOURCE_COMMIT` in the runtime environment
(Coolify's value, or the image ENV from Orchard's `GIT_SHA`) wins, otherwise the
image's `/app/COMMIT` is used, and if neither is usable it returns just
`{"ok":true}` (a local run, a build without git metadata, a truncated value).
Orchard's builder passes the literal `unknown` as `GIT_SHA`, so the build-time
`/app/COMMIT` is what lets `verify-deploy` see the deployed commit there.
Nothing else is exposed. `verify-deploy` polls
`https://api.gnahiak2.dev/claude/healthz` every 10 seconds for up to ten
minutes; it passes when the route reports the commit just deployed or a newer
commit built on top of it, and fails the run otherwise with the last response:
the old container still answering, the route not answering, or an answer with
no commit in it. Nothing is rolled back automatically.

### Security checks and updates

Two more workflows run without any secret:

- `.github/workflows/codeql.yml` analyses `javascript-typescript` and `actions`
  on pull requests, on pushes to `main` and once a week.
- `.github/workflows/security.yml` reviews dependency changes on pull requests
  and scans the repository and its history with gitleaks (the only allowlisted
  values are the fake tokens the tests use, each limited to one file and one
  exact value in `.gitleaks.toml`; a longer token containing one of them is
  still reported). It also scans the built image with Trivy twice: one pass
  fails the run on a fixable CRITICAL finding, and a second, never failing pass
  lists HIGH and CRITICAL findings whether or not a fix exists, so the unfixed
  ones stay visible. That second pass also runs when the blocking pass failed,
  and is skipped only when the image could not be built.

Nothing scheduled promotes, deploys or changes `production`.

`.github/dependabot.yml` opens weekly updates for Bun packages, GitHub Actions and
Docker, with minor and patch updates grouped into one pull request per
ecosystem. Nothing merges automatically. The Node major version is not bumped:
`node:22-slim` in the `Dockerfile` and `@types/node` ignore major updates.

To set it up on another server, create a Coolify application from your fork
(branch `production`, build pack Docker Compose, file
`/docker-compose.coolify.yml`), turn pull request previews off, and create the
host directories listed at the top of that file. Each deploy restarts the bot
and interrupts requests in progress.

Route the public prefix to the container's `OAUTH_PORT` in Coolify; the compose
file `expose`s that port and publishes nothing, so the bot is reachable only
through the proxy. For the optional Slack-account feature, also add the three
settings above plus `secrets/slack_client_secret` to the host secrets directory. Other services may share that hostname: the bot sets no cookies and no
HSTS, so it cannot affect them.

## License

MIT. See [LICENSE](./LICENSE). Copyright (c) 2026 gnahiak2.
