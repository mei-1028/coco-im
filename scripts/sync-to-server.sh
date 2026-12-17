#!/usr/bin/env bash
# Publish the repository working tree (without VCS metadata or build output) to the
# remote build workspace. Run in Git Bash/WSL, or invoke the same tar-over-ssh
# pipeline from PowerShell. Destination is intentionally configurable.
set -euo pipefail

REMOTE="${COCO_REMOTE:-root@192.168.0.107}"
DEST="${COCO_REMOTE_SRC:-/root/coco-im-src}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

tar -C "$ROOT" --exclude=.git --exclude=client/node_modules --exclude=client/dist \
  --exclude=client/release --exclude=client/test-results --exclude=server/target -czf - . \
  | ssh -o BatchMode=yes "$REMOTE" "mkdir -p '$DEST' && tar -xzf - -C '$DEST'"
