import type { UserActor } from "../../access/contracts/actor.ts";
import { ValidationError } from "../../../shared/base/errors.ts";
import {
  canonicalOfficialImageRef,
  OFFICIAL_JUDGE_IMAGES,
  parseOfficialJudgeImage,
  requiredOfficialImageVersion,
} from "../../../shared/judge/official-images.ts";
import { type JudgeImageKind } from "../types/judge-images.ts";
import type {
  CreateJudgeImageInput,
  JudgeImageResponse,
  UpdateJudgeImageInput,
} from "../types/judge-images.ts";

const OFFICIAL_CATALOG_TIMESTAMP = "2026-11-28T00:00:00.000Z";

function officialCatalogEntries(): JudgeImageResponse[] {
  const version = requiredOfficialImageVersion();
  return OFFICIAL_JUDGE_IMAGES.filter(
    (spec) => spec.kind === "evaluator" || spec.kind === "solution",
  ).map((spec) => ({
    id: `official:${spec.name}`,
    image: canonicalOfficialImageRef(spec.name, { requiredVersion: version }),
    mode: "exact",
    kind: spec.kind as JudgeImageKind,
    description: version
      ? `${spec.description}（当前要求正式版：${version}）`
      : spec.description,
    created_at: OFFICIAL_CATALOG_TIMESTAMP,
    updated_at: OFFICIAL_CATALOG_TIMESTAMP,
  }));
}

/**
 * 获取官方标准评测镜像清单（只读，不含非官方或预发布镜像）。
 */
export function listJudgeImages(): Promise<JudgeImageResponse[]> {
  return Promise.resolve(officialCatalogEntries());
}

/**
 * 按 kind 过滤官方标准评测镜像。
 */
export async function listJudgeImagesByKind(
  kind: JudgeImageKind,
): Promise<JudgeImageResponse[]> {
  const all = await listJudgeImages();
  return all.filter((img) => img.kind === kind);
}

/** 禁止通过管理端注册自定义或非官方评测镜像。 */
export function createJudgeImage(
  _input: CreateJudgeImageInput,
  actor: UserActor,
): Promise<JudgeImageResponse> {
  void actor;
  return Promise.reject(
    new ValidationError(
      "平台仅允许使用 NOJ 官方发布的最新正式版评测镜像，禁止新增非官方或自定义镜像",
    ),
  );
}

/** 禁止通过管理端修改官方标准评测镜像清单。 */
export function updateJudgeImage(
  _id: string,
  _input: UpdateJudgeImageInput,
  actor: UserActor,
): Promise<JudgeImageResponse> {
  void actor;
  return Promise.reject(
    new ValidationError(
      "NOJ 官方评测镜像清单为只读，无法手工修改镜像版本或添加非官方镜像",
    ),
  );
}

/** 禁止删除官方标准评测镜像条目。 */
export function deleteJudgeImage(
  _id: string,
  actor: UserActor,
): Promise<void> {
  void actor;
  return Promise.reject(
    new ValidationError("NOJ 官方评测镜像清单为只读，不可删除"),
  );
}

/**
 * 校验镜像是否属于 NOJ 官方 4 个标准评测镜像的最新正式版（禁止非官方与 RC 标签）。
 */
export function validateJudgeImage(image: string): Promise<boolean> {
  const parsed = parseOfficialJudgeImage(image);
  if ("error" in parsed) {
    return Promise.reject(new ValidationError(parsed.error));
  }
  return Promise.resolve(true);
}

/**
 * 校验官方评测镜像 + kind（evaluator / solution）组合。
 */
export function validateJudgeImageWithKind(
  image: string,
  expectedKind: JudgeImageKind,
): Promise<boolean> {
  const parsed = parseOfficialJudgeImage(image);
  if ("error" in parsed) {
    return Promise.reject(new ValidationError(parsed.error));
  }
  if (parsed.spec.kind !== expectedKind) {
    return Promise.reject(
      new ValidationError(
        `评测镜像 '${image}' 类型为 ${parsed.spec.kind}，不能用作 ${expectedKind}`,
      ),
    );
  }
  return Promise.resolve(true);
}
