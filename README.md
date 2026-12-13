# slack-claude-bot

A Slack bot (Bolt for JS, Socket Mode) that relays messages to Claude through the
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk).

Every Slack user connects **their own** Claude credential. Credentials are
encrypted at rest (AES-256-GCM with per-user HKDF keys), never logged, and only
ever exposed to the agent subprocess as `CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY`. The bot's own secrets (Slack tokens, master keys) are read
from files, never from the environment.

- Mention the bot in a channel, or DM it — replies always land in the thread.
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
   already declares the three slash commands under
   `features.slash_commands` (Socket Mode apps need no request URL):
   - `/claude-login` — connect your credential
   - `/claude-logout` — delete your credential
   - `/claude-reset` — clear your thread sessions
2. Install the app to your workspace.
3. Create an **App-Level Token** with the `connections:write` scope
   (**Basic Information → App-Level Tokens**).

The manifest requests `channels:history`, `groups:history`, `mpim:history`
(full thread transcripts for context) and `files:read` (attachments), on top of
the event/command scopes. Whenever a scope changes you must **reinstall the app
and re-authorise it** (OAuth & Permissions → *Reinstall to Workspace*),
otherwise Slack keeps issuing tokens without the new scopes and thread context /
file downloads silently fail.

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

Set `ALLOWED_SLACK_USER_IDS=U123,U456` to restrict the bot to specific users;
everyone else gets a polite refusal.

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
`data/sessions.json`, `data/uids.json`, `data/dedupe.json`. The mode is checked
and repaired at startup and on every write.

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

The Claude credential only ever transits the `/claude-login` modal. It is
validated, encrypted and stored; the modal acknowledgement, the confirmation DM
and the logs contain no trace of it. Slack message retention is therefore
irrelevant for credential exposure — the token is never posted as a message.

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
src/index.ts         Bolt app: triggers, modal wiring, slash commands, thread queue, UX
src/agent.ts         runQuery(): builds Options + minimal env, streams SDK messages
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
src/errors.ts        pure error classifier (auth / usage limit / overloaded)
src/dedupe.ts        duplicate-delivery guard for Slack events
src/uploads.ts       safe attachment download/sanitizer/writer
src/threadContext.ts thread transcript -> bounded prompt context
src/store.ts         encrypted user store + session store, atomic 0600 JSON writes
src/slackFormat.ts   Markdown -> mrkdwn, 3500-char chunking (keeps code fences)
scripts/init-secrets.sh  create ./secrets (700/600) for docker compose
docker/claude-as-agent  setpriv launcher that becomes AGENT_UID before exec'ing Claude
```

- **Triggers**: `app_mention` in channels, and `message` with
  `channel_type === "im"` (plain messages and user `file_share` uploads; bot
  messages and other subtypes ignored). Thread key is `event.thread_ts ??
  event.ts`.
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
  `workspaces/<slackUserId>/uploads/<messageTs>/` with sanitized names. The bot
  can write there but cannot read the files back; the user's agent uid owns
  them (mode 0600).
- **Agent**: `permissionMode: "bypassPermissions"` with
  `allowDangerouslySkipPermissions: true`, `settingSources: []`, tools limited to
  Read/Write/Edit/Glob/Grep/Bash/WebSearch/WebFetch, `cwd` = the user's
  workspace.
- **Errors**: every turn, thrown errors and error results alike, is classified
  (401/403/invalid key/expired OAuth → re-login, 429/usage limit → friendly
  message, 529/overloaded → retry later).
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
pathToClaudeCodeExecutable: "/usr/local/bin/claude-as-agent"   // sdk.d.ts:1491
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
data/users.json      per-user credentials as v2 records (AES-256-GCM), keyed by Slack user id
data/uids.json       Slack user id -> stable numeric uid (never reused)
data/sessions.json   channel:threadTs:slackUserId -> Claude session id
data/dedupe.json     recently handled channel:messageTs keys (TTL-pruned)
workspaces/<id>/     per-user cwd (<uid>:0 0710)
workspaces/<id>/uploads/<messageTs>/  downloaded attachments (<uid>:0 0710, files 0600)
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
