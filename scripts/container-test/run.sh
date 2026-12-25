#!/bin/sh
# Real-container tests for the upload race and the privilege layout.
#
#   scripts/container-test/run.sh new          build slack-claude-bot:hotfix-test from the working tree, run race + functional + knowledge + classifier + Slack MCP token isolation + Orchard capability set
#                                              (with SKIP_BUILD=1 it uses $IMAGE and $TEST_IMAGE as they are; CI builds once)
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
# The `test` target of the Dockerfile: the same image plus sources and Bun.
TEST_IMAGE="${TEST_IMAGE:-$IMAGE-modules}"
SECONDS_RACE="${RACE_SECONDS:-45}"
CLAUDE_BIN=/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude
TMP_DIRS=""

cleanup() {
    for c in scb-hotfix-race scb-hotfix-func scb-hotfix-knowledge scb-hotfix-classifier scb-hotfix-mcp \
             scb-hotfix-orchard scb-hotfix-orchard-launcher scb-hotfix-orchard-compose \
             scb-hotfix-orchard-env scb-hotfix-tini-default scb-hotfix-tini-init; do
        docker rm -f "$c" >/dev/null 2>&1 || true
    done
    for v in scb-hotfix-data scb-hotfix-ws scb-hotfix-state; do docker volume rm -f "$v" >/dev/null 2>&1 || true; done
    if [ -n "$TMP_DIRS" ]; then rm -rf $TMP_DIRS; fi
}
trap cleanup EXIT
cleanup

newtmp() {
    d="$(mktemp -d "${TMPDIR:-/tmp}/scb-orchard.XXXXXX")"
    TMP_DIRS="$TMP_DIRS $d"
    printf '%s\n' "$d"
}

run() { # name, extra-env..., -- args
    name="$1"; shift
    docker run --rm --name "$name" \
        --user 0:0 --security-opt no-new-privileges:true \
        --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add SETPCAP --cap-add CHOWN \
        --init --read-only --tmpfs /tmp:mode=1777 --tmpfs /canary:mode=0755 \
        -v scb-hotfix-data:/app/data -v scb-hotfix-ws:/app/workspaces -v scb-hotfix-state:/app/agent-state \
        -v "$HERE":/test:ro "$@"
}

# Orchard's pod security context: exactly these capabilities, no SETPCAP, no
# init process, no read-only root filesystem.
run_orchard() { # name, extra docker-run args...
    name="$1"; shift
    docker run --rm --name "$name" \
        --user 0:0 --security-opt no-new-privileges:true \
        --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add CHOWN \
        --cap-add FOWNER --cap-add DAC_OVERRIDE --cap-add SYS_CHROOT --cap-add NET_BIND_SERVICE \
        --stop-timeout 30 \
        -v "$HERE":/test:ro "$@"
}

FAILED=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1" >&2; FAILED=1; }

# A detached container with the image's real entrypoint (tini). Never used for
# the bot itself: /test/tini.mjs is a tiny fake workload.
tini_signal() { # tag, extra docker-run args...
    tag="$1"; shift
    out="$(newtmp)"
    name="scb-hotfix-tini-$tag"
    cid="$(docker run -d --name "$name" -v "$HERE":/test:ro -v "$out:/out" "$@" "$IMAGE" node /test/tini.mjs signal)"
    i=0
    while [ ! -f "$out/ready" ] && [ "$i" -lt 50 ]; do sleep 0.2; i=$((i + 1)); done
    if [ ! -f "$out/ready" ]; then
        fail "tini $tag: node never became ready"
        docker rm -f "$cid" >/dev/null 2>&1 || true
        return
    fi
    docker stop -t 5 "$cid" >/dev/null 2>&1 || true
    code="$(docker wait "$cid" 2>/dev/null || true)"
    if [ -f "$out/term" ] && [ "$code" = "0" ]; then
        pass "tini $tag: SIGTERM reached the program and it exited 0"
    else
        fail "tini $tag: signal did not reach node (exit ${code:-unknown}, term file $([ -f "$out/term" ] && echo yes || echo no))"
    fi
    docker rm -f "$cid" >/dev/null 2>&1 || true
}

