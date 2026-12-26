#!/usr/bin/env bash
# Starts the Agent Vox bridge in the background when none answers on its private socket, bound to the
# Claude Code session that asked: usage `start-bridge.sh <session id> [<session cwd>] [--for-ring]`.
# A ring startup records the inbox without binding until a ring requests it. The vox
# hooks module runs it when Call is pressed (or `/agentvox:vox` run) with no bridge up.
#
# It only starts the bridge. It sends no command and opens no page: the caller then requests a
# call through the band or a ring through `vox ring`. The bridge receives the session id and folder here
# and its inbox socket and token through the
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

SESSION_ID="${1:-}"
CWD="${2:-${PWD}}"
RING_STARTUP=0
if [ "${3:-}" = "--for-ring" ]; then
  RING_STARTUP=1
fi
if [ -z "${SESSION_ID}" ]; then
  echo "usage: start-bridge.sh <session id> [<session cwd>] [--for-ring]" >&2
  exit 2
fi

# BEGIN GENERATED VOX CONTRACTS
# Run pnpm generate:contracts to update this block.
DEFAULT_PORT='7331'
MAX_BRIDGE_PORT='65535'
PORT_DIGITS='^[0-9]+$'
PORT_EMPTY='VOX_PORT is empty. Use a whole number from 1 to 65535, or unset it to use 7331.'
PORT_NOT_DIGITS='VOX_PORT has characters other than digits. Use a whole number from 1 to 65535, or unset it to use 7331.'
PORT_OUT_OF_RANGE='VOX_PORT is outside 1 to 65535. Use a whole number from 1 to 65535, or unset it to use 7331.'
HEALTH_PATH='/api/health'
# END GENERATED VOX CONTRACTS

# The bridge's port from VOX_PORT, by the one rule every `vox` client applies: only an unset variable is
# the default port (DEFAULT_PORT); a value made only of digits, from 1 to 65535 (leading zeros read as decimal),
# names that port; anything else is refused, because falling back to the default could start or reuse the
# bridge of a live call meant for another port. VOX_PORT becomes part of the health-check URL and
# of the port the bridge binds, so anything else must never reach either. Prints the port; on a
# refusal prints why to stderr and returns 1. The messages are generated from src/bridge-port.ts.
bridge_port() {
  local LC_ALL=C
  if [ -z "$1" ]; then
    printf 'vox: %s\n' "${PORT_EMPTY}" >&2
    return 1
  fi
  if ! [[ $1 =~ $PORT_DIGITS ]]; then
    printf 'vox: %s\n' "$PORT_NOT_DIGITS" >&2
    return 1
  fi
  # Leading zeros do not change the number; drop them so the length check below bounds the value
  # before the shell does arithmetic on it.
  local digits=${1#"${1%%[!0]*}"}
  if [ -n "${digits}" ] && [ "${#digits}" -le "${#MAX_BRIDGE_PORT}" ] && [ "${digits}" -le "$MAX_BRIDGE_PORT" ]; then
    echo "${digits}"
  else
    printf 'vox: %s\n' "${PORT_OUT_OF_RANGE}" >&2
    return 1
  fi
}
PORT=$(bridge_port "${VOX_PORT-$DEFAULT_PORT}") || exit 2
BASE="http://127.0.0.1:${PORT}"
BRIDGE_HOME="${HOME}"
SOCKET="${BRIDGE_HOME}/.agentvox/run/${PORT}.sock"
LOG_DIR="${BRIDGE_HOME}/.agentvox"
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

# Nor can a run/ that others can enter or replace. The bridge refuses to bind there, so refuse
# before a listener planted in it can pass for a running bridge. A missing run/ is the bridge's to
# create.
. "${PLUGIN_ROOT}/scripts/private-socket.sh"
RUN_DIR="${LOG_DIR}/run"
if [ -e "${RUN_DIR}" ] || [ -L "${RUN_DIR}" ]; then
  if ! socket_dirs_are_private "${BRIDGE_HOME}"; then
    echo "vox: Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run)." >&2
    exit 1
  fi
fi

healthy() {
  socket_is_private "${BRIDGE_HOME}" "${PORT}" || return 1
  curl -q --noproxy '*' --unix-socket "${SOCKET}" -fsS --max-time 2 "${BASE}${HEALTH_PATH}" >/dev/null 2>&1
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
VOX_SESSION_HANDOFF=1 VOX_RING_STARTUP="${RING_STARTUP}" nohup "${SERVER_CMD[@]}" --port "${PORT}" --no-open --session-id "${SESSION_ID}" --cwd "${CWD}" \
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
echo "vox: Agent Vox started (log: ${LOG_FILE})."
