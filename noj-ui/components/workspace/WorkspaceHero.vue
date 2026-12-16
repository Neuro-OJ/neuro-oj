<script setup lang="ts">
import { workspacePath } from '~/utils/domain/workspace/workspace';

/** 域首页紧凑命令头：展示域名称、简介与直达核心业务的行动入口。 */
const props = defineProps<{ title?: string; description?: string | null; slug?: string }>();
const navSlug = useNavigationDomain();
const activeSlug = computed(() => props.slug || navSlug.value);
</script>

<template>
  <div
    class="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-6 gap-y-3 bg-bg-panel px-4 py-4"
    data-testid="workspace-hero"
  >
    <div class="min-w-0 max-w-3xl">
      <h1 class="text-[20px] font-semibold tracking-[-0.025em] text-text">
        {{ title || 'Neuro OJ' }}
      </h1>
      <p class="mt-1 truncate text-[13px] text-text-secondary">
        {{ description || '面向 AI 领域认证与竞赛的在线评测平台。' }}
      </p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <UButton
        :to="workspacePath(activeSlug, 'problems')"
        color="primary"
        size="sm"
        icon="i-lucide-book-open"
      >
        进入题库
      </UButton>
      <UButton
        :to="workspacePath(activeSlug, 'contests')"
        color="neutral"
        variant="outline"
        size="sm"
        icon="i-lucide-trophy"
      >
        查看比赛
      </UButton>
      <UButton
        :to="workspacePath(activeSlug, 'trainings')"
        color="neutral"
        variant="outline"
        size="sm"
        icon="i-lucide-layers"
      >
        题单
      </UButton>
    </div>
  </div>
</template>
