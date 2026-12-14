<template>
  <div class="w-full max-w-[380px] relative">
    <ToastBanner :visible="!!error" color="error" icon="i-lucide-alert-circle" :message="error" @close="clearError" />

    <div class="bg-bg-panel border border-border rounded-lg p-8">
      <h1 class="text-22px font-bold text-center mb-6 text-text">重置密码</h1>

      <form @submit.prevent="handleSubmit">
        <AuthPasswordField
          id="password"
          v-model="form.password"
          class="mb-7"
          label="新密码"
          placeholder="请输入新密码"
          :description="t('auth.passwordRules')"
          autocomplete="new-password"
          required
          :disabled="loading"
          :error="fieldErrors.password"
          @focus="fieldErrors.password = ''"
        />

        <AuthPasswordField
          id="confirmPassword"
          v-model="form.confirmPassword"
          class="mb-7"
          label="确认密码"
          placeholder="再次输入新密码"
          autocomplete="new-password"
          required
          :disabled="loading"
          :error="fieldErrors.confirmPassword"
          @focus="fieldErrors.confirmPassword = ''"
        />

        <UButton color="primary" size="md" block class="" type="submit" :disabled="loading">
                    <UIcon name="i-lucide-loader-2" class="animate-spin-slow mr-1.5 size-4.5" v-if="loading"/>
                    {{ loading ? '重置中...' : '重置密码' }}
                </UButton>
      </form>

      <p class="text-center mt-5 text-sm text-text-secondary">
        <NuxtLink to="/login" class="text-primary no-underline font-semibold hover:underline">返回登录</NuxtLink>
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { validatePassword, validatePasswordMatch } from '~/utils/auth/validatePassword';
import { extractApiError } from '~/utils/server/apiError';

definePageMeta({ layout: 'auth' });

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuth();

const token = computed(() => (route.query.token as string) || '');

const form = reactive({ password: '', confirmPassword: '' });
const loading = ref(false);
const fieldErrors = ref<Record<string, string>>({});

const { error, setError, clearError } = useFormError(5000);

function validate(): boolean {
  const errors: Record<string, string> = {};
  const pwResult = validatePassword(form.password);
  if (!pwResult.valid) {
    errors.password = pwResult.message;
  }
  const matchError = validatePasswordMatch(form.password, form.confirmPassword);
  if (matchError) {
    errors.confirmPassword = matchError;
  }
  fieldErrors.value = errors;
  return Object.keys(errors).length === 0;
}

async function handleSubmit() {
  if (!token.value) {
    setError('缺少重置令牌，请重新发起密码重置');
    return;
  }
  if (!validate()) return;

  loading.value = true;
  try {
    await auth.resetPassword(token.value, form.password);
    // 成功 → 跳登录页带成功 banner
    router.replace('/login?reset=1');
  } catch (e: unknown) {
    setError(extractApiError(e).message);
    loading.value = false;
  }
}
</script>
