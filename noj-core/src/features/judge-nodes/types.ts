/**
 * 评测机节点管理模块的共享常量与视图类型定义。
 */
import type {
  DomainJudgeRoutingMode,
  JudgeGrantStatus,
  JudgeNodeCapabilities,
  JudgeNodeRuntimeOverrides,
  JudgeNodeStatus,
} from "../../shared/db/schema.ts";
import type {
  NodeImageComplianceReport,
  OfficialJudgeImagePool,
} from "../../shared/judge/official-images.ts";

export const BUILTIN_JUDGE_NODE_ID = "builtin-official-judge";
export const VALID_POOLS: readonly OfficialJudgeImagePool[] = [
  "oi-native",
  "ai",
];

export interface JudgeNodeHeartbeatCache {
  active_tasks: number;
  max_concurrent: number;
  completed_tasks_total: number;
  failed_tasks_total: number;
  orphan_containers: number;
  cache_items: number;
  cache_bytes: number;
  work_dir_bytes: number;
  pools: OfficialJudgeImagePool[];
  official_images: Record<string, string[]>;
  allow_evaluator_network: boolean;
  judge_version: string;
  updated_at_ms: number;
}

export interface JudgeNodeGrantView {
  id: string;
  node_id: string;
  node_slug?: string;
  node_name?: string;
  owner_domain_slug?: string | null;
  owner_domain_name?: string | null;
  domain_id: string;
  domain_slug?: string;
  domain_name?: string;
  grant_status: JudgeGrantStatus;
  priority: number;
  allowed_pools: OfficialJudgeImagePool[];
  created_at: string;
  updated_at: string;
}

export interface JudgeNodeView {
  id: string;
  slug: string;
  name: string;
  description: string;
  owner_type: "platform" | "domain";
  owner_domain_id: string | null;
  owner_domain_slug?: string | null;
  owner_domain_name?: string | null;
  scope: "domains" | "global";
  status: JudgeNodeStatus;
  token_prefix: string;
  online: boolean;
  judge_version: string | null;
  last_ip: string | null;
  last_seen_at: string | null;
  reported_capabilities: JudgeNodeCapabilities;
  runtime_overrides: JudgeNodeRuntimeOverrides;
  image_compliance: NodeImageComplianceReport;
  grants: JudgeNodeGrantView[];
  created_at: string;
  updated_at: string;
}

export interface CreateNodeResult {
  node: JudgeNodeView;
  /** 明文令牌：仅创建与轮换时返回一次，绝不再次展示。 */
  node_token: string;
  deploy_commands: {
    pull_images: string[];
    docker_run: string;
  };
}

export interface DomainJudgePolicyView {
  domain_id: string;
  routing_mode: DomainJudgeRoutingMode;
  fallback_wait_timeout_sec: number;
  allow_global_external_nodes: boolean;
  updated_at: string | null;
}

export interface DomainSystemBanner {
  id: string;
  kind: "judge_image_outdated" | "judge_image_warmup" | "judge_agent_outdated";
  severity: "warning" | "error";
  dismissible: false;
  message: string;
  action_label: string | null;
  action_to: string | null;
}
