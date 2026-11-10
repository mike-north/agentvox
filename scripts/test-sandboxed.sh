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
  for p in $ports; do
    printf '(deny network-outbound (remote ip "localhost:%s"))' "$p"
  done
  printf '\n'
}

if [ "${1:-}" = "--print-profile" ]; then
  profile
  exit 0
fi
[ "$#" -gt 0 ] || { echo "usage: test-sandboxed.sh <command> [args...]" >&2; exit 2; }

if [ "${VOX_TEST_SANDBOXED:-}" = "1" ]; then
  exec "$@"
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "test-sandboxed: not macOS; no live bridge runs here, so only the environment guards apply." >&2
  exec "$@"
fi

if ! sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then
  if [ "${VOX_TEST_NO_SANDBOX:-}" = "1" ]; then
    echo "test-sandboxed: WARNING sandbox-exec is refused here and VOX_TEST_NO_SANDBOX=1: running without the kernel guard on port 7331; only the environment guards apply." >&2
    exec "$@"
  fi
  echo "test-sandboxed: REFUSING to run: sandbox-exec cannot apply a profile here (already inside a sandbox?), so nothing would stop a test reaching a live bridge on port 7331. Run from an unsandboxed terminal, or set VOX_TEST_NO_SANDBOX=1 to accept env-guard-only protection." >&2
  exit 78
fi

export VOX_TEST_SANDBOXED=1
exec sandbox-exec -p "$(profile)" "$@"
