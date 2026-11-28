import { createObservabilityRegistry } from "../../../../shared/observability/registry.ts";
import {
  emptyJudgeSnapshot,
  readJudgeHeartbeats,
  readJudgeNodeReports,
  registerJudgeHeartbeatProvider,
} from "../services/judge-heartbeat.ts";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

interface FakeRedis {
  scan(
    cursor: string | number,
    ...args: (string | number)[]
  ): Promise<[string, string[]]>;
  get(key: string): Promise<string | null>;
}

Deno.test("judge-heartbeat: 聚合有效节点心跳并忽略 malformed", async () => {
  const redis: FakeRedis = {
    scan: () =>
      Promise.resolve(
        ["0", ["noj:judge_node:hb:node-1", "noj:judge_node:hb:bad"]] as [
          string,
          string[],
        ],
      ),
    get: (key) => {
      if (key === "noj:judge_node:hb:node-1") {
        return Promise.resolve(JSON.stringify({
          judge_version: "0.11.0",
          active_tasks: 2,
          max_concurrent: 4,
          completed_tasks_total: 10,
          failed_tasks_total: 1,
          orphan_containers: 0,
          cache_items: 3,
          cache_bytes: 1024,
          work_dir_bytes: 2048,
          updated_at_ms: Date.now(),
        }));
      }
      return Promise.resolve("{not-json");
    },
  };
  const aggregate = await readJudgeHeartbeats(
    redis as ReturnType<
      typeof import("../../../../shared/mq/connection.ts").getRedis
    >,
  );
  assert(aggregate.workers === 1, "应聚合 1 个在线节点");
  assert(aggregate.active_tasks === 2, "活跃任务应为 2");
  assert(aggregate.max_concurrent_tasks === 4, "最大并发应为 4");

  const reports = await readJudgeNodeReports(
    redis as ReturnType<
      typeof import("../../../../shared/mq/connection.ts").getRedis
    >,
  );
  assert(reports.length === 1, "应返回 1 条节点报告");
  assert(reports[0].instance_id === "node-1", "instance_id 应为 node-1");
  assert(reports[0].max_concurrent_tasks === 4, "单节点并发应为 4");
});

Deno.test("judge-heartbeat: provider 注册并可返回空快照", async () => {
  const r = createObservabilityRegistry();
  registerJudgeHeartbeatProvider(r);
  const provider = r.listSnapshotProviders().find(
    (p) => p.name === "judge.heartbeat",
  );
  assert(provider, "应注册 judge.heartbeat provider");
  const result = await provider!.collect() as { judge?: { workers?: number } };
  assert(result.judge?.workers === 0, "无 Redis 时应降级为空快照");
});

Deno.test("judge-heartbeat: emptyJudgeSnapshot 字段完整", () => {
  const snap = emptyJudgeSnapshot();
  assert(snap.workers === 0, "workers 应为 0");
  assert(snap.last_seen_at === null, "last_seen_at 应为 null");
});
