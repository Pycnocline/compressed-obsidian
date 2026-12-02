FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node server.mjs ./server.mjs
RUN mkdir -p /data && chown node:node /data
USER node
ENV SYNC_ROOT=/data SYNC_HOST=0.0.0.0 SYNC_PORT=8787
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server.mjs"]
