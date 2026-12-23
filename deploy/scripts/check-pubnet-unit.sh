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
#   - the router's container reaches both facilitators by the names it dials, and neither
#     facilitator's container reaches the other's port or the router's, on any of their addresses;
#   - from each network a facilitator joins, its routes answer only from the router's network and
#     its /metrics only from the metrics agent's, each at its fixed address there;
#   - mainnet's facilitator stopped: a payment still settles through the router.
# Run by hand before a change to either unit is promoted, and before task 0171 switches mainnet on;
# CI doesn't run it (friendbot and the testnet RPC answer it). Takes about 10 minutes, most of it
# the images' build.
# Not covered: the units and the deploy on a real systemd (deploy/test runs their scripts with
# fakes), the playbook, the server's Docker, Cloudflare, mainnet itself and its RPC URL list (both
# units read testnet's).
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
for p in x402-openbao x402-production x402-pubnet x402-router-production; do
  if [ -n "$(docker ps --all --quiet --filter "label=com.docker.compose.project=$p")" ]; then
    fail "project $p has containers; this check starts and removes its own"
  fi
done
door=x402-check-door
if docker container inspect "$door" > /dev/null 2>&1; then fail "$door exists; this check makes and removes its own"; fi
started=
made=
networks=
for n in x402-metrics-testnet x402-metrics-pubnet x402-router-testnet x402-router-pubnet x402-entry "$door"; do
  if docker network inspect "$n" > /dev/null 2>&1; then fail "$n exists; this check makes and removes its own"; fi
done

# Under the repo, not /tmp, as check-production-portal.sh says; `secrets/` is in .gitignore. Made
# after the checks above, so a refusal there leaves nothing behind.
mkdir -p "$repo/deploy/secrets"
s=$(mktemp -d "$repo/deploy/secrets/check-pubnet.XXXXXX")
mkdir "$s/openbao" "$s/testnet" "$s/pubnet"

# Each project with this run's secrets and WAL folder. Testnet's unit reads its own RPC URL list,
# the file beside its compose file (0117). Mainnet's is given that list and stellar:testnet, since
# its compose file says stellar:pubnet.
printf 'services:\n  facilitator:\n    environment:\n      NETWORK: stellar:testnet\nsecrets:\n  rpc-urls.pubnet:\n    file: %s/deploy/testnet/rpc-urls.testnet\n' "$repo" > "$s/pubnet.override.yaml"
bc() { SECRETS_DIR=$s/openbao docker compose -f openbao/compose.yaml "$@"; }
tc() { SECRETS_DIR=$s/testnet WAL_DIR_TESTNET=$s/wal-testnet docker compose -f testnet/compose.yaml "$@"; }
pc() { SECRETS_DIR=$s/pubnet WAL_DIR_PUBNET=$s/wal-pubnet docker compose -f pubnet/compose.yaml -f "$s/pubnet.override.yaml" "$@"; }
rc() { APP_IMAGE=$router_image docker compose -f production/router.compose.yaml "$@"; }
# Compose reads each file whole; these stand in until the accounts below exist.
for n in TESTNET PUBNET; do
  export "FACILITATOR_ADDRESS_$n=unset" "CHANNELS_$n=unset" "OPENBAO_KEY_$n=unset" "OPENBAO_KEY_VERSION_$n=1"
done

