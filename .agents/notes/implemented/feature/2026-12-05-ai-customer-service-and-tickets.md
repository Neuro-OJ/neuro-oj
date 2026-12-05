# Agent Note: AI 客服、人工工单收件箱与封禁申诉闭环

Status: implemented

## Problem

Neuro OJ 涵盖双容器评测、LLM 工程题、BYOK、产物分层保留、多域工作空间与保密竞赛静默等高复杂度能力，用户与出题人在日常使用、排障和封禁申诉上存在较高沟通成本；此前平台缺少统一的站内客服与工单收件箱体系，被 `platform` 封禁的账号也缺乏不破坏 NOJ-007 安全基线的自助申诉入口。

## Decision

1. **统一时间线数据模型**：新增 `support_tickets`、`support_messages`、`support_kb_articles`、`support_feedback` 四张表（迁移 `0152_support_system.sql`）。AI 接待会话直接落在 `support_tickets`（初始状态 `ai_handling`），一键转人工或提交申诉后无缝迁移为 `open`，在同一时间线保留完整历史、AI 摘要、上下文快照与仅管理员可见的 `internal_note`。
2. **复用平台级网关通道与预算熔断**：在 `noj-llm-gateway` 与 `noj-core` 平台调用白名单新增 `support.chat`（约定别名 `platform.support`），以 `principal_type='platform'` 独立记账，与学生 `eval_token` 额度彻底隔离。系统配置 `support_ai_enabled` 默认关闭，超月度预算或网关未配置时自动降级为「文档检索 + 人工工单」。
3. **零额外向量库知识检索**：新增构建期脚本 `noj-core/scripts/build-support-kb-index.ts`，将 `noj-docs/docs/` 分块生成轻量静态索引 `noj-core/data/support-kb-docs.json`；管理端支持一键幂等同步入库及全站/域级自定义 FAQ 维护，检索按中英词元加权匹配且域自定义 FAQ 优先，AI 引用链接严格受限于本次检索命中的白名单 ID。
4. **竞赛防作弊与封禁安全红线（NOJ-007）**：
   - 接入 `contest-community-silence`，保密赛静默期按 `support_contest_ai_policy`（默认 `restrict`，可配 `disable`）切换严格规则提示词、屏蔽近期提交明细并禁用非工单代理动作；
   - 新增独立受众（`aud: "noj-support-appeal"`、`token_type: "support_appeal"`）的 30 分钟单用途申诉令牌（`shared/security/appeal-token.ts`），登录命中 `USER_BANNED` 时附带 `appeal_challenge`，常规 `authMiddleware` 密码学拒绝该令牌，申诉路由经 `X-Support-Appeal-Token` 鉴权并限制每条封禁记录至多 1 条活跃申诉单。
5. **受控用户代理操作与团队工单**：提供服务端只读自诊断与所属团队列表，支持 AI 在白名单内提议用户本人权限范围内的操作（今日签到、标通知已读、测试/删除 BYOK、更新简介、给已加入的指定团队发工单、关单）。敏感与高危操作的 `requires_confirmation` 与 `risk_level` 由服务端策略表硬编码强制执行，前端渲染二次确认弹窗，执行前校验动作归属并防重放。
6. **前端完整闭环**：`noj-ui` 新增全局悬浮客服气泡 `SupportWidget.vue`、登录封禁申诉抽屉 `SupportAppealDrawer.vue`，以及全站 `/admin/support` 与域级 `/d/[slug]/settings/support` 复用的三栏管理工作台 `SupportAdminWorkbench.vue`。

## Alternatives considered

- **引入独立向量数据库做文档检索**：会增加私有化部署与运维复杂度，与 `noj-cli` 单机轻量部署目标冲突；改用构建期静态分块 JSON + 数据库自定义 FAQ + 中英混合词元打分，零新增外部服务。
- **放宽 `auth.ts` 的 `BAN_WHITELIST` 让被封用户旧 JWT 访问客服接口**：会扩大被封会话的攻击面，且无法覆盖尚未持有效 JWT 的登录被拒场景；改用独立 audience 的单用途 `support_appeal` 短期令牌，严格守住 NOJ-007。
- **允许 AI 直接静默执行写操作或拥有管理员工具**：存在 Prompt 注入导致越权或误删风险；改为仅限用户本人权限的「动作提议 + 服务端策略强制二次确认」模式。

## Consequences

- `noj-core` 新增 `features/support/` 功能切片与 4 张 `support_*` 表（表归属登记为 `platform`），需要运维按常规流程执行 `deno task db:migrate`；未在网关配置 `platform.support` 别名或未开启 `support_ai_enabled` 时，人工工单与文档检索仍可开箱即用。
- 文档大幅更新后可执行 `cd noj-core && deno task support:build-kb` 重新生成静态索引，并在管理后台一键同步。
- 后续迭代可在 `noj-llm-gateway` 平台通道补充 SSE 流式输出及管理端 AI 辅助拟稿回复，不影响当前数据模型与接口契约。
