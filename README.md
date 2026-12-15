# slack-claude-bot

A Slack bot (Bolt for JS, Socket Mode) that relays messages to Claude through the
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk).

Every Slack user connects **their own** Claude credential. Credentials are
encrypted at rest (AES-256-GCM with per-user HKDF keys), never logged, and only
ever exposed to the agent subprocess as `CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY`. The bot's own secrets (Slack tokens, master keys) are read
from files, never from the environment.

- Mention the bot in a channel, or DM it — replies always land in the thread.
- While Claude works, the thread shows a live plan: phases of work with the tool
  calls underneath them ("reading `src/app.ts`", "running `npm test`"), a short
  "is running `npm test`…" status line, and the answer streaming in. A **Stop**
  button on the plan cancels the run. A pure chat answer shows no plan at all.
- The **Home** tab (App Home) is a per-user dashboard: connect or replace your
  Claude credential, see which model you are on, and reset your thread sessions,
  without typing a slash command.
- Each user picks their own model with `/claude-model` (or `!model` in a DM or
  thread), or for one message only with a leading `--model <alias|id|name>`. The
  model used is shown in the footer of every answer
  (`_done in 1m 3s · Opus 5.5_`).
- Every answer also ends with its measured speed and token usage
  (`_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · $0.04_`), the
  live status line shows the rate while Claude writes, and `!stats` (or the
  Home tab) shows today / last 7 days / all time with a 7-day sparkline. The
  footer is configurable per user with `!stats on|off|full`.
- Threads keep a Claude session (`resume`), so follow-ups have context. Sessions
  are per Slack user: a second user's first message in the same thread gets a
  compact transcript instead of someone else's session.
- Each user gets a private workspace at `workspaces/<slackUserId>/` and private
  Claude state at `agent-state/<uid>/`, both owned by **their own numeric uid**,
  so one user's Claude cannot read another's files or transcripts.
- Files attached to a DM or mention are downloaded into the sender's workspace
  and Claude can read them (images, PDFs, text).
- Everything runs in one Docker container. The agent's Bash tool is confined to
  that container **and** runs as a per-user unprivileged uid, so it cannot read
  the bot's secrets (see [Security model](#security-model)).

## Setup

### 1. Create the Slack app

1. Go to <https://api.slack.com/apps> → **Create New App** → **From an app
   manifest** and paste [`slack-manifest.yaml`](./slack-manifest.yaml). It
   already declares the four slash commands under
   `features.slash_commands` (Socket Mode apps need no request URL):
   - `/claude-login` — connect your credential
   - `/claude-logout` — delete your credential
   - `/claude-reset` — clear your thread sessions
   - `/claude-model` — show or change your model

   It also enables **App Home** (`features.app_home.home_tab_enabled: true`) and
   subscribes to `app_home_opened`, so the Home tab is rebuilt for the person
   looking at it.
2. Install the app to your workspace.
3. Create an **App-Level Token** with the `connections:write` scope
   (**Basic Information → App-Level Tokens**).

The manifest requests `channels:history`, `groups:history`, `mpim:history`
(full thread transcripts for context) and `files:read` (attachments), on top of
the event/command scopes. Publishing the Home tab (`views.publish`) needs no
extra scope; it is per user, so only that person sees their own dashboard. It
also subscribes to `message.channels` and `message.groups`, but only so `!stop`
and `!model` / `!stats` work in a channel thread: every other channel message is ignored
before any work is done. Whenever a scope **or an event subscription or a slash
command** changes you must **reinstall the app and re-authorise it** (OAuth &
Permissions → *Reinstall to Workspace*), otherwise Slack keeps issuing tokens
without the new scopes and the new events never arrive. That includes this version: App Home
and `app_home_opened` are new, so **reinstall the app** after updating the
manifest, or the Home tab stays empty and never refreshes. The live plan, Stop
button and streaming only need `chat:write`, which the app already has.
(Re-pasting the manifest on an existing app is fine; it keeps the existing
secrets.)

### 2. Configure

```sh
cp .env.example .env          # non-secret settings only
./scripts/init-secrets.sh     # prompts for the Slack tokens, generates a master key
```

`init-secrets.sh` creates `./secrets` (mode `700`) and three files (mode `600`):

| File | Contents |
| --- | --- |
| `secrets/slack_bot_token` | `xoxb-…` bot user OAuth token |
| `secrets/slack_app_token` | `xapp-…` app-level token (`connections:write`) |
| `secrets/encryption_keys` | `<keyId>:<64 hex chars>` master keys, one per line |

It never overwrites existing files unless you pass `--force` (which generates a
new master key and makes every stored credential unreadable — users then have to
run `/claude-login` again). `./secrets` is in `.gitignore` and `.dockerignore`.

The bot refuses to start if `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` or
`ENCRYPTION_KEY` are set as environment variables: an env var is visible in
`docker inspect` and `/proc/<pid>/environ`. For local `npm run dev` only,
`ALLOW_INSECURE_ENV_SECRETS=1` re-enables them and logs a loud warning.

### 3. Run

