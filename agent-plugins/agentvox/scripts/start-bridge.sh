#!/usr/bin/env bash
# Starts the Agent Vox bridge in the background when none answers on its private socket, bound to the
# Claude Code session that asked: usage `start-bridge.sh <session id> [<session cwd>]`. The vox
# hooks module runs it when Call is pressed (or `/agentvox:vox` run) with no bridge up.
#
# In the default mode it only starts the bridge. It sends no command and opens no page: the band then places the
# call (`call.place`) and raises the page itself, so starting and calling share one path. The
# bridge receives the session id and folder here and its inbox socket and token through the
# inherited session environment. The credential is never placed in a process argument.
#
# Starting a bridge requires a private log. An existing log must be a user-owned regular file
# at the log path itself.
#
# Exit status: 0 when a bridge answers (already, or once started; stdout says which); 1 when it
# could not be found, startup was refused or the bridge did not come up (stderr says why and
# includes the bridge's last log lines if it was launched);
# 2 when called without a session id.
#
# Server resolution: $VOX_BIN (a path to the `vox` command), then `vox` on PATH, both run as
# `vox start …`; then the server package's build output in the same checkout
# (agent-plugins/agentvox → packages/server), run with node (works when the plugin is loaded straight
# from this repo rather than from Claude Code's plugin cache).
set -euo pipefail

RING=false
if [ "${1:-}" = "--ring" ]; then
  RING=true
  shift
fi
SESSION_ID="${1:-}"
CWD="${2:-${PWD}}"
if [ -z "${SESSION_ID}" ]; then
  echo "usage: start-bridge.sh [--ring] <session id> [<session cwd>]" >&2
  exit 2
fi

