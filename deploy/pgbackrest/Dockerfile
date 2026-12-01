# pgBackRest's image (ADR 0011, task 0026): a one-off container beside postgres-testnet that pushes
# WAL and takes backups to the Storage Box. Our own, since Ubuntu 24.04's package (2.50) predates
# PostgreSQL 17 support (so 18's too), and the official postgres image has no pgBackRest. Built for the server:
#   docker build --platform linux/amd64 -t x402-pgbackrest deploy/pgbackrest
# .github/workflows/pgbackrest-image.yml pushes it to GHCR; compose.yaml pins its digest.

# debian:trixie-slim, the Debian release the postgres-testnet image is built on. Pinned: a new
# digest is a reviewed change, which Dependabot opens weekly when Debian republishes the tag
# (.github/dependabot.yml), so the base's security fixes reach this image. Named here, not through
# an ARG, since Dependabot reads only a FROM's own image.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

# The exact package: a new pgBackRest is a reviewed change (runbook, pgBackRest), never a rebuild.
ARG PGBACKREST_VERSION=2.60.1-1.pgdg13+1

# The PostgreSQL project's apt key, fingerprint B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC 4CF8,
# kept in the repo (from https://www.postgresql.org/media/keys/ACCC4CF8.asc, sha256 0144068502a1…
# on 2026-11-30): CI builds this image on every pull request, and a key PGDG re-exports with a new
# expiry would otherwise fail them all. Readable by apt's `_apt` user.
COPY --chmod=644 pgdg.asc /usr/share/keyrings/pgdg.asc

# `postgres` at 5432:5432 before the package's postinst makes one: 5432 owns the data volume, the
# WAL folder and the socket (postgres-testnet runs as "5432:5432"), and the postinst would otherwise
# take the next free system uid. Not the postgres image's 999: on the server 999 is `pcp`, which
# could then signal Postgres (ADR 0011).
RUN groupadd --system --gid 5432 postgres \
  && useradd --system --uid 5432 --gid 5432 --home-dir /var/lib/postgresql --no-create-home \
    --shell /usr/sbin/nologin postgres

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && echo "deb [signed-by=/usr/share/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    "pgbackrest=${PGBACKREST_VERSION}" \
  && rm -rf /var/lib/apt/lists/*

# Since 2.59.0 pgBackRest refuses to run as root.
USER 5432:5432
ENTRYPOINT ["pgbackrest"]
CMD ["version"]