cleanup() {
  status=$?
  trap '' INT TERM # a second Ctrl-C must not leave half of it behind
  if [ "$status" -ne 0 ]; then
    for at in $started; do
      echo "-- $at: state and last lines" >&2
      $at ps --all --format '{{.Name}}: {{.Status}}' >&2 || true
      $at logs --no-color --tail 20 >&2 || true
    done
  fi
  # Only the projects this run started, the last first. --volumes: the sockets' tmpfs volumes each
  # project names; the external ones go below.
  docker rm --force "$door" > /dev/null 2>&1 || true
  for at in $started; do $at --profile migrate down --volumes --timeout 30 > /dev/null 2>&1 || true; done
  # What is left, by name. The containers first: Compose needs the files removed below.
  left=$(docker ps --all --filter "name=^$door\$" --format '{{.Names}}')
  for at in $started; do left="$left $($at --profile migrate ps --all --format '{{.Name}}')"; done
  for v in $made; do docker volume rm "$v" > /dev/null 2>&1 || true; done
  for n in $networks; do docker network rm "$n" > /dev/null 2>&1 || true; done
  # The secrets belong to the containers' users now; root in a container removes them.
  docker run --rm -v "$s:/s" --entrypoint sh alpine:3 -c 'rm -rf /s/*' > /dev/null 2>&1 || true
  rmdir "$s" "$repo/deploy/secrets" 2> /dev/null || true
  for v in $made; do if docker volume inspect "$v" > /dev/null 2>&1; then left="$left $v"; fi; done
  for n in $networks; do if docker network inspect "$n" > /dev/null 2>&1; then left="$left $n"; fi; done
  if [ -e "$s" ]; then left="$left $s"; fi
  left=$(echo $left)
  [ -z "$left" ] || fail "not removed, remove by hand: $left"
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
# Checked again: the images took minutes, and `docker volume create` takes an existing one as made.
vol() {
  if docker volume inspect "$1" > /dev/null 2>&1; then fail "$1 was made by something else meanwhile"; fi
  docker volume create "$1" > /dev/null && made="$made $1"
}
vol x402-openbao-data
vol x402-openbao-audit
started=bc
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
net x402-entry --internal --subnet 172.31.200.128/28
net "$door"

# A network's database, migrated by the facilitator's image, then its facilitator, ready.
start() {
  n=$1 c=$2 volume=$3
  secret "$n" "postgres-password.$n" check-only 5432
  secret "$n" "database-url.$n" "postgres://postgres:check-only@postgres-$n:5432/x402" 1000
  vol "$volume"
  docker run --rm --user 0 -v "$volume:/v" --entrypoint chown alpine:3 5432:5432 /v
  docker run --rm --user 0 -v "$s:/s" --entrypoint sh alpine:3 -c "mkdir /s/wal-$n && chown 5432:5432 /s/wal-$n && chmod 0700 /s/wal-$n"
  started="$c $started"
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
started="rc $started"
rc up --detach --pull never router
# The payments' way in from this machine, beside the units: 14020 to the router where the tunnel
# reaches it, 14022 to mainnet's facilitator where the router will. The units publish no port, as
# on the server: Docker lets every network reach a published port (measured on Docker 29), so the
# way in itself is open to both facilitators, here only; the probes below ask the units directly.
docker create --name "$door" --network "$door" --publish 127.0.0.1:14020:14020 --publish 127.0.0.1:14022:14022 \
  --entrypoint node "$facilitator_image" -e '
    const net = require("net");
    for (const [port, host] of [[14020, "router-entry"], [14022, "facilitator-pubnet"]])
      net.createServer((from) => {
        const to = net.connect(4021, host);
        from.on("error", () => to.destroy());
        to.on("error", () => from.destroy());
        from.pipe(to).pipe(from);
      }).listen(port);' > /dev/null
docker network connect x402-entry "$door"
docker network connect x402-router-pubnet "$door"
docker start "$door" > /dev/null
within 60 "the router's /health isn't 200" curl -fs http://127.0.0.1:14020/health
echo "the router's /health: 200"

echo "== who reaches whom"
# An answer on port 4021 of a host, asked from inside a service's container.
reaches() {
  $1 exec -T "$2" node -e "fetch('http://$3:4021/health',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(0),()=>process.exit(1))"
}
# The names the router dials (apps/router/src/main.ts), mainnet's from task 0171.
for host in facilitator-testnet facilitator-pubnet; do
  reaches rc router "$host" || fail "the router can't reach $host"
  echo "the router reaches $host"
done
# No network holds two facilitators, and none holds one with the router's public side (ADR 0016).
# By every address the target has, not its name: a name another network doesn't know proves nothing.
# Its own port first, so a probe that can't run doesn't pass as a host that can't be reached.
cut_off() {
  from=$1 own=$2 target=$3 service=$4 what=$5
  reaches "$from" facilitator "$own" || fail "$what: can't ask its own port, so the probe shows nothing"
  addresses=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{println .IPAddress}}{{end}}' "$($target ps --quiet "$service")")
  [ -n "$addresses" ] || fail "$what: the target has no address"
  for ip in $addresses; do
    if reaches "$from" facilitator "$ip"; then fail "$what: reached $ip:4021"; fi
  done
  echo "$what: none of" $addresses "answers"
}
cut_off tc facilitator-testnet pc facilitator "testnet's facilitator to mainnet's"
cut_off tc facilitator-testnet rc router "testnet's facilitator to the router"
cut_off pc facilitator-pubnet tc facilitator "mainnet's facilitator to testnet's"
cut_off pc facilitator-pubnet rc router "mainnet's facilitator to the router"
# A facilitator's routes listen on the router's network alone, and /metrics on the agent's (0191).
# From a fresh container on each network the facilitator joins, as the portal, pgBackRest or a
# migration would be: port 4021 answers only from the router's network at the facilitator's address
# there, port 9464 only from the agent's network at its address there; nothing else answers.
listens() {
  c=$1 router_net=$2 metrics_net=$3
  id=$($c ps --quiet facilitator)
  pairs=$(docker inspect --format '{{range $n, $v := .NetworkSettings.Networks}}{{println $n $v.IPAddress}}{{end}}' "$id")
  echo "$pairs" | while read -r net _; do
    [ -n "$net" ] || continue
    echo "$pairs" | while read -r at ip; do
      [ -n "$at" ] || continue
      for port in 4021 9464; do
        want=no
        if [ "$port" = 4021 ] && [ "$net" = "$router_net" ] && [ "$at" = "$router_net" ]; then want=yes; fi
        if [ "$port" = 9464 ] && [ "$net" = "$metrics_net" ] && [ "$at" = "$metrics_net" ]; then want=yes; fi
        if docker run --rm --network "$net" --entrypoint node "$facilitator_image" -e \
          "fetch('http://$ip:$port/',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(0),()=>process.exit(1))"; then
          got=yes
        else
          got=no
        fi
        [ "$got" = "$want" ] || fail "$c: from $net, $ip:$port (on $at) answers: $got, expected $want"
      done
    done
    echo "$c: from $net, only what that network is for answers"
  done
}
listens tc x402-router-testnet x402-metrics-testnet
listens pc x402-router-pubnet x402-metrics-pubnet

# An API key of one unit's own registry: until task 0196 each network reads its own.
issue_key() {
  $1 exec -T facilitator node dist/keys.js issue rehearsal | sed -n 's/^key: //p'
}
testnet_key=$(issue_key tc)
pubnet_key=$(issue_key pc)
[ -n "$testnet_key" ] && [ -n "$pubnet_key" ] || fail "a unit issued no API key"

pay() {
  hash=$(cd "$repo/apps/facilitator" && FACILITATOR_URL=$1 FEE_SOURCE=$2 API_KEY=$4 npx tsx test/live/pay-through.ts) ||
    fail "$3: the payment didn't settle"
  echo "$3: settled $hash"
}

echo "== payments"
pay http://127.0.0.1:14020 "$testnet_address" "through the router, to testnet's unit" "$testnet_key"
pay http://127.0.0.1:14022 "$pubnet_address" "to mainnet's unit, on testnet's values" "$pubnet_key"

echo "== testnet's facilitator stopped"
tc stop facilitator > /dev/null
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:14020/health)
[ "$code" = 503 ] || fail "the router's /health is $code with testnet's facilitator stopped, not 503"
echo "the router's /health: 503"
pay http://127.0.0.1:14022 "$pubnet_address" "to mainnet's unit, testnet's stopped" "$pubnet_key"
tc up --detach --pull never facilitator
ready tc testnet

echo "== mainnet's facilitator stopped"
pc stop facilitator > /dev/null
pay http://127.0.0.1:14020 "$testnet_address" "through the router, mainnet's stopped" "$testnet_key"

echo "ok"