```sh
mkdir -p data workspaces agent-state   # bind-mount targets
docker compose up -d --build
docker compose logs -f
```

Compose mounts `./secrets/<name>` at `/run/secrets/<name>`. Those are bind
mounts, so **the host file's mode is what the container sees**: keep them `600`
(the startup check rejects anything group/world readable). To point at a
different file, set `<NAME>_FILE` (e.g. `SLACK_BOT_TOKEN_FILE=/etc/slack/token`);
otherwise `/run/secrets/<name>` is used.

On every start the bot (re)applies this ownership inside the bind mounts:
`data/` is `root:root 0700`, `workspaces/` and `agent-state/` are
`root:root 0755`, and every per-user directory is handed to that user's own uid
(`workspaces/<slackUserId>/` and `agent-state/<uid>/` are `<uid>:0 0710`; the
private `home/`, `claude/` and `tmp/` inside are `<uid>:<uid> 0700`). `data/` is
root-only, so read it with `sudo cat data/users.json` (the values are sealed
anyway). Under rootless or userns-remapped Docker those per-user files show up
on the host as subuids (e.g. `102000`); that is expected.

Root only ever touches a per-user directory itself (`workspaces/<id>`,
`agent-state/<uid>`: lstat, chown, chmod), never what is inside, because those
are agent-writable. Work inside them (creating `home/`, `claude/`, `tmp/`,
`uploads/`, writing files) is done by a helper running as that uid. A workspace
owned by some other uid (an old shared-uid install) is refused with a message
telling you to `chown -R` it offline instead of being walked as root.

The root filesystem is read-only (`read_only: true`) with a `/tmp` tmpfs; every
other writable path is one of the three volumes. If a custom setup needs
another writable path, add a tmpfs or volume for it in `docker-compose.yml`.

A store file under `data/` that is not valid JSON makes the bot refuse to start
(a copy is kept as `<name>.corrupt-<timestamp>`, mode 0600, and the original is
left in place); restore a good copy and restart.

