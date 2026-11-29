import { assertEquals, assertThrows } from "jsr:@std/assert@^1";
import {
  canonicalizeRuntimeConfigImages,
  canonicalizeStoredOfficialImageRef,
  canonicalOfficialImageRef,
  evaluateNodeImageCompliance,
  isPrereleaseTag,
  isStableReleaseTag,
  normalizeStableTag,
  officialImageRegistry,
  parseOfficialJudgeImage,
  requiredOfficialImageVersion,
} from "./official-images.ts";

Deno.test("official-images: 严格正式版 SemVer 校验与 RC 拒绝", () => {
  assertEquals(isStableReleaseTag("v0.12.0"), true);
  assertEquals(isStableReleaseTag("0.12.0"), true);
  assertEquals(isStableReleaseTag("v0.12.0-rc.1"), false);
  assertEquals(isStableReleaseTag("latest"), false);

  assertEquals(isPrereleaseTag("v0.12.0-rc.1"), true);
  assertEquals(isPrereleaseTag("v0.12.0-beta.2"), true);
  assertEquals(isPrereleaseTag("v0.12.0"), false);

  assertEquals(normalizeStableTag("0.12.0"), "v0.12.0");
  assertThrows(() => normalizeStableTag("v0.12.0-rc.1"));
});

Deno.test("official-images: 仅允许官方 4 镜像与最新正式版", () => {
  const ok = parseOfficialJudgeImage(
    "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0",
    { requiredVersion: "v0.12.0" },
  );
  assertEquals("error" in ok, false);

  const bareOk = parseOfficialJudgeImage("noj-solution-ai", {
    requiredVersion: "v0.12.0",
  });
  assertEquals("error" in bareOk, false);

  // 拒绝非官方镜像与第三方仓库
  assertEquals(
    "error" in parseOfficialJudgeImage("python:3.12", {
      requiredVersion: "v0.12.0",
    }),
    true,
  );
  assertEquals(
    "error" in parseOfficialJudgeImage("noj-judge-python", {
      requiredVersion: "v0.12.0",
    }),
    true,
  );
  assertEquals(
    "error" in parseOfficialJudgeImage(
      "evil.example/noj-evaluator-python:v0.12.0",
      { requiredVersion: "v0.12.0" },
    ),
    true,
  );

  // 拒绝 RC、latest 与旧版本
  assertEquals(
    "error" in parseOfficialJudgeImage(
      "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0-rc.1",
      { requiredVersion: "v0.12.0" },
    ),
    true,
  );
  assertEquals(
    "error" in parseOfficialJudgeImage(
      "ghcr.io/neuro-oj/noj-evaluator-python:latest",
      { requiredVersion: "v0.12.0" },
    ),
    true,
  );
  assertEquals(
    "error" in parseOfficialJudgeImage(
      "ghcr.io/neuro-oj/noj-evaluator-python:v0.11.0",
      { requiredVersion: "v0.12.0" },
    ),
    true,
  );
});

Deno.test("official-images: 外部节点本地镜像合规性检测与手动拉取提示", () => {
  const report = evaluateNodeImageCompliance(
    {
      "noj-oi-cpp": ["ghcr.io/neuro-oj/noj-oi-cpp:v0.12.0"],
      "noj-evaluator-python": [
        "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0-rc.1",
      ],
      "noj-solution-python": ["ghcr.io/neuro-oj/noj-solution-python:v0.11.0"],
    },
    ["oi-native", "ai"],
    { requiredVersion: "v0.12.0" },
  );

  assertEquals(report.readyPools, ["oi-native"]);
  const byName = new Map(report.items.map((i) => [i.name, i]));
  assertEquals(byName.get("noj-oi-cpp")?.status, "ready");
  assertEquals(byName.get("noj-oi-cpp")?.pullCommand, null);
  assertEquals(byName.get("noj-evaluator-python")?.status, "outdated");
  assertEquals(
    byName.get("noj-evaluator-python")?.pullCommand,
    "docker pull ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0",
  );
  assertEquals(byName.get("noj-solution-python")?.status, "outdated");
  assertEquals(byName.get("noj-solution-ai")?.status, "missing");
  assertEquals(
    canonicalOfficialImageRef("noj-oi-cpp", { requiredVersion: "v0.12.0" }),
    "ghcr.io/neuro-oj/noj-oi-cpp:v0.12.0",
  );
  assertEquals(
    report.combinedPullCommand,
    "docker pull ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0 && docker pull ghcr.io/neuro-oj/noj-solution-python:v0.12.0 && docker pull ghcr.io/neuro-oj/noj-solution-ai:v0.12.0",
  );
  assertEquals(report.obsoleteLocalRefs, [
    "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0-rc.1",
    "ghcr.io/neuro-oj/noj-solution-python:v0.11.0",
  ]);
});

