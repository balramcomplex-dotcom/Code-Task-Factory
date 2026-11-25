FROM node:22-alpine
RUN apk add --no-cache bash curl && npm install -g pnpm@9 && curl -fsSL https://raw.githubusercontent.com/nubjs/nub/0ae8783f1f93763c56dfc827892cfb679e8a0a77/install.sh | bash -s -- 0.8.3 && addgroup -S forge && adduser -S forge -G forge
ENV npm_config_package_manager_strict=false COREPACK_ENABLE_STRICT=0 HOME=/home/forge PATH="/root/.nub/bin:/home/forge/.nub/bin:${PATH}"
WORKDIR /workspace
COPY . /workspace
RUN if node -e 'process.exit(require("./package.json").packageManager?.startsWith("nub@") ? 0 : 1)' 2>/dev/null; then \
      (nub install --frozen-lockfile || pnpm install --no-frozen-lockfile --ignore-scripts --config.package-manager-strict=false --config.strict-store-pkg-content-check=false) && \
      (nub run build || true); \
    elif [ -f pnpm-lock.yaml ] || [ -f pnpm-workspace.yaml ]; then \
      if [ ! -f pnpm-workspace.yaml ] && [ -f package.json ]; then \
        node -e 'const p=require("./package.json");const w=Array.isArray(p.workspaces)?p.workspaces:(p.workspaces&&p.workspaces.packages)||["packages/*"];require("fs").writeFileSync("pnpm-workspace.yaml","packages:\n"+w.map(x=>"  - "+JSON.stringify(x)).join("\n")+"\n");'; \
      fi && \
      pnpm install --no-frozen-lockfile --ignore-scripts --config.package-manager-strict=false --config.strict-store-pkg-content-check=false && \
      (pnpm --config.package-manager-strict=false run build || ( [ -x node_modules/.bin/zshy ] && (cd packages/zod && ../../node_modules/.bin/zshy --project tsconfig.build.json) && (cd packages/mini && ../../node_modules/.bin/zshy --project tsconfig.build.json || true) ) || true); \
    elif [ -f yarn.lock ]; then \
      yarn install; \
    elif [ ! -d node_modules ] && [ -f package.json ]; then \
      (npm ci --no-audit --no-fund || npm install --no-audit --no-fund); \
    fi
RUN chown -R forge:forge /workspace
USER forge
ENV NODE_ENV=test
CMD ["sh", "-c", "if node -e 'process.exit(require(\"./package.json\").packageManager?.startsWith(\"nub@\") ? 0 : 1)' 2>/dev/null; then nub run test; elif [ -x node_modules/.bin/vitest ]; then ./node_modules/.bin/vitest run --no-typecheck; elif [ -f pnpm-lock.yaml ] || [ -f pnpm-workspace.yaml ]; then pnpm --config.package-manager-strict=false test; else npm test; fi"]
