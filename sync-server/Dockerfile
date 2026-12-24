FROM node:22-alpine
ARG SERVER_VERSION=0.16.27
LABEL org.opencontainers.image.title="compressed-sync-server" \
      org.opencontainers.image.version="${SERVER_VERSION}" \
      org.opencontainers.image.source="https://github.com/Pycnocline/compressed-obsidian"
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=node:node server.mjs realtime.mjs admin.mjs version.mjs vault-crypto.mjs collab-bridge.mjs mcp-oauth.mjs mcp.mjs ./
COPY --chown=node:node admin-ui ./admin-ui
RUN mkdir -p /data && chown node:node /data
USER node
ENV SYNC_ROOT=/data SYNC_HOST=0.0.0.0 SYNC_PORT=8787
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server.mjs"]
