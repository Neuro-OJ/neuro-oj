/**
 * 评测机输入校验、Slug 分配与部署命令构造辅助。
 */
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import {
  type JudgeNodeRuntimeOverrides,
  judgeNodes,
} from "../../shared/db/schema.ts";
import { BadRequestError, ConflictError } from "../../shared/base/errors.ts";
import { getBuildInfo, UNKNOWN_VERSION } from "../../shared/base/build-info.ts";
import {
  canonicalOfficialImageRef,
  OFFICIAL_JUDGE_IMAGES,
  officialImageRegistry,
  type OfficialJudgeImagePool,
  requiredOfficialImageVersion,
} from "../../shared/judge/official-images.ts";
import { VALID_POOLS } from "./types.ts";

const JUDGE_NODE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/;

/** 校验并规范化评测机显示名称（2–64 字符）。 */
export function validateNodeName(name: unknown): string {
  if (typeof name !== "string") {
    throw new BadRequestError("评测机名称必须是字符串");
  }
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 64) {
    throw new BadRequestError("评测机名称长度需在 2–64 个字符之间");
  }
  return trimmed;
}

/** 严格校验评测机 slug：仅限 2–40 位常见 ASCII 字符（字母、数字、.、_、-），须以字母或数字开头。 */
export function validateNodeSlug(slug: unknown): string {
  if (typeof slug !== "string") {
    throw new BadRequestError("评测机 slug 必须是字符串");
  }
  const trimmed = slug.trim();
  if (!JUDGE_NODE_SLUG_RE.test(trimmed)) {
    throw new BadRequestError(
      "评测机 slug 仅允许 2–40 位常见 ASCII 可打印标识字符（A-Z、a-z、0-9、.、_、-），且须以字母或数字开头",
    );
  }
  return trimmed;
}

/** 未显式提供 slug 时，从节点名提取合法 ASCII 片段或回退为 `judge-<shortId>`。 */
function deriveDefaultNodeSlug(name: string, nodeId: string): string {
  const shortHex = nodeId.replace(/-/g, "").slice(0, 6).toLowerCase();
  const asciiStem = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[._-]+$/, "")
    .slice(0, 30);
  if (asciiStem.length >= 2 && JUDGE_NODE_SLUG_RE.test(asciiStem)) {
    return asciiStem;
  }
  return `judge-${shortHex}`;
}

/** 在指定归属范围内解析并保证评测机 slug 大小写不敏感唯一。 */
export async function resolveUniqueNodeSlug(
  ownerType: "platform" | "domain",
  ownerDomainId: string | null,
  explicitSlug: unknown,
  fallbackName: string,
  nodeId: string,
  excludeNodeId?: string,
): Promise<string> {
  const ownerScopeCond = ownerType === "platform"
    ? and(
      eq(judgeNodes.owner_type, "platform"),
      isNull(judgeNodes.owner_domain_id),
    )
    : and(
      eq(judgeNodes.owner_type, "domain"),
      eq(judgeNodes.owner_domain_id, ownerDomainId!),
    );

  const exists = async (candidate: string): Promise<boolean> => {
    const conds = [
      ownerScopeCond,
      sql`lower(${judgeNodes.slug}) = lower(${candidate})`,
    ];
    if (excludeNodeId) conds.push(ne(judgeNodes.id, excludeNodeId));
    const [hit] = await getDb()
      .select({ id: judgeNodes.id })
      .from(judgeNodes)
      .where(and(...conds))
      .limit(1);
    return Boolean(hit);
  };

  if (
    explicitSlug !== undefined && explicitSlug !== null && explicitSlug !== ""
  ) {
    const valid = validateNodeSlug(explicitSlug);
    if (await exists(valid)) {
      throw new ConflictError(`评测机 slug「${valid}」在当前域/平台下已存在`);
    }
    return valid;
  }

  const base = deriveDefaultNodeSlug(fallbackName, nodeId);
  if (!(await exists(base))) return base;
  const suffix = nodeId.replace(/-/g, "").slice(0, 6).toLowerCase();
  const withSuffix = `${base.slice(0, 33)}-${suffix}`;
  return JUDGE_NODE_SLUG_RE.test(withSuffix) ? withSuffix : `judge-${suffix}`;
}

/** 校验评测资源池集合（至少一个，且只能为 `oi-native` 或 `ai`）。 */
export function validatePools(pools: unknown): OfficialJudgeImagePool[] {
  if (!Array.isArray(pools) || pools.length === 0) {
    throw new BadRequestError("至少需要启用一个评测资源池（oi-native 或 ai）");
  }
  const dedup = new Set<OfficialJudgeImagePool>();
  for (const item of pools) {
    if (item !== "oi-native" && item !== "ai") {
      throw new BadRequestError(`不支持的资源池：${String(item)}`);
    }
    dedup.add(item);
  }
  return [...dedup];
}

