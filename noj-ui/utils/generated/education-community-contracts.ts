// deno-fmt-ignore-file
/* eslint-disable */
/**
 * 由 `scripts/gen-api-contracts.ts` 自动生成，禁止手工修改。
 * 事实源：`noj-core/src/shared/api-contracts/education-community.ts`
 */
/**
 * 教学与社区共享 API 契约（education / community 跨端唯一事实源）。
 *
 * 约束：
 * - 只能包含纯 TypeScript 类型与字面量常量，不得导入运行时模块或 Deno/Node 专属 API；
 * - 修改本文件后需运行 `deno run -A scripts/gen-api-contracts.ts` 同步各端生成文件；
 * - CI 由 `scripts/gen-api-contracts.ts --check` 拦截双端契约漂移。
 */

// ── Community（板块、帖子、评论、配置、预设、举报与处罚） ──

/** 社区帖子类型枚举。 */
export const COMMUNITY_POST_TYPES = [
  "solution",
  "discussion",
] as const;
export type CommunityPostType = (typeof COMMUNITY_POST_TYPES)[number];

/** 社区帖子状态枚举。 */
export const COMMUNITY_POST_STATUSES = [
  "draft",
  "pending",
  "published",
  "hidden",
  "deleted",
] as const;
export type CommunityPostStatus = (typeof COMMUNITY_POST_STATUSES)[number];

/** 社区评论状态枚举（无 draft）。 */
export const COMMUNITY_COMMENT_STATUSES = [
  "pending",
  "published",
  "hidden",
  "deleted",
] as const;
export type CommunityCommentStatus =
  (typeof COMMUNITY_COMMENT_STATUSES)[number];

/** 内容审核可切换的状态（路由层参数校验用）。 */
export const MODERATION_STATUSES = [
  "published",
  "hidden",
  "deleted",
] as const;
export type ModerationStatus = (typeof MODERATION_STATUSES)[number];

/** 帖子治理开关字段枚举。 */
export const POST_FLAG_FIELDS = ["is_locked", "is_pinned"] as const;
export type PostFlagField = (typeof POST_FLAG_FIELDS)[number];

