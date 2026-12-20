#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${1:-}" == "--docker-image" || "${1:-}" == "--pull" ]]; then
  shift
  cd "$SCRIPT_DIR"
  if docker compose version >/dev/null 2>&1; then
    docker compose pull "$@"
    docker compose up -d "$@"
  elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose pull "$@"
    docker-compose up -d "$@"
  else
    echo "Error: Docker Compose not found." >&2
    exit 1
  fi
  echo "Docker Compose image updated and restarted."
  exit 0
fi

exec node "$SCRIPT_DIR/update.mjs" "$@"
