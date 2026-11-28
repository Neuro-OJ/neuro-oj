/**
 * noj-cli 真实 E2E（CI 侧）——`pg_dump` / `pg_restore` 真实工具链往返验证。
 *
 * ## 运行方式
 *
 * ```bash
 * NOJ_RUN_E2E=1 deno test -A src/prod/e2e/
 * ```
 *
 * 未设 `NOJ_RUN_E2E=1` 时跳过。
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { realRunner } from "../../runtime/command.ts";

/** `NOJ_RUN_E2E=1` 时才真正执行（与 `noj-tests/e2e` 同一约定）。 */
const isE2E = Deno.env.get("NOJ_RUN_E2E") === "1";

/** E2E 用的容器名与凭据（缺省对齐仓库 `docker-compose.yml` 的开发服务）。 */
function e2eEnv(): {
  pgContainer: string;
  pgUser: string;
  pgPassword: string;
  pgDb: string;
  minioContainer: string;
} {
  return {
    pgContainer: Deno.env.get("NOJ_E2E_PG_CONTAINER") ?? "noj-postgres",
    pgUser: Deno.env.get("NOJ_E2E_PG_USER") ?? "noj",
    pgPassword: Deno.env.get("NOJ_E2E_PG_PASSWORD") ?? "noj",
    pgDb: Deno.env.get("NOJ_E2E_PG_DB") ?? "noj",
    minioContainer: Deno.env.get("NOJ_E2E_MINIO_CONTAINER") ?? "noj-minio",
  };
}

const runner = realRunner();

/** 在 PostgreSQL 容器内跑一段 SQL。 */
async function psql(
  sql: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const e = e2eEnv();
  return await runner.run("docker", [
    "exec",
    "-i",
    "-e",
    `PGPASSWORD=${e.pgPassword}`,
    e.pgContainer,
    "psql",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    e.pgUser,
    "-d",
    e.pgDb,
    "-c",
    sql,
  ]);
}

/** 容器内文件 → 宿主机（**不把二进制经 stdout 字符串**）。 */
async function dockerCpFrom(containerPath: string, hostPath: string) {
  const e = e2eEnv();
  return await runner.run("docker", [
    "cp",
    `${e.pgContainer}:${containerPath}`,
    hostPath,
  ]);
}

Deno.test({
  name: "E2E: pg_dump -Fc 产物可被真实 pg_restore 回灌（备份可用性的核心判据）",
  ignore: !isE2E,
  fn: async () => {
    const e = e2eEnv();
    const root = await Deno.makeTempDir({ prefix: "noj-e2e-pg-" });
    const inContainer = "/tmp/noj-cli-e2e.dump";
    try {
      // 1) 造一张带数据的表
      const create = await psql(
        "DROP TABLE IF EXISTS noj_cli_e2e_probe; " +
          "CREATE TABLE noj_cli_e2e_probe(id serial primary key, note text); " +
          "INSERT INTO noj_cli_e2e_probe(note) VALUES ('alpha'),('beta');",
      );
      assertEquals(
        create.code,
        0,
        `建表失败：${create.stderr.trim() || create.stdout.trim()}`,
      );

      // 2) 容器内 `pg_dump -Fc` 落**文件**（不经 stdout，避免损坏二进制）
      const dump = await runner.run("docker", [
        "exec",
        "-e",
        `PGPASSWORD=${e.pgPassword}`,
        e.pgContainer,
        "pg_dump",
        "-Fc",
        "-U",
        e.pgUser,
        "-d",
        e.pgDb,
        "-f",
        inContainer,
      ]);
      assertEquals(dump.code, 0, `pg_dump 失败：${dump.stderr.trim()}`);

      // 3) `docker cp` 搬出，验证是**自定义格式**（`PGDMP` 魔术头）
      const hostDump = join(root, "postgres.dump");
      const cp = await dockerCpFrom(inContainer, hostDump);
      assertEquals(cp.code, 0, `docker cp 失败：${cp.stderr.trim()}`);
      const head = (await Deno.readFile(hostDump)).slice(0, 5);
      assertEquals(
        new TextDecoder().decode(head),
        "PGDMP",
        "pg_dump -Fc 必须是自定义格式（文本 SQL 会让 pg_restore 无法使用）",
      );

      // 4) 真实 `pg_restore --list` 必须能解析它（"防静默损坏"判据）
      const list = await runner.run("docker", [
        "exec",
        e.pgContainer,
        "pg_restore",
        "--list",
        inContainer,
      ]);
      assertEquals(
        list.code,
        0,
        `pg_restore --list 失败：${list.stderr.trim()}`,
      );
      assertStringIncludes(
        list.stdout,
        "noj_cli_e2e_probe",
        "清单里必须能看到被备份的表名",
      );

      // 5) 删表 → 真实回灌 → 数据必须回来（"可恢复"的实证）
      assertEquals((await psql("DROP TABLE noj_cli_e2e_probe;")).code, 0);
      const restore = await runner.run("docker", [
        "exec",
        "-e",
        `PGPASSWORD=${e.pgPassword}`,
        e.pgContainer,
        "pg_restore",
        // **必须与生产路径同参数**（同 `data_restore.ts`）：
        // `--clean --if-exists` 先删既有对象——否则恢复到非空库时会以
        // `schema "drizzle" already exists` 失败。
        // 我第一版漏了这两个旗标，E2E 立刻抓出来（正是本测试存在的意义：
        // 单测的 fake runner 永远不会拒绝参数）。
        "--clean",
        "--if-exists",
        "--no-owner",
        "--exit-on-error",
        "-U",
        e.pgUser,
        "-d",
        e.pgDb,
        inContainer,
      ]);
      assertEquals(
        restore.code,
        0,
        `pg_restore 失败：${restore.stderr.trim()}`,
      );
      const count = await psql(
        "SELECT count(*) FROM noj_cli_e2e_probe;",
      );
      assertEquals(count.code, 0, "回灌后表应存在");
      assertStringIncludes(
        count.stdout,
        "2",
        `回灌后应有 2 行，实得：${count.stdout.trim()}`,
      );
    } finally {
      // 清理容器内临时文件（避免污染后续运行）
      await runner.run("docker", [
        "exec",
        e.pgContainer,
        "rm",
        "-f",
        inContainer,
      ]).catch(() => {});
      await psql("DROP TABLE IF EXISTS noj_cli_e2e_probe;").catch(() => {});
      await Deno.remove(root, { recursive: true }).catch(() => {});
    }
  },
});