/** 举报分类（用户侧必选，工单/后台展示）。 */
export const REPORT_CATEGORIES = [
  "违法违规",
  "人身侵权",
  "涉嫌欺诈",
  "侵权抄袭",
  "垃圾信息",
  "站外风险引流",
  "AI生成内容问题",
  "其他",
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

/** 举报目标内容类型枚举。 */
export const REPORT_CONTENT_TYPES = ["post", "comment"] as const;
export type ReportContentType = (typeof REPORT_CONTENT_TYPES)[number];

/** 举报工单状态枚举。 */
export const REPORT_STATUSES = [
  "pending",
  "resolved",
  "dismissed",
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** 举报列表筛选状态枚举。 */
export const REPORT_FILTER_STATUSES = [
  "pending",
  "resolved",
  "dismissed",
  "all",
] as const;
export type ReportFilterStatus = (typeof REPORT_FILTER_STATUSES)[number];

/** 举报处理动作枚举。 */
export const REPORT_PROCESS_ACTIONS = ["remove_content", "ban"] as const;
export type ReportProcessAction = (typeof REPORT_PROCESS_ACTIONS)[number];

/** 账号封禁作用域枚举。 */
export const USER_BAN_SCOPES = ["platform", "social"] as const;
export type UserBanScope = (typeof USER_BAN_SCOPES)[number];

/** 社区预设（admin 路由参数与后台预设选择器共用）。 */
export const COMMUNITY_PRESETS = [
  "public",
  "private",
  "knowledge",
] as const;
export type CommunityPreset = (typeof COMMUNITY_PRESETS)[number];

/** 社区通知基础类型（与 `community_notifications_type_check` 非教学枚举一致）。 */
export const COMMUNITY_BASE_NOTIFICATION_TYPES = [
  "reply",
  "like",
  "follow",
  "moderation",
  "clarification",
  "report",
  "ban",
] as const;
export type CommunityBaseNotificationType =
  (typeof COMMUNITY_BASE_NOTIFICATION_TYPES)[number];

/** 社区轻量用户引用（作者、评论者、举报者等）。 */
export interface CommunityAuthorRef {
  id: string;
  username: string;
  avatar_url?: string | null;
}

/** 社区讨论板块公共基础字段。 */
export interface CommunityBoardBase {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_archived: boolean;
}

/** 社区讨论板块完整响应 DTO。 */
export interface CommunityBoard extends CommunityBoardBase {
  domain_id?: string;
  sort_order: number;
  revision: number;
  created_at?: string;
  updated_at: string;
}

/** 创建社区讨论板块请求体。 */
export interface CreateCommunityBoardInput {
  slug: string;
  name: string;
  description?: string;
  sort_order?: number;
}

/** 更新社区讨论板块请求体。 */
export interface UpdateCommunityBoardInput {
  name?: string;
  description?: string;
  sort_order?: number;
  is_archived?: boolean;
}

/** 社区全局/基础配置项（服务端内部及管理写入口共用）。 */
export interface CommunityConfig {
  enabled: boolean;
  guest_read_enabled: boolean;
  read_only: boolean;
  solutions_enabled: boolean;
  discussions_enabled: boolean;
  comments_enabled: boolean;
  external_images_enabled: boolean;
  solution_requires_accepted: boolean;
  new_user_review_hours: number;
  post_max_length: number;
  comment_max_length: number;
  post_interval_seconds: number;
}

/** 域社区 `/config` 接口面向前端返回的配置视图（含当前访问者权限与动态状态）。 */
export interface CommunityConfigView {
  domain_id?: string;
  enabled: boolean;
  guest_read_enabled: boolean;
  read_only: boolean;
  solutions_enabled: boolean;
  discussions_enabled: boolean;
  comments_enabled: boolean;
  external_images_enabled: boolean;
  solution_requires_accepted: boolean;
  new_user_review_hours?: number;
  post_max_length?: number;
  comment_max_length?: number;
  post_interval_seconds?: number;
  permissions: Record<string, boolean>;
  /** 赛时社区全局静默：存在未结束公开赛且当前用户非审核员时为 true，写入入口应禁用。 */
  contest_silence?: boolean;
  /**
   * 新用户预审：当前账号在 `new_user_review_hours` 窗口内，发出的帖子/评论会先进入
   * pending 队列（只有自己与审核员可见），编辑区应提前提示。
   */
  under_review?: boolean;
}

/** 创建社区帖子请求体。 */
export interface CommunityPostInput {
  type: CommunityPostType;
  title?: string;
  content: string;
  problem_id?: string;
  board_id?: string;
  /**
   * 请求标记为官方题解。
   *
   * **服务层校验**：仅题目 owner 或审核员的声明被信任，
   * 普通用户传 true 会被静默忽略（不报错，避免探测题目归属）。
   */
  is_official?: boolean;
}

/** 社区帖子行 DTO。 */
export interface CommunityPost {
  id: string;
  public_id?: string;
  type: CommunityPostType;
  title: string | null;
  content: string;
  status: CommunityPostStatus;
  is_locked: boolean;
  is_pinned: boolean;
  /** 官方题解标记：由题目 owner 或审核员设置，题解列表置顶展示。 */
  is_official: boolean;
  problem_id: string | null;
  board_id: string | null;
  author_id: string;
  moderation_reason: string | null;
  created_at: string;
  updated_at: string;
}

/** 社区帖子列表行 DTO。 */
export interface CommunityPostRow {
  post: CommunityPost;
  author: CommunityAuthorRef;
  comments: number;
}

/** 社区帖子关联题目引用（结构对齐 `core-domains.ts#ProblemReference`）。 */
export interface CommunityProblemReference {
  problem_id: string;
  source_domain_id: string;
  source_domain_slug: string;
  number: number;
  qualified_ref: string;
  display_ref: string;
}

/** 社区帖子详情响应 DTO。 */
export interface CommunityPostDetail {
  post: CommunityPost;
  author: CommunityAuthorRef;
  problem_title: string | null;
  problem_reference: CommunityProblemReference | null;
  comments?: number;
}

/** 各类型已发布帖子计数。 */
export interface CommunityCounts {
  solution: number;
  discussion: number;
}

/** 社区评论行 DTO。 */
export interface CommunityComment {
  id: string;
  post_id: string;
  author_id: string;
  parent_id: string | null;
  content: string;
  status: CommunityCommentStatus;
  moderation_reason: string | null;
  created_at: string;
  updated_at: string;
}

/** 社区评论列表行 DTO。 */
export interface CommunityCommentRow {
  comment: CommunityComment;
  author: CommunityAuthorRef;
}

/** 待审核评论管理列表行 DTO（含所属帖子标题上下文）。 */
export interface CommunityPendingCommentRow {
  comment: CommunityComment;
  author: CommunityAuthorRef;
  post_title: string | null;
}

/** 创建社区举报工单请求体。 */
export interface CreateCommunityReportInput {
  post_id?: string;
  comment_id?: string;
  reason: string;
  category?: ReportCategory | string;
}

/** 举报关联封禁摘要。 */
export interface CommunityReportBanSummary {
  id: string;
  scope: UserBanScope;
  banned_until: string | null;
  unbanned_at?: string | null;
}

/** 社区举报管理列表行 DTO（含举报者、目标摘要、处理者与关联封禁）。 */
export interface CommunityReportRow {
  report: {
    id: string;
    reporter_id: string;
    post_id: string | null;
    comment_id: string | null;
    assignment_id?: string | null;
    feedback_id?: string | null;
    help_id?: string | null;
    content_type: string;
    category: string;
    reason: string;
    content_snapshot: string;
    status: ReportStatus;
    resolution: string | null;
    resolved_by: string | null;
    resolved_at: string | null;
    created_at: string;
    updated_at: string;
  };
  reporter: CommunityAuthorRef;
  reported_author: { id: string; username: string } | null;
  resolved_by_user: { id: string; username: string } | null;
  active_sanction: boolean;
  ban: CommunityReportBanSummary | null;
  post: {
    id: string;
    title: string | null;
    content: string;
    type: string;
    author_id: string;
  } | null;
  comment: {
    id: string;
    content: string;
    post_id: string;
    author_id: string;
  } | null;
  message: {
    id: string;
    content: string;
    type: string;
    conversation_id: string;
    sender_id: string;
  } | null;
}

/** 社区举报工单详情响应 DTO。 */
export interface CommunityReportDetail {
  report: {
    id: string;
    reporter_id: string;
    post_id: string | null;
    comment_id: string | null;
    content_type: string;
    category: string;
    reason: string;
    content_snapshot: string;
    status: ReportStatus;
    resolution: string | null;
    resolved_by: string | null;
    resolved_at: string | null;
    created_at: string;
  };
  reporter: CommunityAuthorRef;
  post: {
    id: string;
    title: string | null;
    content: string;
    type: string;
    author_id: string;
  } | null;
  comment: {
    id: string;
    content: string;
    post_id: string;
    author_id: string;
  } | null;
  ban: CommunityReportBanSummary | null;
}

/** 社区禁言处罚记录 DTO。 */
export interface CommunitySanction {
  id: string;
  domain_id?: string;
  user_id: string;
  reason: string;
  expires_at: string | null;
  created_by?: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  created_at: string;
  updated_at: string;
}

// ── Education（班级、成员、入班邀请/导入、作业、矩阵与进度、批注、互动、补题、工作台） ──

/** 班级内身份枚举（不能作为 Domain 或平台权限）。 */
export const CLASSROOM_ROLES = ["student"] as const;
export type ClassroomRole = (typeof CLASSROOM_ROLES)[number];

/** 班级状态枚举。 */
export const CLASSROOM_STATUSES = ["active", "archived"] as const;
export type ClassroomStatus = (typeof CLASSROOM_STATUSES)[number];

/** 班级成员状态枚举。 */
export const CLASSROOM_MEMBER_STATUSES = ["active", "removed"] as const;
export type ClassroomMemberStatus = (typeof CLASSROOM_MEMBER_STATUSES)[number];

/** 固定教学授权能力枚举；不可组合任意权限字符串。 */
export const TEACHING_CAPABILITIES = [
  "progress:read",
  "submissions:read",
  "assignments:manage",
  "feedback:write",
  "help:manage",
  "students:manage",
] as const;
export type TeachingCapability = (typeof TEACHING_CAPABILITIES)[number];

/** 作业持久生命周期状态枚举（截止与评测等待由事实计算）。 */
export const ASSIGNMENT_STATES = [
  "draft",
  "scheduled",
  "published",
  "archived",
] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

/** 作业有效提交来源策略枚举。 */
export const ASSIGNMENT_SUBMISSION_SOURCES = [
  "assignment_only",
  "domain_any",
] as const;
export type AssignmentSubmissionSource =
  (typeof ASSIGNMENT_SUBMISSION_SOURCES)[number];

/** 作业题目达标要求枚举。 */
export const ASSIGNMENT_REQUIREMENTS = ["accepted", "min_score"] as const;
export type AssignmentRequirement = (typeof ASSIGNMENT_REQUIREMENTS)[number];

/** 已发布/预约作业的生命周期变更动作枚举。 */
export const ASSIGNMENT_LIFECYCLE_ACTIONS = [
  "extend",
  "end",
  "archive",
] as const;
export type AssignmentLifecycleAction =
  (typeof ASSIGNMENT_LIFECYCLE_ACTIONS)[number];

/** 正式作业进度状态枚举（updating 仅由读取接口描述尚未完成的投影）。 */
export const ASSIGNMENT_PROGRESS_STATES = [
  "not_started",
  "judging",
  "below_target",
  "achieved",
  "unavailable",
] as const;
export type AssignmentProgressStatus =
  (typeof ASSIGNMENT_PROGRESS_STATES)[number];

/** 学情统计时间窗范围枚举。 */
export const PROGRESS_SCOPES = ["on_time", "current"] as const;
export type ProgressScope = (typeof PROGRESS_SCOPES)[number];

/** 作业矩阵目标学生筛选口径枚举。 */
export const ASSIGNMENT_RECIPIENT_FILTERS = [
  "current",
  "historical",
  "all",
] as const;
export type AssignmentRecipientFilter =
  (typeof ASSIGNMENT_RECIPIENT_FILTERS)[number];

/** 教学提交记录来源类型枚举（普通/产物提交 vs 客观题套卷提交）。 */
export const TEACHING_SUBMISSION_KINDS = ["submission", "objective"] as const;
export type TeachingSubmissionKind = (typeof TEACHING_SUBMISSION_KINDS)[number];

/** 班级批量导入逐行处理动作枚举（始终仅产生学生身份或邮箱邀请）。 */
export const CLASSROOM_IMPORT_ACTIONS = [
  "join",
  "invite",
  "replace_invite",
  "already_member",
  "already_invited",
  "error",
] as const;
export type ClassroomImportAction = (typeof CLASSROOM_IMPORT_ACTIONS)[number];

/** 班级入班申请状态枚举。 */
export const CLASSROOM_JOIN_REQUEST_STATUSES = [
  "pending",
  "approved",
  "rejected",
] as const;
export type ClassroomJoinRequestStatus =
  (typeof CLASSROOM_JOIN_REQUEST_STATUSES)[number];

/** 班级入班申请审核决定枚举。 */
export const CLASSROOM_JOIN_REVIEW_DECISIONS = ["approve", "reject"] as const;
export type ClassroomJoinReviewDecision =
  (typeof CLASSROOM_JOIN_REVIEW_DECISIONS)[number];

/** 作业求助工单（Issue）状态枚举。 */
export const ASSIGNMENT_HELP_STATES = ["open", "resolved"] as const;
export type AssignmentHelpState = (typeof ASSIGNMENT_HELP_STATES)[number];

/** 比赛补题榜单数据来源枚举。 */
export const CONTEST_REMEDIATION_RANKING_SOURCES = [
  "live",
  "official",
] as const;
export type ContestRemediationRankingSource =
  (typeof CONTEST_REMEDIATION_RANKING_SOURCES)[number];

/** 作业反馈/全体通知查询范围枚举。 */
export const FEEDBACK_LIST_SCOPES = ["all", "broadcast"] as const;
export type FeedbackListScope = (typeof FEEDBACK_LIST_SCOPES)[number];

/** 作业反馈/全体通知排序方向枚举。 */
export const FEEDBACK_LIST_ORDERS = ["asc", "desc"] as const;
export type FeedbackListOrder = (typeof FEEDBACK_LIST_ORDERS)[number];

/** 教学通知类型枚举（使用定位与类型，不保存私有正文摘要）。 */
export const EDUCATION_NOTICE_TYPES = [
  "assignment",
  "assignment_changed",
  "resource_unavailable",
  "feedback",
  "help",
  "help_reply",
] as const;
export type EducationNoticeType = (typeof EDUCATION_NOTICE_TYPES)[number];

/** 教学视图中使用的精简题号引用。 */
export interface TeachingProblemDisplayReference {
  display_ref: string;
  qualified_ref: string;
}

/** 教学题目视图中透出的公开赛保护摘要。 */
export interface TeachingContestProtectionRef {
  contestId: string;
  publicId: string;
  title: string;
}

/** 班级列表项 DTO。 */
export interface Classroom {
  id: string;
  domain_id: string;
  name: string;
  description: string;
  stage_tag: string;
  status: ClassroomStatus;
  revision: number;
  archived_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

/** 班级详情 DTO（仅包含当前访问者任职及能力，不附带同学成绩）。 */
export interface ClassroomDetail extends Classroom {
  membership: { role: ClassroomRole; status: string } | null;
  capabilities: TeachingCapability[];
  manages_domain: boolean;
  historical_student?: boolean;
}

/** 班级成员行 DTO。 */
export interface ClassroomMember {
  id: string;
  user_id: string;
  username: string;
  role: ClassroomRole;
  status: ClassroomMemberStatus;
  effective_active: boolean;
  capabilities?: TeachingCapability[];
}

/** 班级邀请列表条目 DTO（不含明文令牌或哈希）。 */
export interface ClassroomInvitationRecord {
  id: string;
  email: string;
  used_at: string | null;
  revoked_at: string | null;
  expires_at: string;
}

/** CSV 批量入班解析行（只定位已有账号或邮箱邀请，不提供账号创建字段）。 */
export interface ClassroomImportEntry {
  row: number;
  email: string;
  username: string;
  error?: string;
}

/** 班级批量导入预览/执行逐行计划 DTO。 */
export interface ClassroomImportRow extends ClassroomImportEntry {
  action: ClassroomImportAction;
  user_id: string | null;
  matched_username: string | null;
  invitation_ids: string[];
  invitation_id?: string;
  expires_at?: string;
  token?: string;
}

/** 班级批量导入汇总计数。 */
export interface ClassroomImportSummary {
  total: number;
  join: number;
  invite: number;
  skipped: number;
  errors: number;
}

/** 班级批量导入预览响应 DTO。 */
export interface ClassroomImportPreview {
  revision: number;
  preview_hash: string;
  rows: ClassroomImportRow[];
  summary: ClassroomImportSummary;
}

/** 班级批量导入执行响应 DTO。 */
export interface ClassroomImportResult {
  replayed: boolean;
  rows: ClassroomImportRow[];
  summary: ClassroomImportSummary;
}

/** 班级入班申请记录 DTO。 */
export interface ClassroomJoinRequest {
  id: string;
  user_id: string;
  username?: string;
  reason: string;
  status: ClassroomJoinRequestStatus;
  created_at: string;
}

/** 班级入班申请页视图 DTO。 */
export interface ClassroomJoinView {
  classroom_id: string;
  name: string;
  status: ClassroomStatus;
  domain_slug?: string;
  is_member: boolean;
  can_apply: boolean;
  request: ClassroomJoinRequest | null;
}

/** 作业 DTO。 */
export interface Assignment {
  id: string;
  classroom_id: string;
  title: string;
  description: string;
  state: AssignmentState;
  revision: number;
  publish_at: string | null;
  published_at: string | null;
  deadline_at: string | null;
  ended_at: string | null;
  archived_at: string | null;
  publish_error: string | null;
  submission_source: AssignmentSubmissionSource;
  include_previous_submissions: boolean;
}

/** 作业源自题单时的统一达标规则。 */
export interface AssignmentTrainingRule {
  requirement: AssignmentRequirement;
  minimum_score: number | null;
}

/** 作业草稿单题输入项（分数 ×100 整数，6000 表示 60 分）。 */
export interface AssignmentDraftItemInput {
  binding_id: string;
  requirement: AssignmentRequirement;
  minimum_score?: number | null;
}

/** 创建/保存作业草稿请求体（分数输入与存储沿用 ×100 整数，6000 表示 60 分）。 */
export interface AssignmentDraftInput {
  title: string;
  description?: string;
  deadline_at?: string | null;
  include_previous_submissions?: boolean;
  submission_source?: AssignmentSubmissionSource;
  target_student_ids?: string[] | null;
  training?: {
    id: string;
    requirement: AssignmentRequirement;
    minimum_score?: number | null;
  };
  items?: AssignmentDraftItemInput[];
}

/** 复制已有作业为独立草稿的请求体。 */
export interface AssignmentCopyInput {
  title?: string;
  description?: string;
  item_ids?: string[];
  target_student_ids?: string[] | null;
  deadline_at?: string | null;
  include_previous_submissions?: boolean;
  submission_source?: AssignmentSubmissionSource;
}

/** 作业详情中的单题条目 DTO。 */
export interface AssignmentDetailItem {
  id: string;
  binding_id: string;
  requirement: AssignmentRequirement;
  minimum_score: number | null;
  reference: TeachingProblemDisplayReference;
  answer_version_id: string | null;
  policy_revision: number | null;
}

/** 作业详情响应 DTO。 */
export interface AssignmentDetail extends Assignment {
  target_student_ids?: string[] | null;
  source_training_id: string | null;
  source_training_rule: AssignmentTrainingRule | null;
  items: AssignmentDetailItem[];
}

/** 作业编辑器选用的本域题目候选项。 */
export interface TeachingProblemOption {
  binding_id: string;
  title: string;
  kind: string;
  version: number;
  reference: TeachingProblemDisplayReference;
}

/** 学情矩阵与本人进度单元格 DTO。 */
export interface TeachingCell {
  can_read_code?: boolean;
  item_id: string;
  user_id: string;
  status: AssignmentProgressStatus | "updating";
  score: number | null;
  accepted: boolean;
  updating: boolean;
  late: boolean;
  source_submission_id: string | null;
  source_kind: TeachingSubmissionKind | null;
  source_attempt_id?: string | null;
  accepted_attempt_id?: string | null;
  evaluated_version_id: string | null;
  policy_revision: number;
  projection_revision?: number | null;
  updated_at?: string | null;
}

/** 学情矩阵与本人进度中的题目列元数据。 */
export interface TeachingItem {
  contest_protection?: TeachingContestProtectionRef[];
  can_read?: boolean;
  can_practice?: boolean;
  id: string;
  reference: TeachingProblemDisplayReference;
  problem_id: string;
  binding_id: string;
  sort_order?: number;
  requirement: AssignmentRequirement;
  minimum_score: number | null;
  resource_available: boolean;
  answer_version_id: string | null;
  policy_revision: number;
}

/** 学情矩阵学生行 DTO。 */
export interface MatrixRow {
  user_id: string;
  username: string;
  recipient_status: string;
  joined_at?: string;
  left_at?: string | null;
  cells: TeachingCell[];
}

/** 作业学情矩阵响应 DTO。 */
export interface MatrixData {
  page: number;
  per_page: number;
  total: number;
  scope: ProgressScope;
  updating: boolean;
  items: TeachingItem[];
  rows: MatrixRow[];
}

/** 学生本人作业进度响应 DTO。 */
export interface MyProgress {
  scope: ProgressScope;
  updating: boolean;
  recipient_status: string;
  items: TeachingItem[];
  cells: TeachingCell[];
}

/** 教学模块统一分页响应壳。 */
export interface TeachingPage<T> {
  data: T[];
  total: number;
  page: number;
  per_page: number;
}

/** 教学提交视图 DTO（仅包含原提交及授权汇总，不含测试数据或标答）。 */
export interface TeachingSubmission {
  id: string;
  kind: TeachingSubmissionKind;
  domain_id: string;
  user_id: string;
  problem_id: string;
  binding_id: string | null;
  source_slug: string;
  source_domain_id: string;
  number: number;
  display_ref: string;
  contest_id: string | null;
  created_at: string;
  submitted_version_id: string | null;
  language: string | null;
  status: string;
  score: number | null;
  accepted: boolean;
  file_name: string | null;
  has_artifact: boolean;
  verdict: string | null;
  time_ms: number | null;
  memory_kb: number | null;
  code?: string | null;
  answers?: Record<string, Array<string | boolean>> | null;
}

/** 教学 OI 评测尝试详情中的测试点摘要。 */
export interface TeachingOiCase {
  id?: string;
  case_id?: string;
  verdict?: string;
  status?: string;
  score?: number;
  max_score?: number;
  time_ms?: number;
  memory_kb?: number;
}

/** 教学视图中的正式评测尝试记录 DTO。 */
export interface TeachingAttempt {
  id: string;
  sequence: number;
  source: string;
  state: string;
  result_kind: string | null;
  problem_version_id: string | null;
  created_at: string;
  finished_at: string | null;
  score: number | null;
  accepted: boolean;
  verdict: string | null;
  current_formal: boolean;
  matches_policy: boolean;
  oi: null | {
    subtasks?: Array<{
      id: string;
      verdict?: string;
      status?: string;
      score?: number;
      max_score?: number;
      cases?: TeachingOiCase[];
    }>;
    cases?: TeachingOiCase[];
  };
}

/** 作业单元格提交依据分页响应 DTO。 */
export interface AssignmentSubmissionEvidence {
  page: number;
  per_page: number;
  total: number;
  scope: ProgressScope;
  policy: {
    mode: "any" | "exact";
    required_version_id: string | null;
    revision: number;
    resource_available: boolean;
  };
  data: Array<TeachingSubmission & { candidate_attempt_ids: string[] }>;
}

/** 提交产物可预览文本文件条目。 */
export interface TeachingTextFileEntry {
  file_name: string;
  size_bytes: number;
}

/** 提交可预览文本文件清单响应 DTO。 */
export interface TeachingTextFilesResponse {
  submission_id: string;
  files: TeachingTextFileEntry[];
}

/** 教学源码/文本预览响应 DTO。 */
export interface TeachingText {
  submission_id: string;
  file_name: string;
  text: string;
  source_hash: string;
  line_count: number;
}

/** 行批注输入中的哈希由预览接口提供，防止把旧文件的行号写入其他内容。 */
export interface SubmissionAnnotationInput {
  file_name: string;
  source_hash: string;
  start_line: number;
  end_line: number;
  body: string;
}

/** 源码行批注 DTO。 */
export interface LineAnnotation {
  id: string;
  submission_id: string;
  file_name: string;
  source_hash: string;
  start_line: number;
  end_line: number;
  author_id: string;
  author_name?: string;
  body: string;
  revision: number;
  created_at: string;
}

/** 作业全体通知与学生反馈 DTO。 */
export interface AssignmentFeedback {
  id: string;
  target_user_id: string | null;
  target_name?: string | null;
  author_id: string;
  author_name: string;
  body: string;
  revision: number;
  created_at: string;
  updated_at?: string;
}

/** 求助只可关联本人同域提交及当前任务题目。 */
export interface AssignmentHelpInput {
  body: string;
  item_id?: string | null;
  submission?: { id: string; kind: TeachingSubmissionKind } | null;
}

/** 作业求助工单回复条目 DTO。 */
export interface AssignmentHelpReply {
  id: string;
  author_id?: string;
  author_name: string;
  is_coach?: boolean;
  body: string;
  created_at: string;
}

/** 作业求助工单 DTO。 */
export interface AssignmentHelp {
  id: string;
  user_id: string;
  author_name?: string;
  item_id: string | null;
  body: string;
  state: AssignmentHelpState;
  revision: number;
  created_at?: string;
  updated_at?: string;
  reply_count?: number;
  answered_by_coach?: boolean;
  replies?: AssignmentHelpReply[];
  reply_page?: number;
  reply_total?: number;
}

/** 补题候选学生条目。 */
export interface RemediationStudentCandidate {
  user_id: string;
  username: string;
  item_ids: string[];
}

/** 补题候选题目条目。 */
export interface RemediationItemCandidate {
  id: string;
  binding_id: string | null;
  label?: string;
  reference: TeachingProblemDisplayReference;
  requirement: AssignmentRequirement;
  minimum_score: number | null;
  resource_available: boolean;
  policy_revision: number;
}

/** 补题预览排除统计摘要。 */
export interface RemediationExcludedSummary {
  pending_cells: number;
  unavailable_items: number;
  historical_students: number;
  nonparticipants?: number;
}

/** 作业来源补题预览响应 DTO。 */
export interface AssignmentRemediationPreview {
  source: {
    kind: "assignment";
    id: string;
    title: string;
    revision: number;
    scope: ProgressScope;
  };
  preview_token: string;
  updating: boolean;
  students: RemediationStudentCandidate[];
  items: RemediationItemCandidate[];
  excluded: RemediationExcludedSummary;
}

/** 补题选人选题通用确认输入。 */
export interface RemediationSelectionInput {
  title: string;
  target_student_ids: string[];
  item_ids: string[];
  deadline_at: string | null;
}

/** 补题创建请求体（仍需显式选择学生与题目，并校验已预览事实）。 */
export interface AssignmentRemediationInput {
  title: string;
  scope: ProgressScope;
  preview_token: string;
  target_student_ids: string[];
  item_ids: string[];
  deadline_at?: string | null;
}

/** 比赛补题规则（比赛成绩仅用于选人选题；新作业仍跟随本域题库口径）。 */
export interface ContestRemediationRule {
  contest_id: string;
  ranking_source: ContestRemediationRankingSource;
  requirement: AssignmentRequirement;
  minimum_score?: number | null;
}

/** 比赛来源补题候选题目条目（含赛题标签）。 */
export interface ContestRemediationItemCandidate {
  id: string;
  binding_id: string | null;
  label: string;
  reference: TeachingProblemDisplayReference;
  requirement: AssignmentRequirement;
  minimum_score: number | null;
  resource_available: boolean;
  policy_revision: number;
}

/** 比赛来源补题预览响应 DTO。 */
export interface ContestRemediationPreview {
  source: {
    kind: "contest";
    id: string;
    title: string;
    revision: number;
    ranking_source: ContestRemediationRankingSource;
    snapshot_version: number | null;
  };
  preview_token: string;
  updating: boolean;
  students: RemediationStudentCandidate[];
  items: ContestRemediationItemCandidate[];
  excluded: RemediationExcludedSummary;
}

/** 比赛补题创建请求体（不包含域或原成绩覆盖，只含已预览的学生与源题）。 */
export interface ContestRemediationInput extends ContestRemediationRule {
  title: string;
  target_student_ids: string[];
  item_ids: string[];
  preview_token: string;
  deadline_at?: string | null;
}

/** 教学工作台任务聚合摘要。 */
export interface EducationWorkbenchAssignmentSummary {
  total_students: number | null;
  total_items: number;
  achieved_cells: number | null;
  below_target_students: number | null;
  unavailable_items: number;
  updating: boolean;
}

/** 教学/学习工作台作业任务条目 DTO（对应大盘 `EducationDashboardTask`）。 */
export interface EducationWorkbenchAssignment {
  id: string;
  title: string;
  classroom_id: string;
  classroom_name: string;
  state: AssignmentState;
  published_at: string | null;
  deadline_at: string | null;
  ended_at: string | null;
  summary: EducationWorkbenchAssignmentSummary;
}

/** 教学/学习工作台待处理求助摘要条目 DTO。 */
export interface EducationWorkbenchHelpRequest {
  id: string;
  assignment_id: string;
  assignment_title: string;
  classroom_id: string;
  classroom_name: string;
  state: AssignmentHelpState;
  created_at: string;
}

/** 教学/学习大盘响应 DTO（与后端 `getEducationWorkbench` 一致）。 */
export interface EducationWorkbenchData {
  assignments: EducationWorkbenchAssignment[];
  help_requests: EducationWorkbenchHelpRequest[];
  page: number;
  per_page: number;
  total: number;
}

/** 教学通知行 DTO。 */
export interface TeachingNotice {
  id: string;
  type: EducationNoticeType;
  assignment_id: string;
  feedback_id: string | null;
  help_id: string | null;
  reply_id: string | null;
  created_at: string;
  read_at: string | null;
}

// ── Notifications（账号与域通知统一聚合模型） ─────────────────

/** 全部站内通知类型（社区互动 / 审核举报封禁 / 教学任务与求助）。 */
export type CommunityNotificationType =
  | CommunityBaseNotificationType
  | EducationNoticeType;

/** 站内通知扩展数据负载。 */
export interface CommunityNotificationData {
  status?: string;
  reason?: string;
  contest_id?: string;
  clarification_id?: string;
  problem_label?: string | null;
  is_public?: boolean;
  report_id?: string;
  scope?: string;
  banned_until?: string | null;
  banned_at?: string;
  message?: string;
  resolution?: string;
}

/** 账号通知列表/详情行 DTO。 */
export interface CommunityNotificationRow {
  domain?: { id: string; slug: string; name: string } | null;
  notification: {
    id: string;
    type: CommunityNotificationType;
    post_id: string | null;
    comment_id: string | null;
    assignment_id?: string | null;
    feedback_id?: string | null;
    help_id?: string | null;
    read_at: string | null;
    created_at: string;
    data: CommunityNotificationData;
  };
  actor: { id: string; username: string } | null;
}
