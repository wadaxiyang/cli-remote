#!/bin/sh
# Install the Linux Lite launcher into the current user's home.
set -eu

die() {
  printf 'cli-remote: %s\n' "$*" >&2
  exit 1
}

download() {
  meter=--silent
  if [ -t 2 ] && [ "${CLI_REMOTE_PROGRESS:-}" != 0 ] && [ "$1" != SHA256SUMS ]; then
    meter=--progress-bar
  fi
  curl --proto '=https' --proto-redir '=https' --fail --show-error "$meter" \
    --location --retry 3 --output "$2" "$base/$1"
}

install_cli_remote() {
  case "${1:-}" in
    "") ;;
    center) [ "$#" = 1 ] || die 'usage: install.sh center' ;;
    worker)
      [ "$#" -ge 3 ] && [ "$2" = --host ] && [ -n "$3" ] &&
        { [ "$#" = 3 ] || { [ "$#" = 4 ] && [ "$4" = --lazy ]; }; } ||
        die 'usage: install.sh worker --host <host> [--lazy]' ;;
    *) die 'usage: install.sh [center | worker --host <host> [--lazy]]' ;;
  esac
  [ "$(uname -s)" = Linux ] || die 'only Linux is supported'
  case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) die 'expected a Linux x86_64 or ARM64 machine' ;;
  esac
  base=https://github.com/wadaxiyang/cli-remote/releases
  case "${CLI_REMOTE_VERSION:-latest}" in
    latest) base=$base/latest/download ;;
    *[!0-9a-zA-Z._-]*) die 'invalid release tag' ;;
    v[0-9]*) base=$base/download/$CLI_REMOTE_VERSION ;;
    *) die 'expected a release tag like v0.1.0' ;;
  esac
  for cmd in curl gzip sha256sum awk mktemp; do
    command -v "$cmd" >/dev/null || die "missing $cmd"
  done

  umask 077
  dir=${HOME:?HOME is required}/.local/bin
  mkdir -p "$dir"
  temp=$(mktemp -d "$dir/.cli-remote.XXXXXXXX")
  trap 'rm -f "$temp/payload.gz" "$temp/payload" "$temp/SHA256SUMS"; rmdir "$temp"' EXIT
  trap 'exit 1' HUP INT TERM
  name=cli-remote-linux-$arch.gz
  printf 'Installing %s from GitHub Releases\n' "$name" >&2
  download SHA256SUMS "$temp/SHA256SUMS"
  expected=$(awk -v file="$name" '$2 == file { print $1 }' "$temp/SHA256SUMS")
  [ "${#expected}" = 64 ] || die 'missing or ambiguous release checksum'
  download "$name" "$temp/payload.gz"
  actual=$(sha256sum < "$temp/payload.gz")
  [ "${actual%% *}" = "$expected" ] || die 'SHA-256 mismatch. Existing installation unchanged.'
  gzip -dc < "$temp/payload.gz" > "$temp/payload" || die 'gzip extraction failed. Existing installation unchanged.'
  chmod 755 "$temp/payload"
  "$temp/payload" --build-id >/dev/null || die 'launcher cannot run on this system'
  mv -fT "$temp/payload" "$dir/cli-remote"
  printf 'Installed %s/cli-remote\n' "$dir" >&2
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) printf '%s\n' 'Add to your shell: export PATH="$HOME/.local/bin:$PATH"' >&2 ;;
  esac
  if [ "$#" -gt 0 ]; then
    "$dir/cli-remote" init "$@" </dev/null
  fi
}

install_cli_remote "$@"
