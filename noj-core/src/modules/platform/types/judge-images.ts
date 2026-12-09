/** Judge 镜像白名单的 platform-owned 合同；不依赖 problems 业务模块。 */
export const JUDGE_IMAGE_KINDS = ["evaluator", "solution"] as const;
export type JudgeImageKind = typeof JUDGE_IMAGE_KINDS[number];

export function isValidJudgeImageKind(value: string): value is JudgeImageKind {
  return JUDGE_IMAGE_KINDS.includes(value as JudgeImageKind);
}

export interface CreateJudgeImageInput {
  image: string;
  mode: "exact" | "all_versions";
  kind: JudgeImageKind;
  description?: string;
}

export interface UpdateJudgeImageInput {
  image?: string;
  mode?: "exact" | "all_versions";
  kind?: JudgeImageKind;
  description?: string;
}

export interface JudgeImageResponse {
  id: string;
  image: string;
  mode: string;
  kind: JudgeImageKind;
  description: string;
  created_at: string;
  updated_at: string;
}

function stripImageTag(name: string): string {
  const lastSlash = name.lastIndexOf("/");
  const lastColon = name.lastIndexOf(":");
  return lastColon > lastSlash ? name.slice(0, lastColon) : name;
}

/** 解析后的镜像引用。 */
export interface ParsedImageRef {
  /** 不含 tag/digest 的 repository 路径 */
  repository: string;
  /** tag（无则 null） */
  tag: string | null;
  /** digest（形如 `sha256:...`，无则 null） */
  digest: string | null;
}

/**
 * 解析 Docker 镜像引用为 repository / tag / digest。
 *
 * 支持 `repo`、`repo:tag`、`repo@sha256:...`、`registry:5000/repo:tag@sha256:...`。
 */
export function parseImageRef(image: string): ParsedImageRef {
  const trimmed = image.trim();
  let rest = trimmed;
  let digest: string | null = null;
  const at = trimmed.lastIndexOf("@");
  if (at >= 0) {
    rest = trimmed.slice(0, at);
    digest = trimmed.slice(at + 1);
  }
  const lastSlash = rest.lastIndexOf("/");
  const lastColon = rest.lastIndexOf(":");
  let tag: string | null = null;
  let repository = rest;
  // 冒号在最后一个斜杠之后才是 tag 分隔符（否则是 registry 端口）
  if (lastColon > lastSlash) {
    tag = rest.slice(lastColon + 1);
    repository = rest.slice(0, lastColon);
  }
  return { repository, tag, digest };
}

/** exact 比较完整引用；all_versions 比较 repository，并严格比较已登记 digest。 */
export function isImageInWhitelist(
  image: string,
  whitelist: { image: string; mode: string }[],
): boolean {
  for (const entry of whitelist) {
    if (entry.mode === "exact") {
      if (image === entry.image) return true;
      continue;
    }
    if (entry.mode !== "all_versions") continue;
    const expected = parseImageRef(entry.image);
    const actual = parseImageRef(image);
    if (expected.repository !== actual.repository) continue;
    if (expected.digest) {
      if (actual.digest === expected.digest) return true;
      continue;
    }
    if (stripImageTag(image) === stripImageTag(entry.image)) return true;
  }
  return false;
}
