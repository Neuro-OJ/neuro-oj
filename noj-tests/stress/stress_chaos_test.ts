/**
 * 混沌排空恢复校验单元测试：死信基线门禁与多资源池 / legacy Redis 队列扫描。
 */

import { assertEquals } from "jsr:@std/assert@^1";
import {
  inspectLiveRedisQueue,
  parseChaosArgs,
  runChaosDrainVerification,
} from "./chaos-drain-verify.ts";
import {
  registerStressCases,
  type StressTestCase,
} from "./mock_contest_server_helper.ts";

function parseRespCommands(
  input: string,
): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let buf = input;
  while (buf.length > 0) {
    if (!buf.startsWith("*")) break;
    const firstCr = buf.indexOf("\r\n");
    if (firstCr < 0) break;
    const argc = Number.parseInt(buf.slice(1, firstCr), 10);
    let pos = firstCr + 2;
    const parts: string[] = [];
    let complete = true;
    for (let i = 0; i < argc; i++) {
      if (buf[pos] !== "$") {
        complete = false;
        break;
      }
      const lenCr = buf.indexOf("\r\n", pos);
      if (lenCr < 0) {
        complete = false;
        break;
      }
      const len = Number.parseInt(buf.slice(pos + 1, lenCr), 10);
      const valStart = lenCr + 2;
      const valEnd = valStart + len;
      if (buf.length < valEnd + 2) {
        complete = false;
        break;
      }
      parts.push(buf.slice(valStart, valEnd));
      pos = valEnd + 2;
    }
    if (!complete) break;
    commands.push(parts);
    buf = buf.slice(pos);
  }
  return { commands, rest: buf };
}

async function withMockRedis(
  listLens: Record<string, number>,
  waitingKeys: string[],
  fn: (redisUrl: string) => Promise<void>,
): Promise<void> {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const addr = listener.addr as Deno.NetAddr;
  const conns = new Set<Deno.Conn>();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const loop = (async () => {
    for await (const conn of listener) {
      conns.add(conn);
      (async () => {
        let buf = "";
        const chunk = new Uint8Array(4096);
        try {
          while (true) {
            const n = await conn.read(chunk);
            if (n === null) break;
            buf += decoder.decode(chunk.subarray(0, n));
            const parsed = parseRespCommands(buf);
            buf = parsed.rest;
            for (const cmd of parsed.commands) {
              const op = (cmd[0] ?? "").toUpperCase();
              if (op === "LLEN") {
                const count = listLens[cmd[1] ?? ""] ?? 0;
                await conn.write(encoder.encode(`:${count}\r\n`));
              } else if (op === "KEYS") {
                const pat = cmd[1] ?? "";
                const prefix = pat.endsWith("*") ? pat.slice(0, -1) : pat;
                const matched = waitingKeys.filter((k) => k.startsWith(prefix));
                const resp = [
                  `*${matched.length}\r\n`,
                  ...matched.map((k) => `$${k.length}\r\n${k}\r\n`),
                ].join("");
                await conn.write(encoder.encode(resp));
              } else {
                await conn.write(encoder.encode("+OK\r\n"));
              }
            }
          }
        } catch {
          // 连接关闭忽略
        } finally {
          conns.delete(conn);
          try {
            conn.close();
          } catch {
            // ignore
          }
        }
      })();
    }
  })();

  try {
    await fn(`redis://127.0.0.1:${addr.port}/0`);
  } finally {
    listener.close();
    for (const c of conns) {
      try {
        c.close();
      } catch {
        // ignore
      }
    }
    await loop.catch(() => {});
  }
}

