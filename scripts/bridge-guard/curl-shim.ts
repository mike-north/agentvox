/**
 * The guard's `curl` stand-in, a backstop for bridge clients written in shell.
 *
 * `bin/vox say`, `bridge-hook.sh` and `start-bridge.sh` reach the bridge with `curl`, which no
 * in-process hook can see. The spawn guard puts this script first on every child's `PATH`. It
 * refuses, and records in the shared violation log, any request aimed at this machine on a guarded
 * port (7331, plus `VOX_TEST_GUARD_EXTRA_PORTS`), exiting 7 like a refused connection: a URL
 * argument, a URL inside a `-K` config file, or a `--resolve` or `--connect-to` mapping. Any other
 * request runs the next `curl` on `PATH`, so a test's own stub still runs and a real request to a
 * test port still works. A host is judged by its spelling: names, the usual numeric forms, and
 * octal or hex octets all count as this machine.
 *
 * One declared exception: a test that asserts which URL a client built, against its own recording
 * stub, sets `VOX_TEST_STUB_SEES_GUARDED_URL=1`. The shim then hands a guarded URL to the next
 * `curl` if that is a script, and still refuses if it is a binary. A script can forward a request
 * (nothing here can tell), so on macOS the stub runs under the sandbox wrapper's rule: already
 * inside `scripts/test-sandboxed.sh`, or else under a `sandbox-exec` the shim applies itself.
 *
 * This is a backstop carried in the environment, and anything that rebuilds the environment
 * (`env -i`, a `PATH` rewritten inside a child, `/usr/bin/curl` by absolute path) drops it; the
 * sandbox wrapper does not depend on the environment. Owns the shell-client decision only.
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
    ''|localhost|*.localhost|::1|::|0|0.0.0.0|127.*|::ffff:127.*|::ffff:7f*|::ffff:0.0.0.0|2130706433|0x7f*|0[0-7]*.*|0x*.*) return 0 ;;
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

# A mapping such as host:7331:127.0.0.1 (--resolve) or host:7331:host:80 (--connect-to) aimed at a guarded port.
check_mapping() {
  local IFS=: part
  for part in $1; do
    if is_guarded_port "$part"; then hit_host="mapping"; hit_port="$part"; fi
  done
}

# Every url = "..." line of a -K config file.
check_config() {
  local line value
  [ -r "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      url*=*) value="\${line#*=}"; value="\${value# }"; value="\${value//\"/}"; check_url "$value" ;;
    esac
  done < "$1"
}

expect=""
for arg in "$@"; do
  if [ -n "$expect" ]; then
    case "$expect" in
      mapping) check_mapping "$arg" ;;
      config) check_config "$arg" ;;
      url) check_url "$arg" ;;
    esac
    expect=""
    continue
  fi
  case "$arg" in
    --resolve|--connect-to) expect=mapping ;;
    -K|--config) expect=config ;;
    --url) expect=url ;;
    --resolve=*|--connect-to=*) check_mapping "\${arg#*=}" ;;
    --config=*) check_config "\${arg#*=}" ;;
    --url=*) check_url "$arg" ;;
    -*) ;;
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

# A guarded request is refused. The one declared exception hands it to a test's own recording stub,
# when the curl that would run is a script; a binary (the real curl) is still refused.
if [ -n "$hit_port" ]; then
  script=0
  if [ "\${VOX_TEST_STUB_SEES_GUARDED_URL:-}" = 1 ] && [ -r "$real" ]; then
    IFS= read -r -n 2 magic < "$real" || true
    [ "$magic" = '#!' ] && script=1
  fi
  [ "$script" = 1 ] || refuse "$hit_host" "$hit_port"
  # A script stub may forward the request, so it runs under the kernel rule: the wrapper's, when this
  # process is verifiably inside it (VOX_TEST_SANDBOXED=1 is only a claim, so the canary port 9 must
  # be denied too); else one applied here. Where neither is possible the stub gets the URL only
  # under the VOX_TEST_NO_SANDBOX=1 opt-out, and is refused otherwise.
  if [[ "$OSTYPE" == darwin* ]]; then
    probe="$( (exec 3<>/dev/tcp/127.0.0.1/9) 2>&1 || true)"
    if ! { [ "\${VOX_TEST_SANDBOXED:-}" = 1 ] && [[ "$probe" == *"not permitted"* ]]; }; then
      profile="(version 1)(allow default)(deny network-outbound (remote ip \"localhost:9\"))"
      IFS=,
      for port in $guarded; do profile="$profile(deny network-outbound (remote ip \"localhost:$port\"))"; done
      unset IFS
      if /usr/bin/sandbox-exec -p "$profile" /usr/bin/true 2>/dev/null; then
        exec /usr/bin/sandbox-exec -p "$profile" "$real" "$@"
      fi
      [ "\${VOX_TEST_NO_SANDBOX:-}" = 1 ] || refuse "$hit_host" "$hit_port"
    fi
  fi
fi
exec "$real" "$@"
`;

/** Writes the shim into `dir` (created if needed), executable, and returns `dir`. */
export function writeCurlShim(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "curl"), SHIM.replaceAll("\\${", "${"), { mode: 0o755 });
  return dir;
}
