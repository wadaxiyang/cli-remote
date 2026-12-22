#!/bin/sh
# Exercise the installed user-namespace launcher without Claude or credentials.
set -eu
umask 077
export PATH=/usr/bin:/bin
launcher=${1:-/usr/local/libexec/cli-remote-claude}
launcher=$(realpath "$launcher")
test -x "$launcher" || { echo "Linux launcher missing or not executable" >&2; exit 1; }
tmp=$(mktemp -d /tmp/cli-remote-ns.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' INT HUP TERM
a=$(printf '%064d' 1)
b=$(printf '%064d' 2)
for name in sessions backups projects/"$a" projects/"$b"; do
    mkdir -p "$tmp/state/$name"
    echo outside > "$tmp/state/$name/outside"
done
cat > "$tmp/check" <<'PROBE'
#!/bin/sh
set -eu
test "$HOME" = /home/claude
test "$CLAUDE_CONFIG_DIR" = /home/claude/.claude
test "$PWD" = "/work/.cli-remote/ws/cc/$1"
test "$(hostname)" = "$(cat /etc/hostname)"
grep -Fxq "127.0.1.1 $(hostname)" /etc/hosts
test "$(cat /etc/machine-id)" = "$(cat /var/lib/dbus/machine-id)"
test "$(cat /etc/machine-id)" = 0123456789abcdef0123456789abcdef
test ! -e "$3"
test ! -e "$CLAUDE_CONFIG_DIR/projects/$2"
test ! -e "$CLAUDE_CONFIG_DIR/sessions/outside"
test ! -e "$CLAUDE_CONFIG_DIR/backups/outside"
test ! -e /tmp/inherited
touch /tmp/inherited
grep -q '^CapEff:[[:space:]]*0000000000000000$' /proc/self/status
grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status
data="$CLAUDE_CONFIG_DIR/projects/$1"
test -f "$data/outside"
if [ "$4" = nightly ]; then
    test -z "${CLI_REMOTE_CC_NIGHTLY:-}"
    test "$(cat input)" = "$1"
    echo "$1" > report
    exit 0
fi
if [ "$4" = new ]; then echo "$1" > "$data/marker"; else test "$(cat "$data/marker")" = "$1"; fi
PROBE
chmod 0700 "$tmp/check"
run() {
    env -i HOME="$tmp" PATH="$PATH" CLAUDE_CONFIG_DIR="$tmp/state" \
        CLI_REMOTE_CC_ID=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
        CLI_REMOTE_CC_PROGRAM="$tmp/check" CLAUDE_CODE_PROJECT_DIR_NAME="$1" \
        "$launcher" "$1" "$2" "$tmp" "$3"
}
for phase in new resume; do
    run "$a" "$b" "$phase" & first=$!
    run "$b" "$a" "$phase" & second=$!
    rc=0
    wait "$first" || rc=1
    wait "$second" || rc=1
    test "$rc" = 0 || { echo "FAIL: $phase" >&2; exit 1; }
done
mkdir "$tmp/job"
echo "$a" > "$tmp/job/input"
(
    cd "$tmp/job"
    env -i HOME="$tmp" PATH="$PATH" CLAUDE_CONFIG_DIR="$tmp/state" \
        CLI_REMOTE_CC_ID=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
        CLI_REMOTE_CC_PROGRAM="$tmp/check" CLAUDE_CODE_PROJECT_DIR_NAME="$a" CLI_REMOTE_CC_NIGHTLY=1 \
        "$launcher" --cli-remote-nightly "$a" "$b" "$tmp" nightly
)
test "$(cat "$tmp/job/report")" = "$a"
echo "PASS: Linux launcher, private files, concurrent scopes, resume and nightly directory"
