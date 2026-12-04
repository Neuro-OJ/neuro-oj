<script lang="ts">
interface MonacoWorkersManifest {
  editor?: string | null;
  workers?: Record<string, string | null | undefined>;
}

const MONACO_CDN_BASE = '/monaco';
let cachedManifestPromise: Promise<MonacoWorkersManifest> | null = null;
let monacoEnvInitialized = false;

function loadMonacoManifest(): Promise<MonacoWorkersManifest> {
  if (!cachedManifestPromise) {
    cachedManifestPromise = fetch(`${MONACO_CDN_BASE}/workers.json`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((data) => (data ?? {}) as MonacoWorkersManifest)
      .catch((err) => {
        cachedManifestPromise = null;
        throw err;
      });
  }
  return cachedManifestPromise;
}
</script>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { getMonacoLanguage } from '~/utils/domain/problem/editorLanguages';

const props = defineProps<{
  modelValue: string;
  language?: string;
  disabled?: boolean;
  minHeight?: number;
  theme?: 'vs' | 'vs-dark';
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
  (e: 'cursorChange', pos: { line: number; col: number }): void;
}>();

const containerRef = ref<HTMLDivElement | null>(null);
let editor: import('monaco-editor').editor.IStandaloneCodeEditor | null = null;
let monacoModule: typeof import('monaco-editor') | null = null;
let modelContentDisposable: { dispose: () => void } | null = null;
let cursorPositionDisposable: { dispose: () => void } | null = null;
let wheelHost: HTMLDivElement | null = null;
let disposed = false;

// 字号（响应 Ctrl/Cmd + 滚轮缩放）
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 32;
const DEFAULT_FONT_SIZE = 14;
let currentFontSize = DEFAULT_FONT_SIZE;

// Map our language identifiers to Monaco's

async function initMonaco() {
  if (disposed || !containerRef.value || !import.meta.client) return;

  const [loadedMonaco, manifest] = await Promise.all([
    import('monaco-editor'),
    // Worker 从 Nuxt 静态资源加载（self-host 模式，issue #82）
    // 避免国内网络下 unpkg.com 不可达导致 worker 拉取失败。
    // 文件名带 hash，由 postinstall 脚本（scripts/copy-monaco.mjs）扫描并写入 workers.json。
    loadMonacoManifest(),
  ]);
  if (disposed || !containerRef.value) return;

  monacoModule = loadedMonaco;

  if (!monacoEnvInitialized) {
    const editorWorkerUrl = manifest.editor ? `${MONACO_CDN_BASE}/${manifest.editor}` : null;
    self.MonacoEnvironment = {
      getWorker(_workerId: string, label: string) {
        const specific = manifest.workers?.[label];
        if (specific) return new Worker(`${MONACO_CDN_BASE}/${specific}`);
        // python / 其他基础语言：通用 editor worker 即可处理高亮
        if (editorWorkerUrl) return new Worker(editorWorkerUrl);
        // 极端兜底（不应该走到这里）
        throw new Error(`No worker available for label=${label}`);
      },
    };
    monacoEnvInitialized = true;
  }

  const monaco = monacoModule;

  editor = monaco.editor.create(containerRef.value, {
    value: props.modelValue,
    language: getMonacoLanguage(props.language),
    theme: props.theme ?? 'vs-dark',
    minimap: { enabled: false },
    fontSize: currentFontSize,
    fontFamily: '"JetBrains Mono", "Fira Code", "SF Mono", Menlo, Consolas, monospace',
    fontLigatures: true,
    lineNumbers: 'on',
    scrollBeyondLastLine: false,
    automaticLayout: true,
    readOnly: props.disabled ?? false,
    tabSize: 4,
    insertSpaces: true,
    wordWrap: 'on',
    padding: { top: 12, bottom: 12 },
    renderWhitespace: 'selection',
    smoothScrolling: true,
    cursorBlinking: 'smooth',
    cursorSmoothCaretAnimation: 'on',
    mouseWheelZoom: false, // 我们自己实现 Ctrl+滚轮缩放
  });

  // Sync changes back to v-model
  modelContentDisposable = editor.onDidChangeModelContent(() => {
    if (editor) emit('update:modelValue', editor.getValue());
  });

  // Emit cursor position changes
  cursorPositionDisposable = editor.onDidChangeCursorPosition(
    (e: import('monaco-editor').editor.ICursorPositionChangedEvent) => {
      emit('cursorChange', { line: e.position.lineNumber, col: e.position.column });
    },
  );
}

// Ctrl/Cmd + 滚轮：缩放编辑器字号
// 仅绑定在编辑器容器上（capture 阶段），避免 window 级非 passive wheel 阻塞整页合成滚动
function onWheelZoom(e: WheelEvent) {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  e.stopPropagation();
  const delta = e.deltaY > 0 ? -1 : 1;
  const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, currentFontSize + delta));
  if (next === currentFontSize) return;
  currentFontSize = next;
  editor?.updateOptions({ fontSize: next });
}

onMounted(() => {
  wheelHost = containerRef.value;
  wheelHost?.addEventListener('wheel', onWheelZoom, { passive: false, capture: true });
  void initMonaco();
});

onUnmounted(() => {
  disposed = true;
  wheelHost?.removeEventListener('wheel', onWheelZoom, { capture: true } as EventListenerOptions);
  wheelHost = null;
  cursorPositionDisposable?.dispose();
  cursorPositionDisposable = null;
  modelContentDisposable?.dispose();
  modelContentDisposable = null;
  const model = editor?.getModel();
  editor?.dispose();
  editor = null;
  model?.dispose();
});

// Sync external modelValue → editor（保留光标位置）
watch(
  () => props.modelValue,
  (val) => {
    if (editor && val !== editor.getValue()) {
      const pos = editor.getPosition();
      editor.setValue(val);
      if (pos) editor.setPosition(pos);
    }
  },
);

// Sync disabled changes
watch(
  () => props.disabled,
  (val) => {
    editor?.updateOptions({ readOnly: val ?? false });
  },
);

// Sync language changes
watch(
  () => props.language,
  (lang) => {
    if (!editor || !monacoModule) return;
    const model = editor.getModel();
    if (model) {
      monacoModule.editor.setModelLanguage(model, getMonacoLanguage(lang));
    }
  },
);

// Sync theme changes
watch(
  () => props.theme,
  (t) => {
    if (editor && monacoModule && t) {
      monacoModule.editor.setTheme(t);
    }
  },
);
</script>

<template>
  <div ref="containerRef"
    class="w-full h-full overflow-hidden [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:bg-[#424242] [&::-webkit-scrollbar-thumb]:rounded-full hover:[&::-webkit-scrollbar-thumb]:bg-[#5a5a5a]"
    :style="{ minHeight: minHeight ? `${minHeight}px` : '320px' }" />
</template>
