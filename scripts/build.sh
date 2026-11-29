#!/usr/bin/env bash
# Build the G.MIDI Player module for Schwung.
# Uses Docker to cross-compile the DSP for aarch64; set CROSS_PREFIX to use a
# local cross compiler instead.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
cd "$REPO_ROOT"

IMAGE_NAME="g-midi-player-builder"
MODULE_ID="g-midi-player"
DIST_DIR="dist/${MODULE_ID}"
VERSION=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' release.json)
MODULE_VERSION=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' src/module.json)
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || [ "$VERSION" != "$MODULE_VERSION" ]; then
    echo "ERROR: release.json must contain a semantic version matching src/module.json" >&2
    exit 1
fi
TARBALL="dist/g-midi-player-module-${VERSION}.tar.gz"

# Re-invoke inside Docker unless we're already there (or CROSS_PREFIX set).
if [ -z "${CROSS_PREFIX:-}" ] && [ ! -f "/.dockerenv" ]; then
    echo "=== G.MIDI Player build (via Docker) ==="
    if ! docker image inspect "$IMAGE_NAME" &>/dev/null; then
        echo "Building Docker image..."
        docker build -t "$IMAGE_NAME" -f "$SCRIPT_DIR/Dockerfile" "$REPO_ROOT"
    fi
    docker run --rm \
        -v "$REPO_ROOT:/build" \
        -u "$(id -u):$(id -g)" \
        -w /build \
        "$IMAGE_NAME" \
        ./scripts/build.sh
    exit 0
fi

CROSS_PREFIX="${CROSS_PREFIX:-aarch64-linux-gnu-}"
CC="${CC:-${CROSS_PREFIX}gcc}"

rm -rf dist build
mkdir -p "$DIST_DIR/MIDI" build

echo "Compiling DSP..."
"$CC" \
    -O2 -Wall -Wextra -Wno-unused-parameter \
    -fPIC -shared \
    -Isrc/dsp/include \
    -o build/dsp.so \
    src/dsp/g_midi_player.c src/dsp/smf.c \
    -pthread

cat build/dsp.so > "$DIST_DIR/dsp.so"
chmod 0755 "$DIST_DIR/dsp.so"

# ui.js plus its sibling ES modules. A missing file would only fail at import
# time on the device, so fail the build instead.
for f in module.json help.json ui.js ui_logic.mjs part_test_assets.mjs instrument_icons.mjs; do
    if [ ! -f "src/$f" ]; then
        echo "ERROR: src/$f not found -- aborting build" >&2
        exit 1
    fi
    cat "src/$f" > "$DIST_DIR/$f"
done

tar -C dist -czf "$TARBALL" "${MODULE_ID}/"

echo "Built: $TARBALL"
ls -lh "$TARBALL"
file "$DIST_DIR/dsp.so" 2>/dev/null || true
