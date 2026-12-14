#!/bin/sh
# The rehearsal of mainnet's unit (ADR 0016, task 0126), on this machine: OpenBao from its own
# compose file and config, testnet's unit and mainnet's beside it from theirs, each with its own
# database, OpenBao socket, AppRole, Transit key, fee account and channels, and the router in
# front. Mainnet's unit runs on testnet's values, its network set by this check's override file;
# nothing reaches the server or mainnet. Then:
#   - each facilitator is ready, listed and signing, as its deploy waits for;
#   - a testnet payment settles through the router, and one through mainnet's unit, each fee paid
#     by its own unit's key;
#   - testnet's facilitator stopped: the router's /health is 503, and mainnet's unit still settles;
#   - neither facilitator's container reaches the other's port or the router's;
#   - mainnet's facilitator stopped: a payment still settles through the router.
# Run by hand before a change to either unit is promoted, and before task 0171 switches mainnet on;
# CI doesn't run it (friendbot and the testnet RPC answer it). Takes about 10 minutes, most of it
# the images' build.
# Not covered: the units and the deploy on a real systemd (deploy/test runs their scripts with
# fakes), the playbook, the server's Docker, Cloudflare, mainnet itself.
#
# Usage: deploy/scripts/check-pubnet-unit.sh
# (Docker, jq, curl, openssl and the repo's node_modules; no root)
set -eu
exec < /dev/null
cd "$(dirname "$0")/.."
repo=$(cd .. && pwd)
facilitator_image=x402-facilitator:check
router_image=x402-router:check
export FACILITATOR_IMAGE=$facilitator_image

fail() {
  echo "$*" >&2
  exit 1
}

# The external volumes and networks the units find made on the server; here this check makes them
# and removes them, so none may exist already.
volumes="x402-openbao-data x402-openbao-audit x402-production-postgres-testnet x402-pubnet-postgres-pubnet"
for v in $volumes; do
  if docker volume inspect "$v" > /dev/null 2>&1; then fail "$v exists; this check makes and removes its own"; fi
done
networks=
for n in x402-metrics-testnet x402-metrics-pubnet x402-router-testnet x402-router-pubnet x402-entry; do
  if docker network inspect "$n" > /dev/null 2>&1; then fail "$n exists; this check makes and removes its own"; fi
done

# Under the repo, not /tmp, as check-production-portal.sh says; `secrets/` is in .gitignore. Made
# after the checks above, so a refusal there leaves nothing behind.
mkdir -p "$repo/deploy/secrets"
s=$(mktemp -d "$repo/deploy/secrets/check-pubnet.XXXXXX")
mkdir "$s/openbao" "$s/testnet" "$s/pubnet"

# Each project with this run's secrets, WAL folder and published port; the compose files publish
# none, so an override file adds one on loopback for the payments and the probes. It also names
# this run's RPC URL list: each compose file reads its network's from the file beside it (0117).
# Mainnet's says stellar:testnet too, since its compose file says stellar:pubnet.
printf 'services:\n  facilitator:\n    ports: ["127.0.0.1:14021:4021"]\nsecrets:\n  rpc-urls.testnet:\n    file: %s/testnet/rpc-urls.testnet\n' "$s" > "$s/testnet.override.yaml"
printf 'services:\n  facilitator:\n    ports: ["127.0.0.1:14022:4021"]\n    environment:\n      NETWORK: stellar:testnet\nsecrets:\n  rpc-urls.pubnet:\n    file: %s/pubnet/rpc-urls.pubnet\n' "$s" > "$s/pubnet.override.yaml"
printf 'services:\n  router:\n    ports: ["127.0.0.1:14020:4021"]\n' > "$s/router.override.yaml"
bc() { SECRETS_DIR=$s/openbao docker compose -f openbao/compose.yaml "$@"; }
tc() { SECRETS_DIR=$s/testnet WAL_DIR_TESTNET=$s/wal-testnet docker compose -f testnet/compose.yaml -f "$s/testnet.override.yaml" "$@"; }
pc() { SECRETS_DIR=$s/pubnet WAL_DIR_PUBNET=$s/wal-pubnet docker compose -f pubnet/compose.yaml -f "$s/pubnet.override.yaml" "$@"; }
rc() { APP_IMAGE=$router_image docker compose -f production/router.compose.yaml -f "$s/router.override.yaml" "$@"; }
# Compose reads each file whole; these stand in until the accounts below exist.
for n in TESTNET PUBNET; do
  export "FACILITATOR_ADDRESS_$n=unset" "CHANNELS_$n=unset" "OPENBAO_KEY_$n=unset" "OPENBAO_KEY_VERSION_$n=1"
