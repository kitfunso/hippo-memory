# syntax=docker/dockerfile:1
# hippo's stdio MCP server for the Docker MCP Catalog. The store lives on a local volume at /data.
FROM node:22-slim AS manifest
WORKDIR /app
COPY package.json package-lock.json ./
RUN node -e "const fs = require('fs'); for (const f of ['package.json', 'package-lock.json']) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.version = '0.0.0'; delete j.scripts; if (j.packages && j.packages['']) j.packages[''].version = '0.0.0'; fs.writeFileSync(f, JSON.stringify(j)); }"

FROM node:22-slim AS build
WORKDIR /app
COPY --from=manifest /app/package.json /app/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --ignore-scripts
COPY tsconfig.json tsconfig.extensions.json rolldown.config.mjs ./
COPY scripts/lib/bundle-inputs.mjs ./scripts/lib/
COPY extensions/openclaw-plugin ./extensions/openclaw-plugin
COPY src ./src
RUN npx tsc && npx tsc -p tsconfig.extensions.json && npx rolldown -c rolldown.config.mjs

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=manifest /app/package.json /app/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --omit=dev --ignore-scripts
COPY bin ./bin
COPY package.json package-lock.json ./
COPY --from=build /app/dist ./dist
# Docker copies this owner and mode onto a new named volume: node writes it, nobody else reads it.
RUN mkdir /data && chown node:node /data && chmod 700 /data
USER node
ENV HIPPO_HOME=/data
WORKDIR /data
ENTRYPOINT ["node", "/app/bin/hippo.js", "mcp"]
