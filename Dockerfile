# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Commit stage: which commit this image is being built from, worked out from
# the git metadata in the build context.
#
# Orchard builds with the whole clone as the build context, but the
# `git rev-parse HEAD || echo unknown` its builder runs fails there, so the
# GIT_SHA build argument arrives as the literal "unknown" and /healthz could
# never report the deployed commit. .dockerignore lets through only
# .git/HEAD, .git/packed-refs and .git/refs/heads/**, which is enough to
# resolve a detached HEAD, a loose branch ref or a packed one, shallow clones
# included — no git binary in the image and no repository objects in it either.
#
# The whole (already reduced) context is copied rather than .git on its own:
# COPY cannot name an optional path, and a build without .git is legitimate (a
# git archive export, a source tarball, a linked worktree where .git is a FILE).
# docker/resolve-commit.sh writes the one-line file, empty in all those cases.
# ---------------------------------------------------------------------------
FROM node:22-slim AS commit

COPY . /context
COPY docker/resolve-commit.sh /usr/local/bin/resolve-commit
RUN sh /usr/local/bin/resolve-commit /context /commit

# ---------------------------------------------------------------------------
# Build stage: compile the bot into one executable (scripts/build.ts).
#
# The x64 build targets Bun's "baseline" runtime, which also runs on hosts
# without AVX2.
# ---------------------------------------------------------------------------
FROM oven/bun:1.4.5 AS build

WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile

COPY tsconfig.json ./
COPY scripts/build.ts ./scripts/build.ts
COPY src ./src
RUN set -eux; \
    case "$(uname -m)" in \
        x86_64) target=bun-linux-x64-baseline ;; \
        aarch64) target=bun-linux-arm64 ;; \
        *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    bun scripts/build.ts "$target" dist/slack-claude-bot

# The Agent SDK is inside the executable, but the Claude Code CLI it starts is a
# native binary in its own package. That package is all the image needs from
# node_modules; claude-as-agent looks for it under the same path.
RUN set -eux; \
    mkdir -p /out/node_modules/@anthropic-ai; \
    cp -rL node_modules/@anthropic-ai/claude-agent-sdk-linux-* /out/node_modules/@anthropic-ai/

# ---------------------------------------------------------------------------
# Runtime stage: the executable, plus tools the agent's Bash tool can usefully
# rely on. Node and npm are among those tools; the bot itself does not use them.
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

# The base image's bundled npm (10.9.x) vendors cross-spawn 7.0.6, which has a
# fixable CRITICAL advisory (argument injection through batch files on Windows).
# The bot never uses that copy — npm here is a tool for the agent's shell — so
# pin the current npm, which vendors no cross-spawn at all. Pinned on purpose:
# the image should not change because a registry moved.
RUN npm install -g --no-audit --no-fund npm@11.21.3 \
    && npm cache clean --force

COPY --from=build --chown=root:root /out/node_modules ./node_modules

# Fail the build early if the bundled CLI binary cannot execute on this image
# (e.g. a missing libc/libstdc++ dependency).
RUN set -eux; \
    BIN="$(find node_modules/@anthropic-ai -maxdepth 2 -type f -name claude | head -n 1)"; \
    test -n "$BIN"; \
    "$BIN" --version

# Root-owned and not writable by agents: the file helpers run this same binary as
# an agent uid (src/selfExec.ts).
COPY --from=build --chown=root:root --chmod=0755 /app/dist/slack-claude-bot ./slack-claude-bot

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
# The commit this image was built from, one small file (see the commit stage at
# the top). It is copied last so a new commit rebuilds only this layer and the
# expensive apt/npm layers above stay cached. Root-owned 0444: the bot reads it
# at startup, agents may read it and nobody may rewrite it. An empty file means
# "unknown", which the health route reports as just {"ok":true}.
COPY --from=commit /commit /app/COMMIT
RUN chmod 0444 /app/COMMIT

# Orchard's builder may still pass the deployed commit as the build arg GIT_SHA;
# it is used when it is a full 40-character SHA and ignored otherwise (Orchard
# sends the literal "unknown" when its own git call fails), in which case the
# bot falls back to /app/COMMIT above. A runtime SOURCE_COMMIT (compose/Coolify)
# still wins over both. It is not on the agent environment allowlist, so agents
# never inherit it.
ARG GIT_SHA
ENV SOURCE_COMMIT=$GIT_SHA

# tini reaps orphaned agent processes and forwards signals to the bot. It also
# composes cleanly with compose's init: true (docker-init is PID 1, tini is its
# child, and signals still reach the bot).
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/slack-claude-bot"]

# ---------------------------------------------------------------------------
# Test stage (docker build --target test): the runtime image plus the sources,
# their dependencies and Bun, so scripts/container-test can import single
# modules under the real capability sets. Never deployed.
# ---------------------------------------------------------------------------
FROM runtime AS test

COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/bunfig.toml ./bunfig.toml
COPY --from=build /app/src ./src

# The default target is the last stage: the image that is deployed.
FROM runtime
