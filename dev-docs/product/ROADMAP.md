# Neuro OJ — 开发路线图

Neuro OJ (NOJ) 是一个面向 **AI 领域认证与竞赛** 的在线评测平台，覆盖 **IOAI /
NOAI / LMCC** 等场景。独立社区项目，与 CCF、LMCC、IOAI、NOAI 无任何官方关系。

> 定位与产品边界见 [PRODUCT.md](PRODUCT.md)，视觉与页面依据见
> [DESIGN.md](DESIGN.md)。

## 技术栈与模块

| 模块 / 组件       | 技术栈                          | 职责                                                                  |
| ----------------- | ------------------------------- | --------------------------------------------------------------------- |
| `noj-core`        | Deno 2 + Hono                   | RESTful API、JWT 与固定域角色授权、业务服务、PG 评测租约调度、审计    |
| `noj-ui`          | Nuxt 4 + Vue 3 + Nuxt UI        | Web 前端、Nitro BFF 代理与 JWT Cookie 注入                            |
| `noj-judge`       | Rust + Tokio + Docker           | HTTP Agent 评测节点、双容器沙箱评测（OI / Dual / Prediction）、本地验题 |
| `noj-llm-gateway` | Deno + Hono                     | LLM 可信代理、Key 加密、`eval_token`、无锁 Redis 限流/额度与审计      |
| `noj-cli`         | Deno 2（单二进制）              | 生产安装/启停/升级、v0.10→v0.11 逻辑升级、`problem` 工具链            |
| 基础设施          | PostgreSQL 16 / Redis 7 / MinIO | 持久化存储、缓存/限流/任务队列、对象存储                              |

