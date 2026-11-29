/**
 * 评测机节点、多域授权、域级路由策略与 HTTP 任务租约表（方案 Y 单通道架构）。
 */
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { domains } from "./workspace.ts";
import { users } from "./identity.ts";

export type JudgeNodeOwnerType = "platform" | "domain";
export type JudgeNodeScope = "domains" | "global";
export type JudgeNodeStatus =
  | "pending"
  | "active"
  | "draining"
  | "disabled"
  | "revoked";
export type JudgeGrantStatus = "pending_domain" | "active" | "revoked";
export type DomainJudgeRoutingMode =
  | "prefer_dedicated"
  | "dedicated_only"
  | "platform_only";
export type JudgeLeaseStatus =
  | "queued"
  | "leased"
  | "completed"
  | "cancelled"
  | "expired";

export interface JudgeNodeCapabilities {
  judge_version?: string;
  pools?: ("oi-native" | "ai")[];
  max_concurrent?: number;
  active_tasks?: number;
  completed_tasks_total?: number;
  failed_tasks_total?: number;
  orphan_containers?: number;
  cache_items?: number;
  cache_bytes?: number;
  work_dir_bytes?: number;
  allow_evaluator_network?: boolean;
  official_images?: Record<string, string[]>;
  arch?: string;
}

export interface JudgeNodeRuntimeOverrides {
  max_concurrent?: number | null;
  enabled_pools?: ("oi-native" | "ai")[] | null;
  draining?: boolean;
  heartbeat_interval_sec?: number | null;
}

