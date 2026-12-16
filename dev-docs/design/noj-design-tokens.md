# NOJ 设计 Token 规范（Precision Instrument）

> 本文是 NOJ 品牌视觉系统的单一事实来源。前端 token 定义在 `noj-ui/app.vue` 的 `:root` 与 `.editor-dark`，Tailwind/Nuxt UI 映射在 `noj-ui/assets/css/main.css`，文档站主题同步在 `noj-docs/docs/.vitepress/theme/styles/style.css`。

## 设计语言

NOJ 采用 **Obsidian Graphite（暗色默认）+ Soft Neutral White（柔和中性偏白浅色）** 高密度精密评测工作台视觉体系（结合 Vercel Geist 中性阶、Linear 表面阶梯与 Impeccable Operate 模式）：

- **深石墨碳黑暗面与柔和偏白浅面**：暗色底 `#09090b`、面板 `#111115`、浮层 `#18181e`、边框 `#232329`，配合 1px 顶部微高光丝线声明层次；浅色模式采用干净柔和的偏白中性灰——画布 `#f5f5f7`、主面板 `#fcfcfd`、浮层 `#ffffff`、沉底凹槽 `#efeff2` 与 1px 发丝边 `#e2e2e7`，通透明亮且不偏黄、不刺眼，遵循「每条边框只画一次」原则；
- **深钴天青主交互色**：`#38bdf8`（暗色 Sky 400）/ `#0369a1`（浅色 Sky 700，全表面对比度 > 5.0:1），用于主按钮、激活态、焦点环与品牌链接；
- **评测信号绿**：`#10b981`（暗色 Emerald 500，文字高亮 `#34d399`）/ `#047857`（浅色 Emerald 700），专用于评测通过、运行就绪、提交成功状态；
- **清晰无衬线正文 + 全等宽遥测**：正文与 UI 标签统一使用自托管 Geist 无衬线配系统中文黑体（杜绝全站等宽皮套与伪终端提示符）；分数、耗时、内存、排名、通过率一律使用 Geist Mono + `tabular-nums`；状态表达使用语义图标与低饱和底色徽章，禁止使用单边彩色装饰条；
- **克制工具圆角**：`4px`（标签/按钮/输入框）、`6px`（默认控件）、`8px`（卡片/表格容器）、`10px`（命令面板/弹窗）。

## 色板

### 1. 表面与边框（Surface & Border）

| Token | 暗色值（默认） | 浅色值（Soft Neutral White，`html[data-theme="light"]`） | 用途 |
| --- | --- | --- | --- |
| `--c-bg-page` | `#09090b` | `#f5f5f7` | 页面画布底色 |
| `--c-bg-panel` | `#111115` | `#fcfcfd` | 主面板/卡片/表格容器 |
| `--c-bg-card` | `#111115` | `#fcfcfd` | 兼容别名（同 `--c-bg-panel`） |
| `--c-bg-elevated` | `#18181e` | `#ffffff` | 浮层/下拉菜单/命令面板 |
| `--c-bg-sunken` | `#0d0d11` | `#efeff2` | 表头/代码块/凹陷槽 |
| `--c-border` | `#232329` | `#e2e2e7` | 常规 1px 发丝分割线 |
| `--c-border-subtle` | `#1a1a20` | `#ededf1` | 表格行内极细分割线 |
| `--c-border-strong` | `#32323b` | `#d1d1d8` | 悬停态边框/强调分割线 |

### 2. 文字（Typography Colors）

| Token | 暗色值（默认） | 浅色值 | 用途 |
| --- | --- | --- | --- |
| `--c-text` | `#f4f4f6` | `#141417` | 主正文与标题 |
| `--c-text-secondary` | `#a1a1aa` | `#4e4e57` | 次要说明/表格次级列 |
| `--c-text-muted` | `#84848e` | `#63636c` | 辅助标签/时间戳/空态说明（≥ 4.5:1） |
| `--c-text-on-color` | `#09090b` | `#ffffff` | 实心品牌按钮文字 |
| `--c-text-on-dark` | `#f4f4f6` | `#f4f4f6` | 深色块上正文 |

