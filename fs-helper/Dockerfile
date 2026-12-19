FROM rust:1.85.0-alpine AS builder
RUN set -e; for attempt in 1 2 3 4 5; do \
      if apk add --no-cache musl-dev; then break; fi; \
      if [ "$attempt" = 5 ]; then exit 1; fi; \
      sleep 3; \
    done
RUN rustup target add x86_64-unknown-linux-musl
WORKDIR /build
COPY fs-helper/Cargo.toml fs-helper/Cargo.lock ./
RUN cargo fetch --locked
COPY fs-helper/src ./src
RUN cargo build --release --locked --target x86_64-unknown-linux-musl

FROM scratch
COPY --from=builder /build/target/x86_64-unknown-linux-musl/release/minepanel-fs-helper /fs-helper
USER 1000:1000
EXPOSE 8091
ENTRYPOINT ["/fs-helper"]
