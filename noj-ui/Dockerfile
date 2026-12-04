# syntax=docker/dockerfile:1

# Neuro OJ noj-ui 生产镜像（多阶段）
#
# 目标：最终镜像只包含 deno compile 出的单二进制（内含 .output/public），
# 不包含源码、node_modules、Nuxt 工具链。
#
# 平台：linux/amd64（公测阶段只支持 amd64）。

# ── Builder：安装依赖并编译单二进制 ────────────────────────────────
FROM denoland/deno:debian-2.9.5@sha256:5d46f925d213e9adaf18a0664b291fe973c91ba7b929572877610dcaaf09ee2b AS builder

WORKDIR /build

# 先复制依赖清单，利用 Docker 层缓存
COPY package.json deno.json deno.lock* pnpm-workspace.yaml ./
# deno install 会下载大量 npm 包，网络抖动时容易失败；增加重试
RUN for i in 1 2 3 4 5; do \
      if deno install 2>&1; then exit 0; fi; \
      echo "deno install failed (attempt $i/5), retrying..."; \
      sleep 5; \
    done; \
    echo "ERROR: deno install failed after 5 attempts" >&2; \
    exit 1;

# 复制源码（.dockerignore 会排除 node_modules/.nuxt/.output/dist 等）
COPY . .

# 构建身份（release.yml build-arg 注入）：必须在 `deno task compile` **之前**设好，
# 由 nuxt.config.ts 读入并编译进产物（页脚显示前端版本，运行期无需再读 ENV）。
# 缺省空串 → 构建期回退本地 git/package.json（镜像内无 .git → `unknown`）。
ARG NOJ_BUILD_VERSION=""
ARG NOJ_BUILD_COMMIT=""
ARG NOJ_BUILD_TIME=""
ENV NOJ_BUILD_VERSION=$NOJ_BUILD_VERSION \
    NOJ_BUILD_COMMIT=$NOJ_BUILD_COMMIT \
    NOJ_BUILD_TIME=$NOJ_BUILD_TIME

# 构建前修补 Monaco 内置 workerManager，避免 Vite/Rolldown worker 插件报错
RUN deno run -A scripts/patch-monaco-workers.mjs

# 编译为单二进制：deno task compile 会先执行 nuxt build，再 deno compile
RUN deno task compile 2>&1 || { echo "ERROR: noj-ui compile failed" >&2; exit 1; }

# ── Runtime：只保留二进制 ───────────────────────────────────────────
FROM debian:bookworm-slim@sha256:5ae3c39ebd15e229dcedd5cee596b2497182493d41ff162e824ba13fc1b2b867

# ca-certificates：HTTPS 出站；wget：healthcheck
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        wget \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 创建非 root 用户
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin noj

# 直接在 COPY 时设置权限，避免后续 RUN chmod +x 触发 ~120MB overlayfs copy-up 重复层。
COPY --from=builder --chown=noj:noj --chmod=755 /build/dist/noj-ui /app/noj-ui

USER noj

ENV PORT=3000
# 限制 Debian glibc 多线程 malloc arena 数量，降低 Deno/V8 SSR 并发后的常驻内存碎片
ENV MALLOC_ARENA_MAX=2 \
    MALLOC_MMAP_THRESHOLD_=131072
# 收缩 V8 年轻代 semi-space，降低 SSR 进程待机常驻 RSS
ENV DENO_V8_FLAGS="--max-old-space-size=512,--max-semi-space-size=4"

# 运行时默认时区（镜像基底为 UTC）。站内时间统一按北京时间展示；
# 显式声明可消除「容器 UTC / 浏览器本地」的隐式差异，避免 SSR 与水合结果不一致。
# 展示层已在 formatDateTime 中固定 timeZone，这里只兜底其它依赖进程时区的逻辑。
ENV TZ=Asia/Shanghai

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1

CMD ["./noj-ui"]
