<template>
  <span class="tabular-nums">{{ display }}</span>
</template>

<script setup lang="ts">
const props = defineProps<{ value: number }>();
const display = ref(props.value);
let prevValue = props.value;
let animId: number | null = null;

const duration = 1500;

let mounted = false;

// 动画只在挂载后运行，服务端直接输出数值；watch 注册在顶层 setup 确保卸载时自动销毁。
watch(() => props.value, (newVal) => {
  if (!mounted) {
    display.value = newVal;
    prevValue = newVal;
    return;
  }
  if (animId) cancelAnimationFrame(animId);
  if (
    typeof document !== 'undefined' && document.hidden ||
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  ) {
    display.value = newVal;
    prevValue = newVal;
    return;
  }
  const startVal = prevValue;
  display.value = startVal;
  const start = performance.now();
  function tick(now: number) {
    const progress = Math.min((now - start) / duration, 1);
    display.value = Math.round(startVal + progress * (newVal - startVal));
    if (progress < 1) {
      animId = requestAnimationFrame(tick);
    } else {
      animId = null;
      prevValue = newVal;
    }
  }
  animId = requestAnimationFrame(tick);
});

onMounted(() => {
  mounted = true;
});

onUnmounted(() => {
  mounted = false;
  if (animId) cancelAnimationFrame(animId);
  animId = null;
});
</script>
