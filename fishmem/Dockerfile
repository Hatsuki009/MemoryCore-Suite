FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bin ./bin
COPY src ./src
COPY plugin ./plugin

RUN mkdir -p /data/memory

ENV MEMORY_CORE_DIR=/data/memory

ENTRYPOINT ["node", "bin/mem-mcp.mjs", "--dir", "/data/memory"]