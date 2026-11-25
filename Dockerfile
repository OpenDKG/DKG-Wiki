# OpenDKG Workspace — API image.
#
# The repository runs TypeScript directly through tsx, so the image installs
# the workspace (including dev dependencies) and starts the API process.
# A compiled build is deliberately not pretended here: see #47.

FROM node:24-slim

RUN corepack enable && corepack prepare pnpm@11.21.0 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps ./apps
COPY packages ./packages

RUN pnpm install --frozen-lockfile

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3929
EXPOSE 3929

CMD ["pnpm", "exec", "tsx", "apps/api/src/main.ts"]
