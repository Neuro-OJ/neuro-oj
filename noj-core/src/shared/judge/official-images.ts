/**
 * NOJ 官方标准评测运行时镜像唯一事实源。
 *
 * 规则：
 * 1. 仅允许 NOJ 官方发布的 4 个标准评测运行时镜像（禁止任何第三方/自定义镜像）；
 * 2. 仅允许「最新正式版」（严格稳定 SemVer `vX.Y.Z`，禁止 `-rc` 等预发布标签）；
 * 3. 不做自动拉取/自动更新，外部节点通过心跳上报本地已安装官方镜像清单，由 Core 校验合规性。
 */

export const DEFAULT_OFFICIAL_IMAGE_REGISTRY = "ghcr.io/neuro-oj";

export type OfficialJudgeImagePool = "oi-native" | "ai";
export type OfficialJudgeImageKind = "oi" | "evaluator" | "solution";

export interface OfficialJudgeImageSpec {
  readonly name:
    | "noj-oi-cpp"
    | "noj-evaluator-python"
    | "noj-solution-python"
    | "noj-solution-ai";
  readonly kind: OfficialJudgeImageKind;
  readonly pool: OfficialJudgeImagePool;
  readonly description: string;
}

export const OFFICIAL_JUDGE_IMAGES: readonly OfficialJudgeImageSpec[] = [
  {
    name: "noj-oi-cpp",
    kind: "oi",
    pool: "oi-native",
    description: "NOJ 官方 OI C/C++ 标准编译与评测运行时",
  },
  {
    name: "noj-evaluator-python",
    kind: "evaluator",
    pool: "ai",
    description: "NOJ 官方双容器 Evaluator Python 评测运行时",
  },
  {
    name: "noj-solution-python",
    kind: "solution",
    pool: "ai",
    description: "NOJ 官方双容器 Solution Python 标准运行时",
  },
  {
    name: "noj-solution-ai",
    kind: "solution",
    pool: "ai",
    description: "NOJ 官方双容器 Solution AI 科学计算运行时",
  },
] as const;

const OFFICIAL_IMAGE_BY_NAME = new Map<string, OfficialJudgeImageSpec>(
  OFFICIAL_JUDGE_IMAGES.map((spec) => [spec.name, spec]),
);

const STABLE_SEMVER_RE = /^v?\d+\.\d+\.\d+$/;
const PRERELEASE_TAG_RE =
  /(?:^|[-._])(rc|alpha|beta|dev|nightly|preview|pre)(?:[-._0-9]|$)/i;

/** 判断标签是否为严格正式版 SemVer（`vX.Y.Z` 或 `X.Y.Z`，不含任何 `-rc` 等预发布后缀）。 */
export function isStableReleaseTag(tag: string): boolean {
  const trimmed = tag.trim();
  return STABLE_SEMVER_RE.test(trimmed);
}

/** 判断标签是否显式为预发布 / RC 标签。 */
export function isPrereleaseTag(tag: string): boolean {
  const trimmed = tag.trim();
  return trimmed.includes("-") || PRERELEASE_TAG_RE.test(trimmed);
}

