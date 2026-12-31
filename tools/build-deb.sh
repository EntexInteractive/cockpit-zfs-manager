#!/bin/sh
# Builds dist/cockpit-zfs-manager_<version>-<build>_all.deb from zfs/.
# Run on any Debian/Ubuntu system (or WSL) from the repository root:  sh tools/build-deb.sh
set -eu

cd "$(dirname "$0")/.."

version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' manifest.json | head -n 1)
build=$(sed -n 's/^ *"buildVersion": *"\([^"]*\)".*/\1/p' manifest.json | head -n 1)
full="$version-$build"
out="dist/cockpit-zfs-manager_${full}_all.deb"

stage=$(mktemp -d)
chmod 0755 "$stage"
trap 'rm -rf "$stage"' EXIT

mkdir -p "$stage/DEBIAN" "$stage/usr/share/cockpit/zfs"
cp -r zfs/. "$stage/usr/share/cockpit/zfs/"

# Plain files and directories, readable by everyone
find "$stage/usr" -type d -exec chmod 0755 {} +
find "$stage/usr" -type f -exec chmod 0644 {} +

installed_size=$(du -sk "$stage/usr" | cut -f1)

cat > "$stage/DEBIAN/control" <<EOF
Package: cockpit-zfs-manager
Version: $full
Section: utils
Priority: optional
Architecture: all
Depends: cockpit-bridge (>= 201), python3
Recommends: openssh-client, zfs-zed, rsync, rclone
Installed-Size: $installed_size
Maintainer: EntexInteractive <noreply@github.com>
Homepage: https://github.com/EntexInteractive/cockpit-zfs-manager
Description: An interactive ZFS on Linux admin package for Cockpit
 Manage ZFS storage pools, file systems, snapshots, Samba shares,
 replication tasks and email alerts from Cockpit.
EOF
chmod 0644 "$stage/DEBIAN/control"

mkdir -p dist
dpkg-deb --root-owner-group --build "$stage" "$out"
echo "Built $out"