The container runs as root **only** so it can chown each user's directories and
drop to that user's uid when it starts the Claude CLI; it keeps four
capabilities (`SETUID`, `SETGID`, `SETPCAP`, `CHOWN`) and `no-new-privileges`.
See [Security model](#security-model).

### 4. Connect Claude (each user)

In Slack, run `/claude-login` and paste either:

- a token from `claude setup-token` locally (`sk-ant-oat…`), or
- a Claude Console API key (`sk-ant-api…`).

Then DM the bot, mention it in a channel, or attach a file.

> **Credential note.** `claude setup-token` authenticates with a *personal*
> Claude subscription, and Anthropic's terms may restrict using subscription
> credentials through third-party or shared applications. For a shared or
> team-wide bot, set `ALLOWED_CREDENTIAL_TYPES=api` and have each user paste a
> **Console API key** instead, so usage is billed to the correct account under
> the API terms. With `ALLOWED_CREDENTIAL_TYPES=api`, `/claude-login` refuses
> OAuth tokens and any previously stored OAuth token is refused at run time with
> a re-login prompt (same for the reverse, `ALLOWED_CREDENTIAL_TYPES=oauth`).

## Commands

| Command | What it does |
| --- | --- |
| `/claude-login` | Opens a modal to store/replace your Claude credential. |
| `/claude-logout` | Deletes your stored credential. |
| `/claude-reset` | Forgets every thread session you own (next message starts fresh). |
| `/claude-model` | Shows a picker for your model, or sets it: `/claude-model sonnet` or `/claude-model Opus 5.5`. |

Text commands work wherever the bot can read your message — a DM, a channel or
group thread the bot is in, or alongside an `@Claude` mention:

| Command | What it does |
| --- | --- |
| `!model` | Replies to you only with your current model and the same picker as `/claude-model`. Picking one saves it and refreshes your Home tab. |
| `!model sonnet` | Sets your saved model (aliases and the allow list are the same as `/claude-model`); `!model default` resets it. |
| `!stats` | Replies to you only with your usage: today, last 7 days and all time (runs, tokens in/out, average tok/s, cost per `SHOW_COST`, most used model) plus a 7-day sparkline. |
| `!stats on` / `off` / `full` | Sets your stats footer: compact (default), off, or full (adds turns, API time and a per-model breakdown). |
| `!stats all` | Admins only (`ADMIN_SLACK_USER_IDS`): workspace totals and the five users with the most tokens. |
| `!stop` | Stops the run you started in that thread. |

Everything the commands do is also on the bot's **Home** tab, which is built per
user: connect/replace/disconnect the credential, pick a model, and reset your
sessions. Set `ALLOWED_SLACK_USER_IDS=U123,U456` to restrict the bot to specific
users; everyone else gets a polite refusal.

## App Home

Every user gets the same home tab, built from **their own** data (Slack Home
views are published per `user_id`, so nobody sees anyone else's):

- **Claude account** — not connected: a one-line explanation of where to get a
  token (`claude setup-token` or a Console API key) and a **Connect** button.
  Connected: which shape is stored ("Connected with a Claude subscription
  token" / "…with an API key"), a masked preview (first 10 characters, `…`, last
  4 — never more, and short tokens only show `…` + last 4) and when it was saved.
  **Replace token** opens the same modal as `/claude-login`; **Disconnect**
  deletes the record after a confirmation dialog. A record that cannot be
  decrypted shows *Unavailable* with the same two buttons, and a credential
  type that `ALLOWED_CREDENTIAL_TYPES` no longer allows says so and offers
  **Replace token**.
- **Model** — the model your messages use (`Opus 5.5`, plus `(default)` when you
  never picked one) and a dropdown of the allowed models. Picking one saves it,
  exactly like `/claude-model` or `!model`.
- **Sessions** — how many thread sessions you own, and **Reset all sessions**
  (confirmed), exactly like `/claude-reset`.
- **Usage** — today, last 7 days and all time: runs, tokens in/out, average
  tok/s and (when `SHOW_COST` allows it) cost, the most used model, and a 7-day
  output-token sparkline in a context line. The same section has a **Stats
  footer** dropdown (compact / full / off), exactly like `!stats on|off|full`.
- **Help** — the slash commands, `!model`, `!stats` and `!stop`.

The tab is rebuilt from scratch on every `app_home_opened` and after every
change made from the tab or by a slash command; if one section fails to build it
is dropped instead of taking the page down. Actions identify the user with
`body.user.id` only — never with a button value or a dropdown selection — and no
token material other than the masked preview is ever rendered.

> **Reinstall note.** App Home and the `app_home_opened` event were added to the
> manifest. After pulling this version, re-paste the manifest and **reinstall
> the app**, otherwise Slack never sends `app_home_opened` and the tab stays
> empty. No new OAuth scopes are required.

## Live progress and stopping a run

While a message runs, the bot groups the work into **phases**. A phase is one
coherent piece of work with the tool calls it made underneath it; it is posted
lazily, on the first real tool call, and edited in place:

```
*Run the test suite*
✓ Read the failing test · 12s
  ✓ reading `src/app.test.ts`
  ✓ searching for `TODO`
⏳ Run the test suite
  ⏳ running `npm test`
  ⏳ reading `package.json`
                                        [ Stop ]
```

- **Phases.** When Claude narrates what it is about to do ("Let me check the
  tests"), the first sentence (≤48 characters, sentence-cased) titles the next
  phase. A tool call with no phase open starts one titled with the tool label;
  if narration arrives before any *other* tool runs in it, that title is
  replaced in place. Phases are capped at 8 — after that, actions keep
  appending to the last one. Text after the last tool call is the answer, never
  a phase, so a pure chat answer produces **no** activity message at all.
- **Actions.** Each line is one of `reading \`src/app.ts\``,
  `running \`npm test\``, `searching for \`TODO\``, `searching the web: …`,
  `reading docs.slack.dev`, with `⏳` running, `✓` done, `✗` failed. They are
  lowercase, present-progressive and at most 48 characters. Every dynamic part
  is stripped of control characters and of `< >`, backticks and `|` (and of `*`
  where it is not inside the inline code the bot adds), so tool input can never
  turn into a mention, a link or bold text. Internal tools such as `TodoWrite`
  never appear. A call repeated in the same phase collapses to
  `running \`npm test\` ×3` instead of three lines.
- **Durations.** A phase shows ` · 12s` only once it has ended, so there is no
  live per-second timer and no per-second edit. Today's edit budget is one plan
  edit every 2 seconds; identical renders are skipped and edits are serialized.
- **Header.** While running it is the latest phase's title; at the end it
  becomes **Completed**, **Stopped** or **Failed**, and unfinished phases are
  marked as errors for Stopped/Failed.
- The answer streams into the thread below the plan as Claude writes it.
  `STREAM_RESPONSES=false` turns streaming off; the final text is the same
  either way (same mrkdwn conversion, footer and redaction). While text is
  streaming, the short status line switches from the current action to the
  measured rate (`is writing… 84 tok/s`); that only rides along with edits that
  happen anyway, at most one every 2 seconds.
- The answer's last message ends with a stats footer such as
  `_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · $0.04_`
  (see [Usage and stats](#usage-and-stats); `STATS_FOOTER` and `!stats` decide
  how much of it is shown, `SHOW_COST` decides whether a cost appears at all).
  Answers are split at ~3900 characters
  per message, which is the comfortable limit for a plain `text` message; code
  fences are closed and reopened at a split and an empty code block is never
  emitted.
- Slack `429`s are retried after their `retry_after` delay.

**Stop** — press the button on the plan, or type `!stop` in the same thread (in
a DM, a channel thread the bot is in, or alongside an `@Claude` mention). Only
the person who started the run can stop it; anyone else is ignored (the button
shows an ephemeral note). Stopping aborts the Agent SDK query, keeps the thread
session, and posts `_stopped._` under whatever had already streamed. The next
message in that thread resumes the same session. A run that is aborted for any
other reason posts `_that run stopped before I finished. ask again to pick it
back up._`; a failure keeps its classified, friendly error message.

`assistant.threads.setStatus` (the short "is running `npm test`…" line, at most
50 characters) is applied at the start ("is thinking…"), re-applied after every
message the bot posts (Slack clears it when a message arrives) and cleared when
the run ends. Slack documents it for assistant threads, so in other
conversations it may be rejected; the bot logs that once and relies on the plan
and the answer, which work everywhere. The bot does **not** declare itself as an
agent (`assistant_view`/`agent_view`) just for this: that changes the app's
whole entry surface, is irreversible for `agent_view`, and is not needed for
live progress.

## Models

`/claude-model` with no argument replies (only to you) with the model you are
on and a dropdown of the allowed models, with yours preselected. Picking one
saves it. With an argument it sets it directly:

```
/claude-model              # picker
/claude-model sonnet       # alias
/claude-model Opus 5.5     # display name
/claude-model claude-haiku-5-5
/claude-model default      # back to CLAUDE_MODEL
```

The same thing works as a text command in any DM, or in a channel/group thread
the bot is in (with or without an `@Claude` mention). The reply is ephemeral —
only you see it, even in a shared channel — and it does not need a stored Claude
credential:

```
!model                     # picker
!model sonnet              # alias
!model Sonnet 5.5          # display name
!model claude-haiku-5-5
!model default             # back to CLAUDE_MODEL
```

`/claude-model` and `!model` save the same per-user preference
(`data/prefs.json`), so the choice applies to every thread — it is not a
per-thread setting. A picker selection and a direct argument follow the same
validation, and after either one the Home tab is republished. `!models` (or
"…!model…" inside a longer message) is an ordinary prompt, never a command.

Aliases: `opus` → `claude-opus-5-5` (`Opus 5.5`), `sonnet` →
`claude-sonnet-5-5` (`Sonnet 5.5`), `haiku` → `claude-haiku-5-5`
(`Haiku 5.5`), `fable` → `claude-fable-5-2` (`Fable 5.2`). Full ids and the
display names shown in the footer, the picker and the Home tab work anywhere an
alias does (`Opus 5.5`, `haiku-5.5`, `haiku5.5`), and case does not matter.

For a single message, start it with `--model` (after the mention, if you are in
a channel):

```
@Claude --model haiku summarise this thread
@Claude --model Opus 5.5 fix the failing test
```

The flag takes one token, plus a version continuation when `--model Opus 5.5`
is two tokens: the model is the longest value that is in the allow list.
`--model opus 5 bugs to fix` therefore uses `opus` (and the prompt is
`5 bugs to fix`) unless `claude-opus-5` itself is allowed.

The flag is stripped before Claude sees the message and is never saved. The
model that ran is shown in the footer of the last message of the reply, together
with how long the run took: `_done in 1m 3s · Haiku 5.5 · 78 tok/s · …_` (see
[Usage and stats](#usage-and-stats) for the rest of the line).

Resolution order, highest first:

1. a `--model` prefix on the message,
2. your saved `/claude-model` choice (`data/prefs.json`),
3. `CLAUDE_MODEL` (the server default, `claude-opus-5-5` — shown as `Opus 5.5`
   — out of the box).

**Allow list.** `ALLOWED_MODELS` (comma-separated ids or aliases) decides what
`/claude-model`, `!model` and `--model` accept; anything else is refused with a
message listing the allowed models by display name and alias, e.g.
``Opus 5.5 (`opus`), Sonnet 5.5 (`sonnet`)``. `CLAUDE_MODEL` must itself be in
that list — the bot refuses to start otherwise. A saved preference that is no
longer allowed (you changed `ALLOWED_MODELS`) is ignored, so nobody gets stuck on
a model that was removed. Changing models mid-thread is fine: a resumed session
continues on the new model.

If Claude Code refuses a model for that user's account or plan, the reply is
classified as a model error and suggests `/claude-model` to pick another one.

## Usage and stats

### The per-run footer

Every successful answer ends with one italic stats line. Compact (the default):

```
_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · 9.8k cached · $0.04_
```

- **`84 tok/s`** is output tokens per second of *generation time* (see below).
- **`12.3k in` / `2.1k out`** are the run's input and output tokens across every
  model call it made, subagents included. **`9.8k cached`** appears only when
  there were cache reads. Counts are shortened to `950`, `12.3k`, `1.2M`.
- **`$0.04`** is the SDK's estimated cost, and it follows `SHOW_COST` (below). A
  Claude subscription is not billed per token, so its cost is hidden by default.

`STATS_FOOTER=compact|full|off` sets the process default (compact). A user can
override it for themselves with `!stats on|off|full` (saved in
`data/prefs.json`) or the **Stats footer** dropdown on the Home tab.

- `compact` — the line above, one line, always.
- `full` — adds model round-trips and API time, and a per-model breakdown when
  more than one model ran (`… · 3 turns · 12s api · Opus 5.5: 2.1k out · Haiku
  5.5: 400 out`), so subagents on another model are visible.
- `off` — no footer line at all.

`SHOW_COST=api|always|never` (default `api`) decides who sees a cost:

| Value | Shows a cost for |
| --- | --- |
| `api` (default) | API-key users only — their cost is real money |
| `always` | everyone; a subscription shows its *notional* cost |
| `never` | nobody |

Billed (API key) and notional (subscription) costs are stored in separate
buckets, so a user never sees a made-up figure for the other credential type.

### How tokens per second is measured

For every streamed API call the adapter records the first content delta and the
last one (`message_start` → `content_block_delta`… → `message_delta`), and takes
that call's cumulative `usage.output_tokens` from its final `message_delta`. The
run rate is `sum(output tokens) / sum(generation seconds)` over the calls that
are worth timing:

- a call under 1 second is ignored, so a one-word answer does not read as
  900 tok/s;
- a call with no tokens (or no usage) is ignored;
- thinking and tool-input deltas count as generation time, because they are
  generated tokens.

If the stream carried no usable timing at all, the fallback is
`output tokens / (duration_api_ms / 1000)`. That number includes queueing, so it
reads a little low — it is the only timing the provider gave us, and it is never
invented otherwise.

While Claude is writing, the status line shows the current rate
(`is writing… 84 tok/s`). Until a call's real usage arrives it is an estimate
from streamed text (≈ one token per 4 characters); it is labelled as an estimate
only in the code, never in Slack. The counter never adds edits of its own: it
rides along with the plan and answer edits that already happen, plus at most one
status update every 2 seconds.

### Cumulative usage

`data/usage.json` keeps a numeric record of every run: per UTC day (the last 90
days) and per model (all time), plus an all-time total. Each bucket stores runs,
input/output/cache-read/cache-write tokens, billed and notional cost, measured
generation time and the output tokens that took it (their ratio is the average
tok/s), and counts of failed and stopped runs. Writes are atomic and `0600`,
through the same helpers as every other store.

The file contains **no prompt text, answer text or credential material** — only
numbers, model ids and Slack user ids.

```
!stats
```

replies (only to you) with a card like:

```
*Your Claude usage*
*Today* · 3 runs · 12.3k in · 2.1k out · 84 tok/s · $0.04
*Last 7 days* · 21 runs · 88.1k in · 14.2k out · 79 tok/s · $0.12
*All time* · 120 runs · 402k in · 61.4k out · 81 tok/s · $0.55
Most used: Sonnet 5.5
output tokens, last 7 days: ▁▂▃▄▅▆▇█
```

Stopped and failed runs are recorded too (they cost time, and sometimes money),
which is why the run counts can exceed the number of answers you saw.

With `ADMIN_SLACK_USER_IDS=U123,U456` those admins can also run `!stats all` for
workspace-wide totals and the five users with the most tokens:

```
Workspace usage
Today · 14 runs · … · $0.61
Last 7 days · 96 runs · … · $4.10
All time · 812 runs · … · $31.20
9 users with recorded runs.
Top users by tokens
1. <@U123> · 4.2M
…
```

The same numbers are on the Home tab (per user, with the 7-day sparkline and the
footer dropdown). An unset `ADMIN_SLACK_USER_IDS` means nobody: `!stats all`
answers *"Not allowed"*.

Recording is wrapped in try/catch and logged: stats can never break a run.

### Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `STATS_FOOTER` | `compact` | `compact`, `full` or `off`: the default footer for users who never picked one. |
| `SHOW_COST` | `api` | `api` (API-key users only), `always` or `never`. |
| `ADMIN_SLACK_USER_IDS` | unset | Comma-separated Slack user ids allowed to run `!stats all`. Unset means no admins. |

## Secrets

### Where secrets live

| Secret | Source (default) | Override |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | `/run/secrets/slack_bot_token` | `SLACK_BOT_TOKEN_FILE` |
| `SLACK_APP_TOKEN` | `/run/secrets/slack_app_token` | `SLACK_APP_TOKEN_FILE` |
| master keys | `/run/secrets/encryption_keys` | `ENCRYPTION_KEYS_FILE` |

Each file is read once at startup, trimmed, and kept in memory only. Startup
fails fast (naming the variable and the path, never the value) when a file:

- is missing,
- is a symlink or not a regular file,
- is group/world readable (`mode & 0o077 != 0`, e.g. `0644`),
- is empty,
- does not look like a Slack token (`xoxb-…` / `xapp-…`), or
- is a keys file that is malformed (see below).

### Master keys and rotation

`secrets/encryption_keys` has one entry per line:

```
# comments and blank lines are ignored
k1:6f0a…                       # kept for decrypting existing records
k2:9c31…                       # LAST key line = active key for new records
legacy:3b7d…                   # optional: the pre-v2 ENCRYPTION_KEY
```

- The **last** non-`legacy` line encrypts new records; earlier lines stay for
  decryption.
- `legacy:` matches the old single `ENCRYPTION_KEY` and is only used to read
  v1 records written by older versions.
- Duplicate ids, duplicate key material, non-64-hex values, and weak keys
  (all-zero or one repeated byte) are rejected at startup.
- Generate keys with `openssl rand -hex 32`.

Rotation is append-only:

1. Append a new line, e.g. `k2:<openssl rand -hex 32>`.
2. Restart the bot (each user's record migrates lazily on the next read), and/or
   re-encrypt everything now:

   ```sh
   npm run build && npm run rotate-keys
   # or, against the running compose setup:
   docker compose run --rm bot node dist/rotateKeys.js
   ```

   The script prints counts only (`total`, `re-encrypted`, `already active`,
   `unreadable`) plus which key ids are still referenced.
3. Once no record references the old id, delete its line and restart.

`rotate-keys` needs the keys file and `data/users.json`; it never contacts
Slack. A record that cannot be decrypted is left untouched and counted — the
affected user simply has to run `/claude-login` again.

### What is and isn't encrypted

Encrypted at rest, in `data/users.json`:

- each user's Claude credential, as a v2 record
  `{ v: 2, kid, salt, iv, tag, ct }`.
- data key = `HKDF-SHA256(masterKey, salt, "slack-claude-bot/user-token/v2")`,
  AES-256-GCM with a random 12-byte nonce and AAD
  `v2|<keyId>|<slackUserId>`. Because the user id and key id are authenticated,
  copying a ciphertext onto another user, or relabelling it with another key id,
  fails to decrypt.

Not encrypted (not secret, but still mode `0600` inside a `0700` `data/`):
`data/sessions.json`, `data/uids.json`, `data/dedupe.json`, `data/prefs.json`,
`data/usage.json`.
The `savedAt`/`updatedAt` timestamps in `data/users.json` are outside the sealed
value and are not secret. The mode is checked and repaired at startup and on
every write.

Never written anywhere by the bot: Slack tokens and master-key material (they
live in memory only), and plaintext user credentials (they are decrypted just
before a run and passed only into that user's agent env; no long-lived cache).
JS strings cannot be reliably zeroed; key buffers are `.fill(0)`-ed after use.

### Threat model

This setup protects the Slack tokens and user credentials against:

- **the agent sandbox.** Each user's Claude runs as its own unprivileged uid with
  no capabilities. It cannot read `data/`, cannot read the bot's memory, and its
  environment contains only that user's own credential — never the Slack tokens
  or master keys.
- **a leaked `data/users.json`.** Without the master keys the ciphertext is
  useless, and a record copied to another Slack user or key id fails the AAD
  check.
- **`docker inspect` / process listings.** No secret is in an env var, so there
  is nothing to show; secrets reach the agent through the SDK's `env` option,
  never through argv.
- **logs and Slack replies.** Every log line (including Bolt's own logger) and
  every error text sent to Slack passes through `redact()`, which masks
  `xoxb-…`/`xapp-…`/`sk-ant-…` tokens, `Bearer`/`Authorization` headers, the
  exact loaded secret values, and a user's token while their run is in flight.

It does **not** protect against someone with root on the host: they can read
`./secrets` (and `/run/secrets`), attach to the process, or replace the bot
binary. Secret files must be readable by the user that runs Docker, and that is
the trust boundary. Back up `./secrets/encryption_keys`: without it no stored
credential can be recovered.

The Claude credential only ever transits the `/claude-login` modal (or the same
modal opened from Home). It is validated, encrypted and stored; the modal
acknowledgement, the confirmation DM, the App Home preview and the logs contain
no trace of it — Home renders `first10…last4`, and for a token shorter than 20
characters only `…last4`. Slack message retention is therefore irrelevant for
credential exposure — the token is never posted as a message.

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

## How it works

```
src/index.ts         Bolt app: triggers, modal wiring, slash commands, App Home, UX
src/agent.ts         runQuery(): builds Options + minimal env, streams SDK messages
src/events.ts        provider-neutral AgentEvent types (the Slack layer's only input)
src/adapters/agentSdk.ts  Agent SDK messages -> AgentEvents (the only SDK-aware file)
src/activity.ts      phases + action labels -> plan text and Block Kit (pure, tested)
src/live.ts          lazy plan posting/editing, status, streaming, stop for one run
src/tps.ts           tokens-per-second meter over streamed generation windows (pure)
src/stats.ts         token/cost/rate formatting, done footer, stats card, Home usage
src/usage.ts         cumulative usage store (data/usage.json, daily + per model)
src/home.ts          App Home view builder: credential, model, sessions, usage (pure)
src/stream.ts        answer buffer, redaction holdback, fence-safe chunking
src/throttle.ts      coalescing throttle with 429 retry_after handling
src/secrets.ts       secret files: path resolution, mode/format checks, env refusal
src/keys.ts          master-keys file parsing, key ring, rotation metadata
src/crypto.ts        v2 HKDF+AES-GCM per-user records, v1 legacy open, AAD binding
src/redact.ts        secret redaction registry + pattern rules (logs, Slack text)
src/logging.ts       redacting console helpers and Bolt logger
src/login.ts         /claude-login modal + fixed-text validation/ack messages
src/rotateKeys.ts    npm run rotate-keys CLI (re-encrypt under the active key)
src/privileges.ts    uid split: per-user dirs, ownership, claude-as-agent wrapper
src/uids.ts          stable Slack user -> numeric uid allocation (data/uids.json)
src/credentials.ts   token classification + ALLOWED_CREDENTIAL_TYPES policy
src/models.ts        model aliases, ALLOWED_MODELS policy, --model flag, picker
src/commands.ts      pure `!stop` / `!model` / `!stats` text-command parser
src/prefs.ts         per-user model + stats-footer preference (data/prefs.json, 0600)
src/errors.ts        pure error classifier (auth / usage limit / overloaded / model)
src/dedupe.ts        duplicate-delivery guard for Slack events
src/uploads.ts       safe attachment download/sanitizer/writer
src/threadContext.ts thread transcript -> bounded prompt context
src/store.ts         encrypted user store + session store, atomic 0600 JSON writes
src/slackFormat.ts   Markdown -> mrkdwn, 3900-char chunking (keeps code fences)
scripts/init-secrets.sh  create ./secrets (700/600) for docker compose
docker/claude-as-agent  setpriv launcher that becomes AGENT_UID before exec'ing Claude
```

- **Triggers**: `app_mention` in channels, and `message` with
  `channel_type === "im"` (plain messages and user `file_share` uploads; bot
  messages and other subtypes ignored). `message.channels` / `message.groups`
  are subscribed only to catch `!stop`, `!model` and `!stats` in a channel
  thread; any other channel message is dropped before doing work. The text
  commands are parsed by `parseBangCommand` (`src/commands.ts`), which matches
  only the whole message and never starts a Claude run. `!model` and `!stats`
  reply ephemeral in the same channel and thread. Thread key is
  `event.thread_ts ?? event.ts`.
- **Duplicates**: the same message can arrive as `app_mention` *and*
  `message.im`, and Socket Mode retries; the bot claims `channel:messageTs`
  before doing any work. Claims live 15 minutes in memory and are mirrored to
  `data/dedupe.json` so a restart mid-retry does not run the message twice.
- **Sessions**: `data/sessions.json` maps `channel:threadTs:slackUserId` → SDK
  `session_id` + owner. Follow-ups pass `resume`; a resume failure is retried
  once without it. Messages in one thread are serialized by an in-memory promise
  chain (one run at a time per thread, regardless of user).
- **Thread context**: when a user starts a new session and their message is a
  reply, the thread is fetched with `conversations.replies` and the last ~50
  messages (bot placeholders skipped, latest kept, ~20k chars) are prepended to
  the prompt.
- **Attachments**: up to 10 files per message, 25 MB each, downloaded from
  `url_private_download` and stored in
  `workspaces/<slackUserId>/uploads/<messageTs>/` with sanitized names. The
  bot (root) never writes inside a user's workspace itself, because that uid can
  swap directories for symlinks at any moment. Each file is downloaded into
  memory and written by a short helper that runs as the user's own uid (same
  `setpriv` flags as `claude-as-agent`, no shell, data on stdin, no secrets in
  its environment) with `O_CREAT|O_EXCL|O_NOFOLLOW`. `uploads/` and its
  per-message directories are ordinary user-owned directories (0700, files
  0600). On upgrade, an old bot-owned `uploads/` is renamed to
  `uploads.legacy-<time>-<id>` (still readable by the agent) and a fresh one
  is created; nothing is walked or chowned as root.
- **Agent**: `permissionMode: "bypassPermissions"` with
  `allowDangerouslySkipPermissions: true`, `settingSources: []`, tools limited to
  Read/Write/Edit/Glob/Grep/Bash/WebSearch/WebFetch, `cwd` = the user's
  workspace, `model` = the resolved model for this run (flag → preference →
  `CLAUDE_MODEL`). `includePartialMessages: true` supplies text/thinking deltas;
  `abortController` is what the Stop button aborts.
- **Live rendering**: `src/agent.ts` emits provider-neutral `AgentEvent`s
  through `src/adapters/agentSdk.ts`; `src/activity.ts` turns them into phases
  and `src/live.ts` renders them. Slack code never imports an Agent SDK type, so
  a different backend (Mastra, another provider) only needs a new adapter. The
  plan is Block Kit, posted lazily on the first tool call and edited in place
  (2-second throttle, identical renders skipped, 429-aware); the answer is
  streamed through `chat.startStream` when Slack accepts it and through
  throttled `chat.update` otherwise, and both end with the same
  `replyChunks()` output.
- **Stats**: the adapter measures each streamed call's generation window
  (`src/tps.ts`) and emits an `api_call` event for the live counter; the result
  message's `usage`/`modelUsage` becomes the neutral `AgentUsage` on `done`.
  `src/stats.ts` formats the footer, the `!stats` card and the Home section, and
  `src/usage.ts` persists the numbers. `src/index.ts` records a run after every
  outcome (ok, stopped, failed), in a try/catch that can never fail the run.
- **App Home**: `src/home.ts` builds the per-user view from the credential store,
  `data/prefs.json`, the session store and the usage store; `views.publish` is
  called on every `app_home_opened` and after every change (Home buttons,
  `/claude-login`, `/claude-logout`, `/claude-reset`, `/claude-model`, `!model`,
  `!stats`, the footer dropdown). Buttons identify the user
  with `body.user.id` only, and the raw token never reaches the view builder —
  it gets the same masked preview the user sees.
- **Errors**: every turn, thrown errors and error results alike, is classified
  (401/403/invalid key/expired OAuth → re-login, 429/usage limit → friendly
  message, 529/overloaded → retry later, `model_not_found` / "not available for
  your account" → suggest `/claude-model`).
- **Secrets**: the agent env is built from a minimal allowlist (PATH, HOME,
  LANG, NODE_*, …) plus the caller's Claude token, so the Slack tokens and master
  keys are never visible to the agent's shell, and one user never sees another
  user's token.

### Security model

The bot and every user's agent are different uids:

| | uid | can read |
| --- | --- | --- |
| bot (`node dist/index.js`) | 0 (root inside the container) | `data/`, its own memory, `workspaces/` (traverse only) |
| each user's Claude CLI + Bash tool | that user's uid, 20000–59999 (`AGENT_UID`) | only `workspaces/<their id>/`, `agent-state/<their uid>/`, `/tmp` — **not** `data/` or anyone else's directories |

Neither side can read the other's private files: an agent cannot open `data/`
(mode `0700`, root-owned), the bot deliberately has no
`CAP_DAC_OVERRIDE`/`CAP_FOWNER` so it cannot enter the per-user directories
after handing them over, and one agent uid has no permission bits on another
uid's workspace or state directory. That last part is what makes the split real
rather than cosmetic — restricted root is not omnipotent.

The SDK is pointed at a wrapper instead of the bundled binary:

```ts
// src/agent.ts
pathToClaudeCodeExecutable: "/usr/local/bin/claude-as-agent"   // sdk.d.ts:2221
```

with `AGENT_UID=<numeric uid>` in the agent env. The wrapper refuses to run for
anything but uid 0, rejects an `AGENT_UID` outside 20000–59999 (so it can never
be 0 or a system uid), and does:

```sh
exec setpriv --reuid="$AGENT_UID" --regid="$AGENT_UID" --clear-groups \
     --inh-caps=-all --bounding-set=-all --no-new-privs -- \
     sh -c 'umask 077; exec "$0" "$@"' \
     /app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude "$@"
```

Empty groups matter: an agent must never inherit `gid 0`. That gives the agent's
shell an empty capability set, so it cannot read the bot's `/proc/<pid>/environ`,
`ls /app/data`, or another user's workspace. `SETPCAP` is in the bot's
capability list purely because `setpriv --bounding-set=-all` silently does
nothing without it.

### Data layout

```
data/users.json      per-user credentials as v2 records (AES-256-GCM), keyed by Slack
                     user id, plus the non-secret `savedAt`/`updatedAt` timestamps
data/uids.json       Slack user id -> stable numeric uid (never reused)
data/sessions.json   channel:threadTs:slackUserId -> Claude session id
data/dedupe.json     recently handled channel:messageTs keys (TTL-pruned)
data/prefs.json      slackUserId -> chosen model and stats-footer mode (not secret, 0600)
data/usage.json      per-user token/cost usage: UTC daily buckets (90 days), per model,
                     all time (numbers and model ids only, 0600)
workspaces/<id>/     per-user cwd (<uid>:0 0710)
workspaces/<id>/uploads/<messageTs>/  downloaded attachments (<uid>:<uid> 0700, files 0600)
agent-state/<uid>/home/    HOME (<uid>:<uid> 0700)
agent-state/<uid>/claude/  CLAUDE_CONFIG_DIR + transcripts (<uid>:<uid> 0700)
agent-state/<uid>/tmp/     TMPDIR (<uid>:<uid> 0700)
```

`data/claude/` and `agent-state/claude/` from older versions are no longer used
(the latter is reclaimed to root on startup so no agent can read the old shared
transcripts) and can be deleted.

## Local development

```sh
npm install
cp .env.example .env
./scripts/init-secrets.sh     # or point SLACK_*_FILE / ENCRYPTION_KEYS_FILE somewhere
npm run dev                   # tsx watch
npm run typecheck
npm test                      # node:test via tsx
npm run build && npm start
```

If you prefer plain env vars locally, set `ALLOW_INSECURE_ENV_SECRETS=1` plus
`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` and `ENCRYPTION_KEY`; the bot logs a warning
for every secret it reads that way and this must never be used for a deployment.

Outside Docker the uid split is skipped (`AGENT_UID` is still set, but
`/usr/local/bin/claude-as-agent` does not exist), so the agent runs as you and
`agent-state/<uid>/` is just a local directory you own.

## Automatic deployment

`.github/workflows/ci.yml` runs the typecheck, tests, build and Docker build on
every pull request and every push to `main`. When a push to `main` passes, the
workflow fast-forwards the `production` branch, and Coolify deploys that branch
from `docker-compose.coolify.yml`. A failing commit is never deployed.

To set it up on another server, create a Coolify application from your fork
(branch `production`, build pack Docker Compose, file
`/docker-compose.coolify.yml`), turn pull request previews off, and create the
host directories listed at the top of that file. Each deploy restarts the bot
and interrupts requests in progress.
