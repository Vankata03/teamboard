# syntax=docker/dockerfile:1
# The team server with the web app inside, for linux/amd64 and linux/arm64. From the repository root:
#
#   docker build -t openboard-server .
#
# docs/SELF-HOSTING.md says how to run it. Both build stages run on the building machine's own
# processor and compile for the image's, so building for the other one needs no emulation.

FROM --platform=$BUILDPLATFORM node:24-trixie-slim AS web
WORKDIR /src/app
# pnpm must never wait for an answer here.
ENV CI=true
RUN npm install --global pnpm@12
COPY app/package.json app/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY app ./
RUN pnpm build

FROM --platform=$BUILDPLATFORM rust:1-slim-trixie AS build
WORKDIR /src
ARG TARGETARCH
# SQLite, libdbus and aws-lc (TLS) are C code compiled into the server, so another processor needs its C compiler and
# linker too.
RUN <<'EOF'
set -eu
case "$TARGETARCH" in
  amd64) rust=x86_64-unknown-linux-gnu gcc=x86-64-linux-gnu ;;
  arm64) rust=aarch64-unknown-linux-gnu gcc=aarch64-linux-gnu ;;
  *) echo "No build for $TARGETARCH, only for amd64 and arm64." >&2; exit 1 ;;
esac
rustup target add "$rust"
if [ "$TARGETARCH" != "$(dpkg --print-architecture)" ]; then
  apt-get update
  apt-get install -y --no-install-recommends "gcc-$gcc" "libc6-dev-$TARGETARCH-cross"
  rm -rf /var/lib/apt/lists/*
  printf '[target.%s]\nlinker = "%s-gcc"\n' "$rust" "${rust%%-*}-linux-gnu" >> "$CARGO_HOME/config.toml"
fi
echo "$rust" > /rust-target
EOF

# The dependencies in a layer of their own, built with empty crates in place of ours. Cargo reads the
# manifest of every workspace member, the desktop app's too, but builds only what the server needs.
COPY Cargo.toml Cargo.lock ./
COPY core/Cargo.toml core/
COPY sync/Cargo.toml sync/
COPY cli/Cargo.toml cli/
COPY server/Cargo.toml server/
COPY app/src-tauri/Cargo.toml app/src-tauri/
# The empty crates are cleaned away after: their output is newer than the real files, which keep their
# dates when they are copied, so Cargo would take it for current.
RUN <<'EOF'
set -eu
mkdir -p core/src sync/src cli/src server/src app/src-tauri/src
touch core/src/lib.rs sync/src/lib.rs server/src/lib.rs app/src-tauri/src/lib.rs
echo 'fn main() {}' | tee cli/src/main.rs > server/src/main.rs
target=$(cat /rust-target)
cargo build --release --locked --target "$target" -p openboard-server
cargo clean --release --locked --target "$target" -p openboard-server -p openboard-core
EOF

# The core has the guide for agents built in.
COPY AGENTS.md ./
COPY core core
COPY server server
COPY --from=web /src/app/dist app/dist
# Releases pass the tag's version, like 0.2.0. Empty keeps the one in server/Cargo.toml.
ARG OPENBOARD_VERSION=
RUN <<'EOF'
set -eu
if [ -n "$OPENBOARD_VERSION" ]; then
  sed -i "0,/^version = .*/s//version = \"$OPENBOARD_VERSION\"/" server/Cargo.toml
  sed -i "/^name = \"openboard-server\"/{n;s/.*/version = \"$OPENBOARD_VERSION\"/}" Cargo.lock
fi
test -f app/dist/index.html
target=$(cat /rust-target)
cargo build --release --locked --target "$target" -p openboard-server
mkdir -p /out
cp "target/$target/release/openboard-server" /out/
install -d -m 700 /out/data
EOF

# glibc and little else: no shell and no package manager. Of the same Debian release as the build.
# Nothing may RUN in this stage: it is of the image's processor, not the building machine's.
FROM gcr.io/distroless/cc-debian13:nonroot
COPY --from=build /out/openboard-server /usr/local/bin/openboard-server
# 65532 is the base image's `nonroot`. A new volume takes the folder's owner.
COPY --from=build --chown=65532:65532 /out/data /data
ENV OPENBOARD_DATA=/data OPENBOARD_LISTEN=0.0.0.0:7440
USER 65532:65532
VOLUME /data
EXPOSE 7440
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=1s CMD ["/usr/local/bin/openboard-server", "health"]
# Started directly, so the server itself gets the SIGTERM of `docker stop`.
ENTRYPOINT ["/usr/local/bin/openboard-server"]
