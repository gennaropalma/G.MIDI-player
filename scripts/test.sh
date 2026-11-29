#!/usr/bin/env bash
# Host-side tests: the DSP (parser + player, under ASan/UBSan) and the UI logic.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
cd "$REPO_ROOT"

mkdir -p build
CC="${HOST_CC:-gcc}"
SAN="${SANITIZE:--fsanitize=address,undefined}"

echo "=== DSP tests ==="
"$CC" -O1 -g -Wall -Wextra -Wno-unused-parameter $SAN \
    -Isrc/dsp/include -o build/test_dsp tests/test_dsp.c -pthread
PP_UI_STATE_OUT="$REPO_ROOT/build/ui_state_sample.txt" ./build/test_dsp

echo "=== UI tests ==="
PP_UI_STATE_OUT="$REPO_ROOT/build/ui_state_sample.txt" node tests/test_ui.mjs
