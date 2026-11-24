FROM node:22-alpine
RUN corepack enable && addgroup -S forge && adduser -S forge -G forge
WORKDIR /workspace
COPY . /workspace
RUN if [ -f pnpm-lock.yaml ] || [ -f pnpm-workspace.yaml ]; then \
      pnpm install --no-frozen-lockfile && (pnpm run build || true); \
    elif [ -f yarn.lock ]; then \
      yarn install; \
    elif [ ! -d node_modules ] && [ -f package.json ]; then \
      (npm ci --no-audit --no-fund || npm install --no-audit --no-fund); \
    fi
RUN chown -R forge:forge /workspace
USER forge
ENV NODE_ENV=test
CMD ["sh", "-c", "if [ -f pnpm-lock.yaml ] || [ -f pnpm-workspace.yaml ]; then pnpm test; else npm test; fi"]
