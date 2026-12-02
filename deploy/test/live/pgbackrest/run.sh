#!/bin/sh
# pgBackRest end to end on this machine (task 0026): the real postgres-testnet and
# pgbackrest-testnet services from deploy/production/compose.yaml, an SFTP server for the Storage
# Box, and x402-pgbackrest-push, the script the server's .path unit runs. It passes only when a
# restore gives back a row written before the backup (A) and one written after it (B), which only
# the WAL pushed after the backup holds. Then `check` and `verify`. Run by hand; it cleans up after
# itself, also on failure.
#   deploy/test/live/pgbackrest/run.sh [pgbackrest image]   (Docker; default: builds x402-pgbackrest:ci)
#
# Not covered here: the Storage Box itself (its path, host keys and account), the systemd units and
# the playbook. The server check after the deploy covers the first; deploy/test the others.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
image=${1:-}
if [ -z "$image" ]; then
  image=x402-pgbackrest:ci
  docker build -q --platform linux/amd64 -t "$image" "$root/deploy/pgbackrest" > /dev/null
fi

# Under $HOME: Docker Desktop shares it with its VM by default, and not /tmp.
mkdir -p "$HOME/.cache"
RIG=$(mktemp -d "$HOME/.cache/x402-pgbtest.XXXXXX")
export RIG
export PGBACKREST_IMAGE="$image" SECRETS_DIR="$RIG/secrets" WAL_DIR_TESTNET=wal-testnet
export X402_KNOWN_HOSTS="$RIG/known_hosts" X402_LAST_OK="$RIG/last-ok"
# Read by Compose for services this run never starts.
export FACILITATOR_IMAGE=unused FACILITATOR_ADDRESS_TESTNET=unused CHANNELS_TESTNET=unused
export OPENBAO_KEY_TESTNET=unused OPENBAO_KEY_VERSION_TESTNET=unused
X402_COMPOSE="docker compose -p x402-pgbtest -f $root/deploy/production/compose.yaml -f $here/compose.override.yaml"
export X402_COMPOSE
compose() { $X402_COMPOSE "$@"; }
pgb() { compose run --rm --no-deps pgbackrest-testnet --stanza=testnet "$@"; }
sql() { compose exec -T postgres-testnet psql -U postgres -d x402 -Atqc "$1"; }
volumes="x402-pgbtest-postgres-testnet x402-pgbtest-wal-testnet x402-pgbtest-restored x402-pgbtest-wal-restore"
pusher=

cleanup() {
  [ -z "$pusher" ] || kill "$pusher" 2> /dev/null || true
  compose --profile restore --profile pgbackrest down -v --remove-orphans > /dev/null 2>&1 || true
  # shellcheck disable=SC2086 # a list of names
  docker volume rm $volumes > /dev/null 2>&1 || true
  rm -rf "$RIG"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

step "keys and secrets"
mkdir -p "$RIG/secrets" "$RIG/last-ok"
ssh-keygen -q -t ed25519 -N '' -f "$RIG/client" -C pgbtest
# 0444: bind-mounted secrets keep the host's owner, which isn't 5432 here (x402-creds sets it on
# the server). Throwaway values.
cp "$RIG/client" "$SECRETS_DIR/storage-box-ssh-key"
head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$SECRETS_DIR/postgres-password.testnet"
printf '[global]\nrepo1-cipher-pass=%s\n' "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" \
  > "$SECRETS_DIR/pgbackrest-cipher.conf"
chmod 0444 "$SECRETS_DIR"/*

step "volumes, owned by 5432 as on the server"
for v in $volumes; do
  docker volume create "$v" > /dev/null
  docker run --rm --user 0 --entrypoint sh -v "$v:/v" "$image" -c 'chown 5432:5432 /v && chmod 0700 /v'
done

step "SFTP server and its host keys"
docker build -q -t x402-pgbtest-sftp -f "$here/sftp.Dockerfile" "$here" > /dev/null
compose up -d --no-deps sftp
docker run --rm --entrypoint sh x402-pgbtest-sftp -c 'cat /etc/ssh/ssh_host_*_key.pub' \
  | awk '{print "sftp", $1, $2}' > "$X402_KNOWN_HOSTS"

step "Postgres with archiving on"
compose up -d --no-deps postgres-testnet
i=0
until sql 'select 1' > /dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 60 ] || fail "Postgres didn't start"
  sleep 1
done
[ "$(sql 'show archive_mode')" = on ] || fail "archive_mode is off"

# The .path unit's stand-in: push whatever waits, every two seconds.
( while :; do "$root/deploy/libexec/x402-pgbackrest-push" testnet > /dev/null 2>&1 || true; sleep 2; done ) &
pusher=$!

step "stanza"
pgb stanza-create

step "row A, then a full backup"
sql "create table pgbtest (name text primary key); insert into pgbtest values ('A')"
pgb --type=full backup

step "row B, after the backup, and its WAL pushed"
sql "insert into pgbtest values ('B')"
segment=$(sql "select pg_walfile_name(pg_current_wal_lsn())")
sql "select pg_switch_wal()" > /dev/null
i=0
until pgb repo-ls --recurse archive 2> /dev/null | grep -q "$segment"; do
  i=$((i + 1))
  [ "$i" -lt 60 ] || fail "segment $segment never reached the repository"
  sleep 2
done
echo "segment $segment is in the repository"

step "the WAL folder empties and the stamp is touched"
i=0
while :; do
  waiting=$(compose run --rm --no-deps --entrypoint ls pgbackrest-testnet -A /pgbackrest-wal) ||
    fail "can't list the WAL folder"
  [ -n "$waiting" ] || break
  i=$((i + 1))
  [ "$i" -lt 30 ] || fail "segments stay in the WAL folder"
  sleep 2
done
[ -f "$X402_LAST_OK/wal-push" ] || fail "wal-push stamp missing"

step "check and verify"
pgb check
pgb verify

step "restore into an empty volume, with the archived WAL"
kill "$pusher" && pusher=
compose run --rm --no-deps -v x402-pgbtest-restored:/restore pgbackrest-testnet --stanza=testnet \
  --pg1-path=/restore/18/docker restore \
  "--recovery-option=restore_command=cp /wal-restore/%f %p"
# shellcheck disable=SC2016 # expanded inside the container
compose run --rm --no-deps --entrypoint sh pgbackrest-testnet -c '
  set -eu
  for f in $(pgbackrest --stanza=testnet repo-ls --recurse archive | grep -oE "[0-9A-F]{24}|[0-9A-F]{8}\.history" | sort -u); do
    pgbackrest --stanza=testnet archive-get "$f" "/wal-restore/$f"
  done'

step "the restored Postgres has A and B"
compose --profile restore up -d --no-deps postgres-restored
i=0
until [ "$(compose exec -T postgres-restored psql -U postgres -d x402 -Atqc 'select pg_is_in_recovery()' 2> /dev/null)" = f ]; do
  i=$((i + 1))
  [ "$i" -lt 90 ] || fail "the restored Postgres never finished recovery"
  sleep 1
done
rows=$(compose exec -T postgres-restored psql -U postgres -d x402 -Atqc "select string_agg(name, ',' order by name) from pgbtest")
[ "$rows" = A,B ] || fail "restored rows are '$rows', not A,B"

printf '\nPASS: restored A,B (B from WAL pushed after the backup); check and verify passed\n'
