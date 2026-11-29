#!/usr/bin/env bash
# Install G.MIDI Player onto a Move over SSH.
# MIDI files already in the module's MIDI folder are left alone.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
cd "$REPO_ROOT"

MOVE_HOST="${MOVE_HOST:-ableton@move.local}"
MODULE_ID="g-midi-player"
SRC_DIR="dist/${MODULE_ID}"
DEST_DIR="/data/UserData/schwung/modules/tools/${MODULE_ID}"

if [ ! -d "$SRC_DIR" ]; then
    echo "dist/${MODULE_ID} missing -- run scripts/build.sh first"
    exit 1
fi

echo "Installing to $MOVE_HOST:$DEST_DIR ..."
ssh "$MOVE_HOST" "mkdir -p '$DEST_DIR/MIDI'"
scp "$SRC_DIR"/dsp.so "$SRC_DIR"/*.json "$SRC_DIR"/*.js "$SRC_DIR"/*.mjs "$MOVE_HOST:$DEST_DIR/"
echo "Done. Copy .mid files to $DEST_DIR/MIDI and open G.MIDI Player from the Tools menu."