/** 规范化正式版标签为带 `v` 前缀形式（例如 `0.12.0` → `v0.12.0`）。 */
export function normalizeStableTag(tag: string): string {
  const trimmed = tag.trim();
  if (!isStableReleaseTag(trimmed)) {
    throw new Error(
      `评测镜像版本必须是正式发布版 SemVer（如 v0.12.0），不允许使用预发布/RC 标签：${tag}`,
    );
  }
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

/** 返回当前平台配置的官方镜像注册表前缀（默认 `ghcr.io/neuro-oj`）。 */
export function officialImageRegistry(): string {
  const raw = Deno.env.get("NOJ_JUDGE_IMAGE_REGISTRY")?.trim();
  return raw?.replace(/\/+$/, "") || DEFAULT_OFFICIAL_IMAGE_REGISTRY;
}

/**
 * 返回当前平台唯一允许的官方评测运行时镜像正式版标签。
 *
 * 仅由 `NOJ_OFFICIAL_IMAGE_VERSION` 单一环境变量控制（严格正式版 SemVer，禁止 `-rc`），
 * 与主站应用版本 `NOJ_VERSION` 完全解耦：
 * - 已设置 → 强制所有评测机具备该正式版官方运行时镜像；
 * - 未设置 → 返回 `null`（本地开发/测试环境使用本地构建的裸官方镜像名）。
 */
export function requiredOfficialImageVersion(): string | null {
  const explicit = Deno.env.get("NOJ_OFFICIAL_IMAGE_VERSION")?.trim();
  if (!explicit) return null;
  return normalizeStableTag(explicit);
}

/**
 * 返回预热过渡期预告的下一官方正式版评测镜像标签（`NOJ_NEXT_OFFICIAL_IMAGE_VERSION`）。
 *
 * - 若未设置或与当前 `requiredOfficialImageVersion()` 相同，返回 `null`；
 * - 必须是严格正式版 SemVer（禁止 `-rc` 等预发布标签），否则抛出配置错误。
 */
export function nextOfficialImageVersion(): string | null {
  const raw = Deno.env.get("NOJ_NEXT_OFFICIAL_IMAGE_VERSION")?.trim();
  if (!raw) return null;
  const normalized = normalizeStableTag(raw);
  const current = requiredOfficialImageVersion();
  if (current && normalized === current) return null;
  return normalized;
}

/** 返回预热过渡期的截止时间文本（`NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE`，如 `2026-12-05 23:59`）。 */
export function nextOfficialImageDeadline(): string | null {
  const raw = Deno.env.get("NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE")?.trim();
  return raw || null;
}

/**
 * 返回 `noj-judge` Agent 最低安全版本门槛（`NOJ_MIN_JUDGE_AGENT_VERSION`）。
 * 仅在发生破坏性协议变更或沙箱安全修复时配置，日常小版本升级不强制重启 Agent。
 */
export function minJudgeAgentVersion(): string | null {
  const raw = Deno.env.get("NOJ_MIN_JUDGE_AGENT_VERSION")?.trim();
  if (!raw) return null;
  return normalizeStableTag(raw).replace(/^v/, "");
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("-")[0] ?? "";
  const parts = cleaned.split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return [nums[0]!, nums[1]!, nums[2]!];
}

/** 判断 `current` 版本是否严格低于 `minimum`（无法解析时保守返回 false）。 */
export function isSemverOlder(
  current: string | null | undefined,
  minimum: string | null | undefined,
): boolean {
  if (!current || !minimum) return false;
  const cur = parseSemverTuple(current);
  const min = parseSemverTuple(minimum);
  if (!cur || !min) return false;
  for (let i = 0; i < 3; i++) {
    if (cur[i]! < min[i]!) return true;
    if (cur[i]! > min[i]!) return false;
  }
  return false;
}

export interface ParsedOfficialImage {
  spec: OfficialJudgeImageSpec;
  registry: string | null;
  tag: string | null;
}

/**
 * 解析并校验镜像引用是否符合 NOJ 官方标准：
 * - 必须是官方 4 镜像之一；
 * - 若带注册表前缀，必须与官方注册表一致；
 * - 严禁 `-rc` / 预发布标签或非法标签；
 * - 若平台已锁定 `requiredOfficialImageVersion()`，带标签时必须与该最新正式版一致。
 */
export function parseOfficialJudgeImage(
  rawImage: string,
  opts?: {
    registry?: string;
    requiredVersion?: string | null;
    /** 允许合法的历史稳定正式版标签（供已持久化题目引用规范化到当前运行时版本时使用）。 */
    allowHistoricalStableTag?: boolean;
  },
): ParsedOfficialImage | { error: string } {
  const trimmed = rawImage.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\0")) {
    return { error: "评测镜像名称非法" };
  }
  // 去掉可选 digest 段用于解析仓库与标签（若仅 digest 无非法仓库仍校验仓库名）
  const atIdx = trimmed.indexOf("@");
  const withoutDigest = atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed;

  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  const hasTag = lastColon > lastSlash;
  const repoPath = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest;
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) : null;

  const registry = lastSlash >= 0 ? repoPath.slice(0, lastSlash) : null;
  const baseName = lastSlash >= 0 ? repoPath.slice(lastSlash + 1) : repoPath;

  const spec = OFFICIAL_IMAGE_BY_NAME.get(baseName);
  if (!spec) {
    return {
      error: `仅允许使用 NOJ 官方发布的标准评测镜像（${
        OFFICIAL_JUDGE_IMAGES.map((s) => s.name).join("、")
      }），不允许使用非官方镜像：${trimmed}`,
    };
  }

  const expectedRegistry = (opts?.registry ?? officialImageRegistry()).replace(
    /\/+$/,
    "",
  );
  if (registry !== null && registry !== expectedRegistry) {
    return {
      error:
        `不允许使用非官方镜像仓库 "${registry}"，仅允许官方仓库 "${expectedRegistry}"`,
    };
  }

  const requiredVersion = opts?.requiredVersion !== undefined
    ? opts.requiredVersion
    : requiredOfficialImageVersion();

  if (tag !== null) {
    if (isPrereleaseTag(tag)) {
      return {
        error: `禁止使用预发布/RC 评测镜像标签 "${tag}"，仅允许最新正式版`,
      };
    }
    if (tag === "latest") {
      if (requiredVersion) {
        return {
          error:
            `生产环境禁止使用可变标签 "latest"，请使用官方最新正式版 "${requiredVersion}"`,
        };
      }
    } else if (!isStableReleaseTag(tag)) {
      return {
        error: `评测镜像标签 "${tag}" 不符合正式版 SemVer 规范（如 v0.12.0）`,
      };
    } else if (
      !opts?.allowHistoricalStableTag &&
      requiredVersion &&
      normalizeStableTag(tag) !== normalizeStableTag(requiredVersion)
    ) {
      return {
        error:
          `评测镜像版本 "${tag}" 与平台要求的最新正式版 "${requiredVersion}" 不一致`,
      };
    }
  }

  return { spec, registry, tag };
}

