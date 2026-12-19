FROM rust:1.85.0-alpine AS builder
ARG TARGETARCH
RUN set -e; for attempt in 1 2 3 4 5; do \
      if apk add --no-cache musl-dev; then break; fi; \
      if [ "$attempt" = 5 ]; then exit 1; fi; \
      sleep 3; \
    done
RUN set -eux; \
    arch="${TARGETARCH:-$(uname -m)}"; \
    case "$arch" in \
      amd64|x86_64) rust_target=x86_64-unknown-linux-musl ;; \
      arm64|aarch64) rust_target=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    rustup target add "$rust_target"
WORKDIR /build
COPY fs-helper/Cargo.toml fs-helper/Cargo.lock ./
RUN cargo fetch --locked
COPY fs-helper/src ./src
RUN set -eux; \
    arch="${TARGETARCH:-$(uname -m)}"; \
    case "$arch" in \
      amd64|x86_64) rust_target=x86_64-unknown-linux-musl ;; \
      arm64|aarch64) rust_target=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    cargo build --release --locked --target "$rust_target"; \
    cp "target/$rust_target/release/minepanel-fs-helper" /fs-helper

FROM scratch
COPY --from=builder /fs-helper /fs-helper
USER 1000:1000
EXPOSE 8091
ENTRYPOINT ["/fs-helper"]
