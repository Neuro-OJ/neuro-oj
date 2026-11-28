export type OfficialJudgeImagePool = 'oi-native' | 'ai';
export type JudgeNodeStatus = 'pending' | 'active' | 'draining' | 'disabled' | 'revoked';
export type JudgeGrantStatus = 'pending_domain' | 'active' | 'revoked';
export type DomainJudgeRoutingMode = 'prefer_dedicated' | 'dedicated_only' | 'platform_only';

export interface ImageComplianceItem {
  name: string;
  pool: OfficialJudgeImagePool;
  requiredRef: string;
  status: 'ready' | 'missing' | 'outdated';
  localTags: string[];
  pullCommand: string | null;
  nextRef?: string | null;
  nextReady?: boolean;
  nextPullCommand?: string | null;
}

export interface NodeImageComplianceReport {
  requiredVersion: string | null;
  nextVersion?: string | null;
  nextDeadline?: string | null;
  readyPools: OfficialJudgeImagePool[];
  warmupReadyPools?: OfficialJudgeImagePool[];
  items: ImageComplianceItem[];
  combinedPullCommand?: string | null;
  combinedWarmupPullCommand?: string | null;
  obsoleteLocalRefs?: string[];
  minAgentVersion?: string | null;
  agentUpdateRequired?: boolean;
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
  owner_type: 'platform' | 'domain';
  owner_domain_id: string | null;
  owner_domain_slug?: string | null;
  owner_domain_name?: string | null;
  scope: 'domains' | 'global';
  status: JudgeNodeStatus;
  token_prefix: string;
  online: boolean;
  judge_version: string | null;
  last_ip: string | null;
  last_seen_at: string | null;
  reported_capabilities: {
    pools?: OfficialJudgeImagePool[];
    max_concurrent?: number;
    active_tasks?: number;
    completed_tasks_total?: number;
    failed_tasks_total?: number;
    allow_evaluator_network?: boolean;
    official_images?: Record<string, string[]>;
    arch?: string;
  };
  runtime_overrides: {
    max_concurrent?: number;
    enabled_pools?: OfficialJudgeImagePool[];
    draining?: boolean;
    heartbeat_interval_sec?: number;
  };
  image_compliance: NodeImageComplianceReport;
  grants: JudgeNodeGrantView[];
  created_at: string;
  updated_at: string;
}

export interface CreateNodeResult {
  node: JudgeNodeView;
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

export interface DomainJudgeNodesPayload {
  policy: DomainJudgePolicyView;
  nodes: JudgeNodeView[];
  pending_invitations: JudgeNodeGrantView[];
}
