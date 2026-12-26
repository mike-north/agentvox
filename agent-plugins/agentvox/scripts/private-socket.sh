#!/usr/bin/env bash
# Decides whether whatever listens on a bridge's private socket can only be this user's own bridge,
# before anything in the plugin connects to it. `bridge-hook.sh` and `start-bridge.sh` source it for
# `socket_is_private`; the band runs it as `private-socket.sh <port>` and reads the exit status:
# 0 when the socket may be used, 1 when it may not.
#
# The rules are the ones the bridge applies when it binds (packages/server/src/private-socket.ts),
# and `vox say` carries the same function in its own package. Read-only: it never creates or
# repairs anything, and it says nothing about the home directory or what is above it. Runs on every
# hook, so it starts at most one process.

# socket_dirs_are_private <home>: ~/.agentvox and run/ are real directories of this user's, the
# first writable by nobody else and the second closed to everyone else. Missing directories fail.
socket_dirs_are_private() {
  local state=$1/.agentvox run=$1/.agentvox/run exposed
  [ -d "${state}" ] && [ ! -L "${state}" ] && [ -O "${state}" ] || return 1
  [ -d "${run}" ] && [ ! -L "${run}" ] && [ -O "${run}" ] || return 1
  # Prints a directory whose mode is too open: writable by others for either, and for run/ anything
  # granted to others or missing for the owner. A find that fails has proved nothing.
  exposed=$(find "${state}" "${run}" -prune \( -perm -020 -o -perm -002 -o -name run \( \
    ! -perm -700 -o -perm -040 -o -perm -010 -o -perm -004 -o -perm -001 \) \) -print 2>/dev/null) || return 1
  [ -z "${exposed}" ]
}

# socket_is_private <home> <port>: the directories are private, and a socket already there is this
# user's. A missing socket passes, since connecting then reports that nothing listens.
socket_is_private() {
  local socket=$1/.agentvox/run/$2.sock
  socket_dirs_are_private "$1" || return 1
  if [ -e "${socket}" ] || [ -L "${socket}" ]; then
    [ -S "${socket}" ] && [ ! -L "${socket}" ] && [ -O "${socket}" ] || return 1
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  [ -n "${HOME:-}" ] && [ -n "${1:-}" ] && socket_is_private "${HOME}" "$1" || exit 1
fi
