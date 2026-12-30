FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY plugins/ikunuse/src/meter.cjs plugins/ikunuse/src/sync.cjs plugins/ikunuse/src/identity.cjs plugins/ikunuse/src/weekly.cjs plugins/ikunuse/src/short.cjs ./plugins/ikunuse/src/
COPY scripts/hub.cjs scripts/ledger.cjs scripts/live-hub.cjs scripts/cloud.cjs ./scripts/
USER node
EXPOSE 8743
ENTRYPOINT ["node","--no-warnings","scripts/cloud.cjs"]
