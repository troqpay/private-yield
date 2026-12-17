# The SPP bootnode, built from the cli-v0.5.0 tag as its own Dockerfile does,
# with our deployment in place of upstream's. It keeps the pool's event
# archive so a new browser can sync after the RPC's 7-day window.
FROM rust:1.97.1-bookworm AS builder
RUN git clone --depth 1 --branch cli-v0.5.0 https://github.com/NethermindEth/stellar-private-payments /spp
WORKDIR /spp
RUN cargo build --locked --manifest-path tools/bootnode/Cargo.toml --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=builder /spp/tools/bootnode/target/release/bootnode /usr/local/bin/bootnode
COPY --from=builder /spp/LICENSE /licenses/LICENSE
COPY deployments/testnet/v2/deployments.json /deployment/deployments.json
ENV BOOTNODE_DEPLOYMENT=/deployment/deployments.json \
    BOOTNODE_UPSTREAM_RPC_URL=https://soroban-testnet.stellar.org \
    BOOTNODE_DEV=true \
    BOOTNODE_INSECURE_HTTP=true
USER 65532:65532
# The platform terminates HTTPS; the bootnode listens on $PORT.
CMD ["sh", "-c", "exec /usr/local/bin/bootnode --bind 0.0.0.0:${PORT:-8080}"]
