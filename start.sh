#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PERUSE_PORT:-18780}"

run_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    pnpm "$@"
  elif command -v corepack >/dev/null 2>&1; then
    corepack pnpm "$@"
  else
    echo "错误：未找到 pnpm。请先安装（macOS: brew install pnpm；通用: npm install -g pnpm）。" >&2
    exit 1
  fi
}

if [ ! -d "$ROOT_DIR/frontend/dist" ]; then
  echo "Building frontend bundle..."
  (cd "$ROOT_DIR/frontend" && run_pnpm install --frozen-lockfile && run_pnpm build)
fi

if [ ! -x "$ROOT_DIR/backend/.venv/bin/python" ]; then
  if ! command -v uv >/dev/null 2>&1; then
    echo "错误：未找到 uv。请先安装（macOS: brew install uv；Linux/macOS: curl -LsSf https://astral.sh/uv/install.sh | sh）。" >&2
    exit 1
  fi
  echo "Installing backend environment with uv..."
  (cd "$ROOT_DIR/backend" && uv sync)
fi

exec "$ROOT_DIR/backend/.venv/bin/python" -m peruse.launcher "${1:-start}" --port "$PORT" "${@:2}"
