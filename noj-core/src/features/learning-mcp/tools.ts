/**
 * 个人学习进度 MCP 工具与资源适配器。
 *
 * 严格遵循功能切片边界：仅经 `features/knowledge/index.ts`、
 * `features/checkin/index.ts` 与 `modules/education/index.ts` 调用领域服务，
 * 且所有读写均绑定已认证的 `ctx.userId`，绝不跨用户读写，也不伪造做题掌握度。
 */
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { userActorFromAuthenticatedId } from "../../shared/access/actor.ts";
import { getSetting } from "../../shared/config/system-settings.ts";
import { enforceRateLimit } from "../../modules/platform/index.ts";
import {
  getEducationWorkbench,
  getMyAssignmentProgress,
  type ProgressScope,
} from "../../modules/education/index.ts";
import {
  checkIn,
  getCheckinHistory,
  getCheckinStats,
  getTodayCheckIn,
} from "../checkin/index.ts";
import {
  diagnoseNode,
  type MasteryState,
  readDiagnosticPlan,
  readMyMastery,
  readMyRecommendations,
  readNodeLadder,
  RECOMMENDATIONS_MAX_LIMIT,
  resolveAccessibleDomain,
  saveSelfAssessedPlacements,
} from "../knowledge/index.ts";
import {
  type McpDispatchContext,
  type McpResourceDefinition,
  type McpResourceReadResult,
  type McpServerAdapter,
  type McpToolCallResult,
  type McpToolDefinition,
  toolError,
  toolSuccess,
} from "./protocol.ts";

/** MCP 暴露的只读资源清单。 */
export const LEARNING_MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: "noj://learning/mastery",
    name: "我的知识图谱掌握度",
    description: "当前用户的全图谱知识点掌握状态、达标题数与摸底自评解锁列表。",
    mimeType: "application/json",
  },
  {
    uri: "noj://learning/checkin",
    name: "我的每日学习打卡",
    description:
      "当前用户的今日签到状态、连续天数、当月统计与近 30 天签到记录。",
    mimeType: "application/json",
  },
  {
    uri: "noj://learning/diagnostic",
    name: "我的摸底诊断计划",
    description: "当前用户在各知识领域的掌握/自评汇总与高杠杆检查点。",
    mimeType: "application/json",
  },
];