/** 已注册的评测机节点（覆盖官方内置节点与外部域管理员自带机器）。 */
export const judgeNodes = pgTable(
  "judge_nodes",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    owner_type: text("owner_type").$type<JudgeNodeOwnerType>().notNull(),
    owner_domain_id: text("owner_domain_id").references(() => domains.id, {
      onDelete: "set null",
    }),
    created_by: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    scope: text("scope").$type<JudgeNodeScope>().notNull().default("domains"),
    status: text("status").$type<JudgeNodeStatus>().notNull().default(
      "pending",
    ),
    token_hash: text("token_hash").notNull().unique(),
    token_prefix: text("token_prefix").notNull(),
    reported_capabilities: jsonb("reported_capabilities")
      .$type<JudgeNodeCapabilities>()
      .notNull()
      .default({}),
    runtime_overrides: jsonb("runtime_overrides")
      .$type<JudgeNodeRuntimeOverrides>()
      .notNull()
      .default({}),
    judge_version: text("judge_version"),
    last_ip: text("last_ip"),
    last_seen_at: text("last_seen_at"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (t) => ({
    ownerTypeCheck: check(
      "judge_nodes_owner_type_check",
      sql`${t.owner_type} IN ('platform', 'domain')`,
    ),
    scopeCheck: check(
      "judge_nodes_scope_check",
      sql`${t.scope} IN ('domains', 'global')`,
    ),
    statusCheck: check(
      "judge_nodes_status_check",
      sql`${t.status} IN ('pending', 'active', 'draining', 'disabled', 'revoked')`,
    ),
    slugAsciiCheck: check(
      "judge_nodes_slug_ascii_check",
      sql`${t.slug} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$'`,
    ),
    ownerDomainIdx: index("idx_judge_nodes_owner_domain").on(t.owner_domain_id),
    scopeStatusIdx: index("idx_judge_nodes_scope_status").on(t.scope, t.status),
  }),
);

/** 评测机 ↔ 域多对多授权表（1 条 = 域专属，多条 = 多域共用）。 */
export const judgeNodeGrants = pgTable(
  "judge_node_grants",
  {
    id: text("id").primaryKey(),
    node_id: text("node_id")
      .notNull()
      .references(() => judgeNodes.id, { onDelete: "cascade" }),
    domain_id: text("domain_id")
      .notNull()
      .references(() => domains.id, { onDelete: "cascade" }),
    grant_status: text("grant_status")
      .$type<JudgeGrantStatus>()
      .notNull()
      .default("active"),
    priority: integer("priority").notNull().default(100),
    allowed_pools: jsonb("allowed_pools")
      .$type<("oi-native" | "ai")[]>()
      .notNull()
      .default(["oi-native", "ai"]),
    granted_by: text("granted_by").references(() => users.id, {
      onDelete: "set null",
    }),
    accepted_by: text("accepted_by").references(() => users.id, {
      onDelete: "set null",
    }),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (t) => ({
    nodeDomainUnique: unique("judge_node_grants_node_domain_unique").on(
      t.node_id,
      t.domain_id,
    ),
    statusCheck: check(
      "judge_node_grants_status_check",
      sql`${t.grant_status} IN ('pending_domain', 'active', 'revoked')`,
    ),
    priorityCheck: check(
      "judge_node_grants_priority_check",
      sql`${t.priority} >= 0 AND ${t.priority} <= 10000`,
    ),
    domainLookupIdx: index("idx_judge_node_grants_domain_status").on(
      t.domain_id,
      t.grant_status,
      t.priority,
    ),
  }),
);

/** 域级评测路由策略表。 */
export const domainJudgePolicies = pgTable(
  "domain_judge_policies",
  {
    domain_id: text("domain_id")
      .primaryKey()
      .references(() => domains.id, { onDelete: "cascade" }),
    routing_mode: text("routing_mode")
      .$type<DomainJudgeRoutingMode>()
      .notNull()
      .default("prefer_dedicated"),
    fallback_wait_timeout_sec: integer("fallback_wait_timeout_sec")
      .notNull()
      .default(30),
    allow_global_external_nodes: boolean("allow_global_external_nodes")
      .notNull()
      .default(true),
    updated_at: text("updated_at").notNull(),
  },
  (t) => ({
    routingModeCheck: check(
      "domain_judge_policies_routing_mode_check",
      sql`${t.routing_mode} IN ('prefer_dedicated', 'dedicated_only', 'platform_only')`,
    ),
    fallbackTimeoutCheck: check(
      "domain_judge_policies_fallback_timeout_check",
      sql`${t.fallback_wait_timeout_sec} >= 0 AND ${t.fallback_wait_timeout_sec} <= 3600`,
    ),
  }),
);

/** 统一评测任务队列与租约归属表（PostgreSQL 事务化入队 + 防伪造结果归属校验）。 */
export const judgeTaskLeases = pgTable(
  "judge_task_leases",
  {
    id: text("id").primaryKey(),
    domain_id: text("domain_id")
      .notNull()
      .references(() => domains.id, { onDelete: "cascade" }),
    task_kind: text("task_kind").$type<"submission" | "self_test">().notNull(),
    submission_id: text("submission_id").notNull(),
    run_id: text("run_id").notNull(),
    user_id: text("user_id").notNull(),
    resource_pool: text("resource_pool")
      .$type<"oi-native" | "ai">()
      .notNull(),
    required_images: jsonb("required_images")
      .$type<string[]>()
      .notNull()
      .default([]),
    requires_llm_network: boolean("requires_llm_network")
      .notNull()
      .default(false),
    priority_rank: integer("priority_rank").notNull().default(2),
    routing_mode: text("routing_mode")
      .$type<DomainJudgeRoutingMode>()
      .notNull()
      .default("prefer_dedicated"),
    allow_global_external_nodes: boolean("allow_global_external_nodes")
      .notNull()
      .default(true),
    fallback_after_at: text("fallback_after_at"),
    status: text("status")
      .$type<JudgeLeaseStatus>()
      .notNull()
      .default("queued"),
    node_id: text("node_id").references(() => judgeNodes.id, {
      onDelete: "set null",
    }),
    lease_token_hash: text("lease_token_hash"),
    lease_expires_at: text("lease_expires_at"),
    attempt_count: integer("attempt_count").notNull().default(0),
    /** 底层支持包 / 产物原始存储 URL（仅 Core 内部代理下载使用，不下发给外部节点）。 */
    support_storage_url: text("support_storage_url"),
    artifact_storage_url: text("artifact_storage_url"),
    task_payload: jsonb("task_payload")
      .$type<Record<string, unknown>>()
      .notNull(),
    created_at: text("created_at").notNull(),
    leased_at: text("leased_at"),
    finished_at: text("finished_at"),
  },
  (t) => ({
    taskKindCheck: check(
      "judge_task_leases_task_kind_check",
      sql`${t.task_kind} IN ('submission', 'self_test')`,
    ),
    poolCheck: check(
      "judge_task_leases_pool_check",
      sql`${t.resource_pool} IN ('oi-native', 'ai')`,
    ),
    statusCheck: check(
      "judge_task_leases_status_check",
      sql`${t.status} IN ('queued', 'leased', 'completed', 'cancelled', 'expired')`,
    ),
    priorityCheck: check(
      "judge_task_leases_priority_check",
      sql`${t.priority_rank} IN (1, 2, 3)`,
    ),
    pollOrderIdx: index("idx_judge_task_leases_poll").on(
      t.status,
      t.priority_rank,
      t.created_at,
    ),
    nodeStatusIdx: index("idx_judge_task_leases_node_status").on(
      t.node_id,
      t.status,
    ),
    userClaimIdx: index("idx_judge_task_leases_user_active").on(
      t.user_id,
      t.resource_pool,
      t.task_kind,
      t.status,
    ),
    runIdIdx: index("idx_judge_task_leases_run_id").on(t.run_id),
    activeRunIdUnique: uniqueIndex("idx_judge_task_leases_active_run_id_unique")
      .on(t.run_id)
      .where(sql`${t.status} IN ('queued', 'leased')`),
  }),
);
