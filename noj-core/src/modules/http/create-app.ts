import { Hono } from "hono";
import { compress } from "hono/compress";
import { accountNotificationRouter } from "./account-notifications.ts";
import { cors } from "hono/cors";
import { createHealthRouter } from "../platform/observability/routes/health.ts";
import { observability } from "../platform/observability/write.ts";
import { registerPlatformMetrics } from "../platform/observability/metrics/platform.ts";
import {
  emptyJudgeSnapshot,
  readJudgeNodeReports,
  registerJudgeHeartbeatProvider,
} from "../platform/observability/services/judge-heartbeat.ts";
import { renderPrometheusMetrics } from "../platform/observability/services/snapshot.ts";
import {
  getQueueHealth,
  publishQueueChange,
} from "../evaluations/services/queue.ts";
import { handleResultMessage } from "../evaluations/mq/consumer.ts";
import { saveOiProgress } from "../evaluations/services/oi-progress.ts";
import { registerSubmissionObservability } from "../evaluations/observability.ts";
import { registerJudgeLeaseCallbacks } from "../../features/judge-nodes/index.ts";
import { registerDbHealthProbe } from "../../shared/db/connection.ts";
import { registerRedisHealthProbe } from "../../shared/mq/connection.ts";
import { normalizeMetricRoute } from "../../shared/observability/registry.ts";
import admin from "./admin/index.ts";
import { identityRouter } from "../access/identity/routes/index.ts";
import { catalogRouter } from "../problems/routes/index.ts";
import { submissionRouter } from "../evaluations/routes/index.ts";
import { queryRouter } from "../read-models/queries/routes/index.ts";
import { searchRouter } from "../read-models/search/routes/index.ts";
import { communityRouter } from "../communication/community/routes/index.ts";
import { systemRouter } from "../platform/system/routes/index.ts";
import { createInternalDrainRouter } from "../platform/system/routes/internal-drain.ts";
import { workspaceRouter } from "../access/workspace/routes/index.ts";
import { domainProblemsRouter } from "../problems/routes/domain-problems.ts";
import { domainResourceManagementRouter } from "../problems/routes/domain-resource-management.ts";
import { domainSubmissionsRouter } from "../evaluations/routes/domain-submissions.ts";
import { domainSubmissionJobsRouter } from "../evaluations/routes/domain-submission-jobs.ts";
import { ownSubmissionHistoryRouter } from "../evaluations/routes/own-submission-history.ts";
import { domainSubmissionSse } from "../evaluations/routes/sse.ts";
import { domainObjectiveRouter } from "../evaluations/routes/domain-objective.ts";
import { domainContestRouter } from "../contests/routes/domain-contests.ts";
import { domainCommunityRouter } from "../communication/community/routes/domain-community.ts";
import { domainQueryRouter } from "../read-models/queries/routes/domain-query.ts";
import { domainStatsSse } from "../read-models/queries/routes/sse.ts";
import { domainSearchRouter } from "../read-models/search/routes/search.ts";
import { domainLlmRouter } from "../platform/gateway/routes/domain-llm.ts";
import { educationRouter } from "../education/routes/index.ts";
import { instanceAccessMiddleware } from "../access/workspace/middleware/instance-access.ts";
import { AppError } from "../../shared/base/errors.ts";
import { getLogger } from "@logtape/logtape";

const logger = getLogger(["noj", "core"]);
import { listJudgeImages } from "../platform/services/judge-images.ts";
import { banlistMiddleware } from "../access/identity/middleware/banlist.ts";
import { requestContext } from "../platform/observability/middleware/request-context.ts";
import { httpMetricsMiddleware } from "../platform/observability/middleware/http-metrics.ts";
import { getSetting } from "../../shared/config/system-settings.ts";
import { registerSystemEmailMetrics } from "../platform/system/observability.ts";
import { SECONDS_PER_DAY } from "../../shared/base/constants.ts";
import { securityHeaders } from "../../shared/http/security-headers.ts";
import { createMaintenanceMode } from "../../shared/http/maintenance.ts";
import { getRedis } from "../../shared/mq/connection.ts";
import type { SseStreamScope } from "../../shared/sse/sse-stream.ts";
import { registerRuntimeObservability } from "../../shared/tasks/observability.ts";
import { registerEducationObservability } from "../education/index.ts";
import type { FeatureDefinition } from "../../shared/feature.ts";
import { FEATURES } from "../../features.ts";

/** 应用装配选项；外部运行资源由入口创建并传入。 */
export interface CreateAppOptions {
  /** 本次 Core 装配拥有的 SSE 流 scope；生产入口显式注入。 */
  sseStreamScope?: SseStreamScope;
  /** 功能清单；缺省为 `src/features.ts` 的 FEATURES，测试可注入。 */
  features?: readonly FeatureDefinition[];
}

