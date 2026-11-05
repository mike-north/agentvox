#!/usr/bin/env bash
# Starts the Agent Vox bridge in the background when none answers on its port, bound to the
# Claude Code session that asked: usage `start-bridge.sh <session id> [<session cwd>]`. The vox
# hooks module runs it when Call is pressed (or `/vox:voice` run) with no bridge up.
#
# It only starts the bridge. It sends no command and opens no page: the band then places the
# call (`call.place`) and raises the page itself, so starting and calling share one path. The
# bridge reaches the session by its id alone (it resolves the inbox socket through
# `claude agents`); no messaging socket or token is passed, since a hooks module cannot read them.
#
# Exit status: 0 when a bridge answers (already, or once started; stdout says which); 1 when it
# could not be found or did not come up (stderr says why, with the bridge's last log lines);
# 2 when called without a session id.
#
# Server resolution: $VOX_BIN (a path to the `vox` command), then `vox` on PATH, both run as
# `vox start …`; then the server package's build output in the same checkout
# (agent-plugins/vox → packages/server), run with node (works when the plugin is loaded straight
# from this repo rather than from Claude Code's plugin cache).
set -euo pipefail

SESSION_ID="${1:-}"
CWD="${2:-${PWD}}"
if [ -z "${SESSION_ID}" ]; then
  echo "usage: start-bridge.sh <session id> [<session cwd>]" >&2
  exit 2
fi

PORT="${VOX_PORT:-7331}"
BASE="http://127.0.0.1:${PORT}"
LOG_DIR="${HOME}/.agentvox"
LOG_FILE="${LOG_DIR}/server.log"
PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

healthy() {
  curl -fsS --max-time 2 "${BASE}/api/health" >/dev/null 2>&1
}

if healthy; then
  echo "vox: Agent Vox is already running."
  exit 0
fi

if [ -n "${VOX_BIN:-}" ]; then
  SERVER_CMD=("${VOX_BIN}" start)
elif command -v vox >/dev/null 2>&1; then
  SERVER_CMD=(vox start)
elif [ -f "${PLUGIN_ROOT}/../../packages/server/dist/cli.js" ]; then
  SERVER_CMD=(node "${PLUGIN_ROOT}/../../packages/server/dist/cli.js")
else
  echo "vox: cannot find Agent Vox. Install it (npm i -g agentvox) so \`vox\` is on PATH, or set VOX_BIN." >&2
  exit 1
fi

mkdir -p "${LOG_DIR}"
# Detached from the caller: every stream goes to the log, so nothing holds the caller's pipes.
nohup "${SERVER_CMD[@]}" --port "${PORT}" --no-open --session "${SESSION_ID}" --cwd "${CWD}" \
  </dev/null >>"${LOG_FILE}" 2>&1 &
SERVER_PID=$!
disown || true

# Up to about 15 s for it to answer; a process that has already exited will not, so stop then.
for _ in $(seq 1 50); do
  healthy && break
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 0.3
done
if ! healthy; then
  echo "vox: Agent Vox did not start; see ${LOG_FILE}. Last log lines:" >&2
  tail -n 5 "${LOG_FILE}" >&2 || true
  exit 1
fi
echo "vox: Agent Vox started (log: ${LOG_FILE})."
