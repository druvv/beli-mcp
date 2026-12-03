# Hosted Beli connector: the beli-mcp CLI plus the OAuth gateway in front of it.
# Build from the repository root:  docker build -f gateway/Dockerfile -t beli-mcp-gateway .
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages ./packages
RUN npm ci && npm run build && npm prune --omit=dev \
    && rm -rf node_modules/@beli

FROM node:22-alpine
RUN apk add --no-cache python3 py3-pip \
    && adduser -D -h /data beli
WORKDIR /app
COPY gateway/requirements.txt ./gateway/
RUN python3 -m venv /venv && /venv/bin/pip install --no-cache-dir -r gateway/requirements.txt
# cli.js bundles the @beli/* workspace packages; the SDK and zod come from node_modules.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
COPY --from=builder /app/packages/mcp-server/dist ./packages/mcp-server/dist
COPY --from=builder /app/packages/mcp-server/package.json ./packages/mcp-server/
COPY gateway/beli_gateway.py ./gateway/
RUN printf '#!/bin/sh\nexec node /app/packages/mcp-server/dist/cli.js "$@"\n' > /usr/local/bin/beli-mcp \
    && chmod +x /usr/local/bin/beli-mcp
ENV BELI_MCP_HOST=0.0.0.0 \
    BELI_MCP_PORT=8088 \
    BELI_MCP_STATE_DIR=/data \
    BELI_HOME=/data/beli \
    HOME=/data \
    BELI_NO_BROWSER=1 \
    BELI_ALLOW_WRITES=1 \
    BELI_MCP_UPSTREAM=beli-mcp
USER beli
VOLUME /data
EXPOSE 8088
ENTRYPOINT ["/venv/bin/python", "/app/gateway/beli_gateway.py"]
