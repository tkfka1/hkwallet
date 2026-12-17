# hkwallet: 웹·API·MCP·알림·모의매매를 한 프로세스로 돌린다. Node 24가 .ts를 그대로 실행하므로 빌드 단계가 없다.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# 오른쪽 채팅을 구독으로 돌리는 AI CLI(Claude Code, Codex, Grok Build). 로그인 정보는 실행 중에 /data/ai/<cli>/에 생긴다.
FROM node:24-bookworm-slim AS ai
ARG TARGETARCH
ARG CLAUDE_CODE_VERSION=2.1.337
ARG CODEX_VERSION=0.174.0
ARG GROK_VERSION=1.0.106
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g --prefix /opt/ai "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" && npm cache clean --force
RUN arch=$([ "$TARGETARCH" = "arm64" ] && echo aarch64 || echo x86_64) \
  && curl -fsSL -o /opt/ai/bin/grok "https://x.ai/cli/grok-${GROK_VERSION}-linux-${arch}" \
  && chmod 755 /opt/ai/bin/grok \
  && /opt/ai/bin/claude --version && /opt/ai/bin/codex --version && HOME=/tmp /opt/ai/bin/grok --version

FROM node:24-bookworm-slim AS runtime
ARG APP_BUILD=dev
ENV NODE_ENV=production TZ=Asia/Seoul HKWALLET_BUILD=$APP_BUILD HKWALLET_DATA_DIR=/data PORT=8787 PATH=/opt/ai/bin:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=ai /opt/ai /opt/ai
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./package.json
COPY src ./src
COPY public ./public
USER 1000:1000
WORKDIR /data
EXPOSE 8787
CMD ["node", "/app/src/main.ts"]

# CI gate: start the image's server with no network and a fresh data dir; built before any push.
FROM runtime AS smoke
COPY scripts/smoke-image.mjs /tmp/smoke-image.mjs
RUN --network=none node /tmp/smoke-image.mjs

FROM runtime
