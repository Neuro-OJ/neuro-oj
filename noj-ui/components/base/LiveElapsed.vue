<script setup lang="ts">
/**
 * 评测实时耗时（仅客户端）。
 *
 * 独立组件使定时器只重渲染这一个文本节点，并经 useSharedNow 与同页其他
 * LiveElapsed 共用单一定时器（标签页隐藏自动暂停），避免多条进行中提交叠加定时器。
 */
import { useSharedNow } from '~/composables/useSharedNow';

const props = defineProps<{ startTime: string }>();

const now = useSharedNow(250);
const startMs = computed(() => new Date(props.startTime).getTime());

function formatTimeMs(ms: number): string {
  if (ms < 1000) return ms + 'ms';
  return (ms / 1000).toFixed(3) + 's';
}

const elapsed = computed(() => {
  const ms = Math.max(0, now.value - startMs.value);
  return formatTimeMs(ms);
});
</script>

<template>
  <span class="font-mono tabular-nums text-primary">{{ elapsed }}</span>
</template>
