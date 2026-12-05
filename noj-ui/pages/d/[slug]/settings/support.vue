<script setup lang="ts">
import SupportAdminWorkbench from '~/components/support/SupportAdminWorkbench.vue';

definePageMeta({ layout: 'workspace', middleware: ['auth', 'workspace-context'] });
const { domain, can } = useWorkspace();
useSeoMeta({ title: '客服工单与 FAQ · 域设置' });
</script>

<template>
  <WorkspaceSettingsShell>
    <SupportAdminWorkbench
      v-if="domain && can('domain:settings')"
      :key="domain.id + ':' + domain.actor_id"
      :domain-slug="domain.slug"
    />
    <UAlert v-else color="neutral" title="你没有管理本域客服工单与 FAQ 的权限" />
  </WorkspaceSettingsShell>
</template>
