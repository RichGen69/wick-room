#!/bin/sh
# RunPod worker entrypoint — placeholder. Refuses to pretend a stream
# exists: without a real Unreal/PS2 binary it exits loudly.
set -eu
echo "[runpod-worker] dry-run placeholder image; no Unreal/PS2 runtime installed." >&2
echo "[runpod-worker] session=${WICK_SESSION_ID:-unset} slot=${WICK_SLOT_INDEX:-unset}" >&2
exit 1
