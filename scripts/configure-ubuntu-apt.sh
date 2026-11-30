#!/usr/bin/env bash
set -euo pipefail

# GitHub-hosted Ubuntu runners can reach different mirrors. Check both signed
# index files and package downloads from the runner before changing its sources.
apt_root="${1:-/etc/apt}"
suite="${2:-}"
if [[ -z "$suite" ]]; then
  . /etc/os-release
  suite="${VERSION_CODENAME:?Ubuntu release codename is required}"
fi
probe_dir="$(mktemp -d)"
trap 'rm -rf "$probe_dir"' EXIT
candidates=(
  https://azure.archive.ubuntu.com/ubuntu
  https://mirrors.edge.kernel.org/ubuntu
  https://mirror.math.princeton.edu/pub/ubuntu
  https://mirrors.ocf.berkeley.edu/ubuntu
  https://archive.ubuntu.com/ubuntu
)
probe() {
  local mirror="$1" file="$probe_dir/$2" pocket
  local -a curl_flags=(--fail --silent --show-error --location --http1.1 --proto '=https' --proto-redir '=https' --connect-timeout 4 --max-time 10 --retry 1 --retry-delay 1)
  for pocket in "$suite" "$suite-updates" "$suite-security" "$suite-backports"; do
    if ! curl "${curl_flags[@]}" --range 0-2047 "$mirror/dists/$pocket/InRelease" -o "$file" ||
       ! grep -Fqx -- '-----BEGIN PGP SIGNED MESSAGE-----' "$file" ||
       ! grep -Fqx "Suite: $pocket" "$file"; then
      echo "Skipping $mirror: $pocket index unavailable." >&2
      return 1
    fi
  done
  # Small, immutable amd64 package from the supported Ubuntu 24.04 archive.
  if ! curl "${curl_flags[@]}" "$mirror/pool/main/h/hello/hello_2.10-3build1_amd64.deb" -o "$file" ||
     [[ "$(head -c 7 "$file")" != '!<arch>' ]]; then
    echo "Skipping $mirror: package unavailable." >&2
    return 1
  fi
  printf '%s\n' "$mirror" >> "$probe_dir/reachable"
}
for i in "${!candidates[@]}"; do
  probe "${candidates[$i]}" "$i" &
done
wait
if [[ ! -s "$probe_dir/reachable" ]]; then
  echo "No Ubuntu mirror served all $suite release indexes and the package probe." >&2
  exit 1
fi

# APT's mirror transport falls back to other reachable mirrors. Keep suites,
# components, Signed-By and all non-Ubuntu sources supplied by the runner.
mirror_list="$apt_root/qisitv-ubuntu-mirrors.txt"
awk '{printf "%s/\tpriority:%d\n", $0, NR}' "$probe_dir/reachable" | sudo tee "$mirror_list"
mirror_uri="mirror+file:$mirror_list"
for source in "$apt_root/sources.list" "$apt_root"/sources.list.d/*.sources "$apt_root"/sources.list.d/*.list; do
  [[ -f "$source" ]] || continue
  sudo sed -i -E \
    -e "s@mirror[+]file:/etc/apt/apt-mirrors([-a-zA-Z0-9]*)[.]txt/?([[:space:]]|$)@$mirror_uri\\2@g" \
    -e "s@https?://(([a-z0-9.-]+[.])?archive[.]ubuntu[.]com|security[.]ubuntu[.]com)/ubuntu/?([[:space:]]|$)@$mirror_uri\\3@g" \
    "$source"
done
# APT otherwise exits 0 after index timeouts and tries package versions that
# have already disappeared from the mirror.
printf '%s\n' 'APT::Update::Error-Mode "any";' 'Acquire::Retries "2";' 'Acquire::http::Timeout "12";' 'Acquire::https::Timeout "12";' \
  | sudo tee "$apt_root/apt.conf.d/80beeftv-network" >/dev/null
