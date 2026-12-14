# Changelog

本文件记录 Neuro OJ 的**用户可见变更**，重点是**破坏性变更**（命令、配置、文件
形态、安装方式）。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

---

## [Unreleased]

---

## [0.12.0-rc.4] - 2026-12-14

### 升级须知（破坏性）

- **Gateway 密钥最小长度提升至 32 字符**：`NOJ_LLM_SERVICE_TOKEN` 与
  `NOJ_LLM_STORE_KEY` 启动校验下限由 16 字符提升至 32 字符（256-bit 对称密钥基线），
  低于该长度将拒绝启动；`noj-cli` 自动生成的 64 字符 hex 密钥不受影响（#833）。
- **数据库迁移**：Core 新增 `0151`（为 `background_tasks`、`community_comments`、
  `objective_submissions`、`problem_tags`、`sse_events`、`submissions` 补充高频查询复合/部分索引，#832）。

### 新增

- **个人学习进度 Streamable HTTP MCP 服务**：新增个人学习进度与知识掌握度 Streamable HTTP MCP 服务端点及用户接入文档（#840）。
- **赛后复盘闭环（正式成绩多版本切换与提交时间轴回放）**：`GET /api/v1/domains/:slug/contests/:id/final-ranking` 新增可选 `?version=<N>` 参数并下发轻量版本列表 `snapshots`，榜单页支持赛后切换查看任意已发布正式成绩版本；新增功能切片 `features/contest-replay/` 提供 `GET /api/v1/domains/:slug/contests/:id/timeline`（严格执行赛后门控、榜单可见性与跨赛事赛题保密保护，按 `receipt_sequence` 排序），前端新增交互式时间轴回放视图支持播放、倍速、步进、按赛题/刷新筛选与名次变化展示（#836）。
- **极简 3+1 题目包结构与零脚本评测合成**：新增精简题目包形态，支持无自定义脚本场景下的自动评测合成，并在题包导出/打包链路补齐参考解防泄题门禁（#831）。
- **后量子 TLS 传输层与安全基线加固**：`noj-judge` 切换至 `rustls` + `aws-lc-rs` +
  `prefer-post-quantum`，HTTPS 外部 Agent 与支持包下载默认优先协商
  `X25519MLKEM768` 混合后量子密钥交换；部署与安全文档补充 TLS 1.3 +
  `X25519MLKEM768` 边缘反代与证书/SSH 轮换基线（#833）。
- **低内存部署编排**：新增 `docker-compose.lowmem.yml`，面向小内存节点提供精简并发与常驻内存配置（#834、#835）。

### 性能与工程优化

- **全栈性能与常驻/峰值内存压降**：优化 Core / UI / Judge / Gateway 与 Nginx 编排的热路径查询、索引、连接池、流式归档与待机内存占用，显著降低空闲常驻与提交峰值内存（#832、#834、#835）。
- **跨模块契约固化与代码库瘦身**：固化前后端、评测机与网关 JSON Schema/TS 契约，拆解四大千行热点文件并精简 Drizzle 历史快照与跨模块转出（#844、#845、#846）。
- **Browser E2E 分片耗时基线独立化**：新增独立 Browser 文件级耗时基线并禁止静默退回按文件数分组，显著均衡 3 个浏览器分片耗时（#850）。

### 修复

- **跨模块安全、并发、契约与前端缺陷批量修复（3 轮深度扫描）**：修复多处鉴权越权（平台封禁遮蔽、强制改密绕过、OAuth state 重放、跨题/知识图谱/批注/社区权限）、并发事务安全（后台任务租约竞态、域邀请 AB/BA 死锁、IP 黑名单多副本缓存失效）、Markdown 公式存储型 XSS 与净化绕过、Gateway 限流/SSE 结算与 Judge OI/支持包缓存竞态等缺陷（#848）。
- **前端低分辨率桌面端与浏览器走查修复**：修复 `1024×768` / `1280×720` / `1366×768` / `960px` 半屏下根布局 `sticky` 吸顶失效、横幅遮挡、认证页 OAuth 并排挤压、矮屏弹窗溢出、代码侧栏容器断点误触发、管理后台折叠侧栏溢出与原生表格裁切等问题（#849、#851）。
- **修复 OI Worker 槽位释放**：修复部分异常路径下 OI 评测 Worker 槽位未及时释放的问题（#835）。
- **修复 HTTP Agent 镜像解耦、远程网关判定与回传竞态**：`NOJ_OFFICIAL_IMAGE_VERSION`
  移除对 `NOJ_VERSION` 的隐式回退，存量稳定官方镜像自动归一化至当前运行时版本；远程平台节点不再被误判为内置节点下发内网 LLM 网关地址；租约原子代际完结并入结果落库事务头部防止迟到回传覆写新租约（#826）。
- **固定 `noj-oi-cpp` 基础镜像摘要**：为 `noj-oi-cpp` 锁定基础镜像 digest、补充安全更新并纳入供应链门禁（#825）。

---

## [0.12.0] - 2026-11-29

### 升级须知（破坏性）

- **存量 `v0.11.0` 节点升级前须先替换新版 `noj-cli`**：`v0.12.0` 精简了发布资产，
  移除 `release-set.json` 与 Cosign 镜像强验签（#815）。`v0.11.0` 自带的旧版
  `noj-cli update --latest` 会因缺少 `release-set.json` 而跳过新版，`--ref`
  也会校验失败。升级前请先从 `v0.12.0` Release 下载并校验新版 `noj-cli-linux-amd64`
  替换 `/opt/neuro-oj/bin/noj-cli`，按文档备份 PostgreSQL 与 MinIO 后再执行
  `noj-cli update --ref v0.12.0`。
- **0.10.x 节点仍禁止原地升级**：须先升级到 `v0.10.6`，再按
  [从 v0.10.6 逻辑升级至 v0.11](../noj-docs/docs/operators/upgrade-v010-to-v011.md)
  走逻辑迁移路径。
- **数据库迁移**：Core 新增 `0145`（删除 `education_outbox` 并把未完成事件迁入
  `background_tasks`）、`0146`（`user_knowledge_placements`）、`0147`
  （`user_knowledge_mastery` 能力分与遗忘衰减列）、`0148`（外部评测机节点
  `judge_nodes` / `judge_node_grants` / `domain_judge_policies` /
  `judge_task_leases` 与 `evaluation_attempts.judge_node_id`）、`0149`
  （`judge_nodes.slug` ASCII 唯一标识约束）与 `0150`（`judge_task_leases`
  活跃 `run_id` 唯一索引）；Gateway 新增 `20261124141600`（`llm_user_providers`）。
  升级前请先完成备份，升级时确保 Core 与 Gateway 均执行 `db:migrate`。
- **Judge 切换为统一 HTTP Agent、收敛单 Docker OI 后端并解耦官方运行时镜像**：
  - 移除 Wasmtime/WASI 与远程 `go-judge` OI 后端、Redis `SETNX` 三池资源配置锁
    及 `oi-wasm` 队列配置（#813）；
  - 移除 `noj-judge` Redis 直连、Rootless Docker 限制与 `noj-cli judge` 独立运维套件，
    内置与外部自建评测机统一经 `/api/v1/judge-agent/*` 与 PostgreSQL 租约调度接入，
    内置 Judge 由部署流程自动生成并校验 `NOJ_BUILTIN_JUDGE_TOKEN`（#819）；
  - 官方 4 枚评测运行时镜像（`noj-oi-cpp`、`noj-evaluator-python`、
    `noj-solution-python`、`noj-solution-ai`）从主站 `release.yml` 解耦至独立工作流
    `release-judge-runtime-images.yaml`，版本由 `noj-judge/RUNTIME_IMAGE_VERSION`
    （当前为 `v0.12.0`）与 `NOJ_OFFICIAL_IMAGE_VERSION` 统一管控且仅允许严格正式版
    SemVer（安装 `-rc` 预发布版本时需在 `.env.prod` 显式配置
    `NOJ_OFFICIAL_IMAGE_VERSION=v0.12.0`）。
- **`noj-cli` 运维命令与发布资产精简**：移除自定义 `.nojbackup` 加密备份子系统
  （`backup` 系列命令）与多阶段 `rollback` 状态机，改为标准 `pg_dump` + MinIO
  `mc mirror` / `restic` 运维方案（#788、#815）。
- **Gateway 环境变量精简**：将 24 个 `NOJ_LLM_DEFAULT_*` 环境变量收敛为 8 个基础
  默认值（`GLOBAL`/`USER` × `DAY`/`MONTH` × `CALLS`/`TOKENS`），并移除
  `llm_call_ledger` 双阶段账本与 `llm_policy_operations`（#815）。
- **Core 删除旧无域接口**：删除无域题目草稿/版本读接口（#775）与管理端无域比赛接口
  `/api/v1/admin/contest/**`（#774），详见下方「变更」。
