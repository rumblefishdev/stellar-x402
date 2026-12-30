# syntax=docker/dockerfile:1
# The router's image (ADR 0016), apart from the facilitator's and the portal's so that none
# restarts for another. Built from the repo root, for the server's platform:
#   docker build --platform linux/amd64 -f apps/router/Dockerfile .

# The facilitator's base (apps/facilitator/Dockerfile), pinned: a new digest is a reviewed change,
# which Dependabot opens.
FROM node:22-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da AS base

FROM base AS build
WORKDIR /repo
# pnpm at the version `packageManager` names.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack install
# The store from the lockfile alone, so a source change doesn't download it again.
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter @stellar-x402/router... \
  && pnpm --filter @stellar-x402/router... build \
  && pnpm --filter @stellar-x402/router deploy --prod /out

FROM base
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and read by `node`, so the process can't change its own code; the compose file
# also makes the root filesystem read-only.
COPY --from=build /out ./
# The document it answers at /openapi.json (src/main.ts).
COPY --from=build /repo/apps/router/openapi.json ./openapi.json
USER node
# Node is PID 1 and handles SIGTERM itself (`src/main.ts`).
CMD ["node", "dist/main.js"]
