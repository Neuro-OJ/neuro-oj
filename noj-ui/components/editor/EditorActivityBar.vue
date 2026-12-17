<script setup lang="ts">
type Tab = 'description' | 'history' | 'settings' | 'self-test';

const props = withDefaults(
  defineProps<{
    active: Tab;
    showSelfTest?: boolean;
  }>(),
  {
    showSelfTest: false,
  },
);
defineEmits<{ select: [value: Tab] }>();

interface Item {
  key: Tab;
  label: string;
  icon: string;
}

const items = computed<Item[]>(() => [
  { key: 'description', label: '题目描述', icon: 'i-lucide-book-open' },
  { key: 'history', label: '提交历史', icon: 'i-lucide-history' },
  ...(props.showSelfTest ? [{ key: 'self-test' as const, label: '自测', icon: 'i-lucide-flask-conical' }] : []),
  { key: 'settings', label: '设置', icon: 'i-lucide-settings' },
]);
</script>

<template>
  <aside class="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-border bg-bg-panel py-2">
    <button
      v-for="item in items"
      :key="item.key"
      :title="item.label"
      :aria-label="item.label"
      :aria-pressed="active === item.key"
      class="flex size-8 items-center justify-center rounded-md transition-colors duration-150"
      :class="active === item.key ? 'bg-primary-bg text-primary ring-1 ring-primary/20' : 'text-text-secondary hover:bg-bg-sunken hover:text-text'"
      @click="$emit('select', item.key)"
    >
      <UIcon :name="item.icon" class="size-4" />
    </button>
  </aside>
</template>
