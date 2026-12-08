#!/usr/bin/env bash
# Build a git ref of the reader for production and serve it, for the import
# speed benchmark (e2e/import/speed.spec.ts).
#
#   scripts/import-bench/serve-ref.sh <ref|.> <port>
#   scripts/import-bench/serve-ref.sh <ref> build      # build only, serve nothing
#
# `.` serves the current worktree's own build. Any other ref is checked out
# into a cache directory (IMPORT_BENCH_CACHE, default ~/.cache/mokuro-import-bench),
# installed with `npm ci` and built once per commit; later calls reuse the build.
# The server runs in the foreground: stop it with Ctrl-C (or kill the process).
set -euo pipefail

ref=${1:?usage: serve-ref.sh <ref|.> <port>}
port=${2:?usage: serve-ref.sh <ref|.> <port>}
repo=$(git rev-parse --show-toplevel)

if [ "$ref" = "." ]; then
  dir=$repo
  stamp="$dir/.svelte-kit/import-bench-built"
  # The working tree changes under us: always rebuild.
  rm -f "$stamp"
else
  cache=${IMPORT_BENCH_CACHE:-$HOME/.cache/mokuro-import-bench}
  mkdir -p "$cache"
  # Old builds are regenerable and large (node_modules per ref): declare them.
  [ -f "$cache/.retention" ] || echo "scratch 14d" > "$cache/.retention"
  commit=$(git -C "$repo" rev-parse --verify "$ref^{commit}")
  dir="$cache/${ref//\//_}-${commit:0:10}"
  stamp="$dir/.import-bench-built"
  if [ ! -d "$dir" ]; then
    git -C "$repo" worktree add --detach "$dir" "$commit" >&2
  fi
fi

cd "$dir"
if [ ! -f "$stamp" ]; then
  if [ "$ref" != "." ]; then npm ci --no-audit --no-fund >&2; fi
  # `vite build` alone: the release checks that follow it in `npm run build`
  # do not exist in every old release, and are not what is being measured.
  VITE_ANILIST_CLIENT_ID=${VITE_ANILIST_CLIENT_ID:-e2e-anilist-client} npx vite build >&2
  touch "$stamp"
fi
if [ "$port" = "build" ]; then
  echo "built $ref in $dir" >&2
  exit 0
fi
echo "serving $ref from $dir on http://localhost:$port" >&2
exec npx vite preview --port "$port" --strictPort
