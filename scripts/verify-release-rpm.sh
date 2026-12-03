#!/usr/bin/env bash
# Run the RPM installer in its native package ecosystem. The desktop process
# uses an unprivileged account and a private X11 display and D-Bus session.
set -euo pipefail

if [[ $# != 1 || ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted || $(uname -sm) != 'Linux x86_64' ]]; then
  echo 'Usage on a GitHub-hosted Linux x86_64 runner: bash scripts/verify-release-rpm.sh <artifact-directory>' >&2
  exit 2
fi

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
artifact=$(realpath -e -- "$1")
bun_executable=$(realpath -e -- "$(command -v bun)")
docker run --rm --init -i \
  --mount "type=bind,source=$repo,target=/workspace,readonly" \
  --mount "type=bind,source=$artifact,target=/artifact,readonly" \
  --mount "type=bind,source=$bun_executable,target=/usr/local/bin/bun,readonly" \
  --env GITHUB_ACTIONS --env RUNNER_ENVIRONMENT --env ULTRAWORK_VERIFY_SCHEDULED_DESKTOP \
  --workdir /workspace registry.fedoraproject.org/fedora:44 /bin/bash -se <<'FEDORA'
cat /etc/os-release
packages=(dbus-daemon procps-ng shadow-utils sudo util-linux xorg-x11-server-Xvfb)
if [[ ${ULTRAWORK_VERIFY_SCHEDULED_DESKTOP:-} == 1 ]]; then
  packages+=(openbox wmctrl xwininfo xprop python3-dbus python3-gobject-base xfce4-notifyd)
fi
dnf install -y --setopt=install_weak_deps=False "${packages[@]}"
install -d -m 1777 /tmp/.X11-unix
useradd --create-home --user-group rpmverify
install -d -o rpmverify -g rpmverify -m 0700 /tmp/uw-rpm /tmp/uw-rpm/session
cat >/etc/sudoers.d/uw-rpm-verification <<'SUDOERS'
rpmverify ALL=(root) NOPASSWD: /usr/bin/dnf install -y /artifact/*.rpm, /usr/bin/dnf remove -y *
SUDOERS
chmod 0440 /etc/sudoers.d/uw-rpm-verification

runuser -u rpmverify -- env RUNNER_TEMP=/tmp/uw-rpm XDG_RUNTIME_DIR=/tmp/uw-rpm/session \
  ULTRAWORK_VERIFY_SCHEDULED_DESKTOP="${ULTRAWORK_VERIFY_SCHEDULED_DESKTOP:-}" \
  ULTRAWORK_VERIFY_LINUX_FORMAT=rpm /bin/bash -se <<'DESKTOP'
set -euo pipefail
display_file=$RUNNER_TEMP/x11-display
Xvfb -displayfd 3 -screen 0 1280x800x24 -nolisten tcp 3>"$display_file" &
xvfb_pid=$!
trap 'kill "$xvfb_pid" 2>/dev/null || true; wait "$xvfb_pid" 2>/dev/null || true' EXIT
for ((attempt = 0; attempt < 50; attempt++)); do
  [[ ! -s "$display_file" ]] || break
  kill -0 "$xvfb_pid"
  sleep 0.1
done
[[ -s "$display_file" ]] || { echo 'Xvfb did not provide a display' >&2; exit 1; }
export DISPLAY=":$(<"$display_file")"
dbus-run-session -- bun run --bun /workspace/scripts/verify-release-install.ts /artifact
DESKTOP
FEDORA
