FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json packages/core/
COPY packages/github-app/package.json packages/github-app/tsconfig.json packages/github-app/

RUN npm ci --workspace=@pr-review-bot/core --workspace=@pr-review-bot/github-app

COPY packages/core/src packages/core/src
COPY packages/github-app/src packages/github-app/src

RUN npm run build --workspace=@pr-review-bot/core && npm run build --workspace=@pr-review-bot/github-app

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/core/package.json ./packages/core/package.json
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/github-app/package.json ./packages/github-app/package.json
COPY --from=builder /app/packages/github-app/dist ./packages/github-app/dist

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "packages/github-app/dist/index.js"]
