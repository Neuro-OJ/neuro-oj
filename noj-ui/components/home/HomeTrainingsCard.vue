<script setup lang="ts">
import { workspaceCacheKey, workspacePath } from '~/utils/domain/workspace/workspace';
import type { DomainTrainingDetail } from '~/utils/domain/problem/domain-trainings';
import { extractApiError } from '~/utils/server/apiError';

type HomeTrainingItem = Pick<
  DomainTrainingDetail,
  'id' | 'title' | 'description' | 'source_domain_slug' | 'visibility' | 'state' | 'can_edit' | 'revision'
>;
type HomeTrainingsData = { items: HomeTrainingItem[] };
type HomeSectionError = { statusCode: number; data: { error: string; code?: string; request_id?: string } };
const props = defineProps<{ domainSlug: string; initialData?: HomeTrainingsData; initialError?: HomeSectionError }>();
const { user } = useAuth();
const api = useDomainTrainings();
const key = computed(() => workspaceCacheKey(props.domainSlug, user.value?.id ?? null, 'home-trainings'));
const { data, error, status, refresh } = await useAsyncData(
  key,
  () => api.list(props.domainSlug, 1, ''),
  { immediate: props.initialData === undefined && props.initialError === undefined },
);
const trainings = computed(() => ((data.value ?? props.initialData)?.items ?? []).slice(0, 3));
const activeError = computed(() => error.value ?? (data.value ? undefined : props.initialError));
</script>

<template>
  <section class="card-elevated flex flex-col overflow-hidden" aria-label="公开题单">
    <div class="flex min-h-[38px] flex-wrap items-center gap-2 border-b border-border bg-bg-sunken/50 px-4 py-2">
      <h2 class="mr-auto text-[13px] font-semibold text-text">公开题单</h2>
      <NuxtLink
        :to="workspacePath(domainSlug, 'trainings')"
        class="text-xs text-primary no-underline hover:underline"
      >
        全部题单 →
      </NuxtLink>
    </div>
    <AsyncContent
      :status="activeError ? 'error' : trainings.length ? 'data' : status === 'pending' ? 'loading' : 'empty'"
      :error="activeError ? extractApiError(activeError).message : undefined"
      empty-text="暂无公开题单"
      @retry="refresh()"
    >
      <ul class="divide-y divide-border-subtle">
        <li v-for="training in trainings" :key="training.id">
          <NuxtLink
            :to="workspacePath(domainSlug, `trainings/${training.id}`)"
            class="block px-4 py-2.5 text-[13px] no-underline transition-colors hover:bg-bg-sunken/60"
          >
            <div class="flex items-center gap-2">
              <span class="min-w-0 flex-1 truncate font-medium text-text">{{ training.title }}</span>
              <span
                v-if="training.source_domain_slug && training.source_domain_slug !== domainSlug"
                class="shrink-0 rounded border border-border px-1 py-0.5 font-mono text-[10px] text-text-muted"
              >
                {{ training.source_domain_slug }}
              </span>
            </div>
            <p v-if="training.description" class="mt-0.5 truncate text-xs text-text-muted">
              {{ training.description }}
            </p>
          </NuxtLink>
        </li>
      </ul>
    </AsyncContent>
  </section>
</template>
