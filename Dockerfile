FROM node:22-alpine AS builder

WORKDIR /app
RUN apk add --no-cache python3 make g++
RUN corepack enable

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

RUN pnpm check:forbidden && pnpm build && pnpm prune --prod

FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

RUN addgroup -S -g 10001 bridge \
  && adduser -S -D -H -u 10001 -G bridge bridge \
  && mkdir -p /data /config \
  && chown -R bridge:bridge /data \
  && chmod 0700 /data

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules

USER bridge

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "const p=process.env.BRIDGE_PORT||3928;fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["node", "dist/cli/index.js"]
CMD ["serve", "--config", "/config/wikijs-dkg.config.json"]
