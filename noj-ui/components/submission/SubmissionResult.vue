<script setup lang="ts">
import type { DomainSubmission } from '~/composables/useDomainSubmissions';
import type { EvaluationFeedback } from '~/utils/domain/submission/aiFeedback';
import { formatMemory, formatScore, formatTime, getResultDef } from '~/utils/domain/submission/submissionFormat';
import AiFeedbackPanel from './AiFeedbackPanel.vue';
interface OiSummary {
  verdict?: string;
  compile_error?: string;
  subtasks?: Array<{ id: string; score: number; max_score: number; verdict?: string; status?: string }>;
}
const props = defineProps<{
  submission: DomainSubmission;
  slug?: string;
  includeMessages?: boolean;
  feedback?: EvaluationFeedback | null;
}>();
const visible = computed(() => props.submission.result_visibility !== 'hidden');
const oi = computed(() => (props.submission.result?.details as { oi?: OiSummary } | null)?.oi);
const verdict = computed(() => props.submission.result?.verdict ?? oi.value?.verdict);
const summary = computed(() => {
  const submission = props.submission, state = submission.status ?? submission.result?.status;
  const platformFailure = state === 'error' || submission.result?.status === 'error';
  if (platformFailure) {
    return {
      label: '平台评测失败',
      description: '评测服务未能完成本次评测，不代表答案错误。请查看诊断，必要时联系管理员。',
      tone: 'error',
      icon: 'i-lucide-triangle-alert',
      pending: false,
    };
  }
  if (state === 'pending' || state === 'queued') {
    return {
      label: '等待评测',
      description: '提交已受理，正在等待评测资源。',
      tone: 'neutral',
      icon: 'i-lucide-clock',
      pending: true,
    };
  }
  if (state === 'judging' || state === 'running') {
    return {
      label: '正在评测',
      description: '评测正在进行，完成后将显示正式结果。',
      tone: 'neutral',
      icon: 'i-lucide-loader-2',
      pending: true,
    };
  }
  if (verdict.value) {
    return {
      label: getResultDef(verdict.value).label,
      description: verdict.value === 'AC'
        ? '所有测试点顺利通过'
        : verdict.value === 'CE'
        ? '编译未通过，请查看下方编译诊断并修改代码。'
        : '本次正式判定未通过，可结合评测详情继续修改。',
      tone: verdict.value === 'AC' ? 'success' : 'error',
      icon: verdict.value === 'AC' ? 'i-lucide-check-circle-2' : 'i-lucide-alert-circle',
      pending: false,
    };
  }
  if (state === 'finished' || submission.result) {
    return {
      label: '评测完成',
      description: submission.kind === 'objective'
        ? '本次客观题已完成评分。得分与是否满足作业要求分别计算。'
        : '本次评测已完成。请结合得分和评测详情查看结果。',
      tone: 'neutral',
      icon: 'i-lucide-check-circle-2',
      pending: false,
    };
  }
  return {
    label: '等待正式结果',
    description: '当前尚无可展示的正式评测结果。',
    tone: 'neutral',
    icon: 'i-lucide-clock',
    pending: false,
  };
});
const subtasks = computed(() =>
  visible.value && props.submission.resource_available && props.submission.result_visibility === 'cases'
    ? oi.value?.subtasks ?? []
    : []
);
</script>
<template>
  <div class="space-y-3">
    <UAlert v-if="!visible" color="info" title="提交已受理，比赛规定的结果暂未公开" />
    <div v-else class="card-elevated flex flex-wrap items-stretch overflow-hidden">
      <div class="flex min-w-0 flex-1 items-center gap-3.5 px-4 py-3">
        <span
          class="flex size-9 shrink-0 items-center justify-center rounded-lg"
          :class="summary.tone === 'success' ? 'bg-verdict-accepted-bg text-verdict-accepted' : summary.tone === 'error' ? 'bg-verdict-wrong-bg text-verdict-wrong' : 'bg-bg-sunken text-text-secondary'"
          aria-hidden="true"
        >
          <UIcon :name="summary.icon" class="size-4.5"
            :class="{ 'animate-spin': summary.icon === 'i-lucide-loader-2' }" />
        </span>
        <div class="min-w-0">
          <h3 class="text-base font-semibold tracking-[-0.015em]"
            :class="[summary.tone === 'success' ? 'text-verdict-accepted' : summary.tone === 'error' ? 'text-verdict-wrong' : 'text-text', { 'animate-pulse': summary.pending }]">
            {{ summary.label }}
          </h3>
          <p class="mt-0.5 truncate text-xs text-text-muted">{{ summary.description }}</p>
        </div>
      </div>
      <dl class="flex divide-x divide-border border-t border-border font-mono tabular-nums sm:border-t-0 sm:border-l">
        <div v-if="submission.result?.score != null" class="flex flex-col justify-center px-4 py-2">
          <dt class="text-[11px] text-text-muted">得分</dt>
          <dd class="text-base font-semibold tracking-[-0.02em] text-text">
            <span>{{ formatScore(submission.result.score) }}</span><span class="ml-0.5 text-[11px] font-normal text-text-muted">分</span>
          </dd>
        </div>
        <div v-if="submission.result?.time_ms != null" class="flex flex-col justify-center px-4 py-2">
          <dt class="text-[11px] text-text-muted">耗时</dt>
          <dd class="text-sm font-medium text-text">{{ formatTime(submission.result.time_ms) }}</dd>
        </div>
        <div v-if="submission.result?.memory_kb != null" class="flex flex-col justify-center px-4 py-2">
          <dt class="text-[11px] text-text-muted">内存</dt>
          <dd class="text-sm font-medium text-text">{{ formatMemory(submission.result.memory_kb) }}</dd>
        </div>
      </dl>
    </div>
    <UCard v-if="visible && submission.resource_available && oi?.compile_error">
      <h3 class="mb-2 text-xs font-medium text-verdict-wrong">编译诊断</h3>
      <pre class="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{{ oi.compile_error }}</pre>
    </UCard>
    <UCard v-if="subtasks.length">
      <h3 class="mb-2 text-xs font-medium text-text-muted">子任务成绩</h3>
      <div class="overflow-x-auto">
        <table class="w-full text-[13px]" aria-label="子任务成绩">
          <thead class="text-left text-xs text-text-muted">
            <tr>
              <th class="pb-1.5 font-medium">子任务</th>
              <th class="pb-1.5 font-medium">判定</th>
              <th class="pb-1.5 text-right font-medium">得分</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="subtask in subtasks" :key="subtask.id" class="border-t border-border-subtle">
              <td class="py-2 font-mono text-xs text-text-secondary">{{ subtask.id }}</td>
              <td class="py-2 font-medium">{{ getResultDef(subtask.verdict ?? subtask.status).label }}</td>
              <td class="py-2 text-right font-mono tabular-nums">
                <div class="inline-flex items-center justify-end gap-2.5">
                  <span class="hidden h-1.5 w-16 overflow-hidden rounded-full bg-bg-sunken sm:inline-block"
                    aria-hidden="true">
                    <span class="block h-full rounded-full"
                      :class="subtask.max_score > 0 && subtask.score >= subtask.max_score ? 'bg-verdict-accepted' : subtask.score > 0 ? 'bg-verdict-partial' : 'bg-verdict-wrong'"
                      :style="{ width: `${subtask.max_score > 0 ? Math.min(100, Math.round((subtask.score * 100) / subtask.max_score)) : 0}%` }" />
                  </span>
                  <span>{{ formatScore(subtask.score) }} / {{ formatScore(subtask.max_score) }}</span>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UCard>
    <SubmissionCaseResults v-if="visible && submission.resource_available && submission.result_visibility === 'cases'"
      :details="submission.result?.details" />
    <AiFeedbackPanel
      v-if="visible && submission.resource_available"
      kind="submission"
      :target-id="submission.id"
      :slug="slug ?? submission.domain?.slug"
      :problem-id="submission.reference?.problem_id"
      :status="submission.status"
      :result-visibility="submission.result_visibility ?? 'cases'"
      :resource-available="submission.resource_available"
      :attempt-id="submission.effective_attempt_id ?? submission.latest_attempt_id ?? null"
      :include-messages="includeMessages"
      :feedback="feedback"
    />
    <UCard
      v-if="visible && submission.resource_available && submission.result_visibility === 'cases' && submission.result?.output">
      <h3 class="mb-2 text-xs font-medium text-text-muted">评测输出</h3>
      <pre
        class="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{{ submission.result.output }}</pre>
    </UCard>
    <UCard v-if="visible && submission.attempts?.length">
      <h3 class="mb-2 text-xs font-medium text-text-muted">评测沿革</h3>
      <ul class="space-y-1 font-mono text-xs tabular-nums text-text-secondary">
        <li v-for="attempt in submission.attempts"
          :key="attempt.attempt_id">#{{ attempt.sequence }} · {{ attempt.version == null ? '版本未知' : `V${attempt.version}` }} · {{ attempt.state }} · {{ attempt.result_kind === 'graded' ? `${formatScore(attempt.score)} 分` : attempt.result_kind === 'platform_error' ? '平台失败' : '等待正式结果' }}</li>
      </ul>
    </UCard>
  </div>
</template>
