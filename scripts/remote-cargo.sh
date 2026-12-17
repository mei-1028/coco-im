#!/usr/bin/env bash
# Run Cargo inside the Rust 1.98.1 toolchain container on the remote host.
# The source tree and persistent caches live on the server; nothing is compiled locally.
# Usage: scripts/remote-cargo.sh <build|test|check|fetch|...> [cargo args...]
set -euo pipefail

SRC_ROOT="${COCO_SRC_ROOT:-/root/coco-im-src}"
TARGET_DIR="${COCO_CARGO_TARGET_DIR:-/root/coco-im-target}"
CARGO_CACHE="${COCO_CARGO_CACHE:-/root/coco-im-cargo-cache}"
RUST_IMAGE="${COCO_RUST_IMAGE:-rust:1.98.1-bookworm}"
CARGO_BIN="${COCO_CARGO_BIN:-/usr/local/cargo/bin/cargo}"

if [[ $# -eq 0 ]]; then
  echo "usage: $0 <cargo-subcommand> [args...]" >&2
  exit 2
fi

# Cargo and any build scripts need the proxy for registry access. The proxy URL is
# inherited from the SSH login environment and is never stored in this repository.
PROXY_ENV=()
for key in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
  if [[ -n "${!key:-}" ]]; then
    PROXY_ENV+=(-e "$key")
  fi
done

mkdir -p "$TARGET_DIR" "$CARGO_CACHE"

exec docker run --rm --network host \
  --user "$(id -u):$(id -g)" \
  --env CARGO_HOME=/cargo-cache \
  --env CARGO_TARGET_DIR=/target \
  --env CARGO_TERM_COLOR=never \
  --env RUST_BACKTRACE=1 \
  "${PROXY_ENV[@]}" \
  -v "$SRC_ROOT":/src \
  -v "$TARGET_DIR":/target \
  -v "$CARGO_CACHE":/cargo-cache \
  -w /src/server \
  "$RUST_IMAGE" \
  "$CARGO_BIN" "$@"
