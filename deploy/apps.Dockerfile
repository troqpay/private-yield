# TroqPay's app and the reference client, built against the hosted network
# service, plus the SPP SDK served untouched with its licenses under /spp/.
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force
COPY . .
ARG VITE_NETWORK_URL
RUN test -n "$VITE_NETWORK_URL" && npm run build:apps
USER node
CMD ["node", "apps/shared/serve.ts"]
