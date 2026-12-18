#!/bin/sh
# One-shot Linux integration test. Requires an installed, authorized launcher.
# No changes to the system resolver, trust store, account or SSH service.
set -eu
umask 077
test "$(id -u)" != 0 || { echo "Run as the non-root center user" >&2; exit 1; }
test -x /usr/local/libexec/cli-remote-claude
test -n "${1:-}" && test -x "$1" && test -f "$1" || {
  echo "Usage: scripts/test-claude-native.sh /path/to/Lite [native-claude]" >&2
  exit 1
}
lite=$(realpath "$1")
claude=$(realpath "${2:-$HOME/.local/bin/claude}")
bun=$(command -v bun)
test -x "$claude"
version=${CLI_REMOTE_TEST_CLAUDE_VERSION:-${claude##*/}}
printf '%s\n' "$version" | grep -Eq '^[0-9]+[.][0-9]+[.][0-9]+$' || {
  echo "Set CLI_REMOTE_TEST_CLAUDE_VERSION to the expected version" >&2
  exit 1
}
tmp=$(mktemp -d /tmp/cc-it.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' INT TERM HUP
mkdir "$tmp/home" "$tmp/certs"
names="api.anthropic.com platform.claude.com claude.ai console.anthropic.com claude.com"
printf '127.0.0.1 localhost %s\n::1 localhost\n' "$names" > "$tmp/hosts"
san=$(printf '%s\n' "$names" | sed 's/ /,DNS:/g')
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext "subjectAltName=DNS:localhost,DNS:$san" -keyout "$tmp/key" \
  -out "$tmp/certs/ca-certificates.crt" 2>"$tmp/openssl.log"

# All mount changes and the privileged-port setting apply only inside these
# disposable namespaces. Drop root before running Bun, Lite, sshd or Claude.
sudo /usr/bin/unshare --net --mount --propagation private --pid --fork --kill-child --mount-proc \
  /bin/sh -ec '
    export PATH=/usr/sbin:/usr/bin:/sbin:/bin
    test "$(readlink /proc/self/ns/net)" != "$7"
    test "$(readlink /proc/self/ns/mnt)" != "$8"
    ip link set lo up
    test "$(ip -o link show | wc -l)" -eq 1
    echo 443 > /proc/sys/net/ipv4/ip_unprivileged_port_start
    mount --bind "$1/hosts" /etc/hosts
    mount --bind "$1/certs" /etc/ssl/certs
    exec /usr/bin/setpriv --reuid="$2" --regid="$3" --clear-groups \
      /usr/bin/env -i USER="$9" LOGNAME="$9" HOME="$1/home" TMPDIR="$1" PATH="$PATH" SHELL=/bin/bash LANG=C.UTF-8 \
      CLI_REMOTE_TEST_CC_NATIVE="$1" CLI_REMOTE_TEST_SSH=1 CLI_REMOTE_TEST_BIN="$4" \
      CLI_REMOTE_TEST_CLAUDE_BIN="$5" CLI_REMOTE_TEST_CLAUDE_VERSION="${10}" "$6" --no-env-file test test/e2e/claude.test.ts -t "via linux runtime"
  ' sh "$tmp" "$(id -u)" "$(id -g)" "$lite" "$claude" "$bun" \
    "$(readlink /proc/self/ns/net)" "$(readlink /proc/self/ns/mnt)" "$(id -un)" "$version"