done

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for at in tc pc rc bc; do
      echo "-- $at: state and last lines" >&2
      $at ps --all --format '{{.Name}}: {{.Status}}' >&2 || true
      $at logs --no-color --tail 20 >&2 || true
    done
  fi
  # --volumes: the sockets' tmpfs volumes each project names; the external ones go below.
  rc down --timeout 30 > /dev/null 2>&1 || true
  tc --profile migrate down --volumes --timeout 30 > /dev/null 2>&1 || true
  pc --profile migrate down --volumes --timeout 30 > /dev/null 2>&1 || true
  bc down --volumes --timeout 30 > /dev/null 2>&1 || true
  for v in $volumes; do docker volume rm "$v" > /dev/null 2>&1 || true; done
  for n in $networks; do docker network rm "$n" > /dev/null 2>&1 || true; done
  # The secrets belong to the containers' users now; root in a container removes them.
  docker run --rm -v "$s:/s" --entrypoint sh alpine:3 -c 'rm -rf /s/*' > /dev/null 2>&1 || true
  rmdir "$s" "$repo/deploy/secrets" 2> /dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# One secret file in a network's directory, owned and moded as x402-creds leaves it.
secret() {
  printf %s "$3" > "$s/$1/$2"
  docker run --rm -v "$s/$1:/s" --entrypoint sh alpine:3 -c "chown $4:$4 '/s/$2' && chmod 0400 '/s/$2'"
}
# A testnet account funded by friendbot.
fund() { curl -fsS "https://friendbot.stellar.org/?addr=$1" > /dev/null || fail "friendbot didn't fund $1"; }
sdk() {
  code=$1
  shift
  (cd "$repo/packages/signer-pool" && node -e "$code" "$@")
}

echo "== the images"
docker build --quiet -f "$repo/apps/facilitator/Dockerfile" -t "$facilitator_image" "$repo" > /dev/null
docker build --quiet -f "$repo/apps/router/Dockerfile" -t "$router_image" "$repo" > /dev/null

echo "== OpenBao, a socket per network"
printf %s "$(openssl rand -hex 32)" > "$s/openbao/seal-key"
docker run --rm -v "$s/openbao:/s" --entrypoint sh alpine:3 -c 'chown 100:100 /s/seal-key && chmod 0400 /s/seal-key'
docker volume create x402-openbao-data > /dev/null
docker volume create x402-openbao-audit > /dev/null
bc up --detach --quiet-pull openbao
# A loop that counts, not `timeout`: macOS has none.
within() {
  seconds=$1 what=$2
  shift 2
  i=0
  until "$@" > /dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -lt "$seconds" ] || fail "$what after $seconds s"
    sleep 1
  done
}
within 60 "OpenBao made no socket for mainnet" bc exec -T openbao test -S /run/openbao/pubnet/bao.sock
BAO_TOKEN=$(bc exec -T openbao bao operator init -recovery-shares=1 -recovery-threshold=1 -format=json | jq -r .root_token)
export BAO_TOKEN
bao() { bc exec -T -e BAO_TOKEN openbao bao "$@"; }
within 60 "OpenBao isn't unsealed" bao status
bao secrets enable transit > /dev/null
bao auth enable approle > /dev/null

# The runbook's key, policy and AppRole per network (OpenBao, step 4); mainnet's with the
# rehearsal's throwaway key (Mainnet's unit, step 3). Sets each network's address and key.
network_key() {
  n=$1 key=$2
  bao write -f "transit/keys/$key" type=ed25519 exportable=false allow_plaintext_backup=false > /dev/null
  printf 'path "transit/sign/%s" {\n  capabilities = ["update"]\n}\n' "$key" | bc exec -T -e BAO_TOKEN openbao bao policy write "x402-$n" - > /dev/null
  bao write "auth/approle/role/x402-$n" "token_policies=x402-$n" token_no_default_policy=true \
    token_ttl=1h token_max_ttl=1h secret_id_ttl=0 > /dev/null
  secret "$n" "approle-role-id.$n" "$(bao read -field=role_id "auth/approle/role/x402-$n/role-id")" 1000
  secret "$n" "approle-secret-id.$n" "$(bao write -f -field=secret_id "auth/approle/role/x402-$n/secret-id")" 1000
  public=$(bao read -format=json "transit/keys/$key" | jq -r '.data.keys["1"].public_key')
  sdk 'console.log(require("@stellar/stellar-sdk").StrKey.encodeEd25519PublicKey(Buffer.from(process.argv[1], "base64")))' "$public"
}
testnet_address=$(network_key testnet stellar-testnet)
pubnet_address=$(network_key pubnet stellar-rehearsal)
[ "$testnet_address" != "$pubnet_address" ] || fail "both networks got one key"
echo "testnet's key $testnet_address, mainnet's (the rehearsal's) $pubnet_address"

echo "== each key's fee account and channels, on testnet"
funder=$(sdk 'const k=require("@stellar/stellar-sdk").Keypair.random();console.log(k.secret()+" "+k.publicKey())')
fund "${funder#* }"
fund "$testnet_address"
fund "$pubnet_address"
channels() {
  (cd "$repo/packages/signer-pool" && FUNDER_SECRET=${funder% *} NETWORK=testnet npx tsx scripts/create-channels.ts "$1" 2) | tail -n 1
}
export FACILITATOR_ADDRESS_TESTNET=$testnet_address CHANNELS_TESTNET=$(channels "$testnet_address")
export FACILITATOR_ADDRESS_PUBNET=$pubnet_address CHANNELS_PUBNET=$(channels "$pubnet_address")
export OPENBAO_KEY_TESTNET=stellar-testnet OPENBAO_KEY_PUBNET=stellar-rehearsal
[ "$CHANNELS_TESTNET" != "$CHANNELS_PUBNET" ] || fail "both networks got the same channels"

