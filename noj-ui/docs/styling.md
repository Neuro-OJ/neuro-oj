# 样式、主题与品牌 token

规则由 [AGENTS.md](../AGENTS.md) §1 的禁令约束；本文给出可查的表与配置位置。

## 硬规则

- 通用组件用 Nuxt UI v4 `U*`（UButton / UInput / UModal / UTable / UBadge 等），
  **不手写通用组件**。
- 布局与排版用 Tailwind CSS v4 utility 类，**不手写 CSS**：

  ```
  class="flex items-center gap-2 p-4"
  ```

- 复杂或复用的样式组合用 `@apply` 收进 `<style>`。
- 全局主题（颜色、字体、阴影）只在 `assets/css/main.css` 的 `@theme` 与 `--ui-*`
  变量配置； `--c-*` CSS 变量只在 `app.vue:root` 定义。
- `Vue <Transition>`、`::before` / `::after` 伪元素、`@keyframes` 允许保留
  `<style>` 块。

## 双主题（默认暗色 + 低眩光柔光浅色）

`nuxt.config.ts` 保持 `ui.colorMode: false`，站点主题由 SSR-safe `noj-theme` Cookie 驱动写入 `html[data-theme="light" | "dark"]`（默认 `dark`，定义见 `utils/site-theme.ts`）。暗色采用 Obsidian Graphite 深石墨碳黑，浅色采用 Soft Neutral White 柔和中性偏白（画布 `#f5f5f7` / 面板 `#fcfcfd`）。亮暗两套 `--c-*` 与 `--ui-*` 变量分别在 `app.vue` 与 `assets/css/main.css` 完整声明，**禁止在页面/组件中硬编码 `bg-white`、`bg-amber-50`、`bg-red-50` 等单态浅色类**，统一走语义 Token（`bg-bg-panel`、`bg-warning-bg`、`bg-verdict-wrong-bg` 等）。

## 可用 Tailwind 主题色

| 类名前缀                                                                 | 对应 CSS 变量                                                                 |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `primary` / `primary-dark` / `primary-light`                             | `--c-primary*`                                                                |
| `primary-bg` / `primary-hover-bg` / `primary-active-bg` / `primary-text` | `--c-primary-*`                                                               |
| `signal` / `signal-deep` / `signal-dark` / `on-signal`                   | `--c-signal*` / `--c-on-signal`                                               |
| `text` / `text-secondary` / `text-muted`                                 | `--c-text-*`                                                                  |
| `border` / `bg-page` / `bg-panel` / `bg-sunken` / `white`                | `--c-border` / `--c-bg-page` / `--c-bg-panel` / `--c-bg-sunken` / `--c-white` |
| `bg-dark` / `bg-dark-2` / `bg-dark-3`                                    | `--c-bg-dark*`                                                                |
| `success-text` / `info-text` / `warning-text` / `error-text`             | `--c-*-text`                                                                  |
| `font-sans` / `font-mono`                                                | 自托管 Geist Variable / Geist Mono Variable + 系统中文/等宽回退               |
| `animate-spin-slow`                                                      | spin 0.8s                                                                     |
| `shadow-card` / `shadow-dropdown` / `shadow-modal`                       | 预定义阴影                                                                    |

## Tailwind 扩展配置

| 配置项   | 值                                                               |
| -------- | ---------------------------------------------------------------- |
| 圆角     | `sm: 2px` / `DEFAULT: 4px` / `md: 6px` / `lg: 10px` / `xl: 14px` |
| 过渡时长 | `fast: 150ms` / `DEFAULT: 200ms` / `slow: 300ms`                 |
| 排版插件 | `prose-neuro` 类（自定义代码块 / 表格 / 引用样式）               |
| 字体栈   | `--font-sans`：`Geist Variable` → 系统无衬线与中文（PingFang SC / Microsoft YaHei 等）；`--font-mono`：`Geist Mono Variable` → JetBrains Mono → SF Mono → ui-monospace → Menlo → Consolas → monospace（`assets/css/main.css`） |
| 数值排版 | 分数 / 耗时 / 排名用 `tabular-nums`                              |

## 品牌 token

| 角色           | 亮色（默认） | 暗色      | 用途                                               |
| -------------- | ------------ | --------- | -------------------------------------------------- |
| 深钴天青主色   | `#0369a1`    | `#38bdf8` | 高亮链接、关键按钮、激活项、焦点环、品牌交互       |
| 中性钛灰/石墨  | `#f7f7f8`    | `#09090b` | 页面画布底色；面板 `#ffffff` / `#111115`           |
| 评测信号绿     | `#047857`    | `#10b981` | 评测状态、提交通过、运行就绪、动作（暗色字 `#34d399`） |

- 圆角 4–10 px（默认 6 px，面板 8 px），数值文本用 `font-mono tabular-nums`。
- 改品牌 token
  必须同步：`noj-ui/app.vue`、`noj-ui/assets/css/main.css`、`noj-docs` 主题，
  以及 `dev-docs/design/noj-design-tokens.md`。
- 完整 token 见
  [`dev-docs/design/noj-design-tokens.md`](../../dev-docs/design/noj-design-tokens.md)。
