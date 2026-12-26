#!/bin/sh
# Work out which commit an image is being built from, out of the git metadata
# that .dockerignore let into the build context.
#
#   docker/resolve-commit.sh <context-dir> <output-file>
#
# Writes one line to <output-file>: a full 40-character lower-case object name,
# or an empty file when there is nothing trustworthy to report. It never fails
# the build, because "no commit" is a legitimate answer (a source tarball, a
# `git archive` export, a linked worktree whose git dir is elsewhere) and the
# bot reports just {"ok":true} in that case.
#
# .dockerignore lets through only .git/HEAD, .git/packed-refs and
# .git/refs/heads/**: enough for a detached HEAD (HEAD holds the object name),
# a loose branch ref (.git/refs/heads/<branch> holds it) and a packed one
# (packed-refs holds "<sha> <ref>"), shallow clones included. Nothing else from
# .git is in the context, so this needs no git binary and puts no repository
# in the image.
#
# Deliberately not `set -e`: every unreadable piece below falls back to the
# empty file rather than breaking the build.
set -u

src=${1:?usage: resolve-commit.sh <context-dir> <output-file>}
out=${2:?usage: resolve-commit.sh <context-dir> <output-file>}

# Start from "no commit", so any early exit below still leaves a valid answer.
: > "$out"

gitdir="$src/.git"

# A .git that is a FILE means a linked worktree ("gitdir: /somewhere/else"): the
# real git directory is outside the context, so there is nothing to read.
[ -d "$gitdir" ] || exit 0

head_file="$gitdir/HEAD"
[ -f "$head_file" ] || exit 0

line=$(head -n 1 "$head_file" 2>/dev/null | tr -d '\r\n')

case "$line" in
    "ref: "*)
        ref=${line#ref: }
        loose="$gitdir/$ref"
        if [ -f "$loose" ]; then
            sha=$(head -n 1 "$loose" 2>/dev/null | tr -d '\r\n')
        elif [ -f "$gitdir/packed-refs" ]; then
            # Copied first so the loop is not run in a pipeline subshell: a
            # `sha` assigned there would not survive. The appended newline keeps
            # a last line without one from being dropped by `read`.
            packed="${out}.packed-refs"
            cat "$gitdir/packed-refs" > "$packed" 2>/dev/null
            printf '\n' >> "$packed"
            sha=""
            # Each packed-refs line is "<object name> <ref>"; a peeled "^<id>"
            # line and the "# pack-refs with:" header never match.
            while read -r packed_commit packed_ref rest; do
                if [ "$packed_ref" = "$ref" ]; then
                    sha=$packed_commit
                    break
                fi
            done < "$packed"
            rm -f "$packed"
        else
            sha=""
        fi
        ;;
    "")
        # An empty HEAD file is not a ref and not an object name.
        sha=""
        ;;
    *)
        # Detached HEAD: the file holds the object name itself.
        sha=$line
        ;;
esac

# Only a full object name survives: refs and HEAD can hold anything, and the
# bot must never report a value that its own validator would reject.
case "$sha" in
    *[!0-9a-fA-F]*) sha="" ;;
esac
[ ${#sha} -eq 40 ] || sha=""

if [ -n "$sha" ]; then
    printf '%s\n' "$sha" | tr 'A-F' 'a-f' > "$out"
fi

exit 0
