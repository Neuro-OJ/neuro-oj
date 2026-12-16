<script setup lang="ts">
import { watch } from 'vue';
import { workspaceCacheKey, workspacePath } from '~/utils/domain/workspace/workspace';
import { extractApiError } from '~/utils/server/apiError';
import type { EducationDashboardData } from '~/utils/domain/education/education-dashboard';
const props = defineProps<{ initialData?: { data: EducationDashboardData } }>();
const { slug, domain, can } = useWorkspace(), { user } = useAuth();
const api = useEducationApi();
const key = computed(() => workspaceCacheKey(slug.value!, user.value?.id ?? null, 'home-tasks'));
const defaultMode = can('classroom:create') || can('classroom:manage_any') ? 'teaching' : 'my-learning';
const mode = ref<'teaching' | 'my-learning'>(defaultMode);
const enabled = computed(() =>
  !!user.value && !!domain.value?.configuration.features.assignment &&
  (domain.value.is_member || domain.value.platform_admin)
);
const tasks = await useAsyncData(
  () => `${key.value}:${mode.value}:${enabled.value}`,
  () => enabled.value ? api.dashboard(slug.value!, mode.value, 1) : Promise.resolve(null),
  { immediate: !props.initialData },
);
watch(mode, () => {
  if (enabled.value) void tasks.refresh();
});
const dashboard = computed(() => tasks.data.value ?? (mode.value === defaultMode ? props.initialData : null));
useEducationNotifications(async () => {
  if (enabled.value) await tasks.refresh();
}, enabled);
</script>
<template>
  <section v-if="enabled" class="card-elevated flex flex-col overflow-hidden" aria-label="教学与学习">
    <div class="flex min-h-[38px] flex-wrap items-center gap-2 border-b border-border bg-bg-sunken/50 px-4 py-1.5">
      <h2 class="mr-auto text-[13px] font-semibold text-text">教学与学习</h2>
      <USelect v-model="mode" size="xs"
        :items="[{label:'我的学习',value:'my-learning'},{label:'教学任务',value:'teaching'}]"
        aria-label="首页教学视角" />
      <UButton :to="{ path: workspacePath(slug!, 'classrooms'), query: { view: mode } }" variant="link"
        size="xs">班级 →</UButton>
    </div>
    <AsyncContent
      :status="tasks.error.value ? 'error' : dashboard?.data.assignments.length ? 'data' : tasks.status.value === 'pending' ? 'loading' : 'empty'"
      :error="tasks.error.value ? extractApiError(tasks.error.value).message : undefined"
      empty-text="当前没有进行中的任务" @retry="tasks.refresh()">
      <ul class="divide-y divide-border-subtle">
        <li v-for="task in dashboard?.data.assignments.slice(0,3)" :key="task.id">
          <NuxtLink :to="workspacePath(slug!, `assignments/${task.id}`)"
            class="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-[13px] no-underline transition-colors hover:bg-bg-sunken/60 hover:text-primary">
            <span
              class="min-w-0 flex-1 break-words font-medium">{{ task.title }}<span class="ml-2 text-xs font-normal text-text-muted">{{ task.classroom_name }}</span></span>
            <span
              class="text-xs text-text-muted">{{ task.summary.updating ? '成绩更新中' : task.summary.unavailable_items ? `${task.summary.unavailable_items} 题资源不可用` : task.deadline_at ? `截止 ${new Date(task.deadline_at).toLocaleDateString()}` : '无截止时间' }}</span>
          </NuxtLink>
        </li>
      </ul>
    </AsyncContent>
  </section>
</template>
