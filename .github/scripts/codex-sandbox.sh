#!/usr/bin/env bash
# Ubuntu 24.04 hosted runners. Keep the host's user namespace restrictions
# and use the distro profile that separates bwrap from its children.
set -euo pipefail

sudo apt-get update
sudo apt-get install -y bubblewrap
probe=(bwrap --unshare-user --unshare-net --ro-bind / / /bin/true)
if ! "${probe[@]}"; then
  # Extract just the stock profile without activating unrelated profiles.
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  if ! command -v apparmor_parser >/dev/null; then sudo apt-get install -y apparmor; fi
  apt-get download apparmor-profiles
  dpkg-deb -x apparmor-profiles_*.deb profiles
  sudo apparmor_parser -r -T profiles/usr/share/apparmor/extra-profiles/bwrap-userns-restrict
  "${probe[@]}"
fi
