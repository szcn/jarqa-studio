# syntax=docker/dockerfile:1
# JARQA Studio pod imajı (FAZ 10, K-342). Yapı ve ayarlar: docs/POD.md.
#
#   docker build -t jarqa-studio .
#
# Sunucu derlenmez (Node TypeScript'i doğrudan çalıştırır); arayüz ve MCP sunucusu derlenir.
# Aynı imaj iki kap olarak çalışır (K-371): Studio (varsayılan komut) ve MCP sunucusu
# (`node apps/mcp/dist/server.js`).

ARG NODE_IMAGE=node:26-bookworm-slim
ARG PNPM_VERSION=12.30.1
ARG CLAUDE_CODE_VERSION=2.1.355
# K-372: mobil testlerin MCP sunucusu (bağlantı kaydında komut: mcp-server-mobile).
ARG MOBILE_MCP_VERSION=1.0.23

# ---- 1. Üretim bağımlılıkları (better-sqlite3 gerekirse burada derlenir) ----
FROM ${NODE_IMAGE} AS deps
ARG PNPM_VERSION
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/server/package.json apps/server/
COPY apps/mcp/package.json apps/mcp/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
RUN pnpm install --frozen-lockfile --prod

# ---- 2. Arayüz derlemesi (geliştirme bağımlılıklarıyla) ----
FROM deps AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm --filter @studio/mcp build

# ---- 3. Çalışma imajı ----
FROM ${NODE_IMAGE} AS runtime
ARG CLAUDE_CODE_VERSION
ARG MOBILE_MCP_VERSION
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    STUDIO_HOST=0.0.0.0 \
    STUDIO_PORT=8901 \
    STUDIO_ALLOW_REMOTE=1 \
    STUDIO_DEPLOYMENT=pod \
    STUDIO_SECRET_STORE=file \
    STUDIO_DATA_DIR=/data \
    STUDIO_KNOWLEDGE_PROFILE_PROBE=off \
    MOBILEMCP_DISABLE_TELEMETRY=1 \
    HOME=/home/studio

# Ajanların skill kipinde kullandığı araçlar (git, curl, jq, python3, ripgrep) ve Claude Code.
# K-372: adb (ağ üzerinden bağlanan Android cihaz; Debian paketi, klasik "adb connect") ve mobil
# MCP sunucusu (sürümü sabit; çalışma anında paket indirilmez).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq python3 ripgrep procps tini adb \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
      @mobilenext/mobile-mcp@${MOBILE_MCP_VERSION} \
 && npm cache clean --force

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=deps /app/apps/mcp/node_modules ./apps/mcp/node_modules
# Chromium ve sistem kitaplıkları (sunucunun tarayıcı motoru ve skill kipinin Playwright MCP'si).
# Kaynak kopyalanmadan önce: kod değişince bu katman yeniden kurulmaz.
RUN cd apps/server \
 && node node_modules/playwright/cli.js install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-workspace.yaml ./
COPY packages/contracts ./packages/contracts
COPY apps/server ./apps/server
COPY library ./library
# K-413: test build'inin tanım dosyaları (STUDIO_MOBILE_BUILDS_FILE bu yolu gösterir; sır taşımaz).
COPY config/mobile-builds ./config/mobile-builds
COPY --from=build /app/apps/web/dist ./apps/web/dist
# K-371: Studio'nun MCP sunucusu (derlenmiş). İkinci kap bunu çalıştırır; ayarlar apps/mcp/README.md.
COPY apps/mcp/package.json ./apps/mcp/package.json
COPY --from=build /app/apps/mcp/dist ./apps/mcp/dist

# Kök olmayan kullanıcı; yazılabilir tek yer veri dizini (kalıcı disk buraya bağlanır).
RUN useradd --create-home --uid 10001 --shell /bin/bash studio \
 && mkdir -p /data \
 && chown -R studio:studio /data /home/studio
USER studio
VOLUME ["/data"]
EXPOSE 8901 8925

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8901/api/health >/dev/null || exit 1

ENTRYPOINT ["tini", "--"]
CMD ["node", "apps/server/src/main.ts"]
