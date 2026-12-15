#!/usr/bin/env bash
# Create ./secrets for docker compose.
#
#   ./scripts/init-secrets.sh          # create missing files, keep existing ones
#   ./scripts/init-secrets.sh --force  # overwrite everything (new master key!)
#
# Layout (all files mode 600, directory mode 700):
#
#   secrets/slack_bot_token    xoxb-…   bot user OAuth token
#   secrets/slack_app_token    xapp-…   app-level token (connections:write)
#   secrets/encryption_keys    k1:<64 hex>   master key for users.json
#
# Optional (only for Slack's hosted MCP server, never required):
#
#   secrets/slack_client_secret   the Slack app's client secret
#
# Create it by hand when you enable that feature:
#   printf '%s' "$SECRET" > secrets/slack_client_secret && chmod 600 ...
# A missing file only leaves the feature off; startup is unaffected.
#
# Compose mounts these at /run/secrets/<name> as bind mounts, so the host file
# mode is what the container sees. The bot refuses group/world readable files.
#
# --force replaces the master key, which makes existing encrypted credentials in
# data/users.json unreadable: every user then has to run /claude-login again.
set -euo pipefail

umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SECRETS_DIR="${SECRETS_DIR:-$ROOT/secrets}"

FORCE=0
for arg in "$@"; do
    case "$arg" in
        --force) FORCE=1 ;;
        -h|--help)
            sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "init-secrets: unknown argument '$arg' (use --force)" >&2
            exit 2
            ;;
    esac
done

mkdir -p "$SECRETS_DIR"
chmod 700 "$SECRETS_DIR"

exists() {
    [ -e "$1" ] || [ -L "$1" ]
}

# write_secret <path> <content>
write_secret() {
    local target="$1" content="$2"
    if exists "$target" && [ "$FORCE" -ne 1 ]; then
        echo "init-secrets: keeping existing $(basename "$target")"
        return 0
    fi
    if [ -L "$target" ]; then
        echo "init-secrets: $target is a symlink; remove it first" >&2
        return 1
    fi
    # Write via a temporary file in the same directory, then rename, so a
    # half-written secret never exists. umask 077 + explicit chmod = 600.
    local tmp
    tmp="$(mktemp "$SECRETS_DIR/.secret.XXXXXX")"
    printf '%s\n' "$content" >"$tmp"
    chmod 600 "$tmp"
    mv -f "$tmp" "$target"
    chmod 600 "$target"
    echo "init-secrets: wrote $target (mode 600)"
}

# read_token <env name> <expected prefix> <path>
read_token() {
    local name="$1" prefix="$2" target="$3"
    if exists "$target" && [ "$FORCE" -ne 1 ]; then
        echo "init-secrets: keeping existing $(basename "$target")"
        return 0
    fi

    local value=""
    while :; do
        printf '%s (%s): ' "$name" "$prefix" >&2
        IFS= read -rs value || true
        printf '\n' >&2
        value="${value#"${value%%[![:space:]]*}"}"
        value="${value%"${value##*[![:space:]]}"}"
        if [ -z "$value" ]; then
            echo "init-secrets: $name must not be empty" >&2
            continue
        fi
        case "$value" in
            "$prefix"*) ;;
            *)
                echo "init-secrets: $name must start with '$prefix'" >&2
                continue
                ;;
        esac
        if printf '%s' "$value" | grep -q '[[:space:]]'; then
            echo "init-secrets: $name must not contain whitespace" >&2
            continue
        fi
        break
    done

    write_secret "$target" "$value"
}

read_token "SLACK_BOT_TOKEN" "xoxb-" "$SECRETS_DIR/slack_bot_token"
read_token "SLACK_APP_TOKEN" "xapp-" "$SECRETS_DIR/slack_app_token"

if exists "$SECRETS_DIR/encryption_keys" && [ "$FORCE" -ne 1 ]; then
    echo "init-secrets: keeping existing encryption_keys"
else
    # "k1" is the first key id; append a new <id>:<64 hex> line to rotate.
    write_secret "$SECRETS_DIR/encryption_keys" "k1:$(openssl rand -hex 32)"
fi

chmod 700 "$SECRETS_DIR"
for file in slack_bot_token slack_app_token encryption_keys; do
    if [ -e "$SECRETS_DIR/$file" ]; then
        chmod 600 "$SECRETS_DIR/$file"
    fi
done

echo
echo "Done. Next:"
echo "  1. docker compose up -d --build"
echo "  2. keep ./secrets out of git (it is in .gitignore) and back it up:"
echo "     losing encryption_keys makes every stored credential unreadable."
