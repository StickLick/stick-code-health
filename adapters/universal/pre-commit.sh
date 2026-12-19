#!/bin/sh
# stick-code-health-managed
# Git pre-commit hook installed by stick-code-health.
set -eu

TOOL_ROOT="<TOOL_ROOT>"
if [ ! -f "$TOOL_ROOT/bin/cli.mjs" ]; then
  echo "[stick-code-health] Skipping pre-commit check (missing $TOOL_ROOT/bin/cli.mjs)" >&2
  exit 0
fi

exec node "$TOOL_ROOT/bin/cli.mjs" check --staged
