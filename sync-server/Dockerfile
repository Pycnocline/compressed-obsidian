FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=node:node server.mjs realtime.mjs admin.mjs ./
COPY --chown=node:node admin-ui ./admin-ui
RUN mkdir -p /data && chown node:node /data
USER node
ENV SYNC_ROOT=/data SYNC_HOST=0.0.0.0 SYNC_PORT=8787
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server.mjs"]
