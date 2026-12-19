# Read only cli-remote metadata. No project files, titles or transcript bodies.
set -eu
root=${XDG_STATE_HOME:-"$HOME/.local/state"}/cli-remote
printf 'worker\t%s\n' "$(cat "$HOME/.config/cli-remote/node-id")"
list() {
  for file in "$1"/*.jsonl; do
    [ -f "$file" ] && [ ! -L "$file" ] || continue
    id=${file##*/}
    case "$id" in *[!a-zA-Z0-9_.-]*) continue;; esac
    printf 'session\t%s\t%s\t%s\t%s\t%s\n' "$backend" "$scope" "$2" "${id%.jsonl}" "$(stat -c %Y -- "$file")"
  done
}
for backend in cc codex grok dsh; do
  for dir in "$root/$backend"/*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/.project" ] && [ ! -L "$dir/.project" ] || continue
    scope=${dir##*/}
    case "$scope" in *[!0-9a-f]*) continue;; esac
    [ "${#scope}" = 64 ] && [ "$(stat -c %s "$dir/.project")" -le 4096 ] || continue
    printf 'project\t%s\t%s\t%s\n' "$backend" "$scope" "$(base64 -w0 < "$dir/.project")"
    if [ "$backend" = cc ]; then
      for project in "$dir"/runtimes/*/projects/*; do
        [ -d "$project" ] && [ ! -L "$project" ] || continue
        runtime=${project%/projects/*}
        runtime=${runtime##*/}
        case "$runtime" in *[!0-9a-f]*) continue;; esac
        list "$project" "$runtime"
      done
    else
      list "$dir" -
    fi
  done
done