- **VS Code 扩展独立发版**：VS Code 扩展已拆分至独立仓库
  [`Neuro-OJ/noj-vscode`](https://github.com/Neuro-OJ/noj-vscode)，不再随主仓库
  Release 打包发布（#794）。

### 新增

- **一键部署脚本 `deploy/install.sh`**：作为 Release 资产随版本发布，支持
  `curl -fsSL https://github.com/Neuro-OJ/neuro-oj/releases/latest/download/install.sh | bash`
  自动校验环境与 SHA-256，并交由同版本 `noj-cli install` 完成部署（#788）。
- **用户自带模型（BYOK）**：练习提交 LLM 题时可选用自己保存的 OpenAI 兼容
  Provider（设置页「自带模型」），题目声明的全部模型别名映射到用户指定的模型，
  不消耗域/平台共享额度，只保留单次尝试的调用与 token 上限；比赛与作业提交
  拒绝（`BYOK_NOT_ALLOWED`）。网关新增表 `llm_user_providers`（需执行
  `db:migrate`）与环境变量 `NOJ_LLM_BYOK_ALLOWED_HOSTS`（精确主机白名单，
  默认为空即关闭）。JudgeTask 契约不变，judge 无需升级（#789）。
- **AI 评测可视化反馈**：新增 LLM 调用时间线瀑布流（Trace）、纯 SVG 指标雷达图与
  Badcase 左右分栏行级对比面板，接入正式提交与自测详情页；严格遵循
  `result_visibility` 门控并过滤隐藏测试点，普通正式提交默认不返回
  `request_messages`（#792）。
- **练习能力值（Best-30 Practice Rating）与能力值榜**：基于主域（`main`）公开题库
  有效最高分派生计算练习能力值（`b30-v1`），个人主页新增「练习能力值（Best 30）」
  卡片与 Top-30 明细表，全站榜单页新增「能力值榜」Tab，零数据库迁移、不侵入提交
  热路径（#814）。
- **高密度终端风格黑白双主题与域首页卡片**：题库、提交、比赛、题单、榜单重构为
  紧凑单行表格与等宽数字，提供默认深色与浅色两套终端风格主题（`noj-theme` Cookie
  SSR 写入，首屏无闪烁，#796）；域首页新增推荐题目、近期比赛与公开题单卡片（#805）。
- **外部评测机 HTTP Agent 多域授权、队列溯源与两阶段镜像预热**：支持域专属评测机
  免审批即建即用、多域双向同意共享与平台通用兜底；评测队列展示 `[评测机 slug] @ [来源]`
  溯源标识并对齐正式提交与自测行；支持 `NOJ_NEXT_OFFICIAL_IMAGE_VERSION` /
  `NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE` 两阶段零停机预热横幅与后台一键拉取/清理命令
  （#819）。
- **知识图谱宏观管线总览、技能树 DAG、Elo 能力分与首页能力雷达图**：新增全图交互式
  DAG 技能树、30 篇核心节点讲解、摸底定位与一键标熟，升级为轻量级 Elo 能力分与读时
  遗忘衰减模型（#795、#806）；重构宏观总览为 6 列管线图与左侧折叠树，并在登录后主页
  展示个人 Elo Rating、站内真实百分位与能力雷达图（#821）。
- **产物分层保留、沙箱对抗测试与竞赛防作弊**：补充沙箱逃逸对抗测试与模拟赛压测套件
  （#791），新增分层产物保留策略与竞赛代码相似度防作弊引擎（#801）。

### 性能与架构改进

- **Gateway 热路径去锁**：移除 `/v1/chat/completions` 热路径上的 2 把 PG session
  级 `pg_advisory_lock_shared`，改为无锁 Redis Lua 额度校验 + 直接写入
  `llm_usage`；`/internal/policy` 改为单句 PG 乐观锁 CAS 更新（#815）。
- **Core 高并发读路径减压与启动提速**：新增 10s TTL 认证用户 LRU 缓存并在改密、改角色、
  封禁、登出与邮箱验证链路联动失效；非关键路径限流在 Redis 异常时降级为有界进程内
  固定窗口限流（消除全站 `fail-closed 503`）；启动期 `schema-compat` 改为单次校验
  `_journal.json` 与最新迁移 SQL，不再全量哈希历史迁移文件（#815）。
- **前端架构与工程门禁提速**：完成 UI 目录按领域重组、按需代码高亮、SSR 路由收口与
  设置页拆解（#785、#802），并大幅精简提速 CI / E2E / Security 流水线与仓库门禁
  （#804、#808、#823）。

### 修复

- **修复亮色模式对比度与样式串色**：修复亮色模式文字对比度、Nuxt UI 状态色映射与深色
  串色问题，并清理个人主页已通过题目区块残留标记（#822）。
- **全站排行榜与签到活跃榜恢复可访问**：迁到新地址 `/leaderboard`（v0.11.0 把
  `/ranking` 301 到了 `/d/main/rankings`，浏览器可能已缓存）；未缓存的
  `/ranking` 转到新地址，个人主页「全站排名」与域排行榜页均链接到它（#726）。
- **修复 `noj-cli` 升级参数处理**：修复 `update --latest --recover` 误判已是最新以及
  `upgrade` 别名丢弃 `--latest` 的问题（#777）。

### 变更

- **core 教学事件统一到通用后台任务**：删除 `education_outbox` 表（迁移
  `0145`），教学事件、分页游标与通知投递进度都保存在 `education.recompute`
  任务中；升级时未完成的事件自动转换，无需人工处理。告警
  `NojEducationProjectionStale` 改为统计已到期未完成的教学任务（#726、#787）。
- **ui 旧 URL 重定向收口为一套规则**：旧无域入口统一由全局中间件按
  `utils/default-workspace.ts` 301 到 `main` 域，新增 `/queue` 与
  `/problems/new/bundle`；静态路径段不区分大小写；规则之外的未知路径一律
  404（#726、#771）。
- **core 删除无域题目草稿 / 版本读接口**（破坏性）：`GET /api/v1/problems/:id/draft`、
  `/draft/preflight`、`/versions`、`/versions/:versionId` 改用域入口
  `/api/v1/domains/:slug/problems/:reference/{draft,publish-preflight,versions}`，
  历史版本用 `?version_id=` 读取。前端未调用的 `useProblemVersions` 一并删除（#726、#775）。
- **core 删除管理端无域比赛接口 `/api/v1/admin/contest/**`**（破坏性）：比赛
  CRUD、参与者、提交列表与成绩发布早已有域入口；独有的两项迁到域入口——
  正式成绩导出 `GET /api/v1/domains/:slug/contests/:id/snapshots/<latest|版本号>.<json|csv>`、
  相似提交 `GET /api/v1/domains/:slug/contests/:id/anti-cheat/similar-submissions`
  （需比赛组织者 + `contest:anti_cheat_read`，`problem_id` 只接受本场赛题）。
  比赛管理页的正式成绩版本列表新增「导出 CSV」（#726、#774）。
- **core 删除启动期「教学 outbox 迁移」步骤**：`education_outbox` 由 0.11 新建，
  且生产者始终同事务登记通用任务；正式升级路径不受影响（#726）。

---

## [0.11.0] - 2026-11-20

0.11 首个正式版。相对 `v0.10.6` 的完整破坏性变更、新功能与移除清单见下方
「0.11.0-rc.2」一节，本节只列 RC 之后的变化与正式版升级须知。

### 升级须知（破坏性）

- **0.10.x 节点不要执行 `noj-cli update --latest`**：`v0.11.0` 转正为 Latest
  后， 0.10.x 节点上的旧版 `noj-cli`
  会把它当作普通升级目标并尝试原地迁移；只要库里有 比赛或旧 `U` 型题，迁移
  `0116` 就会以 `55000` 中止，需按回滚流程恢复。若自行配置了 定时执行
  `update --latest` 的任务，请先停用，并改走下面的逻辑迁移路径。
- **新装**：`noj-cli install` 省略 `--ref` 即会选中 `v0.11.0`；也可显式
  `--ref v0.11.0`。
- **从 0.10.x 升级**：最低源版本为 `v0.10.6`（更早版本先在 0.10.x 链升级到
  `v0.10.6`）。按
  [从 v0.10.6 逻辑升级至 v0.11](../noj-docs/docs/operators/upgrade-v010-to-v011.md)
  使用 `noj db upgrade-v010` 从只读源库迁移到全新初始化的空 v0.11
  目标库；旧库保持 不变，可直接作为回滚兜底。
- **私有题与非公开比赛需显式处置**：升级预检遇到已发布的私有题、非公开 / 邀请 /
  口令比赛时会阻断，必须通过参数明确处置方式后才能导入（PR #768）。
- **Gateway 目标库初始化**：与 Core 同库时用 `db:migrate --schema-only`
  初始化（不写 默认配额，否则迁移器以 `TARGET_NOT_EMPTY` 拒绝）；Gateway
  独立部署时，旧 Core 库中的 默认模型与别名须通过 `NOJ_UPGRADE_GATEWAY_URL`
  由迁移器转移并读回校验，切流量前确认 校验通过（PR #768）。

### 新功能

- **0.10.6 → 0.11 逻辑升级工具**：新增 `noj db upgrade-v010`，支持 dry-run、只读
  源库、单事务导入与行数 /
  约束核对，覆盖题目版本与绑定、比赛、提交与批量任务、SSE
  事件序列、公告（迁为实例级）、Gateway 配置等数据（PR #768）。
- **本地验题 `noj-cli problem test`**：在本机 Docker
  沙箱中运行题目的评测脚本，按 `submissions/expect.json`
  断言满分解、错解与空解的得分（PR #762）。
- **出题模板 `noj-cli problem init --template`**：提供 `code` / `prediction` /
  `llm` / `objective` / `ui` 五类开箱即可通过验题的模板（PR #763）。
- **AI 出题 Skill `noj-cli problem skill`**：把 NOJ 出题 Skill 安装到
  `.agents/skills/` 与 `.claude/skills/`，供 AI 编码助手按「模板 → 评测脚本 →
  参考 解答 → 验题 → lint → 打包」流程出题；`problem pack`
  自动排除这两个目录（PR #766）。
- **独立 Judge 资源组重置命令**：新增 `noj-cli judge reset-config`，支持在同组
  Worker 停机排空并等待租约/心跳过期后安全清除 Redis 资源组容量锁，局部更新
  `.env.judge` 与
  `docker-compose.judge.yml`（保留运维自定义网络/挂载配置），并同步提供容量配置失配时的
  Worker 停止准入保护（PR #761）。

### 修复

- **评测派发可靠性**：派发失败或 Worker
  中断时，巡检器按任务标记与恢复版本重新对账并
  重投，避免提交长期卡在排队状态（PR #716）。
- **Judge 到 LLM 网关链路加固**：修复 `noj-llm-gateway` 固定地址传输层对多字节
  UTF-8 请求体按字符数计算 `Content-Length` 导致的截断/断连问题；为
  `noj-llm-gateway`、 `deploy/judge-llm-proxy.py` 与 Evaluator SDK 开启 TCP
  Keepalive 并补齐瞬时断连有界重试， 同时修复
  `noj-cli judge install --redis-mode local` 写入 `REDIS_URL` /
  `REDIS_CHECK_URL` 顺序反置的问题（PR #761）。

---

## [0.11.0-rc.2] - 2026-11-18

### 升级须知（破坏性，0.11 首个 RC 仅支持新装）

- **0.11 首个 RC 只交付新装路径**：使用同一 Release 的
  `noj-cli`、core、gateway、 judge、UI 与适配的 IDE
  组件从空库安装。**不要**对现有 0.10.x 实例执行 0.11 的
  `noj-cli update`；旧实例继续运行原有版本即可。0.10.x → 0.11
  的原地升级与历史数据
  转换工具不在本轮范围，另行设计并验收。该路径提供后，**最低可升级版本为
  v0.10.6**：更早的版本须先升级到 v0.10.6，由它完成评测单队列到三级优先级队列的
  迁移（0.11 不再携带这段一次性迁移代码，PR #710）。
- **RC 不再自动转正为 Latest（PR #757）**：带 `-rc` / `-alpha` / `-beta` 后缀的
  Release 资产就绪后保持预发布状态，`noj-cli install`（省略 `--ref`）与
  `noj-cli update --latest` 不会选中它；安装本 RC 需显式
  `noj-cli install --ref v0.11.0-rc.2`。
- **`v0.11.0-rc.1` 未完成发布**：其发布流水线在 `noj-ui`
  正式标签回读校验处失败， Release 未上传任何资产，请勿使用；首个可用的 0.11
  候选版本为 `v0.11.0-rc.2`。
- **迁移 `0116` 是兼容性守卫，不是自动搬运**：存量库只要还存在旧 `U` 型题或任意
  `contests` 行，迁移会以 `55000` 中止。它不会删除业务数据，也不提供绕过手段。
  评估现有实例时请使用只读预检（`scripts/preflight-upgrade.ts`）导出报告，不要把
  预检报告当作备份。
- **Domain 成为资源访问边界**：题目、题单、比赛、存储、LLM 归属都按使用域隔离；
  旧的无域入口固定落到 `main` 域并保持 301，但不再承载跨域可见性。
- **比赛保密不可关闭式绕过**：题目从被加入比赛起、到比赛结束，所有历史版本对
  非参赛者不可读；列表保留元信息，正文请求返回 403，跨域仍为 404。
- **评测协议的配置来源已冻结为版本快照**；重测沿用当时冻结的运行配置与模型别名映射。
- **角色固定，不再有 RBAC 表**：平台角色只有 `user` / `admin`，域内角色只有
  `member` / `educator` / `admin`，能力映射是代码里的静态表；自定义角色、板块
  自定义角色授权与 RBAC 种子全部删除（PR #717）。
- **题目包格式升到 3，P/U 分类取消**：新包用 `kind` 一个字段声明题型；格式 1 / 2
  仍可导入，自动转换并给出升级告警。`noj-cli problem init` 不再接受
  `--type P|U`， 导入与推送必须用 `--domain <slug>` 指定目标域（PR #744）。
- **一批功能已下线**（站内私信、首页轮播、社区关注 / 点赞 /
  收藏、界面语言切换等）， 清单见「移除」。
- 环境变量的新增与删除见「运维变更」；`NOJ_INTERNAL_SERVICE_TOKEN` 未设置时排空
  端点返回 503。

### 新功能

- **使用域（Domain）与资源隔离**：域角色管理编辑与发布；跨域复用改为一处复制所选
  发布版本为目标域独立 V1（分配本地题号、不带来源历史与 Provider
  身份），不再维护 跨域实时引用。
- **比赛保密与统一报名**：比赛不再区分公开赛 /
  邀请赛，也不再使用比赛密码或邀请码；
  报名统一由域访问权决定。详情页重做信息架构（赛程、规模、榜单可见性、封榜、
  计分范围、关联班级），题库与比赛的题面、作答面板共用同一套组件。
- **赛后开放赛题读取**：比赛结束后，可见本场的所有成员都能回看题面复盘，提交入口
  仍受受理窗口与报名关系限制。
- **教学简化与作业来源**：教练以当前域角色管理同域班级 / 作业 / 题目 /
  比赛，班级只 保存学生名单；作业新增 `submission_source`（`domain_any` /
  `assignment_only`）， 历史提交默认关闭；进度与提交依据采用相同的来源限制。
- **统一收件箱**：社区、教学与比赛答疑通知合并进 `notifications`
  单一模型，列表、 未读数、已读、详情与 SSE
  重放共用同一授权条件；域权限撤销只隐藏相应通知。
- **域比赛关联班级**：一场比赛可关联同域多个班级，赛制引擎完成成绩选择后按当前
  学生名单分组，单班筛选不改变其他参赛者的补集与同分排名。
- **持久后台任务与自动重试**：评测受理、搜索索引与教学 outbox
  改为事务内登记任务， 由应用处理器领取执行；正式提交的平台错误默认最多自动重试
  3 次。
- **评测派发防重与卡住提交自动恢复**：每次派发以活动尝试的 `run_id` 写入 Redis
  派发标记，内联派发、持久派发任务与 pending 恢复不再重复推送同一个 run，多副本
  也不会同时恢复同一条提交；提交停在 `judging` 而任务已从 Redis 丢失时，sweeper
  在一次完整 processing 超时后按尝试绑定的版本自动重建任务，无需管理员手动处理
  （PR #754，移植自 0.10 线的 PR #716）。
- **升级排空能力（过渡期）**：Core 提供内部维护 API，`noj-cli` 升级前可 `enter`
  / `wait` 排空在途评测与队列，目标栈健康后 `exit`；Judge 心跳上报节点版本。
- **知识图谱**：以可替换的内容包导入知识点图谱（附官方内容包初稿）；题目可人工
  挂载知识点并经审核生效，也可开启 AI 打标（默认关闭，带置信度阈值、月度 token
  预算与错峰窗口）；提供难度校准、题目阶梯与讲解文档、个人掌握度、推荐与覆盖度，
  以及教练视角。总开关 `knowledge_enabled` 默认开启，关闭后
  `/api/v1/knowledge/*` 返回 404（PR #738、#739、#740、#741、#742）。
- **题目包格式 3**：`problem.json` 用 `kind` 判别题型，`noj-cli` 直接复用 core
  的 校验逻辑；新增 `noj-cli problem migrate <目录>` 把旧格式原地改写为格式 3
  （PR #744）。
- **管理员开号与批量导入**：后台可直接新建账号、用 CSV 批量导入（单批最多 500
  行，
  整批事务）、重置密码和解除登录锁定，不依赖邮件服务与注册开关；新账号与重置后
  首次登录强制改密，重置会撤销全部旧会话（PR #707）。
- **三种邀请与短码兑换**：域邀请支持三种模式，新增短码入口与兑换记录。
- **班级协作**：班级与「我的学习」展示关联比赛；同班进度可见，作业结束后可互阅
  代码；支持按比赛成绩或全班未达标名单创建补题。
- **运维与界面**：视图 BFF 聚合与 SSR 边界修正；班级 / 教学 / 学习 /
  设置页面视觉与
  人体工程学重构；域与实例设置按功能分页；提交筛选与评测队列统一；题库表格与域内
  筛选、域首页与公告阅读流程恢复。

### 变更

- **比赛 API 契约**：响应不再下发 `kind` / `is_public` /
  `has_password`；创建、更新与 报名请求收到这些旧字段时返回
  400（见「兼容清理」）。数据库列暂时保留但已不参与授权。
- 题目版本策略归题目本身所有；题库、作业与成绩投影使用同一策略，比赛保留自身固定版本。
- LLM 模型别名、Provider 限流排队、Provider 测试连接沿用 0.10.5
  已交付能力，本轮不重复宣称。
- **登录锁定按「账号 + 客户端 IP」隔离**：登录、改密与 TFA 的失败计数和锁定不再
  只按账号，他人无法靠反复输错锁死公开用户名（PR #707）。
- **提交类 IP 限流按机房席位放大**：代码提交、比赛提交、客观题提交与自测的 IP
  阈值为用户阈值 × 60，机房共用出口时正常考生不再被误伤；社区互动、教学写入与
  创建题目在 Redis 不可用时放行并告警，认证、提交与导入仍然拒绝（PR #699）。
- **代码草稿按用户隔离**：草稿键包含当前用户，退出登录、会话失效或换号时清理本人
  草稿，机房电脑轮流使用时下一位用户不再读到上一位的代码（PR #708）。
- **双容器评测的「耗时」口径**：`time_ms` 改为 Solution 处理调用的累计忙碌时长，
  不含容器创建销毁、评测脚本自身计算与 LLM 调用；总超时 `time_limit_ms` 仍按
  墙钟时间计算（PR #743）。
- 搜索索引统一由 PostgreSQL 后台任务驱动，Redis 搜索队列 `noj:search:index` 已
  移除（PR #700）。
- 实例级提交与题单页面删除，旧入口统一跳转到 `main` 域（PR #713）。
- `noj-cli update` 升级前除自动备份外还会自动排空。
- 版本号从 0.10.6 升至 **0.11.0**；发布流水线新增「标签基础版本 ==
  模块清单基础版本」 的前置断言，避免产物身份与发布说明错位。

### 移除

- **站内私信与第三方内容审核**：私信页面、接口与 `PRIVATE_MESSAGING_ENABLED`、
  `CONTENT_REVIEW_*` 配置全部删除（PR #712）。
- **首页轮播**（PR #711）。
- **社区关注、点赞与收藏**；举报限流改为仅按用户（PR #714）。
- **界面语言切换**：前端只提供中文界面，`<html lang>` 固定 `zh-CN`（PR #725）。
- **法律文档 TSA 时间戳**：功能与 `TSA_*` 配置删除（PR #704）。
- **作业版本沿革**页面与接口（PR #729）。
- **自定义角色与板块角色授权**（PR #717）。
- **`noj-cli judge calibrate`** 命令与 profile 机制（PR #745、#746）。

### 运维变更

- **core 新增环境变量**：`NOJ_INTERNAL_SERVICE_TOKEN`（内部维护 API 鉴权）、
  `JUDGE_PLATFORM_ERROR_MAX_RETRIES`、`KNOWLEDGE_ENABLED`、
  `KNOWLEDGE_AI_TAGGING_ENABLED`、`KNOWLEDGE_AUTO_ACCEPT_THRESHOLD`、
  `KNOWLEDGE_AI_MONTHLY_TOKEN_BUDGET`、`KNOWLEDGE_AI_OFFPEAK_ONLY`、
  `KNOWLEDGE_AI_OFFPEAK_WINDOW`、`KNOWLEDGE_MASTERY_MIN_SOLVED`、
  `KNOWLEDGE_PASS_RATIO`。
- **core 删除环境变量**：`RUNTIME_JUDGE_MODE`、`PRIVATE_MESSAGING_ENABLED`、
  `CONTENT_REVIEW_*`（8 项）、`TSA_PROVIDER`、`TSA_URL`、`TSA_ROOT_CERT`。
- **gateway 新增**：`NOJ_CORE_INTERNAL_URL`、`NOJ_GATEWAY_MIGRATIONS_DIR`。
- **UI 新增**：`NUXT_API_BASE`、`NUXT_BFF_REDIS_URL`、`NUXT_BFF_CACHE_PREFIX`、
  `NUXT_PUBLIC_AUTH_COOKIE_PREFIX`。
- **`.env.prod.example`**：新增 `NOJ_INTERNAL_SERVICE_TOKEN`、
  `NUXT_BFF_CACHE_PREFIX`、`NUXT_PUBLIC_AUTH_COOKIE_PREFIX`，删除
  `RUNTIME_JUDGE_MODE`。
- 新增 `noj-cli maintain status | enter | wait | exit`，用于人工查看与控制维护
  模式和排空。
- 新增指标 `noj_submission_recovery_total{type,result}`，记录 pending 恢复与
  `judging` 对账的结果；尚未接入仪表盘与告警。

### 缺陷修复

- 在域内编辑比赛会清空后台设置的单题提交次数限制（`submission_limits`）：后端部分
  更新时保留原有限额，只有显式传入才替换或清空；域内比赛表单回传仍选中题目的
  限额（PR #757，#726）。
- **安全加固**（PR #720）：UI 代理与 nginx 对 `/api/v1/internal/*` 一律返回
  404； 恢复演练禁用邮件、OAuth、LLM 与告警 webhook
  等出站集成；发布预检与自测包解压 统一执行条目数、大小与路径穿越限制；OAuth
  登录同样拦截被封禁账号；后台密钥 掩码不再回显首尾字符。
- 新用户预审的帖子发出后凭空消失：作者现在能看到自己的待审帖，并提示「审核后
  公开」（PR #719）。
- 比赛已结束但尚未结算时泄露全量榜单（PR #672）。
- 标签管理审计丢失操作人与客户端 IP（PR #736）。
- 导航栏未读消息角标恒为 0（PR #671）；提交时间在 SSR 与浏览器之间显示不一致
  （PR #669）。
- 编辑器保存草稿时清空题包导入的界面题模板（PR #665、#667）。
- 选手未定义被调用函数时被判为平台错误，现判 0 分（PR #678）；evaluator SDK 在
  stdin 关闭竞态下 `call()` 永久阻塞（PR #681）；Judge 拉取与领取失败后不重建
  Redis 连接（PR #663）。
- 首页最新评测与公告不随实时事件刷新，以及底栏、题面页与题解入口的界面走查问题
  （PR #724）；教学多角色界面与移动端的验收缺陷（PR #718）。
- 统一通知在真实 Nuxt UI 选择器下的空值导致通知页 SSR 500。
- 竞赛答疑通知不再受社区功能开关误伤，改按域比赛授权判定。
- 搜索结果中的赛期题解在封榜与结束后仍可能泄露标题，已按实时 join 收口。
- 长事务中的过期租约改用数据库实时钟判定。
- 评测队列订阅历史通知引起的请求风暴。
- 每日签到与邮件投递回执两条写端点此前**完全没有限流**（门禁里挂着的 `pending`
  欠债）： 签到按账号 60s/10、回执按来源 IP 60s/120
  补上限流，并补"最后一次放行 + 超额 429 +
  被拒请求无业务副作用"的回归。至今写端点限流欠债为 0。
- 搜索性能基准此前只测 `reindexAll()` 后的**第一条**查询，CI 实测 592ms 顶到
  500ms
  阈值：冷启动（页缓存/执行计划/连接池）成本被算进回归。改为预热一次后取三次中位数，
  阈值不变，稳态实测 180–220ms。
- 浏览器验收里按"标签 · 标题"可访问名精确匹配赛题行链接的选择器已与改版后的 DOM
  脱节（行内还含版本号与本人状态文本），改为按行链接 href 定位。
- 登录落点在"默认域 +
  唯一私有域"时把刚被邀请的学生丢回公共默认域首屏：现在除默认域
  外只有一个空间时进入该空间（只影响导航，不改变授权）。

### 兼容清理

- 旧比赛前端页面（`/contests/**`）已在上一轮被全局中间件 301 到
  `/d/main/contests/**`， 本轮删除其页面与仅供旧页使用的组件 /
  组合式运行时代码，保留 URL 301 行为。
- 无域前缀的比赛 API（`/api/v1/contests/**`）**已在 0.11 整体删除**：8
  条只读路由、5 条 写入路由与 SSE `/contests/:id/events` 全部移除，不保留
  301/410 兼容层，也不再有退役清单 条目；全域入口是
  `/api/v1/domains/:slug/contests/**`。E2E 的 37 处旧路径调用已迁到域路径，
  后台两处读接口改走 `GET /api/v1/admin/contest/contests/:id`；旧编辑器页
  `pages/editor/[id].vue` 及其专用组件、`utils/editorHistory.ts`
  一并删除（它们此前已被 全局 301
  覆盖，永不可达）。`scripts/check-legacy-contest-api.ts`
  锁定"路由文件不得复活 + 第一方零引用 + 退役清单不得再登记比赛"。
- 无域题单写接口（`POST/PUT/DELETE /api/v1/trainings`、`/trainings/:id/problems`）**已删除**：
  题单创建、更新、删除与题目增删只存在于
  `/api/v1/domains/:slug/trainings`（全域入口按 `If-Match` revision
  提交完整题号列表）。`catalog/routes/trainings.ts` 只剩只读端点； 旧前端组件
  `AddToTrainingMenu.vue`、`TrainingManagementSection.vue`、旧页面
  `pages/admin/trainings.vue` 与 `pages/problems/[id].vue`、以及只服务它们的
  `composables/useTrainings.ts` 一并删除（活着的域页面用的是
  `DomainAddToTrainingMenu`）。
- 无域提交与自测写接口**已删除**：`POST /api/v1/submissions`、`POST /api/v1/self-tests/:id/cancel`、
  `POST /api/v1/submission-upgrade-jobs` 只存在于域入口
  （`/api/v1/domains/:slug/submissions`、`/domains/:slug/self-tests/:id/cancel`、
  `/domains/:slug/submission-jobs`）。题目的无域 `POST /problems/:id/self-test`
  同步删除。 前端随之删除 `OiSelfTestPanel.vue` 与 `useProblemVersions`
  的升级任务受理/读取 （只有自己的单测在调）；E2E 的提交统一走域入口，helper
  负责把题目 UUID 换成题号。
- **无域出题写接口全部删除**：`POST/PUT/DELETE /api/v1/problems`、`/problems/:id/draft`、
  `/problems/:id/versions`、`/problems/:id/questions**`、`/problems/:id/submit`、
  `/problems/:id/support-package`、`/problems/import-bundle`、`/problems/oi-author/:id/save`
  只存在于 `/api/v1/domains/:slug/problems/**`。旧前端出题链（`ProblemEditor`、
  `CodingProblemEditor`、`OiProblemEditor`、`SupportPackageUpload`、`ObjectiveProblemEditor`、
  `ObjectiveAnswerForm` 及对应死页面）与 `useObjective()` 的运行时 API
  一并删除； 该 composable 只保留类型与题型标签。
- **退役清单机制整体删除**：`retired-endpoints.json`、`retired-endpoints.ts`、
  `retiredEndpointMiddleware` 与 `createApp({ retireLegacyEndpoints })`
  开关全部移除。 旧路径不再返回 `410 ENDPOINT_RETIRED`，就是 404。门禁
  `scripts/check-legacy-api-removed.ts` 锁定"机制不得复活 +
  生产代码零无域写引用"。
- **无域评测读路由删除**（PR #732）：`/queue`、`/queue/events`、
  `/submissions/:id/events`、`/problems/:id/self-test(s)`、`/self-tests/:id` 与
  `GET /me/submissions` 列表；管理台队列态势改用 `/instance/queue`。
- **旧实例级题单 API 整体删除**（PR #730）：`/api/v1/trainings` 的只读端点与
  `/admin/catalog/trainings*` 一并移除；旧链接 `/trainings/<ref>` 跳转域内页面。
- **无域题目界面与统计接口删除**（PR #731）：`GET /api/v1/problems/:id/ui`、
  `/:id/stats`、`/:id/stats/public`；模板接口不再接受 `?contest_id=`。

### 已知未完成

- 赛后复盘仅提供「官方题解入口 + 正式成绩版本」，按提交时间轴回放尚未实现。
- 隐藏测试集 / A-B 榜、IOAI-NOAI 赛制模板、Judge 镜像预热与压力测试仍在规划中。
- 0.10.x → 0.11 的原地升级与历史数据转换工具（见「升级须知」）。

---

## [0.10.5] - 2026-10-12

### 升级须知（破坏性）

- **题目版本管理（PR #622）**：题目内容改为「共享草稿 →
  不可变版本」发布，提交绑定提交时版本， 评测写入 `evaluation_attempts`
  并按有效版本策略（`any` / `exact(X)`）物化有效成绩。 这是 core / judge /
  gateway / UI / IDE / CLI 的**协调升级，不支持新旧评测协议混跑**，
  升级前请参阅[题目版本管理文档](../noj-docs/docs/features/problem-versioning.md)与升级、备份恢复说明。
- **LLM 模型别名升级顺序**：先升级 gateway（PR #630），再升级 core（PR
  #631），最后升级 UI（PR #632）。
- 升级需使用新版 `docker-compose.prod.yml` 与 `.env.prod.example`（新增
  `NOJ_LLM_PROVIDER_QUEUE_TIMEOUT_SECONDS`）。

### 新功能

- **题目版本管理**：草稿/发布、版本化评测、有效成绩、管理员批量重测与用户升级；
  题库与每场竞赛可分别使用 `any` / `exact(X)` 策略（PR #622）。
- **预测提交题**：选手用本地 GPU 训练/推理，提交单个预测文件，服务端在仅含
  Evaluator 的单容器内 用隐藏标签确定性判分；禁止
  pickle，隐藏标签不离开服务端（PR #572）。
- **界面题**：题包自带
  `ui.html`，选手在界面里填写参数，平台注入出题人的脚本模板后交 judge 运行（PR
  #633）。
- **LLM 模型别名**：管理员维护模型别名，出题人为每道题选择 1–8
  个允许调用的别名， eval_token 携带 `model_map`，重测沿用冻结的映射（PR
  #630、#631、#632）。
- **Provider 限流排队**：每个 LLM Provider 可配置 RPM / TPM 上限，超限请求在
  gateway 排队， 排队超时才返回
  429（`provider_queue_timeout`，不消耗额度）；新增指标
  `noj_llm_provider_queue_wait_seconds`、`noj_llm_provider_queue_timeouts_total`（PR
  #628）。
- **Provider 测试连接**：管理后台 LLM Provider 页可对已保存 Key
  发起一次真实上游请求并显示耗时与失败原因（PR #625）。
- 登录页增加「记住我」选项（PR #621）。
- 激活与密码重置邮件样式美化（PR #618）。

### 变更

- `noj-cli install`（省略 `--ref`）与 `update --latest` 现在也会选中已转正的
  `-rc.N` / `-beta.N` 等标签：可选与否只看 Release 是否为 draft/prerelease
  以及资产是否齐备，不再要求纯 `X.Y.Z` 标签。
- 清理 VULN-06 下线 IP 风控后的过时描述，权限描述随种子同步（PR #620）。

### 缺陷修复

- `noj-cli backup create` / `backup schedule` 现在读取 `.env.prod`
  中配置的备份口令文件路径（PR #626）。
- 修复搜索 perf 基准夹具未写入题目版本导致索引为空、`main` 上 Core Perf
  持续失败（PR #636）。

### 文档

- 新增竞赛代码相似度判定口径、处置与申诉流程文档（PR #619）。

---

## [0.10.4-rc.1] - 2026-10-05

### 新功能

- **Markdown 分屏编辑器**：题目编辑、法律政策与公告接入实时预览分屏编辑器（PR
  #608）。
- **LLM 管理**：管理后台新增 LLM 配额编辑页（PR #601）；Provider
  页支持配置平台默认 Provider 与模型（PR #610）。
- 提交列表支持按日期筛选，新增签到活跃榜，赛期内榜单对本人给出提示（PR #598）。

### 缺陷修复

- 题目敏感字段守卫改为相对基线变化才检查，修复普通出题人无法保存编程题（PR
  #607）。
- 后台编辑页按题目类型分流，修复客观题套卷无法编辑；客观题支持表格与公式渲染，修复
  KaTeX 样式被净化剥离（PR #611、#612）。
- 出错（SE/CE 等）提交展示评测公开错误信息（PR #613）。
- 修复管理表格单元格内复选框无法勾选；关闭跟随系统的暗色模式，修复原生复选框/单选框渲染为黑块（PR
  #609、#615）。
- 题面页、题库列表与后台顶栏显示用户上传的头像（PR #606）；题面 Markdown
  表格窄屏可读性改善（PR #600）。
- 修复竞赛反作弊面板题目筛选空字符串选项导致页面崩溃（PR #602）。

### 赛时社区静默补齐（N-01 残余）

- 公开赛未结束期间（含筹备期），普通用户除不能发布讨论与动态外，**也不能发布题解、
  发表/回复评论、编辑已有帖子与评论**；此前可经评论、编辑旧帖或给非赛题发题解向全场广播赛题解法。
- `GET /api/v1/community/config` 新增 `contest_silence` 字段，题解资格接口新增
  `blocked_reason: "contest_silence"`；前端据此预先禁用发布、评论与编辑入口，删除入口保留。

### LLM 网关安全加固（审计 G-03 / G-04）

- **破坏性**：Provider 的 Base URL 默认只允许 **https 公网地址**；指向
  `localhost`、Docker 服务名、 私网 / 回环 / 云元数据 IP 的
  Provider（含已登记的存量 Provider）将被拒绝，调用返回
  `provider_base_url_blocked`。内网自建模型需在网关环境变量
  `NOJ_LLM_UPSTREAM_ALLOWED_HOSTS` 中显式放行（逗号分隔）。
- 调用前就被限流 / 额度拒绝的请求不再保存 prompt 原文，且同一提交同一原因 60
  秒内只记录一条。
- 新增 `NOJ_LLM_USAGE_RETENTION_DAYS`（默认 `90`，`0` 关闭），网关定期清理过期的
  `llm_usage` 记录。

### 生产 compose 环境变量注入修复

- 修复生产部署启用邮件（`EMAIL_PROVIDER=aliyun` / `tencent`）时 core
  启动失败：`.env.prod` 中的 `ALIBABA_*` / `TENCENT_*` 凭据此前未注入 core
  容器，启动期生产配置校验必然报缺失。
- 以下变量此前在 `.env.prod`
  中设置**静默无效**，现已注入对应服务：`NOJ_LLM_UPSTREAM_ALLOWED_HOSTS`、
  `NOJ_LLM_USAGE_RETENTION_DAYS`（llm-gateway）、`NOJ_LLM_MAX_CALLS` /
  `NOJ_LLM_MAX_TOKENS`、
  `OBSERVABILITY_*`（core）、`NUXT_SITE_URL`（ui）。升级时需使用新版
  `docker-compose.prod.yml`。
- 新增 `check-prod-env-injection` 门禁：`.env.prod.example` 声明的变量必须被
  compose 注入或登记原因。

### CI 供应链（审计 S1）

- 全部 GitHub Actions 引用固定到 commit SHA（附版本注释），新增
  `check-action-pins` 门禁防止回退。

---

## [0.10.3-alpha.1] - 2026-09-30

### 全站视觉系统升级与微质感对齐（PR #593）

- **Clean Cyber Azure 浅蓝科技调视觉系统**：
  - 主站（`noj-ui`）全面对齐 `noj-docs` 的品牌浅蓝科技调，天青蓝主色
    `#0284c7`（亮色 Sky 600）/ `#38bdf8`（暗色 Sky 400），底色采用清爽天青
    `#f5f8fc`，面板统一纯白；
  - 评测信号绿对齐规范采用 Emerald `#059669`（暗色 `#00e07a`）；
  - 全局前台题单、竞赛、排行榜等页面的深色粗重 Head Card
    升级为统一清爽的浅色微质感面板；
  - 引入近直角工业形态（2-6px 圆角）与等宽数字 `tabular-nums` 排版。

### 评测机可用性与开赛前安全整改（PR #594）

- **评测机可用性 5 项二次审计缺陷修复**：
  - 修复批量测试用例注入路径堆内存双份驻留（NOJ-A1，内存峰值降幅 50%）；
  - 批量注入写路径补充全面本地超时保护（NOJ-A2），消除单槽位永久卡死；
  - 修复 Redis 任务重投方向（NOJ-A7），避免退避失效与高频连接空转；
  - 评测机启动期按 member 前缀精准回收孤儿 Claim（NOJ-D2）；
  - 容器优雅停机追加 `stop_grace_period` 配置（NOJ-D3），保证退出阶段评测 drain
    充分完成。
- **开赛前安全加固与信道防护**：
  - 用户封禁即刻吊销 JWT 凭据；题目转 P 号排他锁与数值类型加固；
  - LLM 网关响应截断、单次 Token 原子吊销；
  - Nitro 服务端代理路径穿越防御与未授权绕过拦截；
  - 赛时社区全局静默、全站榜单隔离与保密信道防泄露。

### 管理后台全链路体验重构（Phase 1 至 Phase 4）

- **全局导航与顶栏工作台**：
  - 侧边栏重组为 6
    大清晰业务域（概览监控、题务教务、评测与算力、社区与风控、用户与安全、系统运维）；
  - 新增 `AdminTopbar` 全局顶栏，提供动态面包屑、管理员身份、环境指示芯片与
    `Ctrl+K` 全局直达命令面板（`AdminCommandPalette`）；
- **行动导向运维中枢**：
  - 仪表盘升级为行动导向中心，集成待办提醒、核心指标网格、评测队列健康态势与实时审计流；
- **表格效率增强与右侧抽屉化交互**：
  - `AdminTable` 支持全选/行选择、批量操作与 URL Query 双向记忆；
  - 竞赛、角色、用户封禁、举报治理、内容审查、题务预检全面从生硬居中弹窗升级为平滑右侧抽屉（`USlideover`）；
  - 竞赛题目关联支持原生抓手拖拽与箭头重排序，自动同步题号与分值限次内嵌标签。

---

## [0.10.2-alpha.1] - 2026-09-28

### 安全与防作弊（PR #592 审计整改）

- **竞赛防作弊与题目保密**：
  - 答疑提问默认私密，仅主办方"公开回复"才把提问与答复广播；
  - 题解/讨论读写双门控：服务层写入门控 + 列表/详情/收藏/Tab
    计数/搜索读门控，覆盖 discussion 与赛前筹备期；
  - 客观题竞赛模式赛期只回执"已提交"，详情/历史屏蔽分数与逐题对错；
  - 题库/题单/个人主页/全局搜索在 SQL 层整行隐藏正在进行未结束公开赛的题目；
  - 封榜视图对非管理员只返回本人一行；
  - 竞赛 SSE 对非管理员剔除 `submission_id`；提交 SSE 订阅加归属校验；
  - 提交队列状态：匿名与非所有者一律拒绝。
- **沙箱隔离与网络安全**：
  - 新增 `noj-eval-net` 评测隔离网络；judge 默认改为该网络并拒绝 bridge/host；
  - 管道写入 3s 超时与 Written/PeerGone 三态，消除编排死锁；
  - 支持包批量注入（单 tar 流 + 单次 exec）；
  - 支持包下载/校验失败直接终止任务，不再静默放行；
  - tmpfs 追加 `noexec,nosuid,nodev`。
- **功能下线（精简与瘦身）**：
  - 迁移 0095：下线社区自动动态（全栈移除表与端点，消除封榜击穿侧信道）；
  - 下线 IP 反作弊与 client_ip 收集，保留代码查重与 IP 封禁。

### 文档站重构与视觉升级

- **知识域路径自闭环与多侧边栏重构**：
  - 划分 5
    大核心知识域（做题指南、出题指南、运维部署、评测机制与架构、参考手册），侧边栏各条目严格在所属知识域内闭环，消除跨分类跳转迷航；
  - 物理清理所有历史跳转空桩文件；
  - 新增《做题快速开始》、《客观题套卷出题与导入指南》、《对象存储配置与运维指南》。
- **清爽浅蓝科技调（Clean Cyber Azure）视觉重设计**：
  - 文档站改用清透浅天青底色（`#f5f8fc` / 面板 `#ffffff` / 深海海军蓝黑
    `#0b0f19`），与做题竞技主站暖纸底解耦；
  - 引入天青微网格背景（Azure Blueprint Grid）、H2 底部渐变高光指示条、TOC
    动态微圆点与首页呼吸脉冲状态徽标；
  - 现代轻质半透明 Callout 容器与深海蓝黑终端代码窗口；
  - 全局 2–6px 近直角工业质感与 `tabular-nums` 排版。

---

## [0.10.1-beta.3] - 2026-09-27

### 新增

- **页脚展示构建身份**：品牌列新增两行技术信息——`前端`（noj-ui
  构建身份，编译进产物） 与 `后端`（noj-core 运行身份，来自镜像
  ENV），各含版本号、commit、构建时间。时间按访问者 本地时区显示，悬停可看完整
  SHA 与原始 ISO 时间。运维文档新增「确认线上正在运行哪个构建」 一节（页脚 /
  `/healthz` / `/api/v1/site/meta` / 镜像 OCI label 四个口径）。 构建身份由
  Release 流水线以 build-arg 注入 `NOJ_BUILD_VERSION` / `NOJ_BUILD_COMMIT` /
  `NOJ_BUILD_TIME`，**无需**修改 `.env.prod`；本地源码运行回退为模块清单版本 +
  本地 git 短 SHA（未提交改动缀 `-dirty`）+ 进程启动时刻。

### 修复

- **编辑器初始代码模板对所有线上题目恒 404**：模板此前只在请求时按
  `manifest.number + title` 去服务器本地 `data/problems-src/`
  查找，而容器化生产既没有 私有题源、题包 manifest 又普遍不写
  `number`（题号由导入时自增分配），因此编辑器打开时
  代码框恒为空白且无任何提示。现在模板随题包上传、导入时落库（`problems.template_content`），
  运行期解析顺序为「落库内容 → 已存储支持包内的 `template.py` →
  本地源码目录」；存量题目 无需重新导入即可恢复。
- **管理后台多个列表整列空白**：通用表格 `AdminTable` 只要调用方提供了 `#cell`
  插槽就直接 返回其产出，而各页面的插槽只覆盖部分列（`v-if` 链没有
  `v-else`），未覆盖列渲染成注释
  占位节点，表现为整列空白——题目管理页的「题号」「标题」、标签管理页的「名称」「关联题目数」
  等 6
  个界面受影响。现在判定"插槽是否真的渲染出内容"，未覆盖列回退显示原始字段值。
- **健康探针与 CLI 报告过期版本号**：`/health*` 三处与 `scripts/noj.ts` 的
  `.version()` 硬编码 `0.9.5`（当时实际版本已是
  `0.10.1-beta.2`）。现统一读构建身份单一真相源，并有 测试断言其与真相源一致。

### 变更

- **题目包打包不再排除模板文件**：`noj-cli problem pack` 与 `problems:build`
  现在把 `template.py`（或 `manifest.template`
  指定的文件）打进包——平台据此填充编辑器初始代码。
  参考实现（`submission*`）仍必须排除。出题人若按旧规范手工删掉模板，导入日志会出现
  `manifest.template 声明的模板文件不在包内` 提示。

---

## [0.10.1-beta.2] - 2026-09-27

### 修复

- **`noj-cli install` / `update` 对 0.10.1-alpha.2 以来的所有 Release
  必然失败**：GitHub 会把 **以 `.` 开头的 Release 资产名**改写成
  `default.<name>`（服务端行为——即使用 uploads API 显式传 `name` 也一样），而
  CLI 下载的是 `.env.prod.example` 原名，于是资产 URL 恒 404。 `install` 第 1 步
  bootstrap 与 `update` 第 4 步部署文件同步都会以
  `提交部署文件失败，已回滚：下载 .env.prod.example 失败：HTTP 404`
  终止（两者都没有跳过 开关），`update --latest`
  的"资产就绪"过滤按原名比对也永远不命中。
  - 修复方式：Release 侧模板资产改用非点号名 `env.prod.example`（`release.yml`
    先 `cp` 再 `sha256sum` 发布，并内置"资产名不得以点号开头 /
    文件必须存在"的自检）；CLI 侧把 `RELEASE_FILES` 拆成
    `{ asset, target }`——资产名用于拼下载 URL 与校验文件名， `target`
    仍是安装目录里的文件名 `.env.prod.example`。用户可见行为不变：模板依然落盘为
    `.env.prod.example`，`.env.prod` 不受影响。
  - **已发布的 `0.10.1-alpha.2` / `0.10.1-alpha.3` / `0.10.1-beta.1` 无法用 CLI
    安装或升级** （也就取不到 `docker-compose.prod.yml` 的 MinIO
    修复）；受影响的实例请手工同步 compose 文件后
    `docker compose up -d`，或直接升级到本版本及以后。

### 变更

- 版本号同步为 `0.10.1-beta.2`（noj-cli / noj-core / noj-llm-gateway / noj-ui /
  noj-lmcc-extension / noj-judge + CLI `VERSION` 常量与断言；`Cargo.lock` 由
  `cargo metadata` 重新生成，仅版本行）。
- 本版在 `0.10.1-beta.1` 基础上只多出上面的 install / update 修复：**beta.1 的
  公开赛题目保密与 MinIO 镜像源迁移同样包含在本版**。

---

## [0.10.1-beta.1] - 2026-09-27

### 变更（需要运维注意）

- **MinIO 镜像来源迁移（官方已停止免费分发）**：Docker Hub
  `minio/minio`、`minio/mc` 整组织 404（仓库已删除），`quay.io/minio/*` 无
  manifest，`dl.min.io` 二进制返回 **410 Gone** —— 原先钉的
  `minio/minio:RELEASE.2024-11-07` 与 `minio/mc:RELEASE.2025-08-13`
  均无法拉取，**新装 / 换机部署会失败**
  （运行中的实例因本地有镜像缓存暂未暴露）。
  - `docker-compose.prod.yml`（以及 dev / E2E compose）改用 Bitnami
    冻结镜像源，**MinIO 版本不变** （RELEASE.2024-11-07），prod 按多架构 digest
    钉死；`noj-cli` 的 mc 客户端常量同步更换。
  - prod 的 `minio` 改为以 root 启动入口脚本：入口会 `chown -R`
    数据卷属主后把服务**降权为 `minio` 用户**运行，
    因此**存量实例升级无需手工步骤**；数据卷挂载点改为
    `/bitnami/minio/data`（卷内容不变，对象不受影响）。
  - `minio-init` 的策略模板替换由 bash 专有展开改为 POSIX `sed`（新镜像的
    `/bin/sh` 是 dash， 否则会以 `Bad substitution` 失败、bucket
    与策略不会被创建）。
  - `docker-compose.prod.yml` 属发布资产：**该变更需随新版本发布**才对
    `noj-cli install/update` 生效。
  - 长期建议：评估迁移到受支持的托管 S3（`S3_ENDPOINT` 可指向阿里云 OSS / R2
    等），以摆脱冻结镜像源。

### 新增

- **公开赛关联题目保密**：题目被加入**公开赛**（`contests.kind='public'`，邀请赛除外）
  后，在竞赛结束时间之前，除**题目所有者**与**管理员**外，所有人访问该题目的题库页面与
  独立接口都按"不存在"处理（读取 404、独立提交/自测 403）；竞赛 `end_time`
  一过自动恢复
  可见（赛后复盘、补题、题解继续可用）。所有者/管理员打开该题时会看到
  "当前题目已经被关联到竞赛 XXX，仅管理员和题目所有者可见，请注意保密工作"横幅
  （`GET /problems/:id` 新增 `contest_secrecy` 字段，只对这两类查看者下发）。
  题库与搜索列表仍保留条目（点入即 404）。

### 变更（破坏性）

- **竞赛关联题目的独立入口在赛前/赛中对所有人关闭（含参赛者）**：参赛者必须通过竞赛
  入口（`/contests/:id/problems/:label`、`/contests/:id/submit`）做题与提交；把题目
  收藏成 `/problems/<编号>` 直链在赛前/赛中会 404。携带**有效竞赛上下文**的接口
  （客观题套卷 `GET /problems/:id/questions?contest_id=`、starter code
  `GET /problems/:id/template?contest_id=`）不受影响。
- `noj-lmcc-extension`
  只调用题库入口，因此被公开赛关联的题目在插件里"能搜到但无法 提交"；LMCC
  若以公开赛承载考试，需改用邀请赛或先扩展插件携带竞赛上下文。
- `GET /problems/:id/template` 补齐访问校验（此前**完全没有校验**，私有题的
  starter code 对任意登录用户可读）：现与题目详情同口径，无权限一律 404。

### 变更

- 版本号同步为 `0.10.1-beta.1`（noj-cli / noj-core / noj-llm-gateway / noj-ui /
  noj-lmcc-extension / noj-judge + CLI `VERSION` 常量与断言；`Cargo.lock` 由
  `cargo metadata` 重新生成，仅版本行）。

---

## [0.10.1-alpha.3] - 2026-09-26

### 修复

- **生产镜像里邮件 Provider
  从未被编译进二进制，所有发信链路不可用**（`0.10.1-alpha.2`
  部署实例实测）：`deno compile` 只对**字面量**动态导入做静态分析，而 `email.ts`
  的装配点 先用 `PROVIDER_MODULES[provider]` 取出模块路径字符串、再
  `await import(modulePath)`， 于是 aliyun / tencent / disabled / mock 四个
  Provider 全部不在产物内。本地开发与单元 测试跑的是源码、CI
  也不执行该分支，缺陷只在生产容器里以
  `Module not found: file:///tmp/deno-compile-noj-server/src/domains/system/services/email-providers/aliyun.ts`
  暴露（管理后台测试邮件 503、注册邮箱验证与找回密码 500）。改为字面量加载器
  `PROVIDER_LOADERS`（`() => import("./email-providers/x.ts")`），保留惰性加载与
  `resetEmailProvider()` 语义。
- **阿里云 DirectMail 请求字段大小写错误，SDK
  静默丢弃全部字段**：`@alicloud/dm20151123` 的请求模型只识别 camelCase
  属性（再由模型 `names()` 映射为 wire 上的 `AccountName` 等）， 原实现传
  PascalCase，服务端因此只报
  `MissingAccountName: AccountName is mandatory for this action`——该报错看似"发信地址
  未配置"，实为字段名不被识别。改为 camelCase，并抽出 `buildSendMailParams()`
  供契约测试。
- **腾讯云 SES 用 `btoa` 编码邮件正文，中文模板必然抛错**：`btoa` 只接受 Latin-1
  字符， 而本站邮件正文含中文，调用即抛 `InvalidCharacterError`。改为对 UTF-8
  字节做 base64 （`@std/encoding/base64`），并抽出
  `encodeHtmlBase64()`。该修复仅静态验证（无腾讯云凭据）。

### 新增

- 仓库级门禁 `scripts/verify-compile-safe-imports.ts`（含 7 条自测，已注册进
  `scripts/gate-list.ts`）：扫描 `deno compile`
  产物对应的源码根（`noj-core/src`、 `noj-core/scripts`、`noj-cli/src`），禁止
  `import(<非字面量>)`。门禁自带正/反例控制断言，
  解析规则失效即失败；对修复前的同一份代码会报出 2 处违规，可直接复现该故障。
- `tests/shared/email-providers.test.ts`
  新增两条离线契约测试：阿里云请求字段必须能被 SDK 模型映射为 wire
  参数、腾讯云中文正文 base64 必须可还原为原始 UTF-8 字节。

### 变更

- 版本号同步为 `0.10.1-alpha.3`（noj-cli / noj-core / noj-llm-gateway / noj-ui /
  noj-lmcc-extension / noj-judge + CLI `VERSION` 常量与断言；`Cargo.lock` 由
  `cargo metadata` 重新生成，仅版本行）。

---

## [0.10.1-alpha.2] - 2026-09-25

### 修复

- **网关运行镜像的 dev 依赖仍未清除（`0.10.1-alpha.1` 的修法不充分）**：把
  `drizzle-kit` 移出 `imports` 并不够——`nodeModulesDir: "auto"` 安装的是
  **`deno.lock` 中解析出的整个 npm 包集合**，而 alpha.1 的 lock 仍把 dev
  链（`drizzle-kit` → Go 编写的 `esbuild`） 解析在内，于是镜像里依旧出现 18 个
  `@esbuild*` 目录、6 个 Go 二进制，Trivy 门禁继续失败 （已在本地完整复现 CI
  的镜像内容）。 本版把 lock 收敛到**非 dev
  图**（`src/main.ts`、`src/mod.ts`、`tests/*.ts`、`scripts/*.ts`， 排除
  `drizzle.config.ts`）：25 262 B → **3 662 B**，dev 链 0 处提及；并给
  `db:generate` 任务加 `--no-lock`，避免开发者运行生成迁移时把 dev 链写回 lock。
  实测（同一 Dockerfile 构建）：镜像内 Go 二进制 **0 个**、`/app/node_modules`
  仅 `drizzle-orm` / `hono` / `ioredis` / `postgres`、Trivy 同参数复扫**退出码
  0**、 `--network none` 启动**无任何下载**、镜像 432 MB → **254 MB**。

### 变更

- 版本号同步为 `0.10.1-alpha.2`（noj-cli / noj-core / noj-llm-gateway / noj-ui /
  noj-lmcc-extension / noj-judge + CLI `VERSION` 常量与断言）。

---

## [0.10.1-alpha.1] - 2026-09-25

### 修复

- **生产镜像发布链路阻塞（网关运行镜像混入构建期依赖）**：`noj-llm-gateway` 的
  `deno.json` `imports` 里登记了**仅构建期使用**的 `drizzle-kit`（只服务
  `drizzle.config.ts` 与 `db:generate`），而 `nodeModulesDir: "auto"`
  会把它整棵树 装进运行镜像；其传递依赖 `esbuild` 由 Go 编写，触发发布流水线
  Trivy 门禁的 49 项 HIGH/CRITICAL Go stdlib CVE。 影响不止该镜像缺 `v0.10.0`
  标签：`build-and-gate` 矩阵失败使 `verify-release` / `publish-cli` /
  `publish-release` 全部不执行，Release 因此**没有 `noj-cli` 二进制， 也没有
  `docker-compose.prod.yml` / `.env.prod.example` 资产**；而 `noj-cli install`
  第 1 步会无条件从同版本 Release 下载这两个文件并校验 SHA-256，导致**任何版本、
  任何 ref 的 `install` 都在 bootstrap 步骤 404**（`v0.9.5` 的 Release
  缺同样资产， 同一个原因）。 修法：把 `drizzle-kit` 移出
  `imports`，`drizzle.config.ts` 改用完整 URL 说明符，
  使运行期依赖图不再包含该链。镜像 432 MB → **254
  MB**，容器启动不再联网补装依赖。

### 变更

- 版本号同步为 `0.10.1-alpha.1`：noj-cli / noj-core / noj-llm-gateway / noj-ui /
  noj-lmcc-extension / noj-judge，以及 CLI 的 `VERSION` 常量与其断言测试。

---

## [0.10.0] - 2026-09-25

### 破坏性变更

#### 1. 首次安装不再有自举脚本

- **删除**：`setup.sh`、`scripts/deploy/install.sh`。
- **现在**：从 Release 手动下载 `noj-cli-linux-amd64` 与 `.sha256`，校验后执行
  `noj-cli install --dir <目录>`。`install` 自己从同版本 Release 拉取
  `docker-compose.prod.yml` / `.env.prod.example` 并校验 SHA-256， 再生成
  `.env.prod`（600，含自动生成的强随机密钥）、校验配置、拉镜像并等待健康检查。
- **为什么**：自举脚本存在的唯一理由是"CLI
  尚未安装"，而它带来了两条并存的安装路径 （`install.sh` 的 `--files-only` /
  `install-env` 等）与一处版本漂移面 （CLI 与部署文件取自不同来源）。

#### 2. 移除 JSON 编排模式与开发部署模式

- **删除的命令**：`deploy`、`maintain`、`stack`、`run-server`、`doctor`。
- **删除的配置**：`noj-deploy.json`、`noj-secrets.json`（若目录里仍有，可直接删除）。
- **删除的命令面**：`noj-cli deploy init --mode dev` 等开发部署入口。
- **现在**：配置真相源唯一 —— `.env.prod` + `docker-compose.prod.yml`。
- **源码开发**是两段式：`docker compose up -d`（仅基础设施）+ 各模块
  `deno task dev`。
- **为什么**：该模式实测**从未被使用**（全仓零个真实
  `noj-deploy.json`）且**已损坏** （`devTemplate`
  指向源码目录中不存在的二进制）。保留它会让"同一个词
  （`status`/`logs`/`backup`）在两个深度上含义不同"的混乱永久化。

#### 3. 备份形态统一为 `.nojbackup` 单文件

- **旧**：`snapshot-<ts>/` 目录，其中只有 `env.prod.gpg` 加密， `postgres.dump`
  / `redis.rdb` / `minio/` 均为**明文**。
- **新**：`snapshot-<ts>.nojbackup` 单文件 + 同级 `.sha256`，**整包** GPG
  AES-256 加密；包内 `manifest.json` 标 `payload_layout=prod-raw`，
  `postgres.dump` 与 `redis.rdb`
  为**原始二进制**（经文件重定向采集，不经字符串）。
- **为什么**：目录形态有两个后果——搬迁会漏文件；"加密备份"名不副实
  （能读目录的人就拿得到全库转储）。
- **迁移**：旧目录快照已不受支持。请用旧版工具恢复/导出后重新创建备份。

#### 4. `backup` 子命令与默认行为

| 命令                                                   | 说明                                                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `backup create [--retention-days N] [--min-free-mb N]` | 产出单个 `.nojbackup`（+ `.sha256`）；采集前校验可用空间，成功后按保留天数清理过期快照                   |
| `backup verify [--deep] [--payload-sha]`               | 三档校验：文件完整性 / 结构可解析 / 摘要比对                                                             |
| `backup list` / `backup prune`                         | `prune` **默认 dry-run**，`--confirm` 才真正删除；legacy 目录默认保留                                    |
| `backup restore --dry-run`                             | 只规划并校验，**零副作用**（不触 docker、不改配置）                                                      |
| `backup drill`                                         | 隔离环境真实恢复演练：独立 Compose 项目/子网、**不映射宿主机端口**；RPO/RTO 超限 = 失败(1)，资源不足 = 2 |
| `backup schedule install\|status\|remove`              | crontab **标记区块**（只动自己那几行）                                                                   |

> `prune` 两个条件都不给时**不删任何东西**；这是刻意的安全默认。

> **口令文件**：`--passphrase-file` > `NOJ_BACKUP_PASSPHRASE_FILE`（进程环境）>
> `.env.prod` 中的同名键。`verify`/`restore`/`drill` 都按此顺序解析——
> `--no-encrypt` 只关闭**整包**那一层加密，包内 `env.prod.gpg` 恒为加密，
> 因此这些命令始终需要口令。

#### 5. 命令接线改为纯 TS（不再有 bash 转发）

- **旧**：`noj-cli status` → `bash scripts/deploy/production.sh status` →
  `deploy.sh`。
- **新**：`noj-cli status` → `src/prod/lifecycle.ts` → `docker compose ps`。
- **删除的脚本**：根 `noj`、`production.sh`、`backup-schedule.sh`、
  `judge-install.sh`，以及 `test-*.sh`（9 个，其覆盖由 `noj-cli` 的 TS
  测试承接）。
- **效果**：`noj-cli` 的编译产物在**仅含 docker/curl/openssl**
  的环境即可完成全部 命令，不再需要仓库脚本。

#### 6. 过渡期：两个脚本已废弃

`scripts/deploy/deploy.sh` 与 `restore-drill.sh` 暂时保留，但**每次执行都会**：

1. 打印弃用警告并给出替代命令；
2. 要求输入 `y` 确认（输入其它内容 → 退出且**无副作用**）；
3. 自动化环境需显式设置 `NOJ_ACCEPT_DEPRECATED=1` 跳过；
4. **非 TTY 且未设置该变量 → 明确报错退出**（不会挂起）。

这两个脚本（及其依赖 `backup.sh`）将在后续版本删除。

### 新增

- `noj-cli backup drill`：隔离恢复演练（独立项目/子网、不映射端口、失败也清理）。
- `noj-cli backup schedule`：crontab 标记区块管理（幂等、危险表达式拒绝）。
- `noj-cli judge *`：独立 Judge Worker 部署。**强制**专用 rootless Docker
  socket， 拒绝 `/var/run/docker.sock` 与 `/run/docker.sock`；不安装/不替换宿主
  Docker daemon。
- `noj-cli problem init` 交互引导：含字段校验、回退（`:b`）与进度提示；
  EOF/连续无效输入**有界报错**而非挂死。
- `--json` 通道：所有生产命令的 stdout 在 `--json` 下**逐字节**为合法 JSON。
- 三档备份校验、`prune` 默认 dry-run、`restore --dry-run` 零副作用。

### 修复

- **`problem init` 在 Ctrl-D（EOF）时无限循环**并把进程堆吃满：现在有限次后
  明确报错，并给出可直接粘贴的自动化命令。
- **定时备份会静默失败**：cron 条目原先指向
  `scripts/deploy/backup.sh`（已删除）， 现指向
  `<安装目录>/bin/noj-cli backup create`。
- **`uninstall --all` 永久自锁**：完整性判据原含已删除的 `deploy.sh`，
  现改为"CLI 二进制 + 两个生产特征文件"。
- **迁移 `0000` 系列的跨 schema 外键**与 judge 结果竞态（见历史提交）。
- **`noj-cli judge` 此前完全不可用**：该命令的子命令已实现并有 36 个测试通过，
  但未接入命令表与分发——调用会得到"未知命令"。现已接通全部 8 个子命令，
  并补上缺失的 `judge install-env`（依赖检查 + rootless 隔离指引）。
- **`--help` 在窄终端（≤40 列）下破版**：26 行溢出到 80 列，且部分内容重复打印。
  现在按终端宽度自适应（`COLUMNS=30` 起零溢出）。
- **`--help` 曾承诺 `--profile <prod|stack>`**，而 `stack` 已被拒绝 （报"无效的
  --profile: stack；可选值: prod"）——help 与实现自相矛盾。已改为
  `--profile <prod>`。
- **`noj-cli status --dir <不存在>` 的退出码随 `--profile` 显隐而变**（2 / 1）。
  现统一为 1（运行失败），与 `--profile` 是否显式无关。

### 文档

- `AGENTS.md` §5.2 改写为**两段式开发流程**，并标明已删除的命令与脚本。
- `noj-cli/README.md`、`noj-docs` 的生产部署与运维文档按现状重写。
- `dev-docs/product/ROADMAP.md`
  校准：移除未实现的多语言承诺；补上已实现项的代码证据与端点。
- 新增 CHANGELOG（本文件）。

---

## 历史版本

`v0.9.5` 及更早版本见 GitHub Releases：
<https://github.com/Neuro-OJ/neuro-oj/releases>
