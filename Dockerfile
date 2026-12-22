# Tomato backend — single deployable (API + dispatch worker + SSE hub)
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Install only production dependencies first for a cache-friendly layer.
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY scripts ./scripts
COPY README.md ARCHITECTURE.md .env.example ./

# Run as the unprivileged node user shipped with the official image.
RUN chown -R node:node /app
USER node

ENV PORT=3000 HOST=0.0.0.0
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || exit 1

CMD ["node", "src/server.js"]