tini_orphan() { # tag, expected pid 1, extra docker-run args...
    tag="$1"; expect_pid1="$2"; shift 2
    out="$(newtmp)"
    name="scb-hotfix-tini-$tag"
    cid="$(docker run -d --name "$name" -v "$HERE":/test:ro -v "$out:/out" "$@" "$IMAGE" node /test/tini.mjs orphan)"
    code="$(docker wait "$cid" 2>/dev/null || true)"
    zombies="$(cat "$out/zombies" 2>/dev/null || echo missing)"
    pid1="$(cat "$out/pid1" 2>/dev/null || echo missing)"
    if [ "$code" = "0" ] && [ "$zombies" = "0" ] && [ "$pid1" = "$expect_pid1" ]; then
        pass "tini $tag: pid1=$pid1 reaped the orphan (zombies=0)"
    else
        fail "tini $tag: orphan not reaped (exit ${code:-unknown}, pid1=${pid1}, want ${expect_pid1}, zombies=${zombies})"
    fi
    docker rm -f "$cid" >/dev/null 2>&1 || true
}

case "${1:-new}" in
new)
    if [ "${SKIP_BUILD:-0}" = "1" ]; then
        echo "== using the existing $IMAGE (SKIP_BUILD=1) =="
    else
        docker build -q -t "$IMAGE" "$ROOT" >/dev/null
        docker build -q --target test -t "$TEST_IMAGE" "$ROOT" >/dev/null
    fi
    echo "== the deployed image: compose capability set =="
    run scb-hotfix-func --entrypoint node "$IMAGE" /test/smoke.mjs
    cleanup
    echo "== the deployed image: Orchard capability set =="
    run_orchard scb-hotfix-orchard --entrypoint node "$IMAGE" /test/smoke.mjs
    cleanup
    echo "== race (new code, ${SECONDS_RACE}s) =="
    run scb-hotfix-race -e EXPECT_READONLY=1 --entrypoint bun "$TEST_IMAGE" /test/test.mjs race "$SECONDS_RACE"
    cleanup
    echo "== functional =="
    run scb-hotfix-func -e EXPECT_READONLY=1 --entrypoint bun "$TEST_IMAGE" /test/test.mjs functional
    cleanup
    echo "== knowledge race and layout =="
    run scb-hotfix-knowledge -e EXPECT_READONLY=1 --entrypoint bun "$TEST_IMAGE" /test/knowledge.mjs
    cleanup
    echo "== classifier sandbox =="
    # The stub replaces the bundled CLI only inside this container, so the real
    # wrapper and Agent SDK path are exercised without calling Anthropic.
    run scb-hotfix-classifier \
        -v "$HERE/stub-claude:$CLAUDE_BIN:ro" \
        --entrypoint bun "$TEST_IMAGE" /test/classifier.mjs
    cleanup
    echo "== Slack MCP proxy: the user's token never reaches the agent =="
    run scb-hotfix-mcp --entrypoint bun "$TEST_IMAGE" /test/mcp-proxy.mjs
    cleanup

    echo "== Orchard capability set: sandbox and helpers =="
    run_orchard scb-hotfix-orchard --entrypoint bun "$TEST_IMAGE" /test/orchard.mjs sandbox
    cleanup

    echo "== Orchard capability set: launcher =="
    run_orchard scb-hotfix-orchard-launcher \
        -v "$HERE/stub-claude-orchard:$CLAUDE_BIN:ro" \
        --entrypoint bun "$TEST_IMAGE" /test/orchard.mjs launcher
    cleanup

    echo "== compose capability set: bounding set still dropped =="
    run scb-hotfix-orchard-compose \
        -v "$HERE/stub-claude-orchard:$CLAUDE_BIN:ro" \
        --entrypoint bun "$TEST_IMAGE" /test/orchard.mjs compose
    cleanup

    echo "== image deploy configuration =="
    default_commit="$(run_orchard scb-hotfix-orchard-env --entrypoint sh "$IMAGE" -c 'printf %s "${SOURCE_COMMIT-<unset>}"')"
    if [ "$default_commit" = "" ]; then
        pass "an image built without GIT_SHA has an empty SOURCE_COMMIT"
    else
        fail "SOURCE_COMMIT is '$default_commit' without a build arg"
    fi
    sha="0123456789abcdef0123456789abcdef01234567"
    runtime_commit="$(run_orchard scb-hotfix-orchard-env --entrypoint sh -e SOURCE_COMMIT="$sha" "$IMAGE" -c 'printf %s "$SOURCE_COMMIT"')"
    if [ "$runtime_commit" = "$sha" ]; then
        pass "a runtime SOURCE_COMMIT overrides the image ENV"
    else
        fail "runtime SOURCE_COMMIT did not win (got '$runtime_commit')"
    fi
    cleanup

    echo "== tini entrypoint: signal forwarding and orphan reaping =="
    tini_signal default
    tini_signal init --init
    tini_orphan default tini
    tini_orphan init docker-init --init
    cleanup

    if [ "$FAILED" -ne 0 ]; then
        echo "container tests failed" >&2
        exit 1
    fi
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
