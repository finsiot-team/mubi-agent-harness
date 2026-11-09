ARG NODE_VERSION=24.21.0
FROM node:${NODE_VERSION}-bookworm
ARG PNPM_VERSION=11.28.5
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ musl-tools ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --prefix /opt/mubi-build --ignore-scripts --no-audit --no-fund pnpm@${PNPM_VERSION}
ENV MUBI_BUILD_PNPM=/opt/mubi-build/node_modules/pnpm/bin/pnpm.cjs
ENV CI=true
WORKDIR /build/source
