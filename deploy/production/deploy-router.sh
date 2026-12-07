#!/bin/sh
# The router deploy key's forced command (ADR 0016), as deploy-portal.sh is the portal's:
#   command="/srv/x402/production/deploy-router.sh",restrict ssh-ed25519 …
# Takes only an image digest from SSH_ORIGINAL_COMMAND, writes it to router.digest.next and starts
# x402-router-deploy@<environment>, holding a lock on router.digest.next until the deploy ends.
# The key can do nothing else, so it can't deploy a facilitator or the portal. A deploy by hand
# runs it too:
#   sudo -u x402-deploy env SSH_ORIGINAL_COMMAND=sha256:… /srv/x402/production/deploy-router.sh
set -eu
digest=${SSH_ORIGINAL_COMMAND:-}
case $digest in
  sha256:*) hex=${digest#sha256:} ;;
  *) hex= ;;
esac
if [ "${#hex}" -ne 64 ] || [ -n "$(printf '%s' "$hex" | tr -d '0-9a-f')" ]; then
  echo "expected an image digest, sha256: and 64 hex digits" >&2
  exit 2
fi

cd "$(dirname "$0")"
env=$(basename "$PWD")
exec 9>> router.digest.next
flock 9
printf '%s\n' "$digest" > router.digest.next
# Waits for the unit, so the job gets its result. Not `exec`: sudo closes fd 9, and the lock must
# outlive the deploy.
sudo systemctl start "x402-router-deploy@$env"
