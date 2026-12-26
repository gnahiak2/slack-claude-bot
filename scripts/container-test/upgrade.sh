#!/bin/sh
# Upgrade/rollback test on throw-away data only.
#
#   scripts/container-test/upgrade.sh
#
# The baseline is the release that is live right now, `origin/production` (the
# ref Coolify deploys), not `origin/main`: on a push to main the two are the
# same commit, and upgrading from yourself proves nothing.
#
# 1. seeds data/, workspaces/ and agent-state/ with the origin/production code
#    (already after the 094d728 migration); releases with a Dockerfile `test`
#    stage seed from that image, older releases from dist/ in the runtime image;
# 2. checks that the new image loads those stores, decrypts credentials and
#    keeps per-user owners, then starts it with the docker-compose.coolify.yml
#    options. Startup only counts as passing when it reached Slack and was
#    refused there: the bot logs the fatal invalid_auth line and exits 1. An
#    earlier exit, a hang or a network failure fails the script.
# 3. starts the origin/production image on the same data again, with the same
#    requirement, and reports exactly what a rollback would hit.
#
# Uses only throw-away images/volumes under a temporary directory. It never
# touches the live bot, its volumes or /srv/slack-claude-bot.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
NEW_IMAGE="${NEW_IMAGE:-slack-claude-bot:release-test}"
# The `test` target of the Dockerfile: the new image plus sources and Bun.
NEW_TEST_IMAGE="${NEW_TEST_IMAGE:-$NEW_IMAGE-modules}"
OLD_IMAGE="${OLD_IMAGE:-slack-claude-bot:production-baseline-test}"
# The baseline's own `test` target, when its Dockerfile has one: its runtime
# image holds only the compiled executable, so module imports need the sources.
OLD_TEST_IMAGE="${OLD_TEST_IMAGE:-$OLD_IMAGE-modules}"
OLD_REF="${OLD_REF:-origin/production}"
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

if ! docker image inspect "$NEW_TEST_IMAGE" >/dev/null 2>&1; then
    docker build -q --target test -t "$NEW_TEST_IMAGE" "$ROOT" >/dev/null
fi

# Both commits, so a log shows what was actually compared: the baseline is the
# commit production points at, the new image is the working tree (= HEAD here).
if ! OLD_SHA="$(git -C "$ROOT" rev-parse --verify "$OLD_REF^{commit}" 2>/dev/null)"; then
    echo "upgrade: cannot resolve the production baseline ref '$OLD_REF' (fetch the branches first)" >&2
    exit 1
fi
NEW_SHA="$(git -C "$ROOT" rev-parse HEAD)"
NEW_LABEL="$NEW_SHA"
if [ -n "$(git -C "$ROOT" status --porcelain 2>/dev/null)" ]; then
    NEW_LABEL="$NEW_SHA plus uncommitted changes"
fi
echo "== baseline $OLD_REF is $OLD_SHA =="
echo "== new image is the working tree at $NEW_LABEL =="
if [ "$OLD_SHA" = "$NEW_SHA" ]; then
    echo "== note: the baseline is the commit under test, so this only proves the" >&2
    echo "== data layout round-trips, not an upgrade from the live release ==" >&2
fi

echo "== building $OLD_IMAGE from $OLD_REF ($OLD_SHA) =="
git -C "$ROOT" archive "$OLD_REF" | tar -x -C "$OLD_SRC"
docker build -q -t "$OLD_IMAGE" "$OLD_SRC" >/dev/null

# A baseline from the Bun port on has a `test` stage (runtime + sources + Bun)
# and no dist/*.js in its runtime image, so the seed and rollback check import
# modules from that test image with Bun. Older Node baselines have no test
# stage; their runtime image still has dist/, so keep the node path.
OLD_MODULES_IMAGE="$OLD_IMAGE"
OLD_MODULES_ENTRYPOINT="node"
if [ -f "$OLD_SRC/Dockerfile" ] \
    && grep -qiE '^[[:space:]]*FROM[[:space:]].*[[:space:]]AS[[:space:]]+test([[:space:]]|$)' "$OLD_SRC/Dockerfile"; then
    echo "== building $OLD_TEST_IMAGE (test target) from $OLD_REF ($OLD_SHA) =="
    # Always rebuilt from $OLD_SRC, never reused from an earlier run's tag.
    docker build -q --target test -t "$OLD_TEST_IMAGE" "$OLD_SRC" >/dev/null
    OLD_MODULES_IMAGE="$OLD_TEST_IMAGE"
    OLD_MODULES_ENTRYPOINT="bun"
fi

mkdir -p "$TMP/data" "$TMP/workspaces" "$TMP/agent-state" "$TMP/secrets"
KEY1="$(openssl rand -hex 32 2>/dev/null || node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
printf 'xoxb-fake-upgrade-token\n' > "$TMP/secrets/slack_bot_token"
openssl rand -hex 16 > "$TMP/secrets/slack_signing_secret"
# Only a Socket Mode baseline (older than the HTTP port) reads this one.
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

