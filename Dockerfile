FROM rust:alpine AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY rust /src/rust
RUN cargo build --release --locked --manifest-path /src/rust/Cargo.toml

FROM alpine:3.21
LABEL org.opencontainers.image.source="https://github.com/TranHoaiPhu/cachescope"
LABEL org.opencontainers.image.description="Offline prompt cache analyzer and 5m vs 1h TTL ROI simulator for Claude Code, Pi, and Codex CLI"
LABEL org.opencontainers.image.licenses="MIT"
COPY --from=builder /src/rust/target/release/cachescope /usr/local/bin/cachescope
ENTRYPOINT ["cachescope"]