/** 校验节点或授权优先级（0–10000 整数）。 */
export function validatePriority(
  priority: number | undefined,
  fallback: number,
): number {
  const resolved = priority ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > 10000) {
    throw new BadRequestError("优先级必须是 0–10000 之间的整数");
  }
  return resolved;
}

/** 校验管理员远程覆盖配置（并发上限 / 启用池 / 排空 / 心跳间隔）。 */
export function validateRuntimeOverrides(
  input: unknown,
): JudgeNodeRuntimeOverrides {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new BadRequestError("runtime_overrides 必须是 JSON 对象");
  }
  const obj = input as Record<string, unknown>;
  const out: JudgeNodeRuntimeOverrides = {};
  if (obj.max_concurrent !== undefined) {
    if (obj.max_concurrent === null) {
      out.max_concurrent = null;
    } else if (
      typeof obj.max_concurrent === "number" &&
      Number.isInteger(obj.max_concurrent) &&
      obj.max_concurrent >= 1 &&
      obj.max_concurrent <= 64
    ) {
      out.max_concurrent = obj.max_concurrent;
    } else {
      throw new BadRequestError("max_concurrent 必须是 1–64 的整数或 null");
    }
  }
  if (obj.enabled_pools !== undefined) {
    out.enabled_pools = obj.enabled_pools === null
      ? null
      : validatePools(obj.enabled_pools);
  }
  if (obj.draining !== undefined) {
    if (typeof obj.draining !== "boolean") {
      throw new BadRequestError("draining 必须是布尔值");
    }
    out.draining = obj.draining;
  }
  if (obj.heartbeat_interval_sec !== undefined) {
    if (obj.heartbeat_interval_sec === null) {
      out.heartbeat_interval_sec = null;
    } else if (
      typeof obj.heartbeat_interval_sec === "number" &&
      Number.isInteger(obj.heartbeat_interval_sec) &&
      obj.heartbeat_interval_sec >= 5 &&
      obj.heartbeat_interval_sec <= 60
    ) {
      out.heartbeat_interval_sec = obj.heartbeat_interval_sec;
    } else {
      throw new BadRequestError(
        "heartbeat_interval_sec 必须是 5–60 的整数或 null",
      );
    }
  }
  return out;
}

/**
 * 解析外部节点部署命令中 `noj-judge` Agent 镜像使用的应用版本标签。
 *
 * `noj-judge` 随主站应用一起发版，与 4 个评测运行时沙箱镜像解耦：
 * 1. 优先读取 `NOJ_VERSION`（与 `docker-compose.prod.yml` 的镜像标签完全一致）；
 * 2. 回退到本进程构建身份（`NOJ_BUILD_VERSION` / `deno.json` version，补全 `v` 前缀）；
 * 3. 均不可得时回退 `latest`。
 */
export function resolveJudgeAgentImageTag(): string {
  const envVersion = Deno.env.get("NOJ_VERSION")?.trim();
  if (envVersion) return envVersion;
  const buildVersion = getBuildInfo().version.trim();
  if (buildVersion && buildVersion !== UNKNOWN_VERSION) {
    return /^\d+\.\d+\.\d+/.test(buildVersion)
      ? `v${buildVersion}`
      : buildVersion;
  }
  return "latest";
}

/** 构造外部管理员接入主站的标准 Docker 命令与手动拉取官方镜像清单。 */
export function buildDeployCommands(
  nodeToken: string,
  allowedPools: readonly OfficialJudgeImagePool[] = VALID_POOLS,
): {
  pull_images: string[];
  docker_run: string;
} {
  const runtimeVersion = requiredOfficialImageVersion();
  const agentTag = resolveJudgeAgentImageTag();
  const registry = officialImageRegistry().replace(/\/+$/, "");
  const appUrl = (Deno.env.get("APP_URL")?.trim() || "https://neuro-oj.icu")
    .replace(/\/+$/, "");
  const judgeImage = `${registry}/noj-judge:${agentTag}`;
  const pools = allowedPools.length > 0 ? [...allowedPools] : [...VALID_POOLS];
  const pullImages = OFFICIAL_JUDGE_IMAGES
    .filter((spec) => pools.includes(spec.pool))
    .map((spec) =>
      `docker pull ${
        canonicalOfficialImageRef(spec.name, {
          registry,
          requiredVersion: runtimeVersion,
        })
      }`
    );
  const dockerRun = [
    "docker run -d --name noj-judge --restart unless-stopped \\",
    "  -v /var/run/docker.sock:/var/run/docker.sock \\",
    "  -v noj-judge-data:/tmp/noj-judge \\",
    `  -e JUDGE_SERVER_URL=${appUrl} \\`,
    `  -e JUDGE_NODE_TOKEN=${nodeToken} \\`,
    `  -e JUDGE_POOLS=${pools.join(",")} \\`,
    `  -e JUDGE_IMAGE_REGISTRY=${registry} \\`,
    `  ${judgeImage}`,
  ].join("\n");
  return { pull_images: pullImages, docker_run: dockerRun };
}
