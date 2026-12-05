<script setup lang="ts">
import SupportAdminWorkbench from '~/components/support/SupportAdminWorkbench.vue';

definePageMeta({
  layout: 'admin',
  middleware: 'admin',
});

useRequireLogin();
useSeoMeta({ title: '客服工单与知识库 · 管理后台' });
</script>

<template>
  <SupportAdminWorkbench />
</template>