/** MCP 暴露的学习进度查询与更新工具清单。 */
export const LEARNING_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "get_learning_overview",
    description:
      "获取当前用户的学习进度总览，包括每日打卡状态与统计、知识图谱整体掌握度；" +
      "若提供 domain（工作空间 slug），同时返回该域下的前沿推荐知识点和我的作业学习摘要。",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description:
            "可选，工作空间 slug（如 system），用于附带域内推荐与作业进度。",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "学习进度总览",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_knowledge_mastery",
    description:
      "查询当前用户的知识图谱掌握度明细，支持按工作空间（domain）、领域（area）、" +
      "掌握状态（state: none/learning/mastered）或仅看摸底自评节点（placed_only）筛选。",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "可选，工作空间 slug。",
        },
        area: {
          type: "string",
          description: "可选，知识领域 ID（如 dp、graph）。",
        },
        state: {
          type: "string",
          enum: ["none", "learning", "mastered"],
          description: "可选，按掌握状态过滤。",
        },
        placed_only: {
          type: "boolean",
          description: "可选，为 true 时仅返回已通过摸底自评解锁的知识点。",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "知识图谱掌握度查询",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_learning_recommendations",
    description:
      "查询当前用户在指定工作空间下的下一步推荐学习知识点与推荐题目（基于前置掌握度与根因分析）。",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "必填，工作空间 slug。",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: RECOMMENDATIONS_MAX_LIMIT,
          description:
            `可选，返回推荐条数（1-${RECOMMENDATIONS_MAX_LIMIT}，默认 5）。`,
        },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: {
      title: "下一步学习推荐",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_knowledge_diagnostic",
    description:
      "查询当前用户的知识图谱摸底诊断计划，包含各领域掌握/自评汇总、已自评节点 ID 列表和高杠杆检查点。",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "可选，工作空间 slug，传入后会为检查点附带域内试做题。",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "摸底诊断计划查询",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "diagnose_knowledge_node",
    description:
      "诊断当前用户在指定知识点上的缺失前置链；若提供 domain，同时返回该节点在域内的题目阶梯与下一道推荐题。",
    inputSchema: {
      type: "object",
      properties: {
        node_id: {
          type: "string",
          description: "必填，知识点 ID（如 dp.knapsack）。",
        },
        domain: {
          type: "string",
          description: "可选，工作空间 slug，传入时附带节点题阶与下一题。",
        },
      },
      required: ["node_id"],
      additionalProperties: false,
    },
    annotations: {
      title: "知识点前置诊断与题阶",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_checkin_progress",
    description:
      "查询当前用户的每日学习打卡状态、连续打卡天数、累计/当月/最长统计以及近 N 天打卡历史。",
    inputSchema: {
      type: "object",
      properties: {
        month: {
          type: "string",
          description: "可选，统计月份（YYYY-MM，默认当前 UTC 月）。",
        },
        history_days: {
          type: "integer",
          enum: [30, 90, 365],
          description: "可选，历史查询天数（30 / 90 / 365，默认 30）。",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "每日打卡进度查询",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "get_assignment_progress",
    description:
      "查询当前用户在指定工作空间下的班级作业学习进度：不传 assignment_id 返回我的作业列表，传入 assignment_id 返回该作业的逐题完成进度。",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "必填，工作空间 slug。",
        },
        assignment_id: {
          type: "string",
          description: "可选，作业 ID；传入时查询该份作业的逐题进度。",
        },
        scope: {
          type: "string",
          enum: ["on_time", "current"],
          description:
            "可选，仅在传入 assignment_id 时生效，统计口径（默认 on_time）。",
        },
        page: {
          type: "integer",
          minimum: 1,
          description: "可选，仅在不传 assignment_id 时生效，页码（默认 1）。",
        },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: {
      title: "班级作业学习进度查询",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "update_knowledge_self_assessment",
    description:
      "更新当前用户的知识图谱摸底自评进度（写入 user_knowledge_placements，与真实做题掌握度隔离，不伪造做题记录）。" +
      "支持 mode='merge'（默认，增量追加）或 mode='replace'（替换全部自评记录，保留诊断通过记录）。",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: {
          type: "array",
          items: { type: "string" },
          description: "可选，标记为已掌握前置的知识点 ID 列表。",
        },
        area_ids: {
          type: "array",
          items: { type: "string" },
          description: "可选，整区解锁的知识领域 ID 列表。",
        },
        mode: {
          type: "string",
          enum: ["merge", "replace"],
          description:
            "可选，更新模式：merge（增量追加，默认）或 replace（全量替换自评项）。",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: "更新知识图谱摸底自评",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "daily_checkin",
    description:
      "为当前用户执行今日学习打卡；若今日已打卡则幂等返回今日已打卡状态与当前连续天数。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "执行每日学习打卡",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

function isKnowledgeEnabled(): boolean {
  return getSetting("knowledge_enabled")?.value === true;
}

function assertKnowledgeEnabled(): void {
  if (!isKnowledgeEnabled()) {
    throw new AppError("知识图谱功能已关闭", 404, "KNOWLEDGE_DISABLED");
  }
}

function optionalString(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = args[key];
  if (val === undefined || val === null || val === "") return undefined;
  if (typeof val !== "string") {
    throw new BadRequestError(`${key} 必须为字符串`);
  }
  return val.trim() || undefined;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const val = optionalString(args, key);
  if (!val) throw new BadRequestError(`缺少必填参数 ${key}`);
  return val;
}

async function resolveOptionalDomain(
  slug: string | undefined,
  ctx: McpDispatchContext,
): Promise<{ id: string; slug: string } | null> {
  if (!slug) return null;
  const viewer = userActorFromAuthenticatedId(ctx.userId);
  const domain = await resolveAccessibleDomain(slug, viewer);
  if (!domain) throw new NotFoundError(`工作空间不存在或无权访问：${slug}`);
  return domain;
}

async function handleGetLearningOverview(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  const slug = optionalString(args, "domain");
  const [todayCheckin, checkinStats] = await Promise.all([
    getTodayCheckIn(ctx.userId),
    getCheckinStats(ctx.userId),
  ]);

  const domain = await resolveOptionalDomain(slug, ctx);
  let knowledgeSection: Record<string, unknown>;
  if (!isKnowledgeEnabled()) {
    knowledgeSection = { enabled: false };
  } else {
    const mastery = await readMyMastery(ctx.userId, domain);
    const recommendations = domain
      ? await readMyRecommendations(ctx.userId, domain, 5)
      : null;
    knowledgeSection = {
      enabled: true,
      mastered: mastery.mastered,
      learning: mastery.learning,
      total: mastery.total,
      placed_count: mastery.placed_nodes.length,
      placed_nodes: mastery.placed_nodes,
      recommendations: recommendations?.items ?? null,
    };
  }

  let assignmentsSection: Record<string, unknown> | null = null;
  if (domain) {
    try {
      const workbench = await getEducationWorkbench(
        domain.slug,
        ctx.userId,
        "learning",
        1,
      );
      assignmentsSection = {
        domain: domain.slug,
        total: workbench.total,
        recent_assignments: workbench.assignments.slice(0, 5),
        open_help_requests: workbench.help_requests.length,
      };
    } catch (err) {
      // 教学模块未开启或无权时优雅降级，不阻断总览
      assignmentsSection = {
        domain: domain.slug,
        available: false,
        reason: err instanceof AppError ? err.message : "作业工作台不可用",
      };
    }
  }

  return toolSuccess({
    domain: domain?.slug ?? null,
    checkin: {
      today: todayCheckin,
      stats: checkinStats,
    },
    knowledge: knowledgeSection,
    assignments: assignmentsSection,
  });
}

async function handleGetKnowledgeMastery(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  assertKnowledgeEnabled();
  const slug = optionalString(args, "domain");
  const area = optionalString(args, "area");
  const state = optionalString(args, "state") as MasteryState | undefined;
  if (state && !["none", "learning", "mastered"].includes(state)) {
    throw new BadRequestError("state 仅支持 none / learning / mastered");
  }
  const placedOnly = args.placed_only === true;
  if (
    args.placed_only !== undefined && typeof args.placed_only !== "boolean"
  ) {
    throw new BadRequestError("placed_only 必须为布尔值");
  }

  const domain = await resolveOptionalDomain(slug, ctx);
  const view = await readMyMastery(ctx.userId, domain);
  const placedSet = new Set(view.placed_nodes);
  const filteredItems = view.items
    .map((item) => ({ ...item, placed: placedSet.has(item.node_id) }))
    .filter((item) => {
      if (area && item.area !== area) return false;
      if (state && item.state !== state) return false;
      if (placedOnly && !item.placed) return false;
      return true;
    });

  return toolSuccess({
    domain: view.domain,
    mastered: view.mastered,
    learning: view.learning,
    total: view.total,
    placed_nodes: view.placed_nodes,
    total_matched: filteredItems.length,
    items: filteredItems,
  });
}

async function handleGetLearningRecommendations(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  assertKnowledgeEnabled();
  const slug = requiredString(args, "domain");
  const domain = await resolveOptionalDomain(slug, ctx);
  if (!domain) throw new NotFoundError(`工作空间不存在：${slug}`);

  let limit = 5;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" ||
      !Number.isInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > RECOMMENDATIONS_MAX_LIMIT
    ) {
      throw new BadRequestError(
        `limit 必须为 1-${RECOMMENDATIONS_MAX_LIMIT} 的整数`,
      );
    }
    limit = args.limit;
  }

  const recommendations = await readMyRecommendations(
    ctx.userId,
    domain,
    limit,
  );
  return toolSuccess({ ...recommendations });
}

async function handleGetKnowledgeDiagnostic(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  assertKnowledgeEnabled();
  const slug = optionalString(args, "domain");
  const domain = await resolveOptionalDomain(slug, ctx);
  const plan = await readDiagnosticPlan(ctx.userId, domain);
  return toolSuccess({ ...plan });
}

async function handleDiagnoseKnowledgeNode(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  assertKnowledgeEnabled();
  const nodeId = requiredString(args, "node_id");
  const slug = optionalString(args, "domain");

  const diagnosis = await diagnoseNode(ctx.userId, nodeId);
  if (!diagnosis) throw new NotFoundError(`知识点不存在：${nodeId}`);

  let ladder = null;
  if (slug) {
    const viewer = userActorFromAuthenticatedId(ctx.userId);
    ladder = await readNodeLadder(nodeId, slug, viewer, {
      is_admin: ctx.isAdmin,
    });
    if (!ladder) {
      throw new NotFoundError(`知识点或工作空间不可访问：${slug}`);
    }
  }

  return toolSuccess({
    diagnosis,
    ladder,
  });
}

async function handleGetCheckinProgress(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  const month = optionalString(args, "month");
  let historyDays = 30;
  if (args.history_days !== undefined) {
    if (
      typeof args.history_days !== "number" ||
      !Number.isInteger(args.history_days)
    ) {
      throw new BadRequestError("history_days 仅支持 30 / 90 / 365");
    }
    historyDays = args.history_days;
  }

  const [today, stats, history] = await Promise.all([
    getTodayCheckIn(ctx.userId),
    getCheckinStats(ctx.userId, month),
    getCheckinHistory(ctx.userId, historyDays),
  ]);

  return toolSuccess({
    today,
    stats,
    history,
  });
}

async function handleGetAssignmentProgress(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  const slug = requiredString(args, "domain");
  const assignmentId = optionalString(args, "assignment_id");

  if (assignmentId) {
    const scope = (optionalString(args, "scope") ?? "on_time") as ProgressScope;
    const progress = await getMyAssignmentProgress(
      slug,
      assignmentId,
      ctx.userId,
      scope,
    );
    return toolSuccess({
      domain: slug,
      assignment_id: assignmentId,
      ...progress,
    });
  }

  let page = 1;
  if (args.page !== undefined) {
    if (
      typeof args.page !== "number" ||
      !Number.isInteger(args.page) ||
      args.page < 1
    ) {
      throw new BadRequestError("page 必须为正整数");
    }
    page = args.page;
  }

  const workbench = await getEducationWorkbench(
    slug,
    ctx.userId,
    "learning",
    page,
  );
  return toolSuccess({
    domain: slug,
    ...workbench,
  });
}

async function handleUpdateKnowledgeSelfAssessment(
  args: Record<string, unknown>,
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  assertKnowledgeEnabled();
  await enforceRateLimit(`knowledge-diagnostic:user:${ctx.userId}`, {
    windowSec: 60,
    max: 30,
  });
  const result = await saveSelfAssessedPlacements(ctx.userId, {
    node_ids: args.node_ids,
    area_ids: args.area_ids,
    mode: args.mode,
  });
  return toolSuccess({ ...result });
}

async function handleDailyCheckin(
  ctx: McpDispatchContext,
): Promise<McpToolCallResult> {
  await enforceRateLimit(`checkin:user:${ctx.userId}`, {
    windowSec: 60,
    max: 10,
  });
  try {
    const result = await checkIn(ctx.userId);
    return toolSuccess({
      ...result,
      already_checked_in: false,
    });
  } catch (err) {
    if (err instanceof ConflictError) {
      const today = await getTodayCheckIn(ctx.userId);
      return toolSuccess({
        ...today,
        already_checked_in: true,
      });
    }
    throw err;
  }
}

/** 创建绑定 `noj-core` 领域服务的学习进度 MCP 适配器。 */
export function createLearningMcpAdapter(): McpServerAdapter {
  return {
    listTools: () => LEARNING_MCP_TOOLS,

    async callTool(
      name: string,
      args: Record<string, unknown>,
      ctx: McpDispatchContext,
    ): Promise<McpToolCallResult> {
      try {
        switch (name) {
          case "get_learning_overview":
            return await handleGetLearningOverview(args, ctx);
          case "get_knowledge_mastery":
            return await handleGetKnowledgeMastery(args, ctx);
          case "get_learning_recommendations":
            return await handleGetLearningRecommendations(args, ctx);
          case "get_knowledge_diagnostic":
            return await handleGetKnowledgeDiagnostic(args, ctx);
          case "diagnose_knowledge_node":
            return await handleDiagnoseKnowledgeNode(args, ctx);
          case "get_checkin_progress":
            return await handleGetCheckinProgress(args, ctx);
          case "get_assignment_progress":
            return await handleGetAssignmentProgress(args, ctx);
          case "update_knowledge_self_assessment":
            return await handleUpdateKnowledgeSelfAssessment(args, ctx);
          case "daily_checkin":
            return await handleDailyCheckin(ctx);
          default:
            return toolError(`未知工具：${name}`, "UNKNOWN_TOOL");
        }
      } catch (err) {
        if (err instanceof AppError) {
          return toolError(err.message, err.code);
        }
        throw err;
      }
    },

    listResources: () => LEARNING_MCP_RESOURCES,

    async readResource(
      uri: string,
      ctx: McpDispatchContext,
    ): Promise<McpResourceReadResult | null> {
      switch (uri) {
        case "noj://learning/mastery": {
          assertKnowledgeEnabled();
          const data = await readMyMastery(ctx.userId, null);
          return {
            contents: [{
              uri,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            }],
          };
        }
        case "noj://learning/checkin": {
          const [today, stats, history] = await Promise.all([
            getTodayCheckIn(ctx.userId),
            getCheckinStats(ctx.userId),
            getCheckinHistory(ctx.userId, 30),
          ]);
          return {
            contents: [{
              uri,
              mimeType: "application/json",
              text: JSON.stringify({ today, stats, history }, null, 2),
            }],
          };
        }
        case "noj://learning/diagnostic": {
          assertKnowledgeEnabled();
          const data = await readDiagnosticPlan(ctx.userId, null);
          return {
            contents: [{
              uri,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            }],
          };
        }
        default:
          return null;
      }
    },
  };
}
