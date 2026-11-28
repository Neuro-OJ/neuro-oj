#!/usr/bin/env bash
# Neuro OJ 一键部署脚本。
#
# 只做三件事：解析版本 → 下载并校验 noj-cli 二进制 → 交给 `noj-cli install`。
# 安装逻辑（部署文件下载与校验、.env.prod 生成、配置向导、健康检查）
# 全部在 noj-cli 内实现，本脚本不重复实现任何一步。
#
# 用法：
#   curl -fsSL https://github.com/Neuro-OJ/neuro-oj/releases/latest/download/install.sh | bash
#   curl -fsSL .../install.sh | bash -s -- --version v0.11.1 --dir /srv/noj
#   curl -fsSL .../install.sh | bash -s -- --cli-only --dir /srv/noj-judge
#
# 选项（也可用同名环境变量）：
#   --version <tag>   NOJ_VERSION      目标 Release 标签（别名 --ref；缺省为最新正式 Release）
#   --dir <path>      NOJ_DIR          安装目录（缺省 /opt/neuro-oj）
#   --repo <url>      NOJ_REPO         仓库 HTTPS 地址（用于镜像或 Fork；缺省官方仓库）
#   --cli-only                         仅下载、校验并安装 <dir>/bin/noj-cli，不执行 install
#   --                其余参数原样透传给 `noj-cli install`
#
# 仅供测试覆盖：NOJ_INSTALL_BASE_URL（Release 下载根）、NOJ_INSTALL_SKIP_PLATFORM_CHECK=1、
# NOJ_INSTALL_SKIP_DOCKER_CHECK=1。

set -Eeuo pipefail

DEFAULT_REPO_URL="https://github.com/Neuro-OJ/neuro-oj"
REPO_URL="${NOJ_REPO:-$DEFAULT_REPO_URL}"
VERSION="${NOJ_VERSION:-}"
DIR="${NOJ_DIR:-/opt/neuro-oj}"
CLI_ONLY=0
BIN_NAME="noj-cli-linux-amd64"
PASSTHROUGH=()
TMP=""
STAGED=""

cleanup() {
  if [[ -n "${STAGED:-}" && -e "${STAGED}" ]]; then
    rm -f "${STAGED}"
  fi
  if [[ -n "${TMP:-}" && -d "${TMP}" ]]; then
    rm -rf "${TMP}"
  fi
}
trap cleanup EXIT

say() { printf '\033[1;34m==>\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[1;31m错误：\033[0m%s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version | --ref)
      [[ $# -ge 2 ]] || die "${1} 需要一个值"
      VERSION="$2"
      shift 2
      ;;
    --version=* | --ref=*)
      VERSION="${1#*=}"
      shift
      ;;
    --dir)
      [[ $# -ge 2 ]] || die "--dir 需要一个值"
      DIR="$2"
      shift 2
      ;;
    --dir=*)
      DIR="${1#*=}"
      shift
      ;;
    --repo)
      [[ $# -ge 2 ]] || die "--repo 需要一个值"
      REPO_URL="$2"
      shift 2
      ;;
    --repo=*)
      REPO_URL="${1#*=}"
      shift
      ;;
    --cli-only)
      CLI_ONLY=1
      shift
      ;;
    -h | --help)
      cat <<USAGE
用法: install.sh [--version <tag>] [--dir <path>] [--repo <https-url>] [--cli-only] [-- <noj-cli install 参数>...]
  --version <tag>   目标 Release 标签（别名 --ref，或 NOJ_VERSION；缺省为最新正式 Release）
  --dir <path>      安装目录（或 NOJ_DIR；缺省 /opt/neuro-oj）
  --repo <url>      仓库 HTTPS 地址（或 NOJ_REPO；缺省 ${DEFAULT_REPO_URL}）
  --cli-only        仅下载、校验并安装 <dir>/bin/noj-cli，不执行 noj-cli install
USAGE
      exit 0
      ;;
    --)
      shift
      PASSTHROUGH+=("$@")
      break
      ;;
    *)
      PASSTHROUGH+=("$1")
      shift
      ;;
  esac
done

# ---- 0. 参数安全校验（在任何网络/文件系统副作用之前）----
if [[ "${CLI_ONLY}" -eq 1 && "${#PASSTHROUGH[@]}" -gt 0 ]]; then
  die "--cli-only 不接受透传参数：${PASSTHROUGH[*]}"
fi

