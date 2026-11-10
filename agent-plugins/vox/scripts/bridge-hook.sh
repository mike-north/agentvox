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
# nothing unless the bridge answered with a JSON object, so with no bridge there is no line, and
# no other answer (an error status, a body that is not a JSON object) reaches Claude Code, which
# would otherwise read a plain-text answer as context for the model. It never blocks: `curl` is
# bounded by the second argument, which stays under the hook's own timeout in `hooks.json`.
#
# Reaching the bridge (origin, headers, how the request is made) is kept here and nowhere else in
# the hooks, so a change in how the plugin addresses or authenticates the bridge is a change to
# this file alone. The request is independent of personal curl settings: `-q` ignores curlrc, and
# no proxy may carry this loopback-only traffic. The payload stays on stdin, out of the arguments.
#
# Exit status: always 0.

ORIGIN="http://127.0.0.1:7331"

hook="${1:-}"
seconds="${2:-5}"
[ -n "${hook}" ] || exit 0

# The status follows the body on its own line, so the body can be passed through byte for byte.
answer=$(curl -q -sS --noproxy '*' --max-time "${seconds}" -X POST \
  -H 'content-type: application/json' --data-binary @- \
  -w '\n%{http_code}' "${ORIGIN}/hooks/${hook}" 2>/dev/null) || exit 0

status="${answer##*$'\n'}"
body="${answer%$'\n'*}"

case "${status}" in
  2[0-9][0-9]) ;;
  *) exit 0 ;;
esac

# Every endpoint answers with a JSON object; anything else is not the bridge's to say.
trimmed="${body#"${body%%[![:space:]]*}"}"
case "${trimmed}" in
  '{'*) printf '%s' "${body}" ;;
esac
exit 0
