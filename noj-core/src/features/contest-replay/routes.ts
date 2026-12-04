import { Hono, type MiddlewareHandler } from "hono";
import {
  type AuthEnv,
  optionalAuthMiddleware,
} from "../../modules/access/index.ts";
import {
  type ContestReplayServiceDeps,
  getDomainContestTimeline,
} from "./service.ts";

/**
 * 构建赛后提交时间轴路由（挂在 `/api/v1` 下）。
 */
export function createContestReplayRouter(
  deps?: ContestReplayServiceDeps,
  auth: MiddlewareHandler<AuthEnv> = optionalAuthMiddleware,
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get(
    "/domains/:slug/contests/:id/timeline",
    auth,
    async (c) => {
      const data = await getDomainContestTimeline(
        c.req.param("slug")!,
        c.req.param("id")!,
        c.var.userId ?? null,
        { limit: c.req.query("limit") },
        deps,
      );
      c.header("Cache-Control", "no-store");
      return c.json({ data });
    },
  );

  return router;
}

export const contestReplayRouter = createContestReplayRouter();