> VS Code 扩展已于 `v0.12` 拆出至独立公开仓库 [`Neuro-OJ/noj-vscode`](https://github.com/Neuro-OJ/noj-vscode)，不再随主仓发版。

---

## 当前基线：截至 `v0.12` 已交付能力

### 1. 平台与多域治理

- [x] **统一实例账号与多域隔离**：实例级账号（JWT、2FA、凭据变更撤销旧会话、按
      IP 隔离登录锁定）与 `community` / `teaching` / `team`
      三类域隔离；共享源题可跨域使用，提交、教学与额度归属使用域。
- [x] **统一域 URL 与高密度终端风格 UI**：题库、比赛、社区与教学统一按
      `/d/:slug/...` 组织；提供高密度单行表格视图、终端风格黑白双主题与域首页推荐卡片。

### 2. 全题型评测、外部评测机与出题工具链

- [x] **七类题型与双容器隔离**：OI（单 Docker 后端 + `testlib` SPJ，见
      [`oi/runner.rs`](../../noj-judge/src/oi/runner.rs)）、AI
      函数调用代码题（双容器 Evaluator + Solution，支持日志隔离与并行冷启动）、LLM
      工程题（支持平台额度与用户自带模型 BYOK）、客观题套卷、产物提交（含分层保留策略）、预测提交（[`prediction/`](../../noj-judge/src/prediction/)）与界面题。
- [x] **不可变题目版本与极简 3+1 题包**：草稿编辑与发布预检、版本化评测、有效成绩口径与批量重测；支持极简 3+1 题目包、零脚本评测合成、参考解防泄题门禁与 `noj-cli problem init/test/push` 本地验题（[`local.rs`](../../noj-judge/src/local.rs)）。
- [x] **外部评测机 HTTP Agent 与水平扩展**：内置与外部自建评测机统一经
      `/api/v1/judge-agent/*` 与 PostgreSQL 租约调度接入，支持域专属节点、多域双向共享、平台兜底与队列溯源；4 枚官方运行时镜像独立签发并支持两阶段零停机预热。
- [x] **AI 评测可视化反馈**：LLM 调用瀑布流 Trace、纯 SVG 指标雷达图与 Badcase 行级对比面板，遵循防作弊可见性门控。

### 3. 教学、知识图谱与能力评估

- [x] **教学工作台**（[`modules/education/`](../../noj-core/src/modules/education/)）：班级学生管理、作业草稿/定时发布与版本固定、作业学情矩阵与
      CSV 导出、源码行批注与私人求助、全班补题与训练前后对比。
- [x] **知识图谱 V2**（[`features/knowledge/`](../../noj-core/src/features/knowledge/)）：6 列宏观管线总览、全图交互式 DAG 技能树、45 篇核心节点讲解、摸底定位、轻量级 Elo 能力分与读时遗忘衰减、错因补强闭环与首页能力雷达图。
- [x] **练习能力值体系**（[`features/practice-rating/`](../../noj-core/src/features/practice-rating/)）：Best-30 Practice Rating 派生计算、个人主页 Top-30 明细与全站能力值榜。

### 4. 竞赛与反作弊

- [x] **类 Kaggle
      积分竞赛**：时间窗口、按各题最高分累计排名、每题提交次数限制与赛时实时榜单
      SSE（[`sse.ts`](../../noj-core/src/modules/contests/routes/sse.ts)）。
- [x] **比赛保密、正式成绩与赛后复盘闭环**：`secrecy_enabled`
      从收录到赛后保护历史版本；支持封榜窗口、版本化正式成绩快照发布/多版本切换与 CSV/JSON
      导出（[`ranking-export.ts`](../../noj-core/src/modules/contests/routes/ranking-export.ts)）；赛后支持逐题官方题解入口与基于 `receipt_sequence` 的提交时间轴回放（[`features/contest-replay/`](../../noj-core/src/features/contest-replay/)）。
- [x] **反作弊与社区静默分级**：IP 记录、倒排索引扩容至 1000 份的代码/预测/产物相似度检测（[`features/contest-anti-cheat/`](../../noj-core/src/features/contest-anti-cheat/)）及 `domain_all` / `contest_participants` / `none` 三级赛时社区静默（[`features/contest-community-silence/`](../../noj-core/src/features/contest-community-silence/)）。

### 5. 生产运维、安全与性能基线

- [x] **精简运维工具链与一键部署**：`deploy/install.sh` 一键部署、`noj-cli` 覆盖安装/启停/升级与 `v0.10→v0.11` 逻辑升级（[升级文档](../../noj-docs/docs/operators/upgrade-v010-to-v011.md)），配套标准 `pg_dump` + MinIO 备份方案与低内存编排 `docker-compose.lowmem.yml`。
- [x] **可观测性、安全与性能加固**：Prometheus + Grafana
      监控告警（[`deploy/monitoring/README.md`](../../deploy/monitoring/README.md)）、后量子 TLS（`X25519MLKEM768`）与 256-bit 密钥基线、沙箱对抗测试与模拟赛压测套件（[`noj-tests/stress/`](../../noj-tests/stress/)）、Gateway 无锁 Redis 限流与全栈待机/峰值内存压降。
- [x] **核心架构骨架与跨端契约起步**：`noj-core` 完成 `shared/` 底座下沉（`actor` / `audit-log` / `system-settings`）并落地 12 个 `features/` 切片；建立 `shared/api-contracts/features.ts` 单源契约生成器与 CI 门禁；`noj-ui` 完成按领域目录重组与按需高亮/SSR 路由收口。

---

## 近期焦点（`v0.12.x`，高优先级）

> 聚焦**赛后复盘闭环、架构债务收口与实机容量基线落盘**。

### 赛后复盘闭环

- [x] **官方题解与正式成绩切换**：比赛页已提供赛后逐题官方题解入口，正式成绩端点与榜单页支持按版本号切换查看历史正式成绩快照。
- [x] **提交时间轴回放**：基于已落库的 `receipt_sequence` 新增 `features/contest-replay/` 赛后时间轴端点与前端交互式回放视图。

### 架构收敛与契约补全

> 详见
> [`dev-docs/refactor/core-feature-slices/tasks.md`](../refactor/core-feature-slices/tasks.md)。

- [ ] **跨模块转出文件收口与旧模块迁出**：合并剩余 `modules/*/contracts/cross-module/`
      转出文件；将剩余 10 个旧 `modules/` 目录按需迁入 `features/`，并在清空后移除 `application/`、`module-boundaries.json` 与旧边界门禁。
- [ ] **跨端契约扩面与 `core ↔ judge` Schema 固化**：扩大
      [`shared/api-contracts/features.ts`](../../noj-core/src/shared/api-contracts/features.ts)
      至 `knowledge` / `contests` / `problems` 等高频接口；为 `core ↔ judge` 消息契约引入单一事实源 JSON Schema 替代双端手写结构体。
- [ ] **前端专题清理**：拆解管理端 [`pages/admin/settings.vue`](../../noj-ui/pages/admin/settings.vue)，并同步更新 [`noj-design-tokens.md`](../design/noj-design-tokens.md) 以对齐终端黑白双主题现状。

### 生产压测与评测性能基线

- [ ] **Staging 实机压测与基线回填**：在 Linux + Docker 环境执行 `NOJ_RUN_E2E=1` 与
      `noj-tests/stress/contest-load-test.ts --live`，将硬件级吞吐与冷启动实测数据回填至
      [capacity-baseline.md](../../noj-docs/docs/operators/capacity-baseline.md)。
- [ ] **评测冷启动与镜像预热深化**：在现有并行冷启动与两阶段预热基础上，补充大规模赛场的多节点均衡观测与镜像层预拉取策略。

---

## 中期主线：AI 竞赛进阶与考试能力

> 围绕 **隐藏测试集评测、自定义指标与复杂赛制**
> 补齐差异化能力，按以下依赖顺序推进。

### 1. 隐藏测试集与 IOAI / NOAI 赛制链路

- [ ] **评测插件机制**：支持出题人/赛事方提供自定义评估指标脚本与隐藏测试集评测钩子。
- [ ] **隐藏测试集评测与 A/B 榜隔离**：支持两套独立测试集、公开榜（A
      榜）与私有榜（B
      榜）数据隔离规则，以及前端榜单切换展示（注：现有封榜与正式快照**不等同于**
      A/B 榜）。
- [ ] **IOAI / NOAI 赛制模板与题包标准**：提供 At-Home 长周期 +
      现场短时两阶段赛制模板，并支持对应竞赛题目包导入与校验。

### 2. 考试模式（需先立项确认详细契约）

- [ ] **限时闭卷考试赛制**：明确开考/交卷锁定、作答过程约束（如防切屏或网络/IP
      白名单策略）及自动统一收卷机制后再实施。

---

## 远期探索（暂不承诺排期）

- [ ] **传统 OI 交互题支持**：评测机支持交互器进程双向通信协议。
- [ ] **按需 GPU 训练执行器**：面向需要真实算力训练的 AI
      赛题，接入可调度、可隔离的按需 GPU 执行后端。

---

## 版本演进里程碑

| 阶段 / 版本 | 核心交付标准                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `v0.10`–`v0.11` | 七类题型、多域隔离、教学工作台、知识图谱、类 Kaggle 比赛、LLM 可信网关与 `noj-cli` 运维工具链全面可用    |
| `v0.12`     | BYOK、AI 评测可视化、知识图谱 V2、练习能力值、外部 HTTP Agent 评测机、极简 3+1 题包、终端双主题与全栈低内存优化 |
| `v0.12.x`   | 赛后复盘闭环（官方题解 + 成绩快照切换 + 时间轴回放）；`core` 切片与双端契约持续收口；Staging 容量基线落盘    |
| `v0.13+`    | 评测插件、隐藏测试集 A/B 榜隔离与 IOAI / NOAI 赛制模板可用                                                   |