# The bridge's port from VOX_PORT, by the one rule every `vox` client applies: only an unset variable is
# the default 7331; a value made only of digits, from 1 to 65535 (leading zeros read as decimal),
# names that port; anything else is refused, because falling back to 7331 could start or reuse the
# bridge of a live call meant for another port. VOX_PORT becomes part of the health-check URL and
# of the port the bridge binds, so anything else must never reach either. Prints the port; on a
# refusal prints why to stderr and returns 1. The messages are the ones in
# packages/server/src/bridge-port.ts (the UAT pins them together).
bridge_port() {
  local LC_ALL=C
  if [ -z "$1" ]; then
    echo "vox: VOX_PORT is empty. Use a whole number from 1 to 65535, or unset it to use 7331." >&2
    return 1
  fi
  case $1 in
    *[!0-9]*)
      echo "vox: VOX_PORT has characters other than digits. Use a whole number from 1 to 65535, or unset it to use 7331." >&2
      return 1
      ;;
  esac
  # Leading zeros do not change the number; drop them so the length check below bounds the value
  # before the shell does arithmetic on it.
  local digits=${1#"${1%%[!0]*}"}
  if [ -n "${digits}" ] && [ "${#digits}" -le 5 ] && [ "${digits}" -le 65535 ]; then
    echo "${digits}"
  else
    echo "vox: VOX_PORT is outside 1 to 65535. Use a whole number from 1 to 65535, or unset it to use 7331." >&2
    return 1
  fi
}
PORT=$(bridge_port "${VOX_PORT-7331}") || exit 2
BASE="http://127.0.0.1:${PORT}"
SOCKET="${HOME}/.agentvox/run/${PORT}.sock"
LOG_DIR="${HOME}/.agentvox"
LOG_FILE="${LOG_DIR}/server.log"
PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# A writable parent cannot establish the socket's identity. Check it before trusting a health
# answer or touching the log, and leave a safe existing directory's mode unchanged.
refuse_log() {
  echo "vox: cannot make $1 private to you; fix its owner or mode and try again" >&2
  exit 1
}
[ -L "${LOG_DIR}" ] && refuse_log "${LOG_DIR}"
if [ -e "${LOG_DIR}" ]; then
  [ -d "${LOG_DIR}" ] && [ -O "${LOG_DIR}" ] || refuse_log "${LOG_DIR}"
  mode=$(stat -c %a "${LOG_DIR}" 2>/dev/null || stat -f %Lp "${LOG_DIR}" 2>/dev/null) || refuse_log "${LOG_DIR}"
  case "${mode}" in ''|*[!0-7]*) refuse_log "${LOG_DIR}" ;; esac
  if (( (8#${mode} & 8#022) != 0 )); then
    echo "vox: Agent Vox won't start: ~/.agentvox must belong to you and be private (chmod 700 ~/.agentvox)." >&2
    exit 1
  fi
fi

healthy() {
  curl -q --noproxy '*' --unix-socket "${SOCKET}" -fsS --max-time 2 "${BASE}/api/health" >/dev/null 2>&1
}

if healthy; then
  if "${RING}"; then
    echo "vox: Agent Vox is already running. Use the voice band, or stop the bridge once it is idle and try again." >&2
    exit 1
  fi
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

# The log holds session ids and working directories, so it is for this user only: the directory
# 0700 and the file 0600. The umask makes both private from creation; a safe existing parent is
# left alone, and the log file is narrowed if needed.
# Refuse symlinks so neither append nor chmod follows a redirect. Opening a FIFO for append
# could wait indefinitely for a reader.
[ -L "${LOG_FILE}" ] && refuse_log "${LOG_FILE}"
if [ -e "${LOG_FILE}" ]; then
  [ -f "${LOG_FILE}" ] && [ -O "${LOG_FILE}" ] || refuse_log "${LOG_FILE}"
fi
(umask 077 && mkdir -p "${LOG_DIR}" && : >>"${LOG_FILE}") 2>/dev/null || refuse_log "${LOG_DIR}"
chmod 600 "${LOG_FILE}" 2>/dev/null || refuse_log "${LOG_DIR}"
# Record this start's boundary; another concurrent start can still append within the same slice.
LOG_OFFSET=$(($(wc -c < "${LOG_FILE}") + 1))
# Detached from the caller: every stream goes to the log, so nothing holds the caller's pipes.
if "${RING}"; then
  START_MODE=(--ring)
else
  START_MODE=(--no-open)
fi
VOX_SESSION_HANDOFF=1 nohup "${SERVER_CMD[@]}" --port "${PORT}" "${START_MODE[@]}" --session-id "${SESSION_ID}" --cwd "${CWD}" \
  </dev/null >>"${LOG_FILE}" 2>&1 &
SERVER_PID=$!
disown || true

# Up to about 15 s for it to answer; a process that has already exited will not, so stop then.
ready() {
  if ! "${RING}"; then
    healthy
    return
  fi
  # If another process won a concurrent startup, its health alone says nothing about our ring.
  curl -q --noproxy '*' --unix-socket "${SOCKET}" -fsS --max-time 2 -D - -o /dev/null "${BASE}/api/health" 2>/dev/null |
    tr -d '\r' | grep -ixq "X-Agent-Vox-Bridge-Pid: ${SERVER_PID}"
}
for _ in $(seq 1 50); do
  ready && break
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 0.3
done
if ! ready; then
  cause=$(tail -c "+${LOG_OFFSET}" "${LOG_FILE}" | grep '^vox: ' | tail -n 1 || true)
  if [ -n "${cause}" ]; then
    cause=${cause#vox: }
    case "${cause}" in
      *.) ;;
      *) cause="${cause}." ;;
    esac
    echo "vox: Agent Vox did not start. ${cause} See ${LOG_FILE}." >&2
    echo "Last log lines:" >&2
  else
    echo "vox: Agent Vox did not start; see ${LOG_FILE}. Last log lines:" >&2
  fi
  tail -n 5 "${LOG_FILE}" >&2 || true
  exit 1
fi
if "${RING}"; then
  echo "vox: Open ${BASE}/ and press Call within two minutes."
else
  echo "vox: Agent Vox started (log: ${LOG_FILE})."
fi
