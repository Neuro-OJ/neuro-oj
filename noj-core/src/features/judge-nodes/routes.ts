/**
 * 评测机管理路由：域管理员入口 + 平台管理员入口 + Agent 接入端点。
 */
import { Hono } from "hono";
import { type AuthEnv } from "../../shared/http/hono-env.ts";
import { authMiddleware, requireAdmin } from "../../modules/access/index.ts";
import { userActorFromAuthenticatedId } from "../../shared/access/actor.ts";
import { assertObjectBody, parseJsonBody } from "../../shared/http/request.ts";
import { agentRoutes } from "./routes-internal.ts";
import {
  acceptJudgeNodeGrant,
  createDomainJudgeNode,
  createPlatformJudgeNode,
  grantJudgeNodeToDomain,
  listAllJudgeNodes,
  listDomainJudgeNodes,
  revokeJudgeNodeGrant,
  rotateJudgeNodeToken,
  setJudgeNodeGlobalScope,
  updateDomainJudgePolicy,
  updateJudgeNode,
} from "./service.ts";
import type {
  DomainJudgeRoutingMode,
  JudgeNodeRuntimeOverrides,
  JudgeNodeStatus,
} from "../../shared/db/schema.ts";
import type { OfficialJudgeImagePool } from "../../shared/judge/official-images.ts";

export const judgeNodesRouter = new Hono<AuthEnv>();

// 1. Agent 协议端点（独立 Bearer Token 鉴权）
judgeNodesRouter.route("/", agentRoutes);

// 2. 域管理员评测机管理
const domainPrefix = "/domains/:slug/judge-nodes";
for (
  const path of [
    domainPrefix,
    `${domainPrefix}/*`,
    "/domains/:slug/judge-policy",
  ]
) {
  judgeNodesRouter.use(path, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
}

judgeNodesRouter.get(domainPrefix, authMiddleware, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  return c.json({
    data: await listDomainJudgeNodes(c.req.param("slug")!, actorId),
  });
});

judgeNodesRouter.post(domainPrefix, authMiddleware, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  const body = await parseJsonBody<{
    name: string;
    slug?: string;
    description?: string;
    allowed_pools?: OfficialJudgeImagePool[];
    priority?: number;
  }>(c);
  assertObjectBody(body);
  return c.json(
    { data: await createDomainJudgeNode(c.req.param("slug")!, actorId, body) },
    201,
  );
});

judgeNodesRouter.patch(`${domainPrefix}/:nodeId`, authMiddleware, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  const body = await parseJsonBody<{
    name?: string;
    slug?: string;
    description?: string;
    status?: Exclude<JudgeNodeStatus, "pending">;
    runtime_overrides?: JudgeNodeRuntimeOverrides;
  }>(c);
  assertObjectBody(body);
  return c.json({
    data: await updateJudgeNode(
      c.req.param("nodeId")!,
      actorId,
      body,
      c.req.param("slug")!,
    ),
  });
});

judgeNodesRouter.post(
  `${domainPrefix}/:nodeId/rotate-token`,
  authMiddleware,
  async (c) => {
    const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
    return c.json({
      data: await rotateJudgeNodeToken(
        c.req.param("nodeId")!,
        actorId,
        c.req.param("slug")!,
      ),
    });
  },
);

judgeNodesRouter.post(
  `${domainPrefix}/:nodeId/grants`,
  authMiddleware,
  async (c) => {
    const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
    const body = await parseJsonBody<{
      target_domain: string;
      priority?: number;
      allowed_pools?: OfficialJudgeImagePool[];
    }>(c);
    assertObjectBody(body);
    return c.json(
      {
        data: await grantJudgeNodeToDomain(
          c.req.param("nodeId")!,
          body.target_domain,
          actorId,
          {
            priority: body.priority,
            allowed_pools: body.allowed_pools,
            expectedOwnerDomainSlug: c.req.param("slug")!,
          },
        ),
      },
      201,
    );
  },
);

