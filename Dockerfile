# ---- build ----
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts/migrate-phone-scopes.mjs ./scripts/migrate-phone-scopes.mjs
COPY scripts/migrate-reviews.mjs ./scripts/migrate-reviews.mjs

RUN npm run build \
  && npm prune --omit=dev

# ---- runtime ----
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3001

# Non-root user (node image already includes one)
USER node

COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/scripts/migrate-phone-scopes.mjs ./scripts/migrate-phone-scopes.mjs
COPY --from=builder --chown=node:node /app/scripts/migrate-reviews.mjs ./scripts/migrate-reviews.mjs

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
