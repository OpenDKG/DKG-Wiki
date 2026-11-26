# OpenDKG Workspace — Multi-stage image (web SPA build + TypeScript API/CLI runtime).
#
# Stage 1 (builder): installs all workspace dependencies, verifies boundaries/builds,
# and compiles the @opendkg/web static SPA bundle into apps/web/dist.
# Stage 2 (runtime): installs only production workspace dependencies plus tsx,
# copies minimal runtime source/migration artifacts and apps/web/dist, and runs
# `apps/cli/src/main.ts serve` (which serves API, WebSocket, outbox worker, and SPA).
#
# Note: Workspace packages export TypeScript sources (`./src/index.ts`) directly,
# so tsx is used honestly at runtime instead of claiming a separate JS emit step.
# `--ignore-scripts` is passed to pnpm because better-sqlite3 ships prebuilt
# native binaries in `prebuilds/` while node:24-slim omits a C++ build toolchain.

FROM node:24-slim AS builder

RUN corepack enable && corepack prepare pnpm@11.21.0 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY scripts ./scripts
COPY apps ./apps
COPY packages ./packages

RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm build

FROM node:24-slim AS runtime

RUN corepack enable && corepack prepare pnpm@11.21.0 --activate

WORKDIR /app

# The image is a distribution, so it carries the license and notices.
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md AUTHORS.md ./
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/src ./apps/api/src
COPY apps/cli/package.json ./apps/cli/package.json
COPY apps/cli/src ./apps/cli/src
COPY apps/web/package.json ./apps/web/package.json
COPY --from=builder /app/apps/web/dist ./apps/web/dist

COPY packages/agents/package.json ./packages/agents/package.json
COPY packages/agents/src ./packages/agents/src
COPY packages/core/package.json ./packages/core/package.json
COPY packages/core/src ./packages/core/src
COPY packages/db/package.json ./packages/db/package.json
COPY packages/db/src ./packages/db/src
COPY packages/db/migrations ./packages/db/migrations
COPY packages/dkg-memory/package.json ./packages/dkg-memory/package.json
COPY packages/dkg-memory/src ./packages/dkg-memory/src
COPY packages/github/package.json ./packages/github/package.json
COPY packages/github/src ./packages/github/src
COPY packages/identity/package.json ./packages/identity/package.json
COPY packages/identity/src ./packages/identity/src
COPY packages/mcp/package.json ./packages/mcp/package.json
COPY packages/mcp/src ./packages/mcp/src
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/shared/src ./packages/shared/src

RUN pnpm install --frozen-lockfile --prod --ignore-scripts \
  && npm install -g tsx@4.23.15 \
  && npm cache clean --force

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3929
ENV OPENDKG_WEB_DIR=/app/apps/web/dist
EXPOSE 3929

CMD ["tsx", "apps/cli/src/main.ts", "serve"]
