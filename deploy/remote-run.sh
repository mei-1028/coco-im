#!/usr/bin/env bash
# Server-side lifecycle for the Coco-IM Rust process. No credentials are stored
# in this script: the environment file is created separately and read at runtime.
# Usage: remote-run.sh start|stop|restart|status
set -euo pipefail

ENV_FILE="${COCO_ENV_FILE:-/root/coco-im-deploy/.env}"
PID_FILE="${COCO_PID_FILE:-/root/coco-im-server.pid}"
LOG_FILE="${COCO_LOG_FILE:-/root/coco-im-server.log}"
BIN="${COCO_SERVER_BIN:-/root/coco-im-target/release/coco-im-server}"
HEALTH_URL="${COCO_HEALTH_URL:-http://127.0.0.1:28080/health/ready}"

alive() {
  [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

print_status() {
  if alive; then
    echo "running pid=$(cat "$PID_FILE") binary=$BIN"
  else
    echo "stopped"
    return 1
  fi
  if command -v curl >/dev/null 2>&1; then
    echo "ready: $(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null || echo unavailable)"
  fi
}

start() {
  if alive; then
    echo "already running pid=$(cat "$PID_FILE")"
    print_status
    return 0
  fi
  if [[ ! -x "$BIN" ]]; then
    echo "ERROR: server binary is missing or not executable: $BIN" >&2
    echo "Build it first with: scripts/remote-cargo.sh build --release" >&2
    return 1
  fi
  if [[ ! -r "$ENV_FILE" ]]; then
    echo "ERROR: runtime environment file is missing or unreadable: $ENV_FILE" >&2
    return 1
  fi
  for key in DATABASE_URL REDIS_URL RABBITMQ_URL JWT_SECRET APP_BIND; do
    if ! grep -Eq "^${key}=.+" "$ENV_FILE"; then
      echo "ERROR: $key is missing from the runtime environment file" >&2
      return 1
    fi
  done
  local mode
  mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
  if [[ "$mode" != "600" && "$mode" != "400" ]]; then
    echo "WARN: $ENV_FILE permissions are $mode (recommended 600)" >&2
  fi
  # Source the file only in the child shell; never echo its contents.
  nohup bash -c 'set -a; . "$1"; exec "$2"' _ "$ENV_FILE" "$BIN" </dev/null >>"$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" >"$PID_FILE"
  for _ in $(seq 1 30); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "ERROR: server exited during startup; recent log follows" >&2
      tail -n 25 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      return 1
    fi
    if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
      echo "started pid=$pid"
      print_status
      return 0
    fi
    sleep 1
  done
  echo "ERROR: server process is alive but readiness did not pass within 30s" >&2
  print_status || true
  return 1
}

stop() {
  if ! alive; then
    rm -f "$PID_FILE"
    echo "already stopped"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 25); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      echo "stopped pid=$pid"
      return 0
    fi
    sleep 0.2
  done
  echo "WARN: graceful stop timed out; terminating pid=$pid" >&2
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) print_status ;;
  *) echo "usage: $0 start|stop|restart|status" >&2; exit 2 ;;
esac