# 校验安装目录：拒绝空串、空白、/、.、.. 与换行符（与 noj-cli validateTargetDir 一致）。
if [[ "${DIR}" == *$'\n'* || "${DIR}" == *$'\r'* ]]; then
  die "安装目录不能包含换行符"
fi
dir_trimmed="${DIR}"
while [[ "${dir_trimmed}" == */ ]]; do
  dir_trimmed="${dir_trimmed%/}"
done
if [[ -z "${dir_trimmed}" || -z "${dir_trimmed//[[:space:]]/}" || \
  "${dir_trimmed}" == "." || "${dir_trimmed}" == ".." ]]; then
  die "安装目录不安全或为空：${DIR}"
fi
DIR="${dir_trimmed}"

# 校验并归一化仓库地址：必须 HTTPS，且不含空白 / @ / ? / #（与 noj-cli validateRepository 一致）。
while [[ "${REPO_URL}" == */ ]]; do
  REPO_URL="${REPO_URL%/}"
done
REPO_URL="${REPO_URL%.git}"
if [[ ! "${REPO_URL}" =~ ^https://[^[:space:]@?#]+$ ]]; then
  die "仓库地址必须为合法 HTTPS URL：${REPO_URL}"
fi
REPO_CUSTOM=0
if [[ "${REPO_URL}" != "${DEFAULT_REPO_URL}" ]]; then
  REPO_CUSTOM=1
fi
BASE_URL="${NOJ_INSTALL_BASE_URL:-${REPO_URL}/releases}"
while [[ "${BASE_URL}" == */ ]]; do
  BASE_URL="${BASE_URL%/}"
done

# ---- 1. 平台与依赖检查（noj-cli 二进制为 Linux amd64、动态链接 glibc）----
if [[ "${NOJ_INSTALL_SKIP_PLATFORM_CHECK:-}" != "1" ]]; then
  [[ "$(uname -s)" == "Linux" ]] || die "只支持 Linux（当前 $(uname -s)）"
  case "$(uname -m)" in
    x86_64 | amd64) ;;
    *) die "只支持 amd64（当前 $(uname -m)）" ;;
  esac
  if ldd --version 2>&1 | grep -qi musl; then
    die "检测到 musl（如 Alpine）；noj-cli 需要 glibc 发行版（Debian/Ubuntu/RHEL 等）"
  fi
fi

command -v curl >/dev/null 2>&1 || die "缺少依赖：curl"
if command -v sha256sum >/dev/null 2>&1; then
  SHA256_CMD="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA256_CMD="shasum"
else
  die "缺少依赖：sha256sum（或 shasum）"
fi

if [[ "${CLI_ONLY}" -eq 0 && "${NOJ_INSTALL_SKIP_DOCKER_CHECK:-}" != "1" ]]; then
  command -v docker >/dev/null 2>&1 ||
    die "未检测到 Docker，请先安装 Docker Engine 与 Compose 插件：https://docs.docker.com/engine/install/"
  docker compose version >/dev/null 2>&1 ||
    die "未检测到 docker compose 插件（需要 Compose v2）"
  docker info >/dev/null 2>&1 ||
    die "Docker 服务未运行或当前用户无权限访问 Docker，请启动 dockerd 或将当前用户加入 docker 组后重试"
fi

compute_sha256() {
  local line hash _
  if [[ "${SHA256_CMD}" == "sha256sum" ]]; then
    line="$(sha256sum "$1")"
  else
    line="$(shasum -a 256 "$1")"
  fi
  read -r hash _ <<<"${line}"
  printf '%s' "${hash}" | tr '[:upper:]' '[:lower:]'
}

# ---- 2. 解析版本（与二进制、部署文件保持同一标签）----
if [[ -z "${VERSION}" ]]; then
  say "解析最新正式 Release…"
  # /releases/latest 只指向非 draft、非 prerelease 的正式版；取重定向目标里的标签。
  effective="$(curl -fsSLI --connect-timeout 15 --retry 3 --retry-delay 2 \
    -o /dev/null -w '%{url_effective}' "${BASE_URL}/latest")" ||
    die "无法访问 ${BASE_URL}/latest"
  effective="${effective%/}"
  VERSION="${effective##*/}"
  [[ -n "${VERSION}" && "${VERSION}" != "latest" ]] ||
    die "无法解析最新版本，请用 --version 显式指定"
