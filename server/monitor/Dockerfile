# Self-hosted monitoring receiver: no dependencies, no disk writes, non-root.
FROM node:22-alpine

WORKDIR /app
COPY receiver.mjs ./receiver.mjs
COPY report.mjs ./report.mjs
COPY serve.mjs ./serve.mjs

ENV MONITOR_PORT=8099 \
    MONITOR_HOST=0.0.0.0 \
    NODE_ENV=production

USER node
EXPOSE 8099

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MONITOR_PORT||8099)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "serve.mjs"]
