# zaptec-relay: one dependency-free Node.js file in a small, unprivileged container.
FROM node:22-alpine
WORKDIR /app
COPY zaptec-relay.mjs ./
ENV NODE_ENV=production \
    LISTEN_HOST=0.0.0.0 \
    LISTEN_PORT=8789
USER node
EXPOSE 8789
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8789/health >/dev/null || exit 1
CMD ["node", "zaptec-relay.mjs"]