fi
if [[ ! "${VERSION}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ || \
  "${VERSION}" == *".."* ]]; then
  die "版本标签格式不合法：${VERSION}（应形如 v0.11.1）"
fi
say "目标版本：${VERSION}，安装目录：${DIR}"

# ---- 3. 下载并校验二进制 ----
TMP="$(mktemp -d)"
say "下载 ${BIN_NAME} 与校验文件…"
curl -fsSL --connect-timeout 15 --retry 3 --retry-delay 2 \
  -o "${TMP}/${BIN_NAME}" "${BASE_URL}/download/${VERSION}/${BIN_NAME}" ||
  die "下载 ${BIN_NAME} 失败（该版本可能没有 CLI 资产）"
curl -fsSL --connect-timeout 15 --retry 3 --retry-delay 2 \
  -o "${TMP}/${BIN_NAME}.sha256" "${BASE_URL}/download/${VERSION}/${BIN_NAME}.sha256" ||
  die "下载 ${BIN_NAME}.sha256 失败"

expected_sha=""
while IFS= read -r line || [[ -n "${line}" ]]; do
  line="${line%$'\r'}"
  read -r first _ <<<"${line}"
  if [[ -n "${first}" ]]; then
    expected_sha="${first}"
    break
  fi
done <"${TMP}/${BIN_NAME}.sha256"
expected_sha="$(printf '%s' "${expected_sha}" | tr '[:upper:]' '[:lower:]')"
[[ "${expected_sha}" =~ ^[0-9a-f]{64}$ ]] ||
  die "校验文件格式非法（${BIN_NAME}.sha256）"

actual_sha="$(compute_sha256 "${TMP}/${BIN_NAME}")"
[[ "${actual_sha}" == "${expected_sha}" ]] ||
  die "SHA-256 校验失败，已中止（下载可能被篡改或不完整）"
chmod 755 "${TMP}/${BIN_NAME}"
say "校验通过"

# ---- 4. 准备安装目录（非 root 且无写权限时借助 sudo 创建并交给当前用户）----
if [[ ! -d "${DIR}" ]]; then
  if ! mkdir -p "${DIR}" 2>/dev/null; then
    command -v sudo >/dev/null 2>&1 || die "无权创建 ${DIR}，且没有 sudo"
    say "使用 sudo 创建 ${DIR}"
    sudo mkdir -p "${DIR}"
    sudo chown "$(id -u):$(id -g)" "${DIR}"
  fi
elif [[ ! -w "${DIR}" ]]; then
  die "${DIR} 已存在但当前用户不可写；请换用有权限的用户或目录"
fi

# ---- 5a. --cli-only 模式：原子安装 <dir>/bin/noj-cli 后退出 ----
if [[ "${CLI_ONLY}" -eq 1 ]]; then
  mkdir -p "${DIR}/bin"
  STAGED="$(mktemp "${DIR}/bin/.noj-cli.XXXXXX")"
  cp "${TMP}/${BIN_NAME}" "${STAGED}"
  chmod 755 "${STAGED}"
  mv -f "${STAGED}" "${DIR}/bin/noj-cli"
  STAGED=""
  say "已安装 noj-cli（${VERSION}）到 ${DIR}/bin/noj-cli"
  say "后续可执行：${DIR}/bin/noj-cli install --dir ${DIR} --ref ${VERSION}"
  exit 0
fi

# ---- 5b. 交给 noj-cli install（它会把自身复制到 <dir>/bin/noj-cli）----
# `curl | bash` 时 stdin 是管道，配置向导需要终端：有 /dev/tty 且未显式 --non-interactive 时接回 stdin。
# `${arr[@]+...}` 写法兼容 bash < 4.4 在 `set -u` 下的空数组展开。
say "运行 noj-cli install…"
args=(install --dir "${DIR}" --ref "${VERSION}")
if [[ "${REPO_CUSTOM}" -eq 1 ]]; then
  has_repo_flag=0
  for arg in ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}; do
    if [[ "${arg}" == "--repo" || "${arg}" == --repo=* ]]; then
      has_repo_flag=1
      break
    fi
  done
  if [[ "${has_repo_flag}" -eq 0 ]]; then
    args+=(--repo "${REPO_URL}")
  fi
fi
args+=(${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"})

non_interactive=0
for arg in ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}; do
  if [[ "${arg}" == "--non-interactive" ]]; then
    non_interactive=1
    break
  fi
done

if [[ "${non_interactive}" -eq 0 && -r /dev/tty ]] && (: </dev/tty) 2>/dev/null; then
  "${TMP}/${BIN_NAME}" "${args[@]}" </dev/tty
else
  "${TMP}/${BIN_NAME}" "${args[@]}"
fi
say "完成。之后可直接使用：noj-cli status（或 ${DIR}/bin/noj-cli status）"
