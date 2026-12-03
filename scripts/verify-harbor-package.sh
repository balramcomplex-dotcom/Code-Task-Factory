#!/usr/bin/env bash
set -euo pipefail

PKG_DIR="${1:-}"
OUT_DIR="${2:-/tmp/forge-harbor-grading}"
HARBOR_BIN="${HARBOR_BIN:-$(command -v harbor || echo "$HOME/.cache/forge-harbor-venv/bin/harbor")}"

if [ -z "$PKG_DIR" ] || [ ! -d "$PKG_DIR/tasks" ]; then
  echo "Usage: bash scripts/verify-harbor-package.sh <package-dir> [output-dir]" >&2
  exit 2
fi

if [ ! -x "$HARBOR_BIN" ]; then
  echo "Error: harbor CLI not found. Install with: pip install \"harbor==0.25.*\"" >&2
  exit 2
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

echo "=== FORGE Harbor 0.25.x Grading Matrix ==="
echo "Package : $PKG_DIR"
echo "Harbor  : $("$HARBOR_BIN" --version)"
echo "Output  : $OUT_DIR"
echo ""

PASS_COUNT=0
TOTAL_COUNT=0

for TASK_DIR in "$PKG_DIR"/tasks/*; do
  [ -d "$TASK_DIR" ] || continue
  TASK_NAME="$(basename "$TASK_DIR")"
  TOTAL_COUNT=$((TOTAL_COUNT + 1))

  echo "--- [$TASK_NAME] Pass 1/2: Baseline (nop) ---"
  NOP_OUT="$OUT_DIR/${TASK_NAME}-nop"
  "$HARBOR_BIN" run -p "$TASK_DIR" -a nop -k 1 -o "$NOP_OUT" --no-delete -y -q
  NOP_REWARD="$(find "$NOP_OUT" -name "reward.txt" -exec head -n 1 {} + | tr -d '[:space:]')"
  echo "  -> nop reward: ${NOP_REWARD:-MISSING} (expected 0.0)"

  echo "--- [$TASK_NAME] Pass 2/2: Reference (oracle) ---"
  ORACLE_OUT="$OUT_DIR/${TASK_NAME}-oracle"
  "$HARBOR_BIN" run -p "$TASK_DIR" -a oracle -k 1 -o "$ORACLE_OUT" --no-delete -y -q
  ORACLE_REWARD="$(find "$ORACLE_OUT" -name "reward.txt" -exec head -n 1 {} + | tr -d '[:space:]')"
  echo "  -> oracle reward: ${ORACLE_REWARD:-MISSING} (expected 1.0)"

  # Remove exited Harbor containers for this task immediately so RAM/disk never accumulate
  docker ps -a --format '{{.Names}}' | grep -E '^(hb__|harbor)' | xargs -r docker rm -f >/dev/null 2>&1 || true

  if [ "$NOP_REWARD" = "0.0" ] && [ "$ORACLE_REWARD" = "1.0" ]; then
    echo "  [PASS] $TASK_NAME verified (nop=0.0, oracle=1.0)"
    PASS_COUNT=$((PASS_COUNT + 1))
  else
    echo "  [FAIL] $TASK_NAME mismatch (nop=$NOP_REWARD, oracle=$ORACLE_REWARD)"
  fi
  echo ""
done

# Clean up Harbor task images & dangling layers after verification completes
docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^hb__' | xargs -r docker rmi -f >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true

echo "=== Summary: $PASS_COUNT/$TOTAL_COUNT tasks passed Harbor nop (0.0) + oracle (1.0) ==="
[ "$PASS_COUNT" -eq "$TOTAL_COUNT" ] && [ "$TOTAL_COUNT" -gt 0 ]
