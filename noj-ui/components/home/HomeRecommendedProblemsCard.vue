<script setup lang="ts">
import { workspaceCacheKey, workspacePath, workspaceProblemPath } from '~/utils/domain/workspace/workspace';
import type { DomainProblemSummary } from '~/utils/domain/problem/domain-problems';
import { extractApiError } from '~/utils/server/apiError';

type HomeProblemsData = { items: DomainProblemSummary[] };
type HomeSectionError = { statusCode: number; data: { error: string; code?: string; request_id?: string } };
const props = defineProps<{ domainSlug: string; initialData?: HomeProblemsData; initialError?: HomeSectionError }>();
const { user } = useAuth();
const api = useDomainProblems();
const key = computed(() => workspaceCacheKey(props.domainSlug, user.value?.id ?? null, 'home-problems'));
const { data, error, status, refresh } = await useAsyncData(
  key,
  () => api.list(props.domainSlug, 1, '', {}),
  { immediate: props.initialData === undefined && props.initialError === undefined },
);
const problems = computed(() => ((data.value ?? props.initialData)?.items ?? []).slice(0, 3));
const activeError = computed(() => error.value ?? (data.value ? undefined : props.initialError));
</script>

<template>
  <section class="card-elevated overflow-hidden" aria-label="推荐题目">
    <div class="flex min-h-[38px] flex-wrap items-center gap-2 border-b border-border bg-bg-sunken/50 px-4 py-2">
      <h2 class="mr-auto text-[13px] font-semibold text-text">推荐题目</h2>
      <NuxtLink
        :to="workspacePath(domainSlug, 'problems')"
        class="text-xs text-primary no-underline hover:underline"
      >
        全部题目 →
      </NuxtLink>
    </div>
    <AsyncContent
      :status="activeError ? 'error' : problems.length ? 'data' : status === 'pending' ? 'loading' : 'empty'"
      :error="activeError ? extractApiError(activeError).message : undefined"
      empty-text="暂无公开题目"
      @retry="refresh()"
    >
      <ul class="divide-y divide-border-subtle">
        <li v-for="problem in problems" :key="problem.reference.display_ref">
          <NuxtLink
            :to="workspaceProblemPath(domainSlug, problem.reference.display_ref)"
            class="flex items-center gap-2.5 px-4 py-2.5 text-[13px] no-underline transition-colors hover:bg-bg-sunken/60"
          >
            <span class="shrink-0 font-mono text-xs tabular-nums text-text-secondary">
              {{ problem.reference.display_ref }}
            </span>
            <span class="min-w-0 flex-1 truncate font-medium text-text">{{ problem.title }}</span>
            <span class="shrink-0 font-mono text-[11px] text-text-muted">
              {{ { oi: 'OI', ai: 'AI', objective: '客观' }[problem.kind] }}
            </span>
            <ProblemDifficultyBadge v-if="problem.difficulty" :difficulty="problem.difficulty" />
            <span
              v-if="problem.valid_submissions"
              class="hidden shrink-0 font-mono text-xs tabular-nums text-text-muted sm:inline"
            >
              {{ ((problem.accepted_submissions ?? 0) * 100 / problem.valid_submissions).toFixed(1) }}%
            </span>
          </NuxtLink>
        </li>
      </ul>
    </AsyncContent>
  </section>
</template>
