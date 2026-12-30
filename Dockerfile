# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# Build with --target worker. Keep the web image as the default final stage.
FROM deps AS worker
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 \
    REPORTS_DIR=/app/data/reports \
    REPORT_DEFINITIONS_DIR=/app/data/report-definitions \
    DATA_MODEL_DIR=/app/data/data-model \
    DASHBOARDS_DIR=/app/data/dashboards \
    SETTINGS_DIR=/app/data/settings
COPY tsconfig.json ./
COPY migrations ./migrations
COPY scripts ./scripts
COPY src ./src
COPY public ./public
RUN addgroup -S app && adduser -S app -G app \
    && mkdir -p /app/data/reports /app/data/report-definitions /app/data/data-model /app/data/dashboards /app/data/settings /app/data/data-sources \
    && chown -R app:app /app/data
USER app
CMD ["node", "node_modules/tsx/dist/cli.mjs", "scripts/sync-worker.ts"]

FROM node:22-alpine AS run
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 \
    REPORTS_DIR=/app/data/reports \
    REPORT_DEFINITIONS_DIR=/app/data/report-definitions \
    DATA_MODEL_DIR=/app/data/data-model \
    DASHBOARDS_DIR=/app/data/dashboards \
    SETTINGS_DIR=/app/data/settings
RUN addgroup -S app && adduser -S app -G app \
    && mkdir -p /app/data/reports /app/data/report-definitions /app/data/data-model /app/data/dashboards /app/data/settings /app/data/data-sources \
    && chown -R app:app /app/data
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
COPY --from=build --chown=app:app /app/public ./public
USER app
VOLUME ["/app/data"]
EXPOSE 3000
HEALTHCHECK CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "server.js"]
