# syntax=docker/dockerfile:1

# Neuro OJ noj-judge 生产镜像（多阶段）
#
# 目标：最终镜像只保留 release 二进制与运行必需文件，
# 不包含 Rust 工具链、target/、测试源码。
#
# 平台：linux/amd64（公测阶段只支持 amd64）。
#
# 说明：noj-judge 容器进程以 root 运行以直连标准宿主 /var/run/docker.sock；
# 所有执行不可信用户代码的评测子容器均保持非 root（USER noj）及全套沙箱加固。

# ── Builder：编译 release 二进制 ────────────────────────────────────
# 与 rust-toolchain.toml 保持同一工具链版本。
FROM rust:1.96.1-slim-bookworm@sha256:e18a79fc84dfcfc3ab5ba72290398a644c135c97eaa881447fddc354ee4701a3 AS builder

WORKDIR /build

# 第 1 层：只编译依赖（Cargo.lock 不变即缓存命中）
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && \
    cargo build --release --bin noj-judge 2>&1 && \
    rm -f target/release/noj-judge

# 第 2 层：只编译业务代码
COPY src/ ./src/
RUN cargo build --release --bin noj-judge && \
    cp /build/target/release/noj-judge /tmp/noj-judge && \
    test -f /tmp/noj-judge || { echo "ERROR: binary not found after build" >&2; exit 1; }

# ── Runtime：只保留评测二进制与 CA 证书 ────────────────────────────
FROM debian:bookworm-slim@sha256:5ae3c39ebd15e229dcedd5cee596b2497182493d41ff162e824ba13fc1b2b867 AS runtime

# ca-certificates：支持包/预签名 URL 的 HTTPS 下载
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /tmp/noj-judge /usr/local/bin/noj-judge

# 限制 glibc malloc arena 数量并降低 mmap 阈值，促使大块测例/ZIP 缓冲释放后立即归还 OS
ENV MALLOC_ARENA_MAX=2 \
    MALLOC_MMAP_THRESHOLD_=131072

# 无 HTTP 端口；健康检查直接探测 PID 1 是否存活（shell 形式）
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD kill -0 1 || exit 1

ENTRYPOINT ["noj-judge"]
