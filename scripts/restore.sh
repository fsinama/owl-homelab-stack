#!/bin/sh
# Restores one volume from a backup archive.
#
#   scripts/restore.sh <archive.tar.gz> <volume>
#
# Example: scripts/restore.sh backups/homelab-2026-03-14T03-15-00.tar.gz uptime-kuma-data
#
# The services that use the volume must be stopped first. The current content
# of the volume is replaced.
set -eu

if [ "$#" -ne 2 ]; then
	echo "usage: $0 <archive.tar.gz> <volume>" >&2
	exit 2
fi

archive=$1
volume=$2
project=${COMPOSE_PROJECT_NAME:-homelab}
target="${project}_${volume}"

if [ ! -f "$archive" ]; then
	echo "archive not found: $archive" >&2
	exit 2
fi

if ! tar -tzf "$archive" | grep -q "^backup/${volume}/"; then
	echo "archive has no backup/${volume}/ directory" >&2
	exit 1
fi

if [ -n "$(docker ps -q --filter "volume=${target}")" ]; then
	echo "volume ${target} is in use: stop the services that mount it first" >&2
	exit 1
fi

archive_dir=$(cd "$(dirname "$archive")" && pwd)
archive_name=$(basename "$archive")

docker volume create "$target" >/dev/null
docker run --rm \
	-v "${target}:/restore" \
	-v "${archive_dir}:/archive:ro" \
	alpine:3.22 \
	sh -c "find /restore -mindepth 1 -delete && tar -xzf '/archive/${archive_name}' -C /restore --strip-components=2 'backup/${volume}'"

echo "restored ${volume} into ${target}"
