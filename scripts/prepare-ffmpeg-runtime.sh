#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -z "${PINEFETCH_MUTATION_LOCK:-}" ]]; then
  exec node "$ROOT_DIR/scripts/mutation-lock.mjs" run "$ROOT_DIR" -- bash "${BASH_SOURCE[0]}" "$@"
fi
node "$ROOT_DIR/scripts/mutation-lock.mjs" verify "$ROOT_DIR"
RUNTIME_DIR="$ROOT_DIR/src-tauri/resources/ffmpeg-runtime"
RUNTIME_BIN_DIR="$RUNTIME_DIR.staging/bin"
RUNTIME_LIB_DIR="$RUNTIME_DIR.staging/lib"
STAGE_SCRIPT="$ROOT_DIR/scripts/tool-runtime-stage.mjs"
cleanup_stage() {
  local status=$?
  trap - EXIT
  if ! node "$STAGE_SCRIPT" abort "$ROOT_DIR" ffmpeg; then
    if [[ "$status" -eq 0 ]]; then status=1; fi
  fi
  exit "$status"
}
trap cleanup_stage EXIT
node "$STAGE_SCRIPT" begin "$ROOT_DIR" ffmpeg

cleanup_stale_target_resources() {
  local candidate=""
  for candidate in \
    "$ROOT_DIR/src-tauri/target/debug/resources/ffmpeg-runtime" \
    "$ROOT_DIR/src-tauri/target/release/resources/ffmpeg-runtime" \
    "$ROOT_DIR/src-tauri/target/release/bundle/macos/PineFetch.app/Contents/Resources/resources/ffmpeg-runtime"
  do
    if [[ -e "$candidate" ]]; then
      chmod -R u+rwX "$candidate" 2>/dev/null || true
      rm -rf "$candidate"
    fi
  done
}

FFMPEG_BIN="${PINEFETCH_FFMPEG_BIN:-}"
FFPROBE_BIN="${PINEFETCH_FFPROBE_BIN:-}"

if [[ -z "$FFMPEG_BIN" ]]; then
  if command -v ffmpeg >/dev/null 2>&1; then
    FFMPEG_BIN="$(command -v ffmpeg)"
  fi
fi

if [[ -z "$FFPROBE_BIN" ]]; then
  if command -v ffprobe >/dev/null 2>&1; then
    FFPROBE_BIN="$(command -v ffprobe)"
  fi
fi

if [[ -z "$FFMPEG_BIN" || -z "$FFPROBE_BIN" ]]; then
  echo "ffmpeg/ffprobe not found. Install them or set PINEFETCH_FFMPEG_BIN and PINEFETCH_FFPROBE_BIN."
  exit 1
fi

if [[ ! -x "$FFMPEG_BIN" || ! -x "$FFPROBE_BIN" ]]; then
  echo "Configured ffmpeg/ffprobe binaries are not executable."
  exit 1
fi

is_macos_system_dependency() {
  case "$1" in
    /System/Library/*|/usr/lib/*) return 0 ;;
    *) return 1 ;;
  esac
}

list_macos_dylib_dependencies() {
  local target="$1"

  otool -L "$target" \
    | awk 'NR > 1 { sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+\(compatibility version.*$/, ""); print }' \
    | while IFS= read -r dependency; do
        if [[ -z "$dependency" ]]; then
          continue
        fi

        if is_macos_system_dependency "$dependency"; then
          continue
        fi

        case "$dependency" in
          @executable_path/*|@loader_path/*|@rpath/*)
            continue
            ;;
        esac

        if [[ -f "$dependency" ]]; then
          printf '%s\n' "$dependency"
        fi
      done
}

remove_macos_signature() {
  codesign --remove-signature "$1" >/dev/null 2>&1 || true
}

bundle_macos_dylibs() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    return 0
  fi

  for tool in otool install_name_tool codesign; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      echo "$tool is required to bundle a portable macOS ffmpeg runtime."
      exit 1
    fi
  done

  mkdir -p "$RUNTIME_LIB_DIR"

  local machos=("$RUNTIME_BIN_DIR/ffmpeg" "$RUNTIME_BIN_DIR/ffprobe")
  remove_macos_signature "$RUNTIME_BIN_DIR/ffmpeg"
  remove_macos_signature "$RUNTIME_BIN_DIR/ffprobe"

  local index=0

  while [[ "$index" -lt "${#machos[@]}" ]]; do
    local macho="${machos[$index]}"
    index=$((index + 1))

    local dependencies
    dependencies="$(list_macos_dylib_dependencies "$macho")"
    while IFS= read -r dependency; do
      if [[ -z "$dependency" ]]; then continue; fi
      local dependency_name
      dependency_name="$(basename "$dependency")"
      local bundled_dependency="$RUNTIME_LIB_DIR/$dependency_name"

      if [[ ! -e "$bundled_dependency" ]]; then
        cp -L "$dependency" "$bundled_dependency"
        chmod 755 "$bundled_dependency"
        remove_macos_signature "$bundled_dependency"
        machos+=("$bundled_dependency")
      fi
    done <<< "$dependencies"
  done

  local binary
  for binary in "$RUNTIME_BIN_DIR/ffmpeg" "$RUNTIME_BIN_DIR/ffprobe"; do
    dependencies="$(list_macos_dylib_dependencies "$binary")"
    while IFS= read -r dependency; do
      if [[ -z "$dependency" ]]; then continue; fi
      install_name_tool \
        -change "$dependency" "@loader_path/../lib/$(basename "$dependency")" \
        "$binary"
    done <<< "$dependencies"
  done

  local library
  for library in "$RUNTIME_LIB_DIR"/*.dylib; do
    if [[ ! -e "$library" ]]; then
      continue
    fi

    install_name_tool -id "@rpath/$(basename "$library")" "$library"
    dependencies="$(list_macos_dylib_dependencies "$library")"
    while IFS= read -r dependency; do
      if [[ -z "$dependency" ]]; then continue; fi
      install_name_tool \
        -change "$dependency" "@loader_path/$(basename "$dependency")" \
        "$library"
    done <<< "$dependencies"
  done

  for macho in "${machos[@]}"; do
    codesign --force --sign - "$macho" >/dev/null 2>&1 || true
  done
}

cp -L "$FFMPEG_BIN" "$RUNTIME_BIN_DIR/ffmpeg"
cp -L "$FFPROBE_BIN" "$RUNTIME_BIN_DIR/ffprobe"
chmod 755 "$RUNTIME_BIN_DIR/ffmpeg" "$RUNTIME_BIN_DIR/ffprobe"

bundle_macos_dylibs

node "$STAGE_SCRIPT" publish "$ROOT_DIR" ffmpeg "$FFMPEG_BIN" "$FFPROBE_BIN"
cleanup_stale_target_resources

echo "Bundled ffmpeg runtime ready at: $RUNTIME_DIR"
