#!/usr/bin/env bash
# Starts the Agent Vox bridge for the current Claude Code session (or re-binds a running one
# to it) and opens the companion page. Run from the Bash tool of the session to be voiced:
# Claude Code exports CLAUDE_CODE_MESSAGING_SOCKET / _TOKEN / CLAUDE_CODE_SESSION_ID there.
#
# Server resolution: $VOX_BIN (a path to the `vox` command), then `vox` on PATH, both run as
# `vox start …`; then the server package's build output in the same checkout
# (agent-plugins/vox → packages/server), run with node (works when the plugin is loaded straight
# from this repo rather than from Claude Code's plugin cache).
set -euo pipefail

PORT="${VOX_PORT:-7331}"
BASE="http://127.0.0.1:${PORT}"
LOG_DIR="${HOME}/.agentvox"
LOG_FILE="${LOG_DIR}/server.log"

SOCKET="${CLAUDE_CODE_MESSAGING_SOCKET:-}"
TOKEN="${CLAUDE_CODE_MESSAGING_TOKEN:-}"
SESSION_ID="${CLAUDE_CODE_SESSION_ID:-}"
CWD="${PWD}"

if [ -z "${SOCKET}" ]; then
  echo "vox: CLAUDE_CODE_MESSAGING_SOCKET is not set, so this session cannot receive spoken requests (needs Claude Code 2.1.224+ with messaging enabled)." >&2
  exit 1
fi

healthy() {
  curl -fsS --max-time 2 "${BASE}/api/health" >/dev/null 2>&1
}

# JSON for POST /api/bind; empty values become null on the server.
bind_body() {
  S="${SOCKET}" T="${TOKEN}" I="${SESSION_ID}" C="${CWD}" node -e \
    'console.log(JSON.stringify({ socketPath: process.env.S, token: process.env.T, sessionId: process.env.I, cwd: process.env.C }))'
}

resolve_server_command() {
  if [ -n "${VOX_BIN:-}" ]; then
    SERVER_CMD=("${VOX_BIN}" start)
  elif command -v vox >/dev/null 2>&1; then
    SERVER_CMD=(vox start)
  elif [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -f "${CLAUDE_PLUGIN_ROOT}/../../packages/server/dist/cli.js" ]; then
    SERVER_CMD=(node "${CLAUDE_PLUGIN_ROOT}/../../packages/server/dist/cli.js")
  else
    echo "vox: cannot find the server. Build it (pnpm build), then put \`vox\` on PATH or set VOX_BIN." >&2
    exit 1
  fi
}

if healthy; then
  curl -fsS --max-time 5 -X POST -H 'content-type: application/json' --data "$(bind_body)" \
    "${BASE}/api/bind" >/dev/null || {
    echo "vox: the running server refused to bind to this session." >&2
    exit 1
  }
  echo "vox: re-bound the running server to this session."
else
  resolve_server_command
  mkdir -p "${LOG_DIR}"
  ARGS=(--port "${PORT}" --no-open --socket "${SOCKET}" --cwd "${CWD}")
  [ -n "${TOKEN}" ] && ARGS+=(--token "${TOKEN}")
  [ -n "${SESSION_ID}" ] && ARGS+=(--session-id "${SESSION_ID}")
  nohup "${SERVER_CMD[@]}" "${ARGS[@]}" >>"${LOG_FILE}" 2>&1 &
  disown || true

  for _ in $(seq 1 50); do
    healthy && break
    sleep 0.3
  done
  if ! healthy; then
    echo "vox: the server did not become healthy; last log lines:" >&2
    tail -n 20 "${LOG_FILE}" >&2 || true
    exit 1
  fi
  echo "vox: server started (log: ${LOG_FILE})."
fi

# `autostart=1` makes the page start the call on load instead of waiting for a button press.
# `user=<name>` (from VOX_USER_NAME, URL-encoded) names the call's user, as `vox start --user` does;
# without it the voice agent says "the user".
PAGE="${BASE}/?autostart=1"
if [ -n "${VOX_USER_NAME:-}" ]; then
  PAGE="${PAGE}&user=$(N="${VOX_USER_NAME}" node -e 'process.stdout.write(encodeURIComponent(process.env.N))')"
fi
# One tab per call: the bridge raises the tab already showing the page; only when no browser
# has one is a fresh tab opened, with autostart so the call begins on load.
if ! curl -fsS --max-time 10 -X POST "${BASE}/api/page/focus" 2>/dev/null | grep -q '"focused":true'; then
  if command -v open >/dev/null 2>&1; then
    open "${PAGE}"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "${PAGE}" >/dev/null 2>&1 || true
  fi
fi
echo "vox: companion page at ${BASE}"
