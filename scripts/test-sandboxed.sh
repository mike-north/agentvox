#!/bin/bash
# Runs a test command with the kernel refusing every outbound connection to the Agent Vox bridge's
# default port (7331, plus any port in VOX_TEST_GUARD_EXTRA_PORTS) on this machine.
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
set -u

profile() {
  local ports="7331"
  local extra="${VOX_TEST_GUARD_EXTRA_PORTS:-}"
  local p
  if [ -n "$extra" ]; then
    local IFS=','
    local list=($extra)
    IFS=' '
    for p in "${list[@]}"; do
      p="${p// /}"
      case "$p" in ''|*[!0-9]*) ;; *) ports="$ports $p" ;; esac
    done
  fi
  printf '(version 1)(allow default)'
  # Port 9 (discard) is a canary: a run that claims to be sandboxed must find it denied (EPERM).
  printf '(deny network-outbound (remote ip "localhost:9"))'
  for p in $ports; do
    printf '(deny network-outbound (remote ip "localhost:%s"))' "$p"
  done
  printf '\n'
}

# True when the profile can be applied here: false inside another sandbox, where sandbox-exec cannot nest.
can_apply() { sandbox-exec -p "$(profile)" /usr/bin/true 2>/dev/null; }

# True when this process really runs under the rule: the canary port is denied by the sandbox
# ("Operation not permitted"), not merely closed ("Connection refused").
under_rule() {
  local out
  out="$(bash -c 'exec 3<>/dev/tcp/127.0.0.1/9' 2>&1 || true)"
  case "$out" in *"not permitted"*) return 0 ;; *) return 1 ;; esac
}

if [ "${1:-}" = "--print-profile" ]; then
  profile
  exit 0
fi
if [ "${1:-}" = "--can-apply" ]; then
  [ "$(uname -s)" = "Darwin" ] || exit 0
  can_apply
  exit $?
fi
[ "$#" -gt 0 ] || { echo "usage: test-sandboxed.sh <command> [args...]" >&2; exit 2; }

if [ "$(uname -s)" != "Darwin" ]; then
  echo "test-sandboxed: not macOS; no live bridge runs here, so only the environment guards apply." >&2
  exec "$@"
fi

if [ "${VOX_TEST_SANDBOXED:-}" = "1" ]; then
  # The variable is a claim, not proof: verify it, or anyone could switch the rule off by setting it.
  if under_rule; then exec "$@"; fi
  echo "test-sandboxed: REFUSING to run: VOX_TEST_SANDBOXED=1 is set but this process is not under the sandbox rule (the canary port 9 is not denied). Unset it." >&2
  exit 78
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
exec sandbox-exec -p "$(profile)" "$@"
