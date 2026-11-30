#!/bin/sh
# Checks pgBackRest's image (deploy/pgbackrest, task 0026): the pinned version, and that it runs as
# 5432:5432, the owner of postgres-testnet's data volume, WAL folder and socket, with a log directory
# that user can write. So a base image or package change that moves the uid, or a version that
# isn't the one the Dockerfile pins, fails here instead of on the server's backups.
# Not covered: archive-push, backups and the Storage Box (deploy/test/live, by hand).
#
# Usage: deploy/scripts/check-pgbackrest-image.sh [image]
#   With no image it builds one for the server's platform. The image workflow passes the image it
#   is about to push, so the checked image is the pushed one.   (Docker; no root needed)
set -eu
cd "$(dirname "$0")/../.."
image=${1:-}
if [ -z "$image" ]; then
  image=x402-pgbackrest:ci
  docker build --platform linux/amd64 -t "$image" deploy/pgbackrest
fi

run() {
  docker run --rm --platform linux/amd64 "$@"
}

want=$(sed -n 's/^ARG PGBACKREST_VERSION=\([0-9.]*\)-.*/\1/p' deploy/pgbackrest/Dockerfile)
got=$(run "$image")
if [ "$got" != "pgBackRest $want" ]; then
  echo "the image reports '$got', not 'pgBackRest $want'" >&2
  exit 1
fi
echo "version: $got"

ids=$(run --entrypoint id "$image" -u):$(run --entrypoint id "$image" -g)
if [ "$ids" != 5432:5432 ]; then
  echo "the image runs as $ids, not 5432:5432" >&2
  exit 1
fi
echo "runs as 5432:5432"

# `postgres` in the image is 5432 too, so files pgBackRest writes carry the name the host's
# postgres-testnet files do.
name=$(run --entrypoint id "$image" -un)
if [ "$name" != postgres ]; then
  echo "uid 5432 is '$name' in the image, not postgres" >&2
  exit 1
fi

# pgBackRest's default log-path. Unwritable, every command fails before it starts.
if ! run --entrypoint sh "$image" -c 'test -w /var/log/pgbackrest'; then
  echo "/var/log/pgbackrest is not writable by 5432" >&2
  exit 1
fi
echo "/var/log/pgbackrest is writable"