/** 构造规范化官方镜像引用：锁定正式版时输出 `<registry>/<name>:<version>`，本地无版本时保留逻辑名。 */
export function canonicalOfficialImageRef(
  name: OfficialJudgeImageSpec["name"],
  opts?: { registry?: string; requiredVersion?: string | null },
): string {
  const version = opts?.requiredVersion !== undefined
    ? opts.requiredVersion
    : requiredOfficialImageVersion();
  const registry = (opts?.registry ?? officialImageRegistry()).replace(
    /\/+$/,
    "",
  );
  if (version) {
    return `${registry}/${name}:${normalizeStableTag(version)}`;
  }
  return name;
}

/** 返回指定资源池所需的全部官方镜像规范列表。 */
export function officialImagesForPool(
  pool: OfficialJudgeImagePool,
): OfficialJudgeImageSpec[] {
  return OFFICIAL_JUDGE_IMAGES.filter((spec) => spec.pool === pool);
}

/**
 * 将已持久化的官方镜像引用规范化为当前平台要求的最新正式版引用。
 *
 * - 对官方 4 镜像的裸名或合法历史稳定版（如旧题保存的 `v0.11.0`）统一重写为当前 `requiredVersion`；
 * - 对非官方镜像、错误仓库、`-rc`、`latest` 或非法标签原样返回，交由后续准入校验明确拒绝。
 */
export function canonicalizeStoredOfficialImageRef(
  rawImage: string,
  opts?: { registry?: string; requiredVersion?: string | null },
): string {
  const version = opts?.requiredVersion !== undefined
    ? opts.requiredVersion
    : requiredOfficialImageVersion();
  if (!version) return rawImage;
  const parsed = parseOfficialJudgeImage(rawImage, {
    registry: opts?.registry,
    requiredVersion: version,
    allowHistoricalStableTag: true,
  });
  if ("error" in parsed) return rawImage;
  return canonicalOfficialImageRef(parsed.spec.name, {
    registry: opts?.registry,
    requiredVersion: version,
  });
}

/**
 * 将双容器 runtime_config 中的官方镜像引用规范化为当前平台唯一允许的最新正式版引用。
 * 若平台未锁定正式版（本地开发/测试），保持原样。
 */
export function canonicalizeRuntimeConfigImages<
  T extends Record<string, unknown>,
>(
  runtimeConfig: T,
  opts?: { registry?: string; requiredVersion?: string | null },
): T {
  const version = opts?.requiredVersion !== undefined
    ? opts.requiredVersion
    : requiredOfficialImageVersion();
  if (!version || "subtasks" in runtimeConfig) {
    return runtimeConfig;
  }
  const cloned = structuredClone(runtimeConfig) as Record<string, unknown>;
  for (const key of ["evaluator", "solution"] as const) {
    const part = cloned[key] as { image?: string } | undefined;
    if (!part?.image) continue;
    part.image = canonicalizeStoredOfficialImageRef(part.image, {
      registry: opts?.registry,
      requiredVersion: version,
    });
  }
  return cloned as T;
}

