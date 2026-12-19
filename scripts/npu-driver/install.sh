#!/usr/bin/env bash
# Install the Intel NPU userspace driver bundled with this plugin.
#
# The packages are version-pinned Intel releases (1.39.1) for Ubuntu 26.04
# (kernel 6.x/7.x). They add /dev/accel0 and the Level Zero NPU plugin that
# OpenVINO needs for the NPU device. Installing them needs root; the plugin
# itself never runs this automatically.
set -euo pipefail

PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 077
here="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
case "$#:${1:-}" in
  0:) verify=0 ;;
  1:--verify) verify=1 ;;
  *) echo "usage: bash install.sh [--verify]" >&2; exit 2 ;;
esac
if (( !verify && EUID != 0 )); then
  echo 'Run the reviewed installer as root or use --verify for offline checks.' >&2
  exit 1
fi
# Keep the hashes in the reviewed installer. Pass only the exact private
# copies we hashed to dpkg, even if the source directory changes concurrently.
stage="$(mktemp -d /var/tmp/dsh-npu.XXXXXXXXXX)"
trap 'rm -rf -- "$stage"' EXIT
shopt -s nullglob dotglob
found=("$here"/debs/*.deb)
[[ ! -L "$here/debs" && ${#found[@]} == 3 ]] || { echo "unexpected driver package set" >&2; exit 1; }
pinned=()
stage_package() {
  local digest="$1" file="$2"
  [[ -f "$here/debs/$file" && ! -L "$here/debs/$file" ]] || { echo "unsafe or missing package: $file" >&2; exit 1; }
  dd if="$here/debs/$file" iflag=nonblock,nofollow bs=1M status=none of="$stage/$file"
  printf '%s  %s\n' "$digest" "$stage/$file" | sha256sum --check --strict
  pinned+=("$stage/$file")
}
stage_package 972f517f76bbc670a65f5d1d3862a411cb81f3d0a94acc7ef28e8a84256e4e09 'intel-driver-compiler-npu_1.39.1.20261119-44517102376~ubuntu26.04_amd64.deb'
stage_package c9e2631c3cb174aae1a4c393981e5b79f8df3249ef4cf3f1c341937ad9d494ac 'intel-fw-npu_1.39.1.20261119-44517102376~ubuntu26.04_amd64.deb'
stage_package d27db65baf7113ab30eb599d7ee28f9ef483455705b59fb22bfc2560bcdb021c 'intel-level-zero-npu_1.39.1.20261119-44517102376~ubuntu26.04_amd64.deb'
if (( verify )); then exit 0; fi

# Dependencies (including libtbb12) are the system administrator's decision.
dpkg --install "${pinned[@]}"

if [ -e /dev/accel/accel0 ]; then
  echo "NPU device node found at /dev/accel/accel0"
elif [ -e /dev/accel0 ]; then
  echo "NPU device node found at /dev/accel0"
else
  echo "No NPU found at /dev/accel/accel0 or /dev/accel0. Check 'dmesg | grep -i intel_vpu'" >&2
fi
echo "check OpenVINO devices with:"
echo "  <venv>/bin/python -c \"import openvino as ov; print(ov.Core().available_devices)\""
