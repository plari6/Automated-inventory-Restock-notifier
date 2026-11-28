FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
COPY restock.config.example.json .env.example ./
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENV PORT=8080 RESTOCK_DB=/app/data/restock.db REPORT_DIR=/app/data/reports
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1
CMD ["node", "bin/restock.js", "start", "--run-now"]