### 3. 品牌与交互（Brand & Interactive）

| Token | 暗色值（默认） | 浅色值 | 用途 |
| --- | --- | --- | --- |
| `--c-primary` | `#38bdf8` | `#0369a1` | 品牌主色、焦点环、关键交互 |
| `--c-primary-dark` | `#0ea5e9` | `#075985` | 主按钮悬停/深强调 |
| `--c-primary-light` | `#7dd3fc` | `#0284c7` | 浅阶品牌辅助 |
| `--c-primary-bg` | `rgba(56,189,248,0.12)` | `#eef7fd` | 选中项底色/信息标签底 |
| `--c-primary-hover-bg` | `rgba(56,189,248,0.19)` | `#dff0fb` | 浅色交互悬停底 |
| `--c-primary-active-bg` | `rgba(56,189,248,0.26)` | `#c2e3f8` | 按下态底色 |
| `--c-primary-text` | `#38bdf8` | `#0369a1` | 品牌链接与高亮文字 |
| `--c-signal` | `#10b981` | `#047857` | 评测信号绿 |
| `--c-signal-deep` | `#34d399` | `#065f46` | 绿底/浅底上的高对比信号文字 |
| `--c-signal-rgb` | `16,185,129` | `4,120,87` | 信号绿半透明通道 |
| `--c-on-signal` | `#09090b` | `#ffffff` | 信号绿按钮上的文字 |

### 4. 状态、评测结果与难度（Status, Verdict & Difficulty）

| Token | 暗色值（默认） | 浅色值 | 用途 |
| --- | --- | --- | --- |
| `--c-success-text` | `#34d399` | `#047857` | 成功/通过 |
| `--c-info-text` | `#38bdf8` | `#0369a1` | 信息/进行中 |
| `--c-warning-text` | `#fbbf24` | `#a14907` | 警告/部分通过 |
| `--c-error-text` | `#fb7185` | `#be123c` | 错误/失败 |
| `--c-verdict-accepted` | `#34d399` | `#047857` | 全部通过（AC） |
| `--c-verdict-accepted-bg` | `rgba(16,185,129,0.13)` | `#ebf8f2` | AC 浅底 |
| `--c-verdict-partial` | `#fbbf24` | `#a14907` | 部分得分 |
| `--c-verdict-partial-bg` | `rgba(251,191,36,0.12)` | `#fdf6e7` | 部分得分浅底 |
| `--c-verdict-wrong` | `#fb7185` | `#be123c` | 答案错误/编译或运行失败 |
| `--c-verdict-wrong-bg` | `rgba(251,113,133,0.13)` | `#fdf0f2` | 错误浅底 |
| `--c-verdict-limit` | `#fb923c` | `#b83d0b` | 超时/超内存（TLE/MLE） |
| `--c-verdict-limit-bg` | `rgba(251,146,60,0.13)` | `#fdf3eb` | 限额超标浅底 |
| `--c-verdict-judging` | `#38bdf8` | `#0369a1` | 评测中 |
| `--c-verdict-judging-bg` | `rgba(56,189,248,0.12)` | `#eef7fd` | 评测中浅底 |
| `--c-verdict-pending` | `#84848e` | `#63636c` | 排队中 |
| `--c-verdict-pending-bg` | `rgba(132,132,142,0.13)` | `#efeff2` | 排队中浅底 |
| `--c-diff-easy` | `#34d399` | `#047857` | 简单难度 |
| `--c-diff-medium` | `#fbbf24` | `#a14907` | 中等难度 |
| `--c-diff-hard` | `#fb7185` | `#be123c` | 困难难度 |

## 排版、圆角、阴影与容器宽度

