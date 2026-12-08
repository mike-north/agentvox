#!/bin/bash
# Runs a test command with the kernel refusing every outbound connection to the Agent Vox bridge's
# default port (7331, plus any port in VOX_TEST_GUARD_EXTRA_PORTS) and the account's private
# bridge socket directory on this machine, independently of the invoking process's HOME.
#
# Why: the in-process and environment-borne guards (scripts/bridge-guard/) are bypassed by a child
# that rebuilds its environment (`env -i`, a rewritten PATH, `/usr/bin/curl`). A sandbox profile is
# inherited by every descendant and cannot be shed, so on macOS, where a live bridge may run, it is
# the structural guarantee. Linux and CI run no live bridge; there only the environment guards apply.
#
# Usage: test-sandboxed.sh <command> [args...]      run under the profile
#        test-sandboxed.sh --print-profile           print the profile and exit
# VOX_TEST_NO_SANDBOX=1 runs unguarded by the kernel, with a loud warning (nested sandboxes that
# refuse sandbox-exec). Without it, a refused sandbox is a failure, never a silent skip.
# A nested invocation checks the inherited canary and requires every extra port it requests to
# be covered by the outer wrapper's profile and denied by the kernel.
#
# VOX_TEST_GUARD_AGENT_SESSION=1 adds what an agent session run under the rule (the call loop's
# scratch Claude Code session) needs on top: such a session can ask a program outside the sandbox
# to run a command for it, and that command would not inherit the rule. So the profile also
# denies running the launchers that do that (Herdr's `hc` and its other clients, `open`,
# `osascript`, `launchctl`, `agtermctl`), and denies Unix-socket connections to Herdr's daemon,
# plus any directory in VOX_TEST_GUARD_EXTRA_SOCKET_DIRS (comma-separated absolute real paths, for
# a test's own stand-in socket). `pnpm test` does not set it.
set -u

# The real account's home is authoritative even when a test has replaced or cleared HOME. The
# fixture is an additional denial for this wrapper's own tests, never a replacement for that home.
resolve_homes() {
  local account record raw
  if ! account=$(/usr/bin/id -un 2>/dev/null); then
    echo "test-sandboxed: REFUSING to run: cannot resolve the account's home directory." >&2
    return 78
  fi
  if [ "$(uname -s)" = "Darwin" ]; then
    record=$(/usr/bin/dscl . -read "/Users/${account}" NFSHomeDirectory 2>/dev/null) || record=""
    case "$record" in 'NFSHomeDirectory: '*) raw=${record#NFSHomeDirectory: } ;; *) raw="" ;; esac
  else
    record=$(/usr/bin/getent passwd "$account" 2>/dev/null || /usr/bin/awk -F: -v user="$account" '$1 == user {print; exit}' /etc/passwd)
    raw=$(printf '%s\n' "$record" | /usr/bin/awk -F: 'NR == 1 {print $6}')
  fi
  ACCOUNT_HOME=$(/bin/realpath "$raw" 2>/dev/null) || ACCOUNT_HOME=""
  if [ -z "$ACCOUNT_HOME" ] || [ ! -d "$ACCOUNT_HOME" ]; then
    echo "test-sandboxed: REFUSING to run: cannot resolve the account's home directory." >&2
    return 78
  fi
  ENV_HOME=""
  if [ -n "${HOME:-}" ]; then
    ENV_HOME=$(/bin/realpath "$HOME" 2>/dev/null) || ENV_HOME=""
    if [ -z "$ENV_HOME" ] || [ ! -d "$ENV_HOME" ]; then
      echo "test-sandboxed: REFUSING to run: cannot resolve HOME." >&2
      return 78
    fi
  fi
  FIXTURE_HOME=""
  if [ -n "${VOX_TEST_ACCOUNT_HOME_FIXTURE:-}" ]; then
    FIXTURE_HOME=$(/bin/realpath "$VOX_TEST_ACCOUNT_HOME_FIXTURE" 2>/dev/null) || FIXTURE_HOME=""
    if [ -z "$FIXTURE_HOME" ] || [ ! -d "$FIXTURE_HOME" ]; then
      echo "test-sandboxed: REFUSING to run: cannot resolve the self-test account-home fixture." >&2
      return 78
    fi
  fi
  case "${ACCOUNT_HOME}${ENV_HOME}${FIXTURE_HOME}" in *$'\n'*|*$'\r'*)
    echo "test-sandboxed: REFUSING to run: a home directory contains a newline." >&2; return 78 ;;
  esac
}

