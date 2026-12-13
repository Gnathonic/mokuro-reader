#!/usr/bin/env bash
# Rebuild this worktree for production and (re)start `vite preview` on a port,
# in the background. For iterating on the import tests against a real build:
#
#   scripts/import-bench/rebuild-preview.sh 5184
#   E2E_PORT=5184 npx playwright test -c playwright.import.config.ts integrity
set -euo pipefail
port=${1:-5184}
cd "$(git rev-parse --show-toplevel)"
mkdir -p test-results
old=$(ss -ltnp 2>/dev/null | grep ":$port " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
if [ -n "$old" ]; then kill "$old"; fi
VITE_ANILIST_CLIENT_ID=${VITE_ANILIST_CLIENT_ID:-e2e-anilist-client} npx vite build > test-results/build.log 2>&1 \
  || { tail -30 test-results/build.log; exit 1; }
nohup npx vite preview --port "$port" --strictPort > "test-results/preview-$port.log" 2>&1 &
until curl -sf -o /dev/null "http://localhost:$port/"; do sleep 0.5; done
echo "serving the build on http://localhost:$port"
