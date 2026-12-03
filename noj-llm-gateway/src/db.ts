/**
 * noj-llm-gateway 数据库连接。
 */
import postgres from "postgres";

export type Db = ReturnType<typeof postgres>;

/** 默认 PostgreSQL 连接池大小（支持并发评测预占/结算与后台 worker 共存）。 */
export const DEFAULT_DB_MAX_CONNECTIONS = 20;

/** 创建 PostgreSQL 连接池。 */
export function createDb(
  databaseUrl: string,
  maxConnections = DEFAULT_DB_MAX_CONNECTIONS,
): Db {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL 未设置，无法连接数据库");
  }
  return postgres(databaseUrl, {
    max: maxConnections,
    idle_timeout: 20,
    connect_timeout: 10,
  });
}
