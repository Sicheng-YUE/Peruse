#!/usr/bin/env bash
set -euo pipefail

backend_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$backend_dir"
if [[ -n "${XUNWEN_PYTHON:-}" ]]; then
    python_bin="$XUNWEN_PYTHON"
elif [[ -x "$backend_dir/.venv/bin/python" ]]; then
    python_bin="$backend_dir/.venv/bin/python"
else
    uv_bin="$(command -v uv || true)"
    if [[ -z "$uv_bin" && -x "$HOME/.local/bin/uv" ]]; then
        uv_bin="$HOME/.local/bin/uv"
    fi
    if [[ -n "$uv_bin" ]]; then
        printf 'Run from any directory: %q sync --project %q --locked\n' "$uv_bin" "$backend_dir" >&2
    else
        printf 'uv is absent from PATH. Install it or run your absolute path to uv: /path/to/uv sync --project %q --locked\n' "$backend_dir" >&2
    fi
    exit 1
fi

api_pid=
supervisor_pid=
cleanup() {
    trap - EXIT
    if [[ -n "$api_pid" ]]; then kill "$api_pid" 2>/dev/null || true; fi
    if [[ -n "$supervisor_pid" ]]; then kill "$supervisor_pid" 2>/dev/null || true; fi
    wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' INT TERM

"$python_bin" -m xunwen.migrate
supervise_worker() (
    worker_pid=
    stop_worker() {
        if [[ -n "$worker_pid" ]]; then
            kill "$worker_pid" 2>/dev/null || true
            wait "$worker_pid" 2>/dev/null || true
        fi
        exit 0
    }
    trap stop_worker INT TERM
    while true; do
        "$python_bin" -m xunwen.worker &
        worker_pid=$!
        status=0
        wait "$worker_pid" || status=$?
        worker_pid=
        printf 'Import worker exited (%s); restarting in 1 second\n' "$status" >&2
        sleep 1
    done
)
supervise_worker &
supervisor_pid=$!
"$python_bin" -m uvicorn xunwen.api:application --factory --host 127.0.0.1 \
    --port "${XUNWEN_PORT:-8000}" --no-proxy-headers &
api_pid=$!
wait "$api_pid"
