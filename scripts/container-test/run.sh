#!/bin/sh
# Real-container tests for the upload race and the privilege layout.
#
#   scripts/container-test/run.sh new          build slack-claude-bot:hotfix-test from the working tree, run race + functional + knowledge + classifier + Slack MCP token isolation
#                                              (with SKIP_BUILD=1 it uses $IMAGE as it is; CI builds once)
#   scripts/container-test/run.sh old <ref>    build the same tag from git ref <ref> and run only the
#                                              race, which must fail: exit 0 means the race was not
#                                              reproduced.
#
# Uses only the tag slack-claude-bot:hotfix-test and throw-away volumes
# (scb-hotfix-*); never touches :latest, the running bot or its volumes.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
IMAGE="${IMAGE:-slack-claude-bot:hotfix-test}"
SECONDS_RACE="${RACE_SECONDS:-45}"

cleanup() {
    for c in scb-hotfix-race scb-hotfix-func scb-hotfix-knowledge scb-hotfix-classifier scb-hotfix-mcp; do docker rm -f "$c" >/dev/null 2>&1 || true; done
    for v in scb-hotfix-data scb-hotfix-ws scb-hotfix-state; do docker volume rm -f "$v" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT
cleanup

run() { # name, extra-env..., -- args
    name="$1"; shift
    docker run --rm --name "$name" \
        --user 0:0 --security-opt no-new-privileges:true \
        --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add SETPCAP --cap-add CHOWN \
        --init --read-only --tmpfs /tmp:mode=1777 --tmpfs /canary:mode=0755 \
        -v scb-hotfix-data:/app/data -v scb-hotfix-ws:/app/workspaces -v scb-hotfix-state:/app/agent-state \
        -v "$HERE":/test:ro "$@"
}

case "${1:-new}" in
new)
    if [ "${SKIP_BUILD:-0}" = "1" ]; then
        echo "== using the existing $IMAGE (SKIP_BUILD=1) =="
    else
        docker build -q -t "$IMAGE" "$ROOT" >/dev/null
    fi
    echo "== race (new code, ${SECONDS_RACE}s) =="
    run scb-hotfix-race -e EXPECT_READONLY=1 --entrypoint node "$IMAGE" /test/test.mjs race "$SECONDS_RACE"
    cleanup
    echo "== functional =="
    run scb-hotfix-func -e EXPECT_READONLY=1 --entrypoint node "$IMAGE" /test/test.mjs functional
    cleanup
    echo "== knowledge race and layout =="
    run scb-hotfix-knowledge -e EXPECT_READONLY=1 --entrypoint node "$IMAGE" /test/knowledge.mjs
    cleanup
    echo "== classifier sandbox =="
    # The stub replaces the bundled CLI only inside this container, so the real
    # wrapper and Agent SDK path are exercised without calling Anthropic.
    run scb-hotfix-classifier \
        -v "$HERE/stub-claude:/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude:ro" \
        --entrypoint node "$IMAGE" /test/classifier.mjs
    cleanup
    echo "== Slack MCP proxy: the user's token never reaches the agent =="
    run scb-hotfix-mcp --entrypoint node "$IMAGE" /test/mcp-proxy.mjs
    ;;
old)
    REF="${2:?git ref}"
    TMP="$(mktemp -d)"
    git -C "$ROOT" archive "$REF" | tar -x -C "$TMP"
    docker build -q -t "$IMAGE" "$TMP" >/dev/null
    rm -rf "$TMP"
    echo "== race (old code $REF, ${SECONDS_RACE}s; expected to FAIL) =="
    # The race must lose on this ref: test.mjs exits 3 when the canary changed.
    # Exit 0 would mean the bug was not reproduced, so the demonstration proved
    # nothing; anything else is a crash. Both fail this mode.
    set +e
    run scb-hotfix-race -e STOP_ON_HIT=1 --entrypoint node "$IMAGE" /test/test.mjs race "$SECONDS_RACE"
    code=$?
    set -e
    cleanup
    if [ "$code" -ne 3 ]; then
        echo "FAIL  the image built from $REF did not fail the race as expected (exit $code, want 3)" >&2
        exit 1
    fi
    echo "PASS  the image built from $REF fails the race as expected (exit 3, canary touched)"
    ;;
esac
