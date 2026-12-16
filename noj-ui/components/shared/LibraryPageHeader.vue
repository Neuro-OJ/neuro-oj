<script setup lang="ts">
// Dense Workbench：页头只占一行——标题、说明、计数、操作，不放装饰图标方块。
// icon 保留为可选入参以兼容既有调用，但不再渲染。
defineProps<{ title: string; description?: string; icon?: string; count?: string; stackOnMobile?: boolean }>();
</script>

<template>
  <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border pb-3">
    <div class="flex min-w-0 flex-wrap items-baseline" :class="stackOnMobile ? 'flex-col gap-1 sm:flex-row sm:gap-3' : 'gap-x-3 gap-y-1'">
      <h1 class="text-[18px] font-semibold leading-tight tracking-[-0.02em] text-text">{{ title }}</h1>
      <p v-if="description" class="text-xs text-text-muted" :class="stackOnMobile ? 'sm:truncate' : 'truncate'">
        {{ description }}
      </p>
      <span v-if="count"
        class="rounded-[4px] border border-border bg-bg-sunken/70 px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums text-text-secondary">{{ count }}</span>
    </div>
    <div v-if="$slots.actions" class="flex flex-wrap items-center gap-2">
      <slot name="actions" />
    </div>
  </header>
</template>