# ---------------------------------------------------------------------------
# What a passing startup looks like
# ---------------------------------------------------------------------------
# The bot is started on purpose with throw-away Slack tokens it cannot use. A
# healthy build reads its stores, asks Slack who it is, is refused, logs
# exactly one fatal line and exits 1. Requiring both the line and the exit code
# is what makes "it started" mean "it got to Slack", instead of "the process
# did not crash immediately".
SLACK_REJECTED='fatal: An API error occurred: invalid_auth'
# Transport problems look different: the request never reached Slack, so the
# bot never learned the token is fake. On a GitHub runner with real network
# access this is a distinct failure, not a pass.
NETWORK_FAILURE='ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo|FetchError|socket hang up|Temporary failure in name resolution'
STARTUP_TIMEOUT="${STARTUP_TIMEOUT:-25}"

startup() { # name, image, logfile, [old]
    echo "== $1 startup ($2) =="
    # New image: every optional setting from docker-compose.coolify.yml, empty.
    # Old image: an older baseline may predate the optional settings in this
    # compose file (and treat an empty DATA_DIR as ""), so pass only the option
    # that baseline shipped with.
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
    timeout "${STARTUP_TIMEOUT}s" docker run --rm --name "$1" \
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
    STARTUP_CODE=$?
    set -e
    docker rm -f "$1" >/dev/null 2>&1 || true
    cat "$3"
    echo "---- exit code: $STARTUP_CODE ----"
}

# require_slack_rejected <name> <logfile>
# Uses STARTUP_CODE from the startup() call just made. Fails loudly: a startup
# that cannot be shown to have reached Slack is not evidence that the image
# works.
require_slack_rejected() {
    name="$1"
    log="$2"
    if [ "$STARTUP_CODE" = "124" ]; then
        echo "FAIL  $name: still running after ${STARTUP_TIMEOUT}s; startup never reached Slack" >&2
        return 1
    fi
    if [ "$STARTUP_CODE" = "137" ] || [ "$STARTUP_CODE" = "143" ]; then
        echo "FAIL  $name: killed with signal (exit $STARTUP_CODE) before startup finished" >&2
        return 1
    fi
    if [ "$STARTUP_CODE" != "1" ]; then
        echo "FAIL  $name: exited $STARTUP_CODE; the bot exits 1 when Slack refuses the fake tokens" >&2
        return 1
    fi
    if grep -qE "$NETWORK_FAILURE" "$log"; then
        echo "FAIL  $name: Slack was not reachable (network error in the log), so startup was never tested" >&2
        return 1
    fi
    if ! grep -qF "$SLACK_REJECTED" "$log"; then
        echo "FAIL  $name: the log has no '$SLACK_REJECTED' line, so startup never reached Slack" >&2
        return 1
    fi
    echo "PASS  $name: reached Slack and was refused there (exit $STARTUP_CODE)"
}

echo "== seeding with $OLD_MODULES_IMAGE ($OLD_REF at $OLD_SHA) =="
run_container scb-upgrade-seed --entrypoint "$OLD_MODULES_ENTRYPOINT" "$OLD_MODULES_IMAGE" /test/upgrade-seed.mjs

echo "== new image reads the production layout =="
run_container scb-upgrade-check-new --entrypoint bun "$NEW_TEST_IMAGE" /test/upgrade-check.mjs

startup scb-upgrade-new "$NEW_IMAGE" "$TMP/new-startup.log"
require_slack_rejected scb-upgrade-new "$TMP/new-startup.log"

echo "== rollback: the production image reads the data the new image left =="
run_container scb-upgrade-check-old --entrypoint "$OLD_MODULES_ENTRYPOINT" "$OLD_MODULES_IMAGE" /test/upgrade-check.mjs

startup scb-upgrade-old "$OLD_IMAGE" "$TMP/old-startup.log" old
require_slack_rejected scb-upgrade-old "$TMP/old-startup.log"

# Extra observation for an image-only rollback that keeps the new compose file:
# the release in production does not treat an empty DATA_DIR as unset. Recorded,
# never enforced: this is a report about one more combination, not a gate.
startup scb-upgrade-old-newenv "$OLD_IMAGE" "$TMP/old-startup-newenv.log" new
if grep -qF "$SLACK_REJECTED" "$TMP/old-startup-newenv.log" && [ "$STARTUP_CODE" = "1" ]; then
    echo "== observation: the production image with the new environment also reached Slack (exit 1) =="
else
    echo "== observation: the production image with the new environment did not reach Slack (exit $STARTUP_CODE); recorded only =="
fi

echo "== upgrade test finished =="
