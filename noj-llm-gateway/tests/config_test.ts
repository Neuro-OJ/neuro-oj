import { assertEquals, assertThrows } from "jsr:@std/assert@^1";
import { loadConfig } from "../src/config.ts";

const baseEnv = {
  NOJ_LLM_SERVICE_TOKEN: "test-service-token-0123456789abcdef",
  NOJ_LLM_STORE_KEY: "test-store-key-0123456789abcdef01",
  DATABASE_URL: "postgres://localhost/noj",
  REDIS_URL: "redis://localhost:6379/0",
};

Deno.test("config: minute rate limits default to 60", () => {
  const config = loadConfig(baseEnv);
  assertEquals(config.userRateLimitPerMinute, 60);
  assertEquals(config.ipRateLimitPerMinute, 60);
});

Deno.test("config: user and IP minute rate limits are independent", () => {
  const config = loadConfig({
    ...baseEnv,
    NOJ_LLM_USER_RATE_LIMIT_PER_MINUTE: "120",
    NOJ_LLM_IP_RATE_LIMIT_PER_MINUTE: "30",
  });
  assertEquals(config.userRateLimitPerMinute, 120);
  assertEquals(config.ipRateLimitPerMinute, 30);
});

for (
  const name of [
    "NOJ_LLM_USER_RATE_LIMIT_PER_MINUTE",
    "NOJ_LLM_IP_RATE_LIMIT_PER_MINUTE",
  ]
) {
  for (const value of ["", "0", "-1", "1.5", "abc", " 60"]) {
    Deno.test(`config: rejects invalid ${name}=${JSON.stringify(value)}`, () => {
      assertThrows(
        () => loadConfig({ ...baseEnv, [name]: value }),
        Error,
        name,
      );
    });
  }
}

Deno.test("config: 缺少 SERVICE_TOKEN 时拒绝启动", () => {
  assertThrows(
    () => loadConfig({ ...baseEnv, NOJ_LLM_SERVICE_TOKEN: "" }),
    Error,
    "NOJ_LLM_SERVICE_TOKEN",
  );
});

Deno.test("config: SERVICE_TOKEN 长度不足 32 时拒绝启动", () => {
  for (const invalid of ["short", "a".repeat(31)]) {
    assertThrows(
      () => loadConfig({ ...baseEnv, NOJ_LLM_SERVICE_TOKEN: invalid }),
      Error,
      "NOJ_LLM_SERVICE_TOKEN",
    );
  }
});

Deno.test("config: 缺少 STORE_KEY 时拒绝启动", () => {
  assertThrows(
    () => loadConfig({ ...baseEnv, NOJ_LLM_STORE_KEY: "" }),
    Error,
    "NOJ_LLM_STORE_KEY",
  );
});

Deno.test("config: STORE_KEY 长度不足 32 时拒绝启动", () => {
  for (const invalid of ["short", "b".repeat(31)]) {
    assertThrows(
      () => loadConfig({ ...baseEnv, NOJ_LLM_STORE_KEY: invalid }),
      Error,
      "NOJ_LLM_STORE_KEY",
    );
  }
});

Deno.test("config: 缺少 DATABASE_URL 时拒绝启动", () => {
  assertThrows(
    () => loadConfig({ ...baseEnv, DATABASE_URL: "" }),
    Error,
    "DATABASE_URL",
  );
});

Deno.test("config: REDIS_URL 为空时拒绝启动", () => {
  assertThrows(
    () => loadConfig({ ...baseEnv, REDIS_URL: "" }),
    Error,
    "REDIS_URL",
  );
});

Deno.test("config: llm_usage 保留期默认 90 天，可设为 0 关闭", () => {
  assertEquals(loadConfig(baseEnv).usageRetentionDays, 90);
  assertEquals(
    loadConfig({ ...baseEnv, NOJ_LLM_USAGE_RETENTION_DAYS: "0" })
      .usageRetentionDays,
    0,
  );
  assertEquals(
    loadConfig({ ...baseEnv, NOJ_LLM_USAGE_RETENTION_DAYS: "30" })
      .usageRetentionDays,
    30,
  );
  assertThrows(
    () => loadConfig({ ...baseEnv, NOJ_LLM_USAGE_RETENTION_DAYS: "-1" }),
    Error,
    "非负整数",
  );
});

Deno.test("config: NOJ_LLM_DB_MAX_CONNECTIONS 默认 20，校验 1..200 范围", () => {
  assertEquals(loadConfig(baseEnv).dbMaxConnections, 20);
  assertEquals(
    loadConfig({ ...baseEnv, NOJ_LLM_DB_MAX_CONNECTIONS: "50" })
      .dbMaxConnections,
    50,
  );
  for (const bad of ["0", "-5", "201", "abc"]) {
    assertThrows(
      () => loadConfig({ ...baseEnv, NOJ_LLM_DB_MAX_CONNECTIONS: bad }),
      Error,
      "NOJ_LLM_DB_MAX_CONNECTIONS",
    );
  }
});
