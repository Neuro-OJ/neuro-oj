import { Hono, type MiddlewareHandler } from "hono";
import {
  type AuthEnv,
  optionalAuthMiddleware,
} from "../../modules/access/index.ts";
import {
  type ContestFinalRankingServiceDeps,
  getDomainContestFinalRanking,
  parseOfficialRankingVersion,
} from "./final-ranking.ts";
import {
  type ContestReplayServiceDeps,
  getDomainContestTimeline,
} from "./service.ts";

export type ContestReplayRouterDeps =
  & ContestReplayServiceDeps
  & ContestFinalRankingServiceDeps;

/**
 * 构建赛后复盘路由（正式成绩多版本切换 + 提交时间轴，挂在 `/api/v1` 下）。
 */
export function createContestReplayRouter(
  deps?: ContestReplayRouterDeps,
  auth: MiddlewareHandler<AuthEnv> = optionalAuthMiddleware,
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get(
    "/domains/:slug/contests/:id/final-ranking",
    auth,
    async (c) => {
      const version = parseOfficialRankingVersion(c.req.query("version"));
      const result = await getDomainContestFinalRanking(
        c.req.param("slug")!,
        c.req.param("id")!,
        c.var.userId ?? null,
        c.req.query("classroom_id"),
        version,
        deps,
      );
      c.header("Cache-Control", "no-store");
      return c.json(result);
    },
  );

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
