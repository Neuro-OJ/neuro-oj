import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import {
  getRedis,
  resetRedisForTest,
} from "../../../../shared/mq/connection.ts";
import { migratePoolJudgeQueues } from "../../mq/pool-judge-queue.ts";
import { startFakeRedis } from "./_setup.ts";
import fixture from "../../../../../../noj-tests/fixtures/judge-task.contract.json" with {
  type: "json",
};
import oiFixture from "../../../../../../noj-tests/fixtures/judge-task-oi.contract.json" with {
  type: "json",
};

// 使用启动时配置的专用 Redis；其他 MQ 用例会临时替换环境变量。
const testRedis = Deno.env.get("NOJ_TEST_SCHEDULING_REDIS_URL") ??
  Deno.env.get("REDIS_URL");
Deno.test({
  name: "资源池迁移：排空保护、原子搬运、优先级、死信及幂等",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const previousRedisUrl = Deno.env.get("REDIS_URL");
    // CI 使用真实 Redis 验证 Lua；离线模式执行相同搬运契约，绝不静默跳过。
    const fake = testRedis ? undefined : startFakeRedis();
    let redis: ReturnType<typeof getRedis> | undefined;
    let keys: string[] = [];
    try {
      resetRedisForTest();
      Deno.env.set("REDIS_URL", testRedis ?? fake!.url);
      redis = getRedis();
      await redis.connect();
      const prefix = `noj:test:pool-migration:${crypto.randomUUID()}`;
      keys = [
        prefix,
        `${prefix}:processing`,
        `${prefix}:high`,
        `${prefix}:medium`,
        `${prefix}:low`,
        `${prefix}:dead`,
        `${prefix}:layout`,
        `${prefix}:pool-migration-lock`,
        `${prefix}:ai:high`,
        `${prefix}:oi-native:medium`,
        `${prefix}:oi-native:high`,
        `${prefix}:oi-wasm:high`,
        `${prefix}:oi-wasm:high:processing`,
      ];
      await redis.lpush(`${prefix}:processing`, "claimed");
      await assertRejects(
        () => migratePoolJudgeQueues(prefix),
        Error,
        "尚未排空",
      );
      await redis.del(`${prefix}:processing`);
      await redis.lpush(`${prefix}:oi-wasm:high:processing`, "claimed-wasm");
      await assertRejects(
        () => migratePoolJudgeQueues(prefix),
        Error,
        "尚未排空",
      );
      await redis.del(`${prefix}:oi-wasm:high:processing`);
      await redis.lpush(
        prefix,
        JSON.stringify({ ...fixture, priority: "high", run_id: "original" }),
      );
      await redis.lpush(
        `${prefix}:medium`,
        JSON.stringify({ ...oiFixture, priority: undefined }),
      );
      // 模拟旧版 oi-wasm 队列中累计 65s 总时限的历史 WASM 任务，应完整迁入 oi-native
      await redis.lpush(
        `${prefix}:oi-wasm:high`,
        JSON.stringify({
          ...oiFixture,
          priority: "high",
          resource_pool: "oi-wasm",
          runtime_config: {
            ...oiFixture.runtime_config,
            backend: "wasm",
            subtasks: [
              {
                id: "all",
                score: 100,
                cases: Array.from({ length: 65 }, (_, i) => ({
                  input: `testdata/${i + 1}.in`,
                  output: `testdata/${i + 1}.out`,
                })),
              },
            ],
          },
        }),
      );
      await redis.lpush(prefix, "invalid JSON");
      await migratePoolJudgeQueues(prefix);
      const ai = JSON.parse(
        (await redis.lrange(`${prefix}:ai:high`, 0, -1))[0],
      );
      assertEquals(ai.resource_pool, "ai");
      assertEquals(ai.scheduling_version, 1);
      assertEquals(ai.run_id, "original");
      assertEquals(await redis.llen(`${prefix}:oi-native:medium`), 1);
      assertEquals(await redis.llen(`${prefix}:oi-wasm:high`), 0);
      assertEquals(await redis.llen(`${prefix}:oi-native:high`), 1);
      const migratedWasm = JSON.parse(
        (await redis.lrange(`${prefix}:oi-native:high`, 0, -1))[0],
      );
      assertEquals(migratedWasm.resource_pool, "oi-native");
      assertEquals(migratedWasm.runtime_config.backend, "native");
      assertEquals(await redis.lrange(`${prefix}:dead`, 0, -1), [
        "invalid JSON",
      ]);
      assertEquals(await redis.get(`${prefix}:layout`), "pools");
      await migratePoolJudgeQueues(prefix);
      assertEquals(await redis.llen(`${prefix}:ai:high`), 1);
      assertEquals(await redis.llen(prefix), 0);
    } finally {
      try {
        if (redis) {
          for (const key of keys) await redis.del(key);
        }
      } finally {
        try {
          resetRedisForTest();
        } finally {
          try {
            if (previousRedisUrl === undefined) Deno.env.delete("REDIS_URL");
            else Deno.env.set("REDIS_URL", previousRedisUrl);
          } finally {
            await fake?.stop();
          }
        }
      }
    }
  },
});