- **无衬线字体栈 `--font-sans`**：`"Geist Variable", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif`（`@fontsource-variable/geist` 随包自托管，完全离线）；
- **等宽字体栈 `--font-mono`**：`"Geist Mono Variable", "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, "Noto Sans Mono CJK SC", monospace`；
- **圆角**：`--radius-xs: 3px`、`--radius-sm: 4px`、`--radius-md: 6px`（`--radius: 6px` 默认）、`--radius-lg: 8px`、`--radius-xl: 10px`；
- **阴影层次（卡片静置以 1px 边界 + 暗色顶部微高光声明层次，仅浮层使用投影）**：
  - `--shadow-card`: `inset 0 1px 0 var(--c-surface-highlight), 0 1px 2px rgba(9, 9, 11, 0.04)`
  - `--shadow-dropdown`: `0 10px 28px -6px rgba(9, 9, 11, 0.14), 0 0 0 1px var(--c-border-strong)`
  - `--shadow-modal`: `0 24px 56px -12px rgba(9, 9, 11, 0.24), 0 0 0 1px var(--c-border-strong)`
- **布局宽度单一事实来源**（定义在 `noj-ui/utils/workspace-layout.ts`）：
  - `home` / `library` / `default`: `1440px`
  - `problem` / `workspace`: `1600px`

## CLI / 终端

终端没有 CSS/HTML，只有 ANSI SGR 转义，且**前景色与背景色由用户终端决定**——本规范不假设落在亮色还是暗色纸面上。下面这张表是上文色板的**降级表示**，选择标准是「在浅色终端与深色终端上都可读」。

### 语义色 → ANSI 映射

| Token | 亮色 hex | 暗色 hex | ANSI SGR | 终端效果 | 用途 |
| --- | --- | --- | --- | --- | --- |
| `--c-success-text` | `#047857` | `#00e07a` | `\x1b[32m` | 绿色 | 成功/通过 |
| `--c-warning-text` | `#a14907` | `#fbbf24` | `\x1b[33m` | 黄色 | 警告 |
| `--c-error-text` | `#be123c` | `#fb7185` | `\x1b[31m` | 红色 | 错误/失败 |
| `--c-info-text` | `#0369a1` | `#38bdf8` | `\x1b[36m` | 青色 | 信息 |
| `--c-primary` | `#0369a1` | `#38bdf8` | `\x1b[36m` | 青色 | 品牌天青蓝/强调 |
| `--c-signal` | `#047857` | `#00e07a` | `\x1b[92m` | 亮绿色 | 评测信号（进行中/动作） |
| `--c-text-muted` | `#64748b` | `#64748b` | `\x1b[90m` | 亮黑（灰） | 弱化文字 |
| `--c-text-secondary` | `#475569` | `#94a3b8` | `\x1b[2m` | 暗淡（SGR dim） | 次要文字 |

- Reset 统一用 `\x1b[0m`；**只对语义片段（状态符号、模块前缀）着色，不整行着色**。
- 状态符号：`✓` 成功、`!` 警告、`✗` 错误、`ℹ` 信息。符号与颜色**成对**出现，保证色盲友好。

### 降级规则

任一「关」条件命中即**完全关闭着色**：

| 触发条件 | 行为 | 判定顺序 |
| --- | --- | --- |
| `NO_COLOR` 非空 | 关 | 最高优先级，压过 `--color=always` |
| `--color=never` | 关 | |
| `--color=auto` 且目标流非 TTY | 关 | stdout 与 stderr **分别**探测 |
| `--color=always` | 开 | |
| `LOG_COLOR=never` / `LOG_COLOR=always` | 关 / 开 | 仅在 `auto` 下生效 |

判定唯一实现是 `noj-cli/src/util/color.ts` 的 `resolveColor(mode, stream)`；`noj-cli/src/output/theme.ts` 只消费其结果。

### CLI 排版

- 表格列宽按**显示宽度**对齐：CJK 全角字符占 2 列（实现见 `noj-cli/src/output/render.ts` 的 `displayWidth`）；
- 分隔线与表格分隔线使用 ASCII `-`，不用制表符 `─`；
- 空表渲染为空串，不抛错，也不写任何输出流。

## 对比度要求

- 正文与辅助文本对所在表面 ≥ 4.5:1（大字 ≥ 3:1）；
- 品牌蓝/信号绿作为文字时，对实际落面 ≥ 4.5:1；
- 键盘焦点环统一 2px 实线 `--c-primary`，与背景形成明确分离。
