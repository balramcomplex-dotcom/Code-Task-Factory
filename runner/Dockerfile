FROM node:22-alpine
RUN addgroup -S forge && adduser -S forge -G forge
WORKDIR /workspace
COPY . /workspace
RUN chown -R forge:forge /workspace
USER forge
ENV NODE_ENV=test
CMD ["npm", "test"]
