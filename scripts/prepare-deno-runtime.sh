#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -z "${PINEFETCH_MUTATION_LOCK:-}" ]]; then
  exec node "$ROOT_DIR/scripts/mutation-lock.mjs" run "$ROOT_DIR" -- bash "${BASH_SOURCE[0]}" "$@"
fi
node "$ROOT_DIR/scripts/mutation-lock.mjs" verify "$ROOT_DIR"
RUNTIME_DIR="$ROOT_DIR/src-tauri/resources/deno-runtime"
RUNTIME_BIN_DIR="$RUNTIME_DIR.staging/bin"
STAGE_SCRIPT="$ROOT_DIR/scripts/tool-runtime-stage.mjs"
cleanup_stage() {
  local status=$?
  trap - EXIT
  if ! node "$STAGE_SCRIPT" abort "$ROOT_DIR" deno; then
    if [[ "$status" -eq 0 ]]; then status=1; fi
  fi
  exit "$status"
}
trap cleanup_stage EXIT
node "$STAGE_SCRIPT" begin "$ROOT_DIR" deno

cleanup_stale_target_resources() {
  local candidate=""
  for candidate in \
    "$ROOT_DIR/src-tauri/target/debug/resources/deno-runtime" \
    "$ROOT_DIR/src-tauri/target/release/resources/deno-runtime" \
    "$ROOT_DIR/src-tauri/target/release/bundle/macos/PineFetch.app/Contents/Resources/resources/deno-runtime"
  do
    if [[ -e "$candidate" ]]; then
      chmod -R u+rwX "$candidate" 2>/dev/null || true
      rm -rf "$candidate"
    fi
  done
}

DENO_BIN="${PINEFETCH_DENO_BIN:-}"

if [[ -z "$DENO_BIN" ]]; then
  if command -v deno >/dev/null 2>&1; then
    DENO_BIN="$(command -v deno)"
  fi
fi

if [[ -z "$DENO_BIN" ]]; then
  echo "deno not found. Install deno or set PINEFETCH_DENO_BIN."
  exit 1
fi

if [[ ! -x "$DENO_BIN" ]]; then
  echo "Configured deno binary is not executable."
  exit 1
fi

cp "$DENO_BIN" "$RUNTIME_BIN_DIR/deno"
chmod 755 "$RUNTIME_BIN_DIR/deno"

node "$STAGE_SCRIPT" publish "$ROOT_DIR" deno "$DENO_BIN"
cleanup_stale_target_resources

echo "Bundled deno runtime ready at: $RUNTIME_DIR"