Deno.test("official-images: 两阶段预热过渡期与 Agent 最低版本检查", () => {
  const warming = evaluateNodeImageCompliance(
    {
      "noj-oi-cpp": [
        "ghcr.io/neuro-oj/noj-oi-cpp:v0.11.0",
        "ghcr.io/neuro-oj/noj-oi-cpp:v0.12.0",
        "ghcr.io/neuro-oj/noj-oi-cpp:v0.10.0",
      ],
    },
    ["oi-native"],
    {
      requiredVersion: "v0.11.0",
      nextVersion: "v0.12.0",
      nextDeadline: "2026-12-05 23:59",
      minAgentVersion: "0.12.0",
      judgeVersion: "0.11.0",
    },
  );
  assertEquals(warming.readyPools, ["oi-native"]);
  assertEquals(warming.warmupReadyPools, ["oi-native"]);
  assertEquals(warming.combinedPullCommand, null);
  assertEquals(warming.combinedWarmupPullCommand, null);
  assertEquals(warming.obsoleteLocalRefs, [
    "ghcr.io/neuro-oj/noj-oi-cpp:v0.10.0",
  ]);
  assertEquals(warming.agentUpdateRequired, true);

  const pendingWarmup = evaluateNodeImageCompliance(
    {
      "noj-oi-cpp": ["ghcr.io/neuro-oj/noj-oi-cpp:v0.11.0"],
    },
    ["oi-native"],
    {
      requiredVersion: "v0.11.0",
      nextVersion: "v0.12.0",
      nextDeadline: "2026-12-05 23:59",
      minAgentVersion: "0.11.0",
      judgeVersion: "0.11.0",
    },
  );
  assertEquals(pendingWarmup.readyPools, ["oi-native"]);
  assertEquals(pendingWarmup.warmupReadyPools, []);
  assertEquals(
    pendingWarmup.combinedWarmupPullCommand,
    "docker pull ghcr.io/neuro-oj/noj-oi-cpp:v0.12.0",
  );
  assertEquals(pendingWarmup.agentUpdateRequired, false);
});

Deno.test("official-images: 仅由 NOJ_OFFICIAL_IMAGE_VERSION 控制，与 NOJ_VERSION 解耦", () => {
  const keys = [
    "NOJ_OFFICIAL_IMAGE_VERSION",
    "NOJ_VERSION",
    "NOJ_JUDGE_IMAGE_REGISTRY",
  ] as const;
  const saved = new Map<string, string | undefined>(
    keys.map((k) => [k, Deno.env.get(k)]),
  );
  try {
    for (const k of keys) Deno.env.delete(k);
    assertEquals(requiredOfficialImageVersion(), null);
    assertEquals(officialImageRegistry(), "ghcr.io/neuro-oj");

    // 仅注入 NOJ_VERSION（无论正式版或 RC）均不得隐式改变运行时镜像版本要求
    Deno.env.set("NOJ_VERSION", "v0.12.1");
    assertEquals(requiredOfficialImageVersion(), null);
    Deno.env.set("NOJ_VERSION", "v0.13.0-rc.1");
    assertEquals(requiredOfficialImageVersion(), null);

    // 仅显式 NOJ_OFFICIAL_IMAGE_VERSION 钉死正式运行时版本
    Deno.env.set("NOJ_OFFICIAL_IMAGE_VERSION", "0.12.0");
    assertEquals(requiredOfficialImageVersion(), "v0.12.0");

    // 注册表读 NOJ_JUDGE_IMAGE_REGISTRY 并去除尾斜杠
    Deno.env.set("NOJ_JUDGE_IMAGE_REGISTRY", "registry.example/b/");
    assertEquals(officialImageRegistry(), "registry.example/b");
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

Deno.test("official-images: 运行时升号后将存量题目历史官方镜像归一化到当前版本，同时继续拦截非法镜像", () => {
  // 合法的历史稳定官方镜像与裸逻辑名均被重写为当前要求正式版
  assertEquals(
    canonicalizeStoredOfficialImageRef(
      "ghcr.io/neuro-oj/noj-evaluator-python:v0.11.0",
      { requiredVersion: "v0.12.0" },
    ),
    "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0",
  );
  assertEquals(
    canonicalizeStoredOfficialImageRef("noj-solution-ai", {
      requiredVersion: "v0.12.0",
    }),
    "ghcr.io/neuro-oj/noj-solution-ai:v0.12.0",
  );

  // RC、latest、第三方仓库与非官方镜像不得被改写，留给准入校验明确拒绝
  assertEquals(
    canonicalizeStoredOfficialImageRef(
      "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0-rc.1",
      { requiredVersion: "v0.12.0" },
    ),
    "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0-rc.1",
  );
  assertEquals(
    canonicalizeStoredOfficialImageRef(
      "ghcr.io/neuro-oj/noj-evaluator-python:latest",
      { requiredVersion: "v0.12.0" },
    ),
    "ghcr.io/neuro-oj/noj-evaluator-python:latest",
  );
  assertEquals(
    canonicalizeStoredOfficialImageRef(
      "evil.example/noj-evaluator-python:v0.11.0",
      { requiredVersion: "v0.12.0" },
    ),
    "evil.example/noj-evaluator-python:v0.11.0",
  );

  // 双容器 runtime_config 整体归一化
  const normalized = canonicalizeRuntimeConfigImages(
    {
      evaluator: { image: "ghcr.io/neuro-oj/noj-evaluator-python:v0.11.0" },
      solution: { image: "ghcr.io/neuro-oj/noj-solution-python:v0.10.5" },
    },
    { requiredVersion: "v0.12.0" },
  );
  assertEquals(
    normalized.evaluator.image,
    "ghcr.io/neuro-oj/noj-evaluator-python:v0.12.0",
  );
  assertEquals(
    normalized.solution.image,
    "ghcr.io/neuro-oj/noj-solution-python:v0.12.0",
  );
});