echo "== each facilitator's networks to the metrics agent and the router, as the agent's project and the playbook make them"
net() {
  name=$1
  shift
  docker network create "$@" "$name" > /dev/null && networks="$networks $name"
}
net x402-metrics-testnet --internal --subnet 172.31.200.144/28
net x402-metrics-pubnet --internal --subnet 172.31.200.176/28
net x402-router-testnet --internal --subnet 172.31.200.64/28
net x402-router-pubnet --internal --subnet 172.31.200.160/28
# Internal on the server, where only the tunnel reaches the router on it. Not here: Docker
# publishes no port of a container that is on internal networks alone, and the payments reach
# the router on its published port.
net x402-entry --subnet 172.31.200.128/28

# A network's database, migrated by the facilitator's image, then its facilitator, ready.
start() {
  n=$1 c=$2 volume=$3
  secret "$n" "postgres-password.$n" check-only 5432
  secret "$n" "database-url.$n" "postgres://postgres:check-only@postgres-$n:5432/x402" 1000
  secret "$n" "rpc-urls.$n" "https://soroban-testnet.stellar.org" 1000
  docker volume create "$volume" > /dev/null
  docker run --rm --user 0 -v "$volume:/v" --entrypoint chown alpine:3 5432:5432 /v
  docker run --rm --user 0 -v "$s:/s" --entrypoint sh alpine:3 -c "mkdir /s/wal-$n && chown 5432:5432 /s/wal-$n && chmod 0700 /s/wal-$n"
  $c up --detach --no-deps --quiet-pull "postgres-$n"
  within 60 "$n's Postgres isn't ready" $c exec -T "postgres-$n" pg_isready --quiet
  $c --profile migrate run --rm -T --pull never "migrate-$n" > /dev/null
  $c up --detach --pull never facilitator
}
# The deploy's own probe (libexec/x402-deploy): ready, listed and signing.
probe=$(sed -n 's/^probe="\(.*\)"$/\1/p' libexec/x402-deploy)
[ -n "$probe" ] || fail "no probe in libexec/x402-deploy"
ready() {
  within 120 "$2's facilitator isn't ready, listed and signing" $1 exec -T facilitator node -e "$probe"
  echo "$2's facilitator: ready, listed and signing"
}

echo "== testnet's unit and mainnet's, side by side"
start testnet tc x402-production-postgres-testnet
start pubnet pc x402-pubnet-postgres-pubnet
ready tc testnet
ready pc mainnet

echo "== the router"
rc up --detach --pull never router
within 60 "the router's /health isn't 200" curl -fs http://127.0.0.1:14020/health
echo "the router's /health: 200"

echo "== no way from one facilitator to the other, or to the router"
# Asked from inside each facilitator's container: no network holds two facilitators, and none
# holds one with the router's public side (ADR 0016). Its own port first, so a probe that can't
# run doesn't pass as a host that can't be reached.
probe() {
  "$1" exec -T facilitator node -e "fetch('http://$2:4021/health',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(0),()=>process.exit(1))"
}
cut_off() {
  probe "$1" 127.0.0.1 || fail "$3 can't ask its own port, so the probe shows nothing"
  if probe "$1" "$2"; then fail "$3 reached $2:4021"; fi
  echo "$3 can't reach $2"
}
cut_off tc facilitator-pubnet "testnet's facilitator"
cut_off tc router "testnet's facilitator"
cut_off pc facilitator-testnet "mainnet's facilitator"
cut_off pc router "mainnet's facilitator"

pay() {
  hash=$(cd "$repo/apps/facilitator" && FACILITATOR_URL=$1 FEE_SOURCE=$2 npx tsx test/live/pay-through.ts) ||
    fail "$3: the payment didn't settle"
  echo "$3: settled $hash"
}

echo "== payments"
pay http://127.0.0.1:14020 "$testnet_address" "through the router, to testnet's unit"
pay http://127.0.0.1:14022 "$pubnet_address" "to mainnet's unit, on testnet's values"

echo "== testnet's facilitator stopped"
tc stop facilitator > /dev/null
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:14020/health)
[ "$code" = 503 ] || fail "the router's /health is $code with testnet's facilitator stopped, not 503"
echo "the router's /health: 503"
pay http://127.0.0.1:14022 "$pubnet_address" "to mainnet's unit, testnet's stopped"
tc up --detach --pull never facilitator
ready tc testnet

echo "== mainnet's facilitator stopped"
pc stop facilitator > /dev/null
pay http://127.0.0.1:14020 "$testnet_address" "through the router, mainnet's stopped"

echo "ok"
