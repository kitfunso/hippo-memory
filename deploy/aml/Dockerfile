# syntax=docker/dockerfile:1
# AML (agentmemoryleaderboard.ai) evaluation deployment for hippo-memory.
#
# Runs hippo's own HTTP server with bearer auth required. The store lives on a
# persistent volume at /data (the store ROOT is /data/.hippo - the .hippo
# directory IS the root; see deploy/aml/README.md for the layout gotchas).
#
# Embeddings run on the LOCAL provider (@huggingface/transformers) - the
# zero-dependency default hippo ships to every user. This is deliberate for
# the open-source leaderboard category: the deployment benchmarks the system
# as installed, with no external embedding API, and is reproducible by anyone
# from this Dockerfile alone.

FROM node:22-slim AS manifest
WORKDIR /app
COPY package.json package-lock.json ./
RUN node -e "const fs = require('fs'); for (const f of ['package.json', 'package-lock.json']) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.version = '0.0.0'; delete j.scripts; if (j.packages && j.packages['']) j.packages[''].version = '0.0.0'; fs.writeFileSync(f, JSON.stringify(j)); }"

FROM node:22-slim AS build
WORKDIR /app
COPY --from=manifest /app/package.json /app/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --ignore-scripts
COPY tsconfig.json tsconfig.extensions.json ./
COPY extensions/openclaw-plugin ./extensions/openclaw-plugin
COPY src ./src
RUN npx tsc && npx tsc -p tsconfig.extensions.json

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=manifest /app/package.json /app/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --omit=dev --ignore-scripts
COPY --chmod=755 deploy/aml/entrypoint.sh /entrypoint.sh
COPY bin ./bin
COPY package.json package-lock.json ./
COPY --from=build /app/dist ./dist

# /data is the Fly volume mount; the hippo store root is /data/.hippo.
WORKDIR /data
ENV HIPPO_PORT=8080
EXPOSE 8080
ENTRYPOINT ["/entrypoint.sh"]