/** 创建并配置 Hono 应用实例。 */
export function createApp(options: CreateAppOptions = {}): Hono {
  const app = new Hono();
  const observabilityRegistry = observability;
  registerPlatformMetrics(observabilityRegistry);
  registerSystemEmailMetrics(observabilityRegistry);
  registerDbHealthProbe(observabilityRegistry);
  registerRedisHealthProbe(observabilityRegistry);
  registerSubmissionObservability(observabilityRegistry);
  registerJudgeLeaseCallbacks({
    handleResultMessage,
    saveOiProgress,
    publishQueueChange,
  });
  registerJudgeHeartbeatProvider(observabilityRegistry);
  registerRuntimeObservability(observabilityRegistry);
  registerEducationObservability(observabilityRegistry);
  const features = options.features ?? FEATURES;
  for (const feature of features) {
    feature.observability?.(observabilityRegistry);
  }

  // 直连 core 时仍输出基础安全头。HSTS 由 TLS 终止边缘负责，CSP 由页面层负责。
  app.use("*", securityHeaders);

  // 非上传接口的请求体大小兜底（默认 10 MiB，可通过 NOJ_MAX_JSON_BODY_BYTES 覆盖），
  // 防止超大 JSON/表单载荷直接打爆 V8 堆；显式文件上传端点由各自路由限额控制。
  const maxDefaultBodyBytes = (() => {
    const raw = Number(Deno.env.get("NOJ_MAX_JSON_BODY_BYTES"));
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10 * 1024 * 1024;
  })();
  app.use("*", async (c, next) => {
    const method = c.req.method;
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      const contentType = (c.req.header("content-type") ?? "").toLowerCase();
      const isMultipart = contentType.startsWith("multipart/form-data") ||
        contentType.startsWith("application/octet-stream");
      if (!isMultipart) {
        const len = Number(c.req.header("content-length"));
        if (Number.isFinite(len) && len > maxDefaultBodyBytes) {
          return c.json(
            {
              error: {
                code: "PAYLOAD_TOO_LARGE",
                message: "请求体超过大小限制",
              },
            },
            413,
          );
        }
      }
    }
    await next();
  });

  // HTTP 响应压缩：仅对可压缩的大文本/JSON 响应生效，跳过 SSE 长连接与二进制流下载。
  const compressMiddleware = compress();
  app.use("*", async (c, next) => {
    const accept = c.req.header("accept") ?? "";
    const path = c.req.path;
    if (
      accept.includes("text/event-stream") ||
      path.endsWith("/events") ||
      path.includes("/sse") ||
      path.endsWith("/artifact") ||
      path.endsWith("/support-package") ||
      path.endsWith("/avatar")
    ) {
      await next();
      return;
    }
    await compressMiddleware(c, next);
  });

  // 显式 app 级注入 SSE scope：避免生产关闭流程依赖模块级全局默认值。
  // 旧测试与未注入的调用仍可由 createSseStream 的默认 scope 兜底。
  if (options.sseStreamScope) {
    const scope = options.sseStreamScope;
    app.use("*", async (c, next) => {
      (c as unknown as { set(key: string, value: unknown): void }).set(
        "sseStreamScope",
        scope,
      );
      await next();
    });
  }

  // 请求上下文中间件（最外层）：为每个请求生成 request_id，
  // 写入 context 供 onError 复用，并包裹后续处理使日志自动带 request_id。
  app.use("*", requestContext);
  app.use("*", httpMetricsMiddleware(observabilityRegistry));

  // CORS 中间件
  // - 开发环境：只允许本地 UI 开发端口，避免 credentials 与通配来源组合
  // - 生产环境：从 CORS_ALLOWED_ORIGINS 环境变量读取白名单（逗号分隔）
  // - credentials: true 支持 noj-ui 通过 HTTP-only Cookie 携带认证信息
  const allowedOrigins = Deno.env.get("CORS_ALLOWED_ORIGINS")?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const isProd = Deno.env.get("NOJ_ENV") === "production";
  const developmentOrigins = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ];

  app.use(
    "*",
    cors({
      origin: isProd
        ? (allowedOrigins ?? []) // 生产环境未配置白名单则拒绝跨域
        : developmentOrigins,
      credentials: true,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "If-Match",
        "Idempotency-Key",
      ],
      exposeHeaders: [
        "Retry-After",
        "X-RateLimit-Limit",
        "X-RateLimit-Remaining",
        "X-RateLimit-Reset",
        "X-Request-Id",
      ],
      maxAge: SECONDS_PER_DAY,
    }),
  );

  // 全局错误处理——捕获所有 AppError 及未预期的错误
  app.onError((err, c) => {
    // 复用请求上下文的 request_id（由 requestContext 中间件注入），
    // 保证错误响应与服务端日志的 request_id 一致；缺失时兜底新生成。
    const requestId = (c.get("requestId") as string | undefined) ??
      crypto.randomUUID();
    if (err instanceof AppError) {
      err.requestId = requestId;
      if (err.code === "RATE_LIMITED") {
        const routePath =
          (c.req as unknown as { routePath?: string }).routePath;
        const route = normalizeMetricRoute(c.req.path, routePath);
        observabilityRegistry.inc("noj_http_rate_limited_total", {
          method: c.req.method,
          route,
        });
      }
      // 限流错误携带 X-RateLimit-* 响应头（issue #73）
      const extraHeaders =
        (err as { headers?: Record<string, string> }).headers;
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          c.header(k, v);
        }
      }
      return c.json(
        {
          error: err.message,
          code: err.code,
          ...(err.meta ?? {}), // issue #102：透传 meta（如 USER_BANNED 的 reason/until）
          request_id: requestId,
        },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503,
      );
    }
    // request_id 由 logger 从请求上下文自动注入，无需重复传入
    logger.error("未处理的错误", { err });
    return c.json(
      {
        error: "服务器内部错误",
        code: "INTERNAL_ERROR",
        request_id: requestId,
      },
      500,
    );
  });

  // 全局中间件（PR-2 修复顺序问题）：
  // 注意：app.use() 的注册顺序决定执行顺序，必须在所有路由之前注册
  // 才能拦截请求。原 banlistMiddleware 注册在 routes 之后，存在顺序 bug。
  app.use("/api/v1/*", banlistMiddleware);
  app.use(
    "/api/v1/*",
    // shared 层不依赖业务域：维护开关读取器由组合根注入（实时读取，不缓存）。
    createMaintenanceMode(() => getSetting("maintenance_mode")?.value === true),
  );
  // 内部排空端点：必须位于维护中间件之后（中间件放行 /api/v1/internal/*）。
  // system 域不得跨域 import submission/observability，读取实现由组合根注入。
  app.route(
    "/api/v1",
    createInternalDrainRouter({
      getQueueHealth,
      readJudgeNodeReports: async () => {
        const redis = getRedis();
        if (redis.status !== "ready") return [];
        return await readJudgeNodeReports(redis);
      },
      judgeRequired: () => emptyJudgeSnapshot().required,
    }),
  );
  app.use("/api/v1/*", instanceAccessMiddleware);

  // 注册路由（按域自装配；各域 routes/index.ts 内部保持顺序敏感注释）
  app.route("/", createHealthRouter(observabilityRegistry));
  app.get("/metrics", async (c) => {
    c.header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    return c.body(await renderPrometheusMetrics(observabilityRegistry));
  });
  app.route("/api/v1", identityRouter);
  app.route("/api/v1", catalogRouter);
  app.route("/api/v1", submissionRouter);
  app.route("/api/v1", queryRouter);
  app.route("/api/v1", searchRouter);
  app.route("/api/v1", communityRouter);
  app.route("/api/v1", systemRouter);
  app.route("/api/v1", workspaceRouter);
  app.route("/api/v1", domainProblemsRouter);
  app.route("/api/v1", domainResourceManagementRouter);
  app.route("/api/v1", domainSubmissionsRouter);
  app.route("/api/v1", domainSubmissionJobsRouter);
  app.route("/api/v1", ownSubmissionHistoryRouter);
  app.route("/api/v1", domainSubmissionSse);
  app.route("/api/v1", domainObjectiveRouter);
  app.route("/api/v1", domainContestRouter);
  app.route("/api/v1", domainCommunityRouter);
  app.route("/api/v1", domainQueryRouter);
  app.route("/api/v1", domainStatsSse);
  app.route("/api/v1", domainSearchRouter);
  app.route("/api/v1", domainLlmRouter);
  app.route("/api/v1", educationRouter);
  // 功能清单路由：挂在旧模块路由之后、admin 之前，不改变既有路由优先级。
  for (const feature of features) {
    if (feature.router) app.route("/api/v1", feature.router);
  }
  app.route("/api/v1/admin", admin);
  // 评测镜像公开列表
  app.get("/api/v1/judge-images", async (c) => {
    const items = await listJudgeImages();
    c.header("Cache-Control", "public, max-age=60");
    return c.json({ data: items });
  });

  // SSE 的认证限定在事件路径，避免影响其他公开入口。
  app.route("/api/v1", accountNotificationRouter);

  return app;
}
