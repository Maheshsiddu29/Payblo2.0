# API and worker image for EX06: one always-on process serving HTTP and
# running the job worker. Build from the repository root so the workspace
# package @payblo/shared is in the context:
#
#   docker build -f apps/api/Dockerfile -t payblo-api .
#
# No secret is baked in. Every setting comes from the platform's environment
# at run time; see docs/DEPLOYMENT.md.

FROM node:24-bookworm-slim

# Corepack uses the pnpm version pinned in the root package.json.
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --filter @payblo/api...

COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @payblo/api build

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    PAYOUT_EXECUTION_ENABLED=false \
    TREASURY_EXECUTION_ENABLED=false \
    HCS_PUBLISH_ENABLED=false
EXPOSE 3001
USER node

# Migrations run on start. SIGTERM drains the worker before the server closes.
CMD ["node", "apps/api/dist/server.js"]
