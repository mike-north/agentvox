#!/usr/bin/env bash
# Starts the Agent Vox bridge for the current Claude Code session (or re-binds a running one
# to it) and opens the companion page. Run from the Bash tool of the session to be voiced:
# Claude Code exports CLAUDE_CODE_MESSAGING_SOCKET / _TOKEN / CLAUDE_CODE_SESSION_ID there.
#
# Towards a bridge that is already running this script is a `launcher` surface: it sends
# `session.bind` (naming only the session id) and `page.focus` as surface commands to
# POST /api/surface/commands, with one fresh surface id per run. The messaging socket and token
# reach only a bridge this script starts, as `vox start` options, and never a command or a log.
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

# One surface id per run: the launcher is a one-shot caller, so each invocation is its own surface.
LAUNCHER_ID="voice-start-$(date +%s)-$$-${RANDOM}"

# command_body <name> <command id>: the JSON of one surface command from this launcher. Only
# `session.bind` carries arguments, and only the session id; node does the JSON escaping.
command_body() {
  ID="${LAUNCHER_ID}" CMD="$1" CID="$2" S="${SESSION_ID}" node -e '
    const args = process.env.CMD === "session.bind" ? { sessionId: process.env.S } : {};
    console.log(JSON.stringify({
      surface: { host: "cli", role: "launcher", id: process.env.ID },
      command: { type: "command", id: process.env.CID, name: process.env.CMD, args },
    }));'
}

# send_command <name> <command id>: posts the command to the bridge and leaves its answer, or
# nothing when the bridge does not answer, in COMMAND_ANSWER.
COMMAND_ANSWER=""
send_command() {
  COMMAND_ANSWER=$(curl -sS --max-time 10 -X POST -H 'content-type: application/json' \
    --data "$(command_body "$1" "$2")" "${BASE}/api/surface/commands" 2>/dev/null) || COMMAND_ANSWER=""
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
  if [ -z "${SESSION_ID}" ]; then
    echo "vox: CLAUDE_CODE_SESSION_ID is not set, so the running server cannot be re-bound to this session (needs a Claude Code that exports it to Bash commands)." >&2
    exit 1
  fi
  send_command session.bind bind
  case ${COMMAND_ANSWER} in
    *'"type":"ack"'*) ;;
    *'"type":"rejected"'*)
      REASON=$(printf '%s' "${COMMAND_ANSWER}" | node -e 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{try{const a=JSON.parse(t);console.log(`${a.reason}: ${a.message}`)}catch{}})')
      echo "vox: the running server refused to bind to this session (${REASON:-no reason given})." >&2
      exit 1
      ;;
    *)
      echo "vox: the running server refused to bind to this session (no command answer; it may be older than this plugin, so restart it)." >&2
      exit 1
      ;;
  esac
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
send_command page.focus focus
if ! printf '%s' "${COMMAND_ANSWER}" | grep -q '"focused":true'; then
  if command -v open >/dev/null 2>&1; then
    open "${PAGE}"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "${PAGE}" >/dev/null 2>&1 || true
  fi
fi
echo "vox: companion page at ${BASE}"
