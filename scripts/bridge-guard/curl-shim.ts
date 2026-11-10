/**
 * The guard's `curl` stand-in, the backstop for bridge clients written in shell.
 *
 * `bin/vox say`, `bridge-hook.sh` and `start-bridge.sh` reach the bridge with `curl`, which no
 * in-process hook can see. The spawn guard puts this script first on every child's `PATH`. It
 * refuses, and records in the shared violation log, any URL argument whose host is this machine and
 * whose port is guarded (7331, plus `VOX_TEST_GUARD_EXTRA_PORTS`), exiting 7 like a refused
 * connection; for every other URL it runs the next `curl` on `PATH`, so a test's own stub still
 * runs and a real request to a test port still works. A guarded URL still reaches a recording stub
 * (a script that never invokes curl, so it cannot forward the request): the tests that assert which
 * URL a client built, against such a stub, are how "unset means 7331" is verified.
 *
 * It owns that one decision. It covers a client that picks its port from its own command line or
 * environment however it was started (a `bash -c`, a helper script, a hook copy). It does not
 * cover a program that calls `curl` by absolute path, or a client that is not `curl` or Node.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Bash 3.2 compatible (macOS's own bash) and built-ins only, because it runs with whatever `PATH` the
 * test chose, which may hold nothing but a stub directory. Self-locates so it can drop its own
 * directory from `PATH`.
 */
const SHIM = String.raw`#!/bin/bash
shopt -s nocasematch
self_dir="$(cd "\${BASH_SOURCE[0]%/*}" && pwd)"
guarded="7331"
[ -n "\${VOX_TEST_GUARD_EXTRA_PORTS:-}" ] && guarded="$guarded,$VOX_TEST_GUARD_EXTRA_PORTS"

strip_zeros() { local v="$1"; v="\${v#"\${v%%[!0]*}"}"; printf '%s' "\${v:-0}"; }

is_guarded_port() {
  local p g
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  p="$(strip_zeros "$1")"
  local IFS=,
  for g in $guarded; do
    case "$g" in ''|*[!0-9]*) continue ;; esac
    [ "$p" = "$(strip_zeros "$g")" ] && return 0
  done
  return 1
}

is_loopback() {
  local h="$1"
  h="\${h#[}"; h="\${h%]}"; h="\${h%.}"
  case "$h" in
    ''|localhost|*.localhost|::1|::|0|0.0.0.0|127.*|::ffff:127.*|::ffff:7f*|::ffff:0.0.0.0|2130706433|0x7f*) return 0 ;;
  esac
  return 1
}

check_url() {
  local url="$1" rest authority host port
  url="\${url#--url=}"
  rest="\${url#*://}"
  authority="\${rest%%[/?#]*}"
  authority="\${authority##*@}"
  case "$authority" in
    \[*\]*) host="\${authority%%]*}"; host="\${host#[}"; port="\${authority#*]}"; port="\${port#:}" ;;
    *:*) host="\${authority%:*}"; port="\${authority##*:}" ;;
    *) host="$authority"; port="" ;;
  esac
  if [ -n "$port" ] && is_guarded_port "$port" && is_loopback "$host"; then
    hit_host="$host"; hit_port="$port"
  fi
}

refuse() {
  local host port message
  host="\${1//[^A-Za-z0-9.:_-]/}"
  port="\${2//[^0-9]/}"
  message="curl to $host:$port would reach the Agent Vox bridge's default port 7331, where a live call may be running. Give the test its own port (a listener on port 0 and VOX_PORT set to it) or stub the client so nothing goes out."
  if [ -n "\${VOX_TEST_GUARD_LOG:-}" ]; then printf '"%s"\n' "$message" >> "$VOX_TEST_GUARD_LOG"; fi
  printf 'curl: (7) %s\n' "$message" >&2
  exit 7
}

hit_host=""; hit_port=""
for arg in "$@"; do
  case "$arg" in
    -*) case "$arg" in --url=*) check_url "$arg" ;; esac ;;
    *) check_url "$arg" ;;
  esac
done

real=""
IFS=:
for dir in $PATH; do
  [ -n "$dir" ] || continue
  [ "$dir" = "$self_dir" ] && continue
  if [ -f "$dir/curl" ] && [ -x "$dir/curl" ]; then real="$dir/curl"; break; fi
done
unset IFS
if [ -z "$real" ]; then echo "curl: command not found" >&2; exit 127; fi

# A guarded URL is refused unless the curl that would run is a recording stub: a script that never
# names curl, so it cannot pass the request on. A binary, or a script that mentions curl, can reach
# the network and is refused.
if [ -n "$hit_port" ]; then
  stub=0
  if [ -r "$real" ]; then
    content="$(<"$real")"
    re='(^|[^[:alnum:]_/-])curl([^[:alnum:]_/-]|$)'
    case "$content" in
      '#!'*) [[ "$content" =~ $re ]] || stub=1 ;;
    esac
  fi
  [ "$stub" = 1 ] || refuse "$hit_host" "$hit_port"
fi
exec "$real" "$@"
`;

/** Writes the shim into `dir` (created if needed), executable, and returns `dir`. */
export function writeCurlShim(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "curl"), SHIM.replaceAll("\\${", "${"), { mode: 0o755 });
  return dir;
}