/** 根据任务类型/runtime_config 推导执行该任务所需的官方镜像逻辑名集合。 */
export function requiredImageNamesForTask(
  runtimeConfig: Record<string, unknown>,
): OfficialJudgeImageSpec["name"][] {
  if ("subtasks" in runtimeConfig) {
    return ["noj-oi-cpp"];
  }
  const names = new Set<OfficialJudgeImageSpec["name"]>();
  const evaluator = runtimeConfig.evaluator as { image?: string } | undefined;
  if (evaluator?.image) {
    const parsed = parseOfficialJudgeImage(evaluator.image, {
      requiredVersion: null,
    });
    if (!("error" in parsed)) names.add(parsed.spec.name);
  }
  const solution = runtimeConfig.solution as { image?: string } | undefined;
  if (solution?.image) {
    const parsed = parseOfficialJudgeImage(solution.image, {
      requiredVersion: null,
    });
    if (!("error" in parsed)) names.add(parsed.spec.name);
  }
  return [...names];
}

export interface NodeOfficialImageReport {
  /** 镜像逻辑名（如 `noj-oi-cpp`）→ 本地 Docker daemon 上匹配到的 RepoTags 列表。 */
  tagsByName: Record<string, string[]>;
}

export interface ImageComplianceItem {
  name: OfficialJudgeImageSpec["name"];
  pool: OfficialJudgeImagePool;
  requiredRef: string;
  status: "ready" | "missing" | "outdated";
  localTags: string[];
  pullCommand: string | null;
  /** 若平台处于预热过渡期，标记该镜像是否已提前拉取好下一正式版。 */
  nextRef?: string | null;
  nextReady?: boolean;
  nextPullCommand?: string | null;
}

export interface NodeImageComplianceReport {
  requiredVersion: string | null;
  nextVersion: string | null;
  nextDeadline: string | null;
  readyPools: OfficialJudgeImagePool[];
  /** 已提前拉取完成 `nextVersion` 的资源池（过渡期用于展示「已预拉就绪 ✓」）。 */
  warmupReadyPools: OfficialJudgeImagePool[];
  items: ImageComplianceItem[];
  /** 将所有当前缺失/过时镜像合并为一条可直接粘贴执行的 `docker pull` 命令。 */
  combinedPullCommand: string | null;
  /** 预热过渡期内将尚未预拉的新版镜像合并为一条 `docker pull` 命令。 */
  combinedWarmupPullCommand: string | null;
  /** 节点本地保留的旧版本官方镜像标签，升级完成后可通过 `docker rmi` 安全清理。 */
  obsoleteLocalRefs: string[];
  /** 平台要求的最低 `noj-judge` Agent 版本（留空表示不强制升级 Agent）。 */
  minAgentVersion: string | null;
  /** 当前节点 Agent 版本是否低于最低安全门槛。 */
  agentUpdateRequired: boolean;
}

/**
 * 校验外部评测机上报的本地官方镜像清单是否满足当前平台最新正式版要求，
 * 并计算预热过渡期就绪度、合并拉取命令、可清理旧镜像与 Agent 最低版本检查。
 */
