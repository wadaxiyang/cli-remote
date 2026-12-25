# Read only cli-remote metadata. No project files, titles or transcript bodies.
set -eu
root=${XDG_STATE_HOME:-"$HOME/.local/state"}/cli-remote
single() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %h -- "$1")" = 1 ]
}
identity=$HOME/.config/cli-remote/node-id
[ ! -L "$HOME/.config/cli-remote" ] && [ ! -L "$root" ] && single "$identity" || exit 1
[ "$(stat -c %s -- "$identity")" -le 64 ] || exit 1
worker=$(cat "$identity")
case "$worker" in *[!0-9a-f-]*) exit 1;; esac
case "$worker" in ????????-????-????-????-????????????) ;; *) exit 1;; esac
printf 'worker\t%s\n' "$worker"
list() {
  for file in "$1"/*.jsonl; do
    [ -f "$file" ] && [ ! -L "$file" ] || continue
    id=${file##*/}
    case "$id" in *[!a-zA-Z0-9_.-]*) continue;; esac
    stamp=$(stat -c '%h:%Y' -- "$file") || continue
    case "$stamp" in 1:*) ;; *) continue;; esac
    printf 'session\t%s\t%s\t%s\t%s\t%s\n' "$backend" "$scope" "$2" "${id%.jsonl}" "${stamp#*:}"
  done
}
for backend in cc codex grok dsh; do
  [ ! -L "$root/$backend" ] || continue
  for dir in "$root/$backend"/*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] && single "$dir/.project" || continue
    scope=${dir##*/}
    case "$scope" in *[!0-9a-f]*) continue;; esac
    [ "${#scope}" = 64 ] && [ "$(stat -c %s "$dir/.project")" -le 4096 ] || continue
    # Older workspaces only have .project. If a binding exists it must
    # match exactly, including its byte length and backend.
    if [ -e "$dir/.scope" ] || [ -L "$dir/.scope" ]; then
      binding=$backend/$scope
      single "$dir/.scope" && [ "$(stat -c %s "$dir/.scope")" = "${#binding}" ] &&
        [ "$(cat "$dir/.scope")" = "$binding" ] || continue
    fi
    printf 'project\t%s\t%s\t%s\n' "$backend" "$scope" "$(base64 -w0 < "$dir/.project")"
    if [ "$backend" = cc ]; then
      [ ! -L "$dir/runtimes" ] || continue
      for base in "$dir"/runtimes/*; do
        [ -d "$base" ] && [ ! -L "$base" ] && [ ! -L "$base/projects" ] || continue
        runtime=${base##*/}
        case "$runtime" in *[!0-9a-f]*) continue;; esac
        [ "${#runtime}" = 64 ] || continue
        for project in "$base"/projects/*; do
          [ -d "$project" ] && [ ! -L "$project" ] || continue
          list "$project" "$runtime"
        done
      done
    else
      list "$dir" -
    fi
  done
done
