// Nuxt UI 组件默认收紧到工具型高密度（Geist / Linear 规范：36px 表头、40px 表格行、1px 发丝边）。
// 页面里显式传入的 size / class 仍然优先，这里只改默认值。
export default defineAppConfig({
  ui: {
    button: {
      defaultVariants: { size: 'sm' },
      slots: { base: 'font-medium transition-colors duration-150' },
    },
    input: { defaultVariants: { size: 'sm' } },
    inputNumber: { defaultVariants: { size: 'sm' } },
    select: { defaultVariants: { size: 'sm' } },
    selectMenu: { defaultVariants: { size: 'sm' } },
    textarea: { defaultVariants: { size: 'sm' } },
    checkbox: { defaultVariants: { size: 'sm' } },
    switch: { defaultVariants: { size: 'sm' } },
    badge: {
      defaultVariants: { size: 'sm' },
      slots: { base: 'font-medium rounded-[4px]' },
    },
    tabs: { defaultVariants: { size: 'sm' } },
    table: {
      slots: {
        root: 'relative overflow-auto',
        base: 'min-w-full',
        thead: 'bg-bg-sunken/70 border-b border-border',
        th: 'h-9 px-3 py-0 text-left text-xs font-medium text-text-muted whitespace-nowrap',
        td: 'h-10 px-3 py-0 text-[13px] text-text whitespace-nowrap',
        tr: 'transition-colors duration-150 data-[selected=true]:bg-primary-bg',
        separator: 'bg-border-subtle',
        empty: 'py-10 text-center text-sm text-text-muted',
      },
    },
    card: {
      slots: {
        root: 'bg-bg-panel ring-1 ring-border shadow-card rounded-lg overflow-hidden',
        header: 'px-4 py-2.5 border-b border-border bg-bg-panel',
        body: 'p-4',
        footer: 'px-4 py-2.5 border-t border-border bg-bg-sunken/50',
      },
      variants: {
        variant: {
          outline: {
            root: 'bg-bg-panel ring-1 ring-border shadow-none divide-y divide-border',
          },
          subtle: {
            root: 'bg-bg-sunken/60 ring-1 ring-border divide-y divide-border',
          },
          soft: {
            root: 'bg-bg-sunken/60 divide-y divide-border',
          },
        },
      },
    },
    modal: {
      slots: { content: 'rounded-xl shadow-modal ring-0 bg-bg-panel' },
    },
    dropdownMenu: {
      slots: { content: 'rounded-lg shadow-dropdown ring-0 bg-bg-elevated', item: 'text-[13px]' },
    },
  },
});
