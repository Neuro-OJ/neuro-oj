/**
 * 官方标准评测镜像目录与校验服务层测试。
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import {
  createJudgeImage,
  deleteJudgeImage,
  listJudgeImages,
  updateJudgeImage,
  validateJudgeImage,
  validateJudgeImageWithKind,
} from "../../system/index.ts";
import { userActorFromAuthenticatedId } from "../../../access/contracts/actor.ts";
import { ValidationError } from "../../../../shared/base/errors.ts";

const TEST_ACTOR = userActorFromAuthenticatedId("judge-images-test-admin");

Deno.test("judge-images service: listJudgeImages 只返回官方双容器标准镜像", async () => {
  const items = await listJudgeImages();
  assertEquals(items.length, 3);
  assertEquals(
    items.some((i) => i.image.includes("noj-evaluator-python")),
    true,
  );
  assertEquals(
    items.some((i) => i.image.includes("noj-solution-python")),
    true,
  );
  assertEquals(
    items.some((i) => i.image.includes("noj-solution-ai")),
    true,
  );
  assertEquals(
    items.some((i) => i.image.includes("noj-judge-python")),
    false,
  );
});

Deno.test("judge-images service: 禁止新增、修改或删除自定义/非官方镜像", async () => {
  await assertRejects(
    () =>
      createJudgeImage({
        image: "custom-image:latest",
        mode: "exact",
        kind: "evaluator",
      }, TEST_ACTOR),
    ValidationError,
  );
  await assertRejects(
    () =>
      updateJudgeImage("official:noj-evaluator-python", {
        description: "modified",
      }, TEST_ACTOR),
    ValidationError,
  );
  await assertRejects(
    () => deleteJudgeImage("official:noj-evaluator-python", TEST_ACTOR),
    ValidationError,
  );
});

Deno.test("judge-images service: validateJudgeImage 仅允许官方最新正式版且拒绝 RC 与非官方", async () => {
  const prev = Deno.env.get("NOJ_OFFICIAL_JUDGE_IMAGE_VERSION");
  Deno.env.set("NOJ_OFFICIAL_JUDGE_IMAGE_VERSION", "v0.12.0");
  try {
    assertEquals(
      await validateJudgeImage("ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0"),
      true,
    );
    assertEquals(
      await validateJudgeImageWithKind("noj-solution-ai", "solution"),
      true,
    );
    await assertRejects(
      () => validateJudgeImageWithKind("noj-solution-ai", "evaluator"),
      ValidationError,
    );
    await assertRejects(
      () =>
        validateJudgeImage(
          "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0-rc.1",
        ),
      ValidationError,
    );
    await assertRejects(
      () => validateJudgeImage("noj-judge-python"),
      ValidationError,
    );
    await assertRejects(
      () => validateJudgeImage("evil.example/noj-evaluator-python:v0.12.0"),
      ValidationError,
    );
  } finally {
    if (prev === undefined) {
      Deno.env.delete("NOJ_OFFICIAL_JUDGE_IMAGE_VERSION");
    } else {
      Deno.env.set("NOJ_OFFICIAL_JUDGE_IMAGE_VERSION", prev);
    }
  }
});
