#!/bin/sh
# Upgrade/rollback test on throw-away data only.
#
#   scripts/container-test/upgrade.sh
#
# 1. seeds data/, workspaces/ and agent-state/ with the origin/main image
#    (already after the 094d728 migration);
# 2. checks that the new image loads those stores, decrypts credentials and
#    keeps per-user owners, then starts it with the docker-compose.coolify.yml
#    options until Slack rejects the fake tokens;
# 3. starts the origin/main image on the same data again and reports exactly
#    what a rollback would hit.
#
# Uses only throw-away images/volumes under a temporary directory. It never
# touches the live bot, its volumes or /srv/slack-claude-bot.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
NEW_IMAGE="${NEW_IMAGE:-slack-claude-bot:release-test}"
OLD_IMAGE="${OLD_IMAGE:-slack-claude-bot:origin-main-test}"
OLD_REF="${OLD_REF:-origin/main}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/scb-upgrade.XXXXXX")"
OLD_SRC="$(mktemp -d "${TMPDIR:-/tmp}/scb-upgrade-src.XXXXXX")"
NAMES="scb-upgrade-seed scb-upgrade-check-new scb-upgrade-new scb-upgrade-check-old scb-upgrade-old scb-upgrade-old-newenv"

cleanup() {
    for name in $NAMES; do docker rm -f "$name" >/dev/null 2>&1 || true; done
    # The stores are root-owned after prepareRuntimeDirs; remove them as root.
    docker run --rm --user 0:0 --entrypoint sh \
        -v "$TMP:/v" "$NEW_IMAGE" -c 'rm -rf /v/data /v/workspaces /v/agent-state /v/secrets' \
        >/dev/null 2>&1 || true
    rm -rf "$TMP" "$OLD_SRC" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if ! docker image inspect "$NEW_IMAGE" >/dev/null 2>&1; then
    echo "== building $NEW_IMAGE =="
    docker build -q -t "$NEW_IMAGE" "$ROOT" >/dev/null
fi

echo "== building $OLD_IMAGE from $OLD_REF =="
git -C "$ROOT" archive "$OLD_REF" | tar -x -C "$OLD_SRC"
docker build -q -t "$OLD_IMAGE" "$OLD_SRC" >/dev/null

mkdir -p "$TMP/data" "$TMP/workspaces" "$TMP/agent-state" "$TMP/secrets"
KEY1="$(openssl rand -hex 32 2>/dev/null || node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
printf 'xoxb-fake-upgrade-token\n' > "$TMP/secrets/slack_bot_token"
printf 'xapp-fake-upgrade-token\n' > "$TMP/secrets/slack_app_token"
printf 'k1:%s\n' "$KEY1" > "$TMP/secrets/encryption_keys"
chmod 600 "$TMP/secrets/"*
# The bind mount keeps host ownership; make the secret files root-owned 0600 so
# the capability-dropped bot can read them.
docker run --rm --user 0:0 -v "$TMP/secrets:/s" --entrypoint sh "$NEW_IMAGE" \
    -c 'chown 0:0 /s/* && chmod 600 /s/*' >/dev/null

run_container() { # name, docker-run args... (including the image)
    name="$1"; shift
    docker run --rm --name "$name" \
        --user 0:0 --security-opt no-new-privileges:true \
        --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add SETPCAP --cap-add CHOWN \
        --init --read-only --tmpfs /tmp:mode=1777 --stop-timeout 30 \
        --memory 2g --pids-limit 512 \
        -v "$TMP/data:/app/data" \
        -v "$TMP/workspaces:/app/workspaces" \
        -v "$TMP/agent-state:/app/agent-state" \
        -v "$TMP/secrets:/run/secrets:ro" \
        -v "$HERE:/test:ro" \
        -e CLAUDE_MODEL= -e ALLOWED_MODELS= -e ALLOWED_SLACK_USER_IDS= \
        -e ADMIN_SLACK_USER_IDS= -e ALLOWED_CREDENTIAL_TYPES= \
        -e MAX_CONCURRENT_RUNS= -e MAX_CONCURRENT_RUNS_PER_USER= \
        -e INTERACTIVE_RUN_TIMEOUT_MINUTES= -e SCHEDULED_RUN_TIMEOUT_MINUTES= \
        -e SHUTDOWN_WAIT_MS= -e CHANNEL_INSTRUCTIONS_EDITORS= \
        -e SCHEDULES_ENABLED= -e ACTIVITY_STEPS= -e STREAM_RESPONSES= \
        -e STREAM_NATIVE= -e STATS_FOOTER= -e SHOW_COST= \
        -e AUTO_CLASSIFIER_MODEL= -e BUNDLED_SKILLS_DIR= -e LOG_LEVEL= \
        -e DATA_DIR= -e WORKSPACES_DIR= -e AGENT_STATE_DIR= \
        "$@"
}

startup() { # name, image, logfile, [old]
    echo "== $1 startup ($2) =="
    # New image: every optional setting from docker-compose.coolify.yml, empty.
    # Old image: origin/main's compose only passed CLAUDE_MODEL; its code treats
    # an empty DATA_DIR as "", so use the options that image shipped with.
    envargs="-e CLAUDE_MODEL= -e ALLOWED_MODELS= -e ALLOWED_SLACK_USER_IDS= \
        -e ADMIN_SLACK_USER_IDS= -e ALLOWED_CREDENTIAL_TYPES= \
        -e MAX_CONCURRENT_RUNS= -e MAX_CONCURRENT_RUNS_PER_USER= \
        -e INTERACTIVE_RUN_TIMEOUT_MINUTES= -e SCHEDULED_RUN_TIMEOUT_MINUTES= \
        -e SHUTDOWN_WAIT_MS= -e CHANNEL_INSTRUCTIONS_EDITORS= \
        -e SCHEDULES_ENABLED= -e ACTIVITY_STEPS= -e STREAM_RESPONSES= \
        -e STREAM_NATIVE= -e STATS_FOOTER= -e SHOW_COST= \
        -e AUTO_CLASSIFIER_MODEL= -e BUNDLED_SKILLS_DIR= -e LOG_LEVEL="
    if [ "${4:-new}" = "old" ]; then envargs="-e CLAUDE_MODEL="; fi
    set +e
    timeout 25s docker run --rm --name "$1" \
        --user 0:0 --security-opt no-new-privileges:true \
        --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add SETPCAP --cap-add CHOWN \
        --init --read-only --tmpfs /tmp:mode=1777 --stop-timeout 30 \
        --memory 2g --pids-limit 512 \
        -v "$TMP/data:/app/data" \
        -v "$TMP/workspaces:/app/workspaces" \
        -v "$TMP/agent-state:/app/agent-state" \
        -v "$TMP/secrets:/run/secrets:ro" \
        $envargs \
        "$2" >"$3" 2>&1
    code=$?
    set -e
    docker rm -f "$1" >/dev/null 2>&1 || true
    cat "$3"
    echo "---- exit code: $code ----"
}

echo "== seeding with $OLD_IMAGE ($OLD_REF layout) =="
run_container scb-upgrade-seed --entrypoint node "$OLD_IMAGE" /test/upgrade-seed.mjs

echo "== new image reads the origin/main layout =="
run_container scb-upgrade-check-new --entrypoint node "$NEW_IMAGE" /test/upgrade-check.mjs

startup scb-upgrade-new "$NEW_IMAGE" "$TMP/new-startup.log"

echo "== rollback: origin/main image reads the data the new image left =="
run_container scb-upgrade-check-old --entrypoint node "$OLD_IMAGE" /test/upgrade-check.mjs

startup scb-upgrade-old "$OLD_IMAGE" "$TMP/old-startup.log" old

# Extra observation for an image-only rollback that keeps the new compose file:
# origin/main does not treat an empty DATA_DIR as unset.
startup scb-upgrade-old-newenv "$OLD_IMAGE" "$TMP/old-startup-newenv.log" new

echo "== upgrade test finished =="
