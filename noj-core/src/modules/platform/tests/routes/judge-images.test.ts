/**
 * 官方评测镜像白名单路由层测试。
 */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  createUserToken,
  initRedisForTest,
} from "../../../../../tests/helper.ts";
import { createApp } from "../../../../app.ts";
import { resetDbForTest } from "../../../../../tests/helpers/db.ts";

Deno.test({
  name: "judge-images route: GET /api/v1/judge-images 公开返回官方标准镜像目录",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await resetDbForTest();
    await initRedisForTest();
    const app = createApp();
    const res = await app.request("/api/v1/judge-images");
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(Array.isArray(body.data), true);
    assertEquals(
      body.data.some((i: { image: string }) =>
        i.image.includes("noj-evaluator-python")
      ),
      true,
    );
  },
});

Deno.test({
  name:
    "judge-images route: GET /api/v1/admin/system/judge-images 管理员返回列表，非管理员 403",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await resetDbForTest();
    const app = createApp();
    const adminToken = await createUserToken("admin");
    const okRes = await app.request("/api/v1/admin/system/judge-images", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assertEquals(okRes.status, 200);

    const userToken = await createUserToken();
    const deniedRes = await app.request("/api/v1/admin/system/judge-images", {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assertEquals(deniedRes.status, 403);
  },
});

Deno.test({
  name:
    "judge-images route: POST/PUT/DELETE 管理端禁止写入非官方镜像（只读官方目录）",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await resetDbForTest();
    const app = createApp();
    const adminToken = await createUserToken("admin");
    const createRes = await app.request("/api/v1/admin/system/judge-images", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        image: "custom/evil:latest",
        mode: "exact",
        kind: "evaluator",
      }),
    });
    assertEquals(createRes.status, 400);

    const deleteRes = await app.request(
      "/api/v1/admin/system/judge-images/official:noj-evaluator-python",
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      },
    );
    assertEquals(deleteRes.status, 400);
  },
});
