# The auditor: no port, the only holder of the view key. It opens payments
# with the SPP CLI 0.5.0, which signs through the Stellar CLI.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libdbus-1-3 libudev1 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/spp.tgz https://github.com/NethermindEth/stellar-private-payments/releases/download/cli-v0.5.0/spp-x86_64-unknown-linux-musl.tar.gz \
 && echo "b33963c29c483cf262d09f31d58c5a8f5fba6d729a693b40ea6fa9984462969d  /tmp/spp.tgz" | sha256sum -c - \
 && tar -xzf /tmp/spp.tgz -C /usr/local/bin spp \
 && curl -fsSL -o /tmp/stellar.tgz https://github.com/stellar/stellar-cli/releases/download/v30.1.0/stellar-cli-30.1.0-x86_64-unknown-linux-gnu.tar.gz \
 && echo "3b63e324c205273d06bced9a629b8b797b39bd160c75badfc261cebf0fcba67b  /tmp/stellar.tgz" | sha256sum -c - \
 && tar -xzf /tmp/stellar.tgz -C /usr/local/bin stellar \
 && rm /tmp/spp.tgz /tmp/stellar.tgz
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY packages ./packages
COPY services ./services
COPY deployments ./deployments
COPY deploy/auditor-start.sh ./deploy/
USER node
CMD ["sh", "deploy/auditor-start.sh"]
