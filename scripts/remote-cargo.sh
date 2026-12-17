#!/usr/bin/env bash
# Run Cargo inside the Rust 1.98.1 toolchain container on the remote host.
# The source tree and persistent caches live on the server; nothing is compiled locally.
# Usage: scripts/remote-cargo.sh <build|test|check|fetch|...> [cargo args...]
set -euo pipefail

SRC_ROOT="${COCO_SRC_ROOT:-/root/coco-im-src}"
TARGET_DIR="${COCO_CARGO_TARGET_DIR:-/root/coco-im-target}"
CARGO_CACHE="${COCO_CARGO_CACHE:-/root/coco-im-cargo-cache}"
RUST_IMAGE="${COCO_RUST_IMAGE:-coco-rust:1.98.1}"
CARGO_BIN="${COCO_CARGO_BIN:-/usr/local/cargo/bin/cargo}"
ENV_FILE="${COCO_ENV_FILE:-/root/coco-im-deploy/.env}"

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

# `cargo clean` tries to remove --target-dir itself, but inside the container
# /target is a bind mount and cannot be unlinked ("Device or resource busy").
# Clear the mounted project target directory from the host instead. Only this
# dedicated project cache is touched.
if [[ "${1:-}" == "clean" ]]; then
  shift
  if [[ $# -gt 0 ]]; then
    echo "usage: $0 clean (extra cargo clean flags are not supported)" >&2
    exit 2
  fi
  find "$TARGET_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  echo "cleaned mounted target directory: $TARGET_DIR"
  exit 0
fi

ENV_ARGS=()
if [[ -f "$ENV_FILE" ]]; then
  ENV_ARGS+=(--env-file "$ENV_FILE")
fi

exec docker run --rm --network host \
  --user "$(id -u):$(id -g)" \
  "${ENV_ARGS[@]}" \
  --env CARGO_HOME=/cargo-cache \
  --env CARGO_TARGET_DIR=/target \
  --env CARGO_TERM_COLOR=never \
  --env CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}" \
  --env RUST_BACKTRACE=1 \
  "${PROXY_ENV[@]}" \
  -v "$SRC_ROOT":/src \
  -v "$TARGET_DIR":/target \
  -v "$CARGO_CACHE":/cargo-cache \
  -w /src/server \
  "$RUST_IMAGE" \
  "$CARGO_BIN" "$@"
