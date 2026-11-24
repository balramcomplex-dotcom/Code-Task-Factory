FROM node:22-alpine
RUN addgroup -S forge && adduser -S forge -G forge
WORKDIR /workspace
COPY . /workspace
RUN if [ ! -d node_modules ] && [ -f package.json ]; then (npm ci --no-audit --no-fund || npm install --no-audit --no-fund); fi
RUN chown -R forge:forge /workspace
USER forge
ENV NODE_ENV=test
CMD ["npm", "test"]
