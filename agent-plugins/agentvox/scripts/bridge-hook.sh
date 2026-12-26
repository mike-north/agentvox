#!/usr/bin/env bash
# The one place the plugin's Claude Code hooks reach the Agent Vox bridge: usage
# `bridge-hook.sh <hook name> <max seconds>`. Claude Code runs it as a command hook with the
# hook's JSON payload on standard input; it posts that payload, unchanged, to the bridge's
# `/hooks/<hook name>` endpoint and prints the bridge's answer (the PermissionRequest decision, or
# the `{}` acknowledgement the other hooks get) for Claude Code to read.
#
# It exists instead of an `http` hook because Claude Code reports a failed `http` hook (a refused
# connection, which is what a bridge that is not running looks like) as a hook error under the
# prompt, in every session where the plugin is enabled. This script always exits 0 and prints
# nothing unless the bridge answered 2xx with a body that looks like one JSON object (trimmed, it
# starts with `{`, ends with `}` and is a single line, as every body the bridge sends is). With no
# bridge there is no line, and no other answer (an error status, plain text, several lines) reaches
# Claude Code, which reads stdout that is not a JSON object as context for the model. A body that
# passes this shape check but is not valid JSON is left to Claude Code, which reports it as a hook
# error, as it did for an `http` hook. It never blocks: `curl` is bounded by the second argument,
# which stays under the hook's own timeout in `hooks.json`.
#
# Claude Code's sandbox confines the Bash tool, not hooks: with `sandbox.enabled` the same `curl`
# to this socket can be refused from the Bash tool and succeeds from this script, including with
# no allowed network domains, `allowLocalBinding` off and `allowUnsandboxedCommands` false
# (Claude Code 2.1.322 on macOS; Linux not tested). The engine describes hooks as the unsandboxed
# trust tier.
#
# Reaching the bridge (origin, headers, how the request is made) is kept here and nowhere else in
# the hooks, so for the hooks a change in how the plugin addresses or authenticates the bridge is a
# change to this file alone. The status bar (`hooks/bridge-http.ts`) and `start-bridge.sh` reach the
# bridge separately. The request is independent of personal curl settings: `-q` ignores curlrc, and
# no proxy may carry this loopback-only traffic. The payload stays on stdin, out of the arguments.
#
# It reads all of standard input before any exit, including the early ones (no hook name, no
# `curl` to run), so whoever writes the payload never meets a closed pipe. Claude Code 2.1.322
# tolerates a hook that exits without reading (it logs the broken pipe and the hook still
# succeeds), so this guards other writers and other versions rather than that engine.
#
# Exit status: always 0.

# BEGIN GENERATED VOX CONTRACTS
# Run pnpm generate:contracts to update this block.
DEFAULT_PORT='7331'
# END GENERATED VOX CONTRACTS

ORIGIN="http://127.0.0.1:${DEFAULT_PORT}"
BRIDGE_HOME="${HOME:-}"
SOCKET="${BRIDGE_HOME}/.agentvox/run/${DEFAULT_PORT}.sock"

hook="${1:-}"
seconds="${2:-5}"
[ -n "${hook}" ] || { cat >/dev/null 2>&1; exit 0; }
# The payload goes only to a socket nobody else could have put there, since the answer can decide a
# permission. The port is the socket's own name.
port="${SOCKET##*/}"
[ -n "${BRIDGE_HOME}" ] && . "${BASH_SOURCE[0]%/*}/private-socket.sh" 2>/dev/null &&
  socket_is_private "${BRIDGE_HOME}" "${port%.sock}" || { cat >/dev/null 2>&1; exit 0; }

# The status follows the body on its own line, so the body can be passed through byte for byte.
answer=$(curl -q -sS --noproxy '*' --unix-socket "${SOCKET}" --max-time "${seconds}" -X POST \
  -H 'content-type: application/json' --data-binary @- \
  -w '\n%{http_code}' "${ORIGIN}/hooks/${hook}" 2>/dev/null) || { cat >/dev/null 2>&1; exit 0; }

status="${answer##*$'\n'}"
body="${answer%$'\n'*}"

case "${status}" in
  2[0-9][0-9]) ;;
  *) exit 0 ;;
esac

# Every endpoint answers with one line holding a JSON object; anything else is not the bridge's to
# say. Trim the surrounding whitespace, then require `{`...`}` and no newline inside.
trimmed="${body#"${body%%[![:space:]]*}"}"
trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
case "${trimmed}" in
  *$'\n'*) ;;
  '{'*'}') printf '%s' "${body}" ;;
esac
exit 0
