# Build from the generated stage directory. Supply a reviewed Node 24 image
# digest and platform-specific lockfile before publishing a release.
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS service
WORKDIR /app
COPY --chown=root:root LICENSE package.json ./
COPY --chown=root:root deploy ./deploy
USER node
CMD ["node","deploy/web.mjs","/etc/dsh/web.json"]

FROM service AS kb
USER root
COPY --chown=root:root package*.json ./
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends krb5-user python3-samba ca-certificates && rm -rf /var/lib/apt/lists/*
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-fund --no-audit; else npm install --omit=dev --no-fund --no-audit; fi && npm cache clean --force
COPY --chown=root:root lib ./lib
USER node
CMD ["node","deploy/server.mjs","/etc/dsh/kb.json"]
