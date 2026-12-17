<template>
  <span
    v-if="result"
    class="inline-flex w-fit items-center gap-1.5 justify-self-end whitespace-nowrap rounded-[4px] bg-bg-sunken/80 px-1.5 py-0.5 text-xs font-medium"
    :class="statusClass"
  ><span class="size-1.5 rounded-full bg-current" />{{ label }}</span>
  <span
    v-else-if="queue_position != null"
    class="inline-flex w-fit items-center gap-1.5 justify-self-end whitespace-nowrap rounded-[4px] bg-verdict-pending-bg px-1.5 py-0.5 text-xs font-medium text-verdict-pending"
  ><span class="size-1.5 rounded-full bg-current" />等待评测</span>
  <span
    v-else
    class="inline-flex w-fit items-center gap-1.5 justify-self-end whitespace-nowrap rounded-[4px] bg-verdict-judging-bg px-1.5 py-0.5 text-xs font-medium text-verdict-judging"
  ><span class="size-1.5 animate-pulse rounded-full bg-current" />评测中</span>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { getStatusLabel, getStatusTextClass } from '~/utils/domain/submission/submissionFormat';

interface Props {
  /** 提交流 state（pending / judging / error） */
  status: string;
  /** 评测结果（null 表示正在评测中） */
  result: { status: string } | null;
  /** 排队位置（null 表示不在等待队列中） */
  queue_position?: number | null;
}

const props = defineProps<Props>();

const statusClass = computed(() => getStatusTextClass(props.status, props.result?.status));
const label = computed(() => getStatusLabel(props.status, props.result?.status));
</script>
