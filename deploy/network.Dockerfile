# The network's public service. No view key here: that lives with the auditor.
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY packages ./packages
COPY services ./services
COPY deployments ./deployments
USER node
CMD ["node", "services/network/src/main.ts"]
