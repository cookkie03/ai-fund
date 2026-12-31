# --- The pages of the cockpit ---
FROM node:26-slim AS pages

WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
# Only the build: the types are checked in CI, together with the ones of the server.
RUN npx vite build

# --- The program: server, agents and cockpit in one process ---
FROM node:26-slim

ENV NODE_ENV=production \
    AI_FUND_DATA_DIR=/data

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server/src ./src
COPY --from=pages /app/frontend/dist /app/frontend/dist

COPY ops/engine-entrypoint.sh /usr/local/bin/engine-entrypoint
# COPY keeps the permissions of the checkout, where a file may be readable by its owner only.
RUN find /app ! -type l ! -perm -o=r -exec chmod a+rX {} +

# Accounts, office databases and keys (trading-agent.db for the oldest installs).
VOLUME ["/data"]

ENTRYPOINT ["engine-entrypoint"]
CMD ["node", "src/main.ts", "run"]