export const CASES: StressTestCase[] = [
  {
    name: "chaos-drain-verify --live: 死信队列非零时门禁失败，基线无新增可通过",
    fn: async () => {
      const deadSnap = {
        pendingByTier: { high: 0, medium: 0, low: 0 },
        processingByTier: { high: 0, medium: 0, low: 0 },
        waitingKeys: [],
        deadCount: 2,
        totalPending: 0,
        totalProcessing: 0,
      };
      const cleanSnap = { ...deadSnap, deadCount: 0 };

      const failedByDead = await runChaosDrainVerification({
        mode: "live",
        redisUrl: "redis://127.0.0.1:6379",
        inspectRedis: () => Promise.resolve(deadSnap),
      });
      assertEquals(failedByDead.passed, false);
      assertEquals(
        failedByDead.assertions.find((a) => a.name === "redis_dead_queue_clean")
          ?.passed,
        false,
      );

      const passedWithBaseline = await runChaosDrainVerification({
        mode: "live",
        redisUrl: "redis://127.0.0.1:6379",
        baselineDeadCount: 2,
        inspectRedis: () => Promise.resolve(deadSnap),
      });
      assertEquals(passedWithBaseline.passed, true);

      const failedWithNewDead = await runChaosDrainVerification({
        mode: "live",
        redisUrl: "redis://127.0.0.1:6379",
        baselineDeadCount: 1,
        inspectRedis: () => Promise.resolve(deadSnap),
      });
      assertEquals(failedWithNewDead.passed, false);

      const passedClean = await runChaosDrainVerification({
        mode: "live",
        redisUrl: "redis://127.0.0.1:6379",
        inspectRedis: () => Promise.resolve(cleanSnap),
      });
      assertEquals(passedClean.passed, true);
    },
  },
  {
    name:
      "chaos-drain-verify --live: 扫描全部分资源池队列并在单池残留(pending/processing/dead)时精准判为失败",
    fn: async () => {
      // 1) 仅 ai:high 有 pending 残留
      await withMockRedis(
        { "noj:judge:queue:ai:high": 2 },
        [],
        async (redisUrl) => {
          const snap = await inspectLiveRedisQueue(
            redisUrl,
            "noj:judge:queue",
            "pools",
          );
          assertEquals(snap.totalPending, 2);
          assertEquals(snap.byPool?.ai.pendingByTier.high, 2);
          assertEquals(snap.byPool?.["oi-native"].totalPending, 0);

          const res = await runChaosDrainVerification({
            mode: "live",
            redisUrl,
            queueLayout: "pools",
          });
          assertEquals(res.passed, false);
          assertEquals(
            res.assertions.find((a) => a.name === "redis_queue_drained")
              ?.passed,
            false,
          );
        },
      );

      // 2) 仅 oi-native:medium:dead 有死信残留
      await withMockRedis(
        { "noj:judge:queue:oi-native:medium:dead": 1 },
        [],
        async (redisUrl) => {
          const res = await runChaosDrainVerification({
            mode: "live",
            redisUrl,
            queueLayout: "both",
          });
          assertEquals(res.passed, false);
          assertEquals(res.finalSnapshot.deadCount, 1);
          assertEquals(
            res.finalSnapshot.byPool?.["oi-native"].deadByTier.medium,
            1,
          );
          assertEquals(
            res.assertions.find((a) => a.name === "redis_dead_queue_clean")
              ?.passed,
            false,
          );
        },
      );

      // 3) 仅 oi-native:low:processing 有在途残留
      await withMockRedis(
        { "noj:judge:queue:oi-native:low:processing": 3 },
        [],
        async (redisUrl) => {
          const res = await runChaosDrainVerification({
            mode: "live",
            redisUrl,
            queueLayout: "both",
          });
          assertEquals(res.passed, false);
          assertEquals(res.finalSnapshot.totalProcessing, 3);
          assertEquals(
            res.finalSnapshot.byPool?.["oi-native"].processingByTier.low,
            3,
          );
          assertEquals(
            res.assertions.find((a) => a.name === "redis_queue_drained")
              ?.passed,
            false,
          );
        },
      );

      // 4) legacy 残留只在 legacy/both 布局下捕获，pools 布局不误报；全清零时通过
      await withMockRedis(
        { "noj:judge:queue:high": 1 },
        [],
        async (redisUrl) => {
          const poolsOnly = await runChaosDrainVerification({
            mode: "live",
            redisUrl,
            queueLayout: "pools",
          });
          assertEquals(poolsOnly.passed, true);

          const legacyOnly = await runChaosDrainVerification({
            mode: "live",
            redisUrl,
            queueLayout: "legacy",
          });
          assertEquals(legacyOnly.passed, false);

          const both = await runChaosDrainVerification({
            mode: "live",
            redisUrl,
            queueLayout: "both",
          });
          assertEquals(both.passed, false);
        },
      );

      const parsedArgs = parseChaosArgs(["--queue-layout", "pools"]);
      assertEquals(parsedArgs.queueLayout, "pools");
    },
  },
];

registerStressCases(CASES);