export function evaluateNodeImageCompliance(
  reportedTagsByName: Record<string, string[]> | undefined,
  enabledPools: readonly OfficialJudgeImagePool[],
  opts?: {
    registry?: string;
    requiredVersion?: string | null;
    nextVersion?: string | null;
    nextDeadline?: string | null;
    minAgentVersion?: string | null;
    judgeVersion?: string | null;
  },
): NodeImageComplianceReport {
  const version = opts?.requiredVersion !== undefined
    ? opts.requiredVersion
    : requiredOfficialImageVersion();
  const nextVer = opts?.nextVersion !== undefined
    ? opts.nextVersion
    : nextOfficialImageVersion();
  const effectiveNextVer = nextVer && nextVer !== version ? nextVer : null;
  const deadline = effectiveNextVer
    ? (opts?.nextDeadline !== undefined
      ? opts.nextDeadline
      : nextOfficialImageDeadline())
    : null;
  const minAgent = opts?.minAgentVersion !== undefined
    ? opts.minAgentVersion
    : minJudgeAgentVersion();
  const registry = (opts?.registry ?? officialImageRegistry()).replace(
    /\/+$/,
    "",
  );
  const items: ImageComplianceItem[] = [];
  const obsoleteRefs = new Set<string>();

  const matchesStableVersion = (
    rawTag: string,
    expectedName: OfficialJudgeImageSpec["name"],
    targetVersion: string | null,
  ): boolean => {
    const parsed = parseOfficialJudgeImage(rawTag, {
      registry,
      requiredVersion: targetVersion,
    });
    if ("error" in parsed) return false;
    if (parsed.spec.name !== expectedName) return false;
    if (targetVersion) {
      return (
        parsed.tag !== null &&
        isStableReleaseTag(parsed.tag) &&
        normalizeStableTag(parsed.tag) === normalizeStableTag(targetVersion)
      );
    }
    return true;
  };

  for (const spec of OFFICIAL_JUDGE_IMAGES) {
    if (!enabledPools.includes(spec.pool)) continue;
    const rawTags = reportedTagsByName?.[spec.name];
    const localTags = Array.isArray(rawTags)
      ? rawTags.filter(
        (t): t is string => typeof t === "string" && t.trim().length > 0,
      )
      : [];
    const requiredRef = canonicalOfficialImageRef(spec.name, {
      registry,
      requiredVersion: version,
    });

    let status: "ready" | "missing" | "outdated" = "missing";
    if (localTags.length > 0) {
      const matched = localTags.some((rawTag) =>
        matchesStableVersion(rawTag, spec.name, version)
      );
      status = matched ? "ready" : "outdated";
    }

    const nextRef = effectiveNextVer
      ? canonicalOfficialImageRef(spec.name, {
        registry,
        requiredVersion: effectiveNextVer,
      })
      : null;
    const nextReady = effectiveNextVer
      ? localTags.some((rawTag) =>
        matchesStableVersion(rawTag, spec.name, effectiveNextVer)
      )
      : false;

    // 识别可安全清理的旧版官方镜像：既不是当前锁定版，也不是预告的下一版
    if (version) {
      for (const rawTag of localTags) {
        if (matchesStableVersion(rawTag, spec.name, version)) continue;
        if (
          effectiveNextVer &&
          matchesStableVersion(rawTag, spec.name, effectiveNextVer)
        ) {
          continue;
        }
        obsoleteRefs.add(rawTag);
      }
    }

    items.push({
      name: spec.name,
      pool: spec.pool,
      requiredRef,
      status,
      localTags,
      pullCommand: status === "ready" ? null : `docker pull ${requiredRef}`,
      nextRef,
      nextReady: effectiveNextVer ? nextReady : undefined,
      nextPullCommand: nextRef && !nextReady ? `docker pull ${nextRef}` : null,
    });
  }

  const readyPools: OfficialJudgeImagePool[] = [];
  const warmupReadyPools: OfficialJudgeImagePool[] = [];
  for (const pool of enabledPools) {
    const poolItems = items.filter((item) => item.pool === pool);
    if (
      poolItems.length > 0 &&
      poolItems.every((item) => item.status === "ready")
    ) {
      readyPools.push(pool);
    }
    if (
      effectiveNextVer &&
      poolItems.length > 0 &&
      poolItems.every((item) => item.nextReady === true)
    ) {
      warmupReadyPools.push(pool);
    }
  }

  const missingPulls = items
    .map((item) => item.pullCommand)
    .filter((cmd): cmd is string => Boolean(cmd));
  const warmupPulls = items
    .map((item) => item.nextPullCommand)
    .filter((cmd): cmd is string => Boolean(cmd));

  return {
    requiredVersion: version,
    nextVersion: effectiveNextVer,
    nextDeadline: deadline,
    readyPools,
    warmupReadyPools,
    items,
    combinedPullCommand: missingPulls.length > 0
      ? missingPulls.join(" && ")
      : null,
    combinedWarmupPullCommand: warmupPulls.length > 0
      ? warmupPulls.join(" && ")
      : null,
    obsoleteLocalRefs: [...obsoleteRefs].sort(),
    minAgentVersion: minAgent,
    agentUpdateRequired: isSemverOlder(opts?.judgeVersion, minAgent),
  };
}
