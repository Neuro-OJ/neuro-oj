FROM denoland/deno:alpine-2.9.5@sha256:7ef8943fede9b4ec021465dcadb98c9cefeef7121ae7eb2369fbd5bd354d27f8
LABEL org.opencontainers.image.description="Neuro OJ LLM Gateway (Deno + Hono)"

# 在固定 digest 的基础镜像上安装 Alpine 安全更新，并提前创建非 root 用户与目录，
# 避免后续 src/ 改动破坏系统更新层，且无需在 deno cache 后递归 chown -R（消除 copy-up 重复层）。
RUN apk upgrade --no-cache \
    && addgroup -S -g 10001 noj \
    && adduser -S -D -H -u 10001 -G noj noj \
    && mkdir -p /app /deno-dir \
    && chown -R noj:noj /app /deno-dir

WORKDIR /app
ENV DENO_DIR=/deno-dir

USER noj

# 先复制依赖清单并预热依赖，提升构建层缓存命中率
COPY --chown=noj:noj deno.json deno.lock ./
RUN deno install --lock=deno.lock

COPY --chown=noj:noj src/ ./src/
COPY drizzle/ ./drizzle/

# 构建阶段同时校验 HTTP 与显式迁移入口及其发布集资产都在镜像上下文中；
# 运行时的 gateway-migrate 不能依赖宿主机源码或未打包的 drizzle 目录。
RUN test -f src/db/migrate-cli.ts \
    && test -f drizzle/meta/_journal.json \
    && deno cache --lock=deno.lock src/main.ts src/db/migrate-cli.ts

EXPOSE 8001
# 收缩 V8 年轻代 semi-space 与老生代上限，匹配网关轻量待机常驻需求
ENV DENO_V8_FLAGS="--max-old-space-size=256,--max-semi-space-size=4"

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8001/health >/dev/null 2>&1 || exit 1

CMD ["deno", "run", "-A", "--cached-only", "src/main.ts"]