# Quote a path for a Seatbelt profile, rather than treating its characters as profile syntax.
deny_socket_dir() {
  local path="$1"
  path=${path//\\/\\\\}
  path=${path//\"/\\\"}
  printf '(deny network-outbound (remote unix-socket (subpath "%s")))' "$path"
}

# The same decimal port names drive profile generation and inherited coverage checks.
requested_extra_ports() (
  local IFS=',' port
  set -f
  for port in ${VOX_TEST_GUARD_EXTRA_PORTS:-}; do
    port=${port// /}
    case "$port" in ''|*[!0-9]*) continue ;; esac
    port=${port#"${port%%[!0]*}"}
    # The baseline profile always denies these. Only the canary is safe to probe for that profile.
    case "$port" in 9|7331) continue ;; esac
    printf '%s ' "${port:-0}"
  done
)

profile() {
  local port
  printf '(version 1)(allow default)'
  # Port 9 (discard) is a canary: a run that claims to be sandboxed must find it denied (EPERM).
  printf '(deny network-outbound (remote ip "localhost:9"))'
  for port in 7331 $EXTRA_PORTS; do
    printf '(deny network-outbound (remote ip "localhost:%s"))' "$port"
  done
  deny_socket_dir "${ACCOUNT_HOME}/.agentvox/run"
  if [ -n "$ENV_HOME" ] && [ "$ENV_HOME" != "$ACCOUNT_HOME" ]; then deny_socket_dir "${ENV_HOME}/.agentvox/run"; fi
  if [ -n "$FIXTURE_HOME" ] && [ "$FIXTURE_HOME" != "$ACCOUNT_HOME" ] && [ "$FIXTURE_HOME" != "$ENV_HOME" ]; then deny_socket_dir "${FIXTURE_HOME}/.agentvox/run"; fi
  if [ "${VOX_TEST_GUARD_AGENT_SESSION:-}" = "1" ]; then agent_session_rules; fi
  printf '\n'
}

# The agent-session additions (see the header). Paths are written as the kernel sees them: a
# launcher reached through a symlink is denied by its target too.
agent_session_rules() {
  local launcher target dir
  for launcher in "$HOME/.local/bin/hc" "$HOME/.local/bin/herdr-core" "$HOME/.local/bin/herdr-app" \
    "$HOME/.local/bin/herdr-agent" /opt/homebrew/bin/herdr /opt/homebrew/bin/agtermctl \
    /usr/bin/open /usr/bin/osascript /bin/launchctl; do
    printf '(deny process-exec (literal "%s"))' "$launcher"
    target="$(realpath "$launcher" 2>/dev/null || true)"
    if [ -n "$target" ] && [ "$target" != "$launcher" ]; then printf '(deny process-exec (literal "%s"))' "$target"; fi
  done
  for dir in "$HOME/.local/state/herdr-core"; do
    printf '(deny network-outbound (remote unix-socket (subpath "%s")))' "$dir"
  done
  local extra="${VOX_TEST_GUARD_EXTRA_SOCKET_DIRS:-}"
  if [ -n "$extra" ]; then
    local IFS=','
    local list=($extra)
    IFS=' '
    for dir in "${list[@]}"; do
      case "$dir" in /*) printf '(deny network-outbound (remote unix-socket (subpath "%s")))' "$dir" ;; esac
    done
  fi
}

# True when the profile can be applied here: false inside another sandbox, where sandbox-exec cannot nest.
can_apply() { sandbox-exec -p "$(profile)" /usr/bin/true 2>/dev/null; }

# A kernel denial proves coverage. A closed listener only produces "Connection refused".
port_denied() {
  local port="$1" out
  [ "${#port}" -le 5 ] && [ "$port" -le 65535 ] || return 1
  out="$(LC_ALL=C /bin/bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1"' bash "$port" 2>&1 || true)"
  case "$out" in *"not permitted"*) return 0 ;; *) return 1 ;; esac
}

# The canary backs the inherited marker. Extra ports need their own evidence of coverage.
under_rule() {
  local port
  if ! port_denied 9; then
    echo "test-sandboxed: REFUSING to run: VOX_TEST_SANDBOXED=1 is set but this process is not under the sandbox rule (the canary port 9 is not denied). Unset it." >&2
    return 1
  fi
  for port in $EXTRA_PORTS; do
    # Probing a port missing from the outer profile could itself reach a listener.
    if [[ " ${VOX_TEST_SANDBOXED_EXTRA_PORTS:-} " != *" $port "* ]] || ! port_denied "$port"; then
      echo "test-sandboxed: REFUSING to run: the inherited sandbox does not cover requested extra port $port." >&2
      return 1
    fi
  done
}

[ "$#" -gt 0 ] || { echo "usage: test-sandboxed.sh <command> [args...]" >&2; exit 2; }
if [ -n "${VOX_TEST_ACCOUNT_HOME_FIXTURE:-}" ] && [ "${VOX_TEST_SANDBOX_SELF_TEST:-}" != "1" ]; then
  echo "test-sandboxed: REFUSING to run: the account-home fixture is only for the wrapper self-test." >&2
  exit 78
fi
if [ "$(uname -s)" != "Darwin" ]; then
  # These queries describe the kernel profile; no profile exists on other platforms.
  case "$1" in
    --print-profile) exit 0 ;;
    --can-apply) exit 1 ;;
  esac
  echo "test-sandboxed: not macOS; no live bridge runs here, so only the environment guards apply." >&2
  exec "$@"
fi
resolve_homes || exit 78
EXTRA_PORTS=$(requested_extra_ports)
if [ "${VOX_TEST_GUARD_AGENT_SESSION:-}" = "1" ] && [ "${HOME:-}" = "" ]; then
  echo "test-sandboxed: REFUSING to run: VOX_TEST_GUARD_AGENT_SESSION=1 needs HOME to name the user's Herdr and bridge sockets." >&2
  exit 78
fi

if [ "${1:-}" = "--print-profile" ]; then
  profile
  exit 0
fi
if [ "${1:-}" = "--can-apply" ]; then
  can_apply
  exit $?
fi
if [ "${VOX_TEST_SANDBOXED:-}" = "1" ]; then
  under_rule || exit 78
  exec "$@"
fi

if ! can_apply; then
  if [ "${VOX_TEST_NO_SANDBOX:-}" = "1" ]; then
    echo "test-sandboxed: WARNING the sandbox rule cannot be applied here and VOX_TEST_NO_SANDBOX=1: running without the kernel guard on port 7331; only the environment guards apply." >&2
    exec "$@"
  fi
  echo "test-sandboxed: REFUSING to run: the sandbox rule cannot be applied here (already inside a sandbox?), so nothing would stop a test reaching a live bridge on port 7331. Run from an unsandboxed terminal, or set VOX_TEST_NO_SANDBOX=1 to accept env-guard-only protection (the sandbox tests then skip)." >&2
  exit 78
fi

export VOX_TEST_SANDBOXED=1
export VOX_TEST_SANDBOXED_EXTRA_PORTS="$EXTRA_PORTS"
exec sandbox-exec -p "$(profile)" "$@"