judgeNodesRouter.post(
  `${domainPrefix}/grants/:grantId/accept`,
  authMiddleware,
  async (c) => {
    const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
    return c.json({
      data: await acceptJudgeNodeGrant(
        c.req.param("slug")!,
        c.req.param("grantId")!,
        actorId,
      ),
    });
  },
);

judgeNodesRouter.delete(
  `${domainPrefix}/:nodeId/grants/:domainId`,
  authMiddleware,
  async (c) => {
    const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
    await revokeJudgeNodeGrant(
      c.req.param("nodeId")!,
      c.req.param("domainId")!,
      actorId,
    );
    return c.body(null, 204);
  },
);

judgeNodesRouter.put(
  "/domains/:slug/judge-policy",
  authMiddleware,
  async (c) => {
    const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
    const body = await parseJsonBody<{
      routing_mode?: DomainJudgeRoutingMode;
      fallback_wait_timeout_sec?: number;
      allow_global_external_nodes?: boolean;
    }>(c);
    assertObjectBody(body);
    return c.json({
      data: await updateDomainJudgePolicy(c.req.param("slug")!, actorId, body),
    });
  },
);

// 3. 平台管理员全局评测机管理
const adminPrefix = "/admin/judge-nodes";
judgeNodesRouter.use(adminPrefix, authMiddleware, requireAdmin());
judgeNodesRouter.use(`${adminPrefix}/*`, authMiddleware, requireAdmin());

judgeNodesRouter.get(adminPrefix, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  return c.json({ data: await listAllJudgeNodes(actorId) });
});

judgeNodesRouter.post(adminPrefix, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  const body = await parseJsonBody<{
    name: string;
    slug?: string;
    description?: string;
    scope?: "domains" | "global";
  }>(c);
  assertObjectBody(body);
  return c.json({ data: await createPlatformJudgeNode(actorId, body) }, 201);
});

judgeNodesRouter.patch(`${adminPrefix}/:nodeId`, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  const body = await parseJsonBody<{
    name?: string;
    slug?: string;
    description?: string;
    status?: Exclude<JudgeNodeStatus, "pending">;
    runtime_overrides?: JudgeNodeRuntimeOverrides;
  }>(c);
  assertObjectBody(body);
  return c.json({
    data: await updateJudgeNode(c.req.param("nodeId")!, actorId, body),
  });
});

judgeNodesRouter.put(`${adminPrefix}/:nodeId/global`, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  const body = await parseJsonBody<{ enabled: boolean }>(c);
  assertObjectBody(body);
  return c.json({
    data: await setJudgeNodeGlobalScope(
      c.req.param("nodeId")!,
      actorId,
      Boolean(body.enabled),
    ),
  });
});

judgeNodesRouter.post(`${adminPrefix}/:nodeId/rotate-token`, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  return c.json({
    data: await rotateJudgeNodeToken(c.req.param("nodeId")!, actorId),
  });
});

judgeNodesRouter.post(`${adminPrefix}/:nodeId/grants`, async (c) => {
  const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
  const body = await parseJsonBody<{
    target_domain: string;
    priority?: number;
    allowed_pools?: OfficialJudgeImagePool[];
  }>(c);
  assertObjectBody(body);
  return c.json(
    {
      data: await grantJudgeNodeToDomain(
        c.req.param("nodeId")!,
        body.target_domain,
        actorId,
        { priority: body.priority, allowed_pools: body.allowed_pools },
      ),
    },
    201,
  );
});

judgeNodesRouter.delete(
  `${adminPrefix}/:nodeId/grants/:domainId`,
  async (c) => {
    const actorId = userActorFromAuthenticatedId(c.var.userId).userId;
    await revokeJudgeNodeGrant(
      c.req.param("nodeId")!,
      c.req.param("domainId")!,
      actorId,
    );
    return c.body(null, 204);
  },
);
