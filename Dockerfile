# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Build stage: compile TypeScript.
# ---------------------------------------------------------------------------
FROM node:22-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------------------------------------------------------------------------
# Runtime stage: prod deps only, plus a few tools the agent's Bash tool can
# usefully rely on.
#
# Two kinds of uid live in this image:
#
#   root (the bot)  owns /app, /app/data and reads the Slack tokens + master
#                   keys from /run/secrets (compose mounts them there)
#   agent uids      one numeric uid per Slack user (20000-59999, allocated in
#                   data/uids.json), each owning its own workspace and
#                   agent-state/<uid> directory. Numeric ids need no passwd or
#                   group entries; setpriv(1) takes them directly.
#
# The bot starts Claude through /usr/local/bin/claude-as-agent, which setpriv's
# down to that user's uid, so one user's agent cannot read the bot's environment,
# the encrypted credential store, or another user's files.
# ---------------------------------------------------------------------------
FROM node:22-slim AS runtime

ENV NODE_ENV=production

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        libstdc++6 \
        util-linux \
        tini \
        python3 \
        python3-pip \
    && rm -rf /var/lib/apt/lists/*

# Pinned libraries behind the bundled document/spreadsheet/slides/research
# skills. Installing as root makes them root-owned and readable by every agent
# uid; `--break-system-packages` is Debian's flag for system-site installs.
RUN PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m pip install --no-cache-dir \
        python-docx==1.1.2 \
        openpyxl==3.1.5 \
        python-pptx==1.0.2 \
        beautifulsoup4==4.12.3 \
    && python3 -c "import docx, openpyxl, pptx, bs4; print('doc libs ok')"

WORKDIR /app

# The Agent SDK bundles the Claude Code CLI as a native binary through optional
# dependencies (@anthropic-ai/claude-agent-sdk-linux-x64 etc.). Do NOT use
# --omit=optional here, and do not install @anthropic-ai/claude-code instead.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# The base image's bundled npm (10.9.x) vendors cross-spawn 7.0.6, which has a
# fixable CRITICAL advisory (argument injection through batch files on Windows).
# The bot never uses that copy — npm here is a tool for the agent's shell — so
# pin the current npm, which vendors no cross-spawn at all. Pinned on purpose:
# the image should not change because a registry moved.
RUN npm install -g --no-audit --no-fund npm@11.21.3 \
    && npm cache clean --force

# Fail the build early if the bundled CLI binary cannot execute on this image
# (e.g. a missing libc/libstdc++ dependency).
RUN set -eux; \
    BIN="$(find node_modules/@anthropic-ai -maxdepth 2 -type f -name claude | head -n 1)"; \
    test -n "$BIN"; \
    "$BIN" --version

COPY --from=build /app/dist ./dist

# Bundled skills: a root-owned, agent-readable local plugin directory. The bot
# loads it explicitly per run; agents cannot modify it (no write bits).
COPY plugins/slack-skills /app/plugins/slack-skills
RUN chown -R root:root /app/plugins/slack-skills \
    && find /app/plugins/slack-skills -type d -exec chmod 0755 {} + \
    && find /app/plugins/slack-skills -type f -exec chmod 0644 {} +

# --- directory ownership ----------------------------------------------------
# data/ is root-only; workspaces/ and agent-state/ are root-owned parents that
# every agent uid can only traverse. Per-user subdirectories are created and
# chowned to that user's uid at runtime (see src/privileges.ts).
RUN set -eux; \
    install -d -m 0700 -o root -g root /app/data; \
    install -d -m 0755 -o root -g root /app/agent-state; \
    install -d -m 0755 -o root -g root /app/workspaces

# Privilege-dropping launcher for the Claude CLI. Root-owned so an agent cannot
# edit the thing that decides which uid it runs as (`--version` exercises the
# wrapper itself with a throw-away uid).
COPY docker/claude-as-agent /usr/local/bin/claude-as-agent
RUN chmod 0755 /usr/local/bin/claude-as-agent \
    && chown root:root /usr/local/bin/claude-as-agent \
    && AGENT_UID=20000 /usr/local/bin/claude-as-agent --version

# The bot itself runs as root so it can hand per-user directories to their uids;
# compose/Orchard drop every capability except the ones the bot needs.
#
# Orchard passes the deployed commit as the build arg GIT_SHA. Keep these last
# so a changing commit does not invalidate the expensive layers above. An unset
# or invalid value stays empty/invalid, which the bot treats as "no commit"; a
# runtime SOURCE_COMMIT (compose/Coolify) overrides the image ENV. It is not on
# the agent environment allowlist, so agents never inherit it.
ARG GIT_SHA
ENV SOURCE_COMMIT=$GIT_SHA

# tini reaps orphaned agent processes and forwards signals to node. It also
# composes cleanly with compose's init: true (docker-init is PID 1, tini is its
# child, and signals still reach node).
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
