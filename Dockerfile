# Tabella web server. Configuration comes only from the environment (see docs/DEPLOY.md).
FROM node:26-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4318 FILES_DIR=/data/attachments
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY *.mjs DEPLOYE[D] ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p /data/attachments && chown -R node:node /data
USER node
EXPOSE 4318
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
