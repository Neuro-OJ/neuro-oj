<script setup lang="ts">
import {
  type CommunityBoardBase,
  type CommunityCounts,
  type CommunityConfig,
  type PostRow,
  type PostType,
} from "~/composables/useCommunity"
import {
  addPostPreviews,
  type PostRowWithPreview,
} from "~/utils/domain/community/communityPostPreview"
import { useToast } from "~/composables/useToast"
import { useBanStatus } from "~/composables/useBanStatus"
import { extractApiError } from "~/utils/server/apiError"
import { isCommunityEdited } from "~/utils/domain/community/communityEdited"
import MarkdownEditor from "~/components/shared/MarkdownEditor.vue"
import { onMounted } from 'vue'

defineProps<{ embedded?: boolean }>()

const scope = useCommunityScope().capture()
const { isLoggedIn, user } = useAuth()
const route = useRoute()
const router = useRouter()
const { config, loadConfig, error: configError } = useCommunity()
const { toast } = useToast()
const { dialog } = useDialog()
const { open: reportModal } = useReportModal()
const { api } = useApi()
const { userBanned } = useBanStatus()

const ENABLED_TYPES: PostType[] = ["discussion", "solution"]
const typeFlag: Record<PostType, keyof CommunityConfig> = {
  discussion: "discussions_enabled",
  solution: "solutions_enabled",
}
const typeLabel: Record<PostType, string> = {
  discussion: "讨论",
  solution: "题解",
}

const activeType = ref<PostType>("discussion")

const posts = ref<PostRowWithPreview<PostRow>[]>([])
const loading = ref(true)
const loadingMore = ref(false)
const error = ref("")
const nextCursor = ref<string | null>(null)
const counts = ref<CommunityCounts | null>(null)
let postRequest = 0

const searchKeyword = ref(typeof route.query.q === "string" ? route.query.q : "")
const searchProblemId = ref(
  typeof route.query.problem_id === "string" ? route.query.problem_id : "",
)
const isFiltering = computed(
  () => searchKeyword.value.trim() !== "" || searchProblemId.value.trim() !== "",
)

const showEditor = ref(false)
const title = ref("")
const content = ref("")
const boardId = ref("")
const boards = ref<CommunityBoardBase[] | null>(null)
const boardError = ref("")
const publishing = ref(false)
// 题解关联题目：problemId 为最终提交值，problemQuery 为搜索框显示文本
const problemId = ref(
  typeof route.query.problem_id === "string" ? route.query.problem_id : "",
)
const problemQuery = ref(problemId.value)
interface ProblemSearchResult {
  id: string
  display_id: string
  title: string
}

const problemResults = ref<ProblemSearchResult[]>([])
const problemSearching = ref(false)
const showProblemDropdown = ref(false)
let problemSearchSeq = 0

function canPost(cfg: CommunityConfig | null, type: PostType) {
  return isLoggedIn.value && !!cfg?.enabled && !cfg.read_only && !cfg.contest_silence &&
    cfg[typeFlag[type]] === true && cfg.permissions[type] === true
}

const missingBoard = computed(() =>
  activeType.value === "discussion" && canPost(config.value, "discussion") && !boards.value?.length,
)
const canPublish = computed(() => canPost(config.value, activeType.value) && !missingBoard.value)

async function loadBoards(cfg: CommunityConfig) {
  if (!canPost(cfg, "discussion")) return null
  try {
    const result = await api.get<{ data: CommunityBoardBase[] }>(scope.apiPath("boards"), { silent: true })
    return result.data
  } catch {
    // 板块服务故障不应阻塞浏览帖子，也不能误报为尚未建板。
    return null
  }
}

const canReport = computed(
  () => isLoggedIn.value && config.value?.permissions.report === true &&
    !userBanned.value,
)

const enabledTypes = computed<PostType[]>(() =>
  ENABLED_TYPES.filter((t) => config.value?.[typeFlag[t]] === true),
)

const postMaxLength = computed(() =>
  config.value?.post_max_length ?? 20000
)

function syncUrl() {
  const query: Record<string, string> = { type: activeType.value }
  if (searchKeyword.value.trim()) query.q = searchKeyword.value.trim()
  if (searchProblemId.value.trim()) query.problem_id = searchProblemId.value.trim()
  router.replace({ query })
}

async function loadPosts(reset = true, cursor?: string | null) {
  const request = ++postRequest
  if (reset) {
    loading.value = true
    nextCursor.value = null
  } else {
    loadingMore.value = true
  }
  error.value = ""
  try {
    const result = await api.get<{ data: PostRow[]; next_cursor: string | null }>(
      scope.apiPath("posts"),
      {
        query: {
          type: activeType.value,
          problem_id: searchProblemId.value.trim() || undefined,
          q: searchKeyword.value.trim() || undefined,
          cursor: cursor ?? undefined,
        },
        silent: true,
      },
    )
    if (request !== postRequest || !scope.isCurrent()) return
    const incomingPosts = addPostPreviews(result.data)
    posts.value = reset ? incomingPosts : [...posts.value, ...incomingPosts]
    nextCursor.value = result.next_cursor ?? null
  } catch (err: unknown) {
    if (request === postRequest && scope.isCurrent()) error.value = extractApiError(err).message
  } finally {
    if (request === postRequest) {
      loading.value = false
      loadingMore.value = false
    }
  }
}

async function loadMore() {
  if (loadingMore.value || !nextCursor.value) return
  await loadPosts(false, nextCursor.value)
}

async function loadCounts() {
  try {
    const result = await api.get<{ data: CommunityCounts }>(
      scope.apiPath("posts/counts"),
      { silent: true },
    )
    counts.value = result.data
  } catch {
    counts.value = null
  }
}

async function reportPost(item: PostRow) {
  if (!canReport.value) {
    toast.error("当前账号没有举报权限")
    return
  }
  const result = await reportModal()
  if (!result || !scope.isCurrent()) return
  try {
    await api.post(scope.apiPath("reports"), {
      post_id: item.post.id,
      category: result.category,
      reason: result.reason,
    })
    toast.success("举报已提交，感谢反馈")
  } catch (err: unknown) {
    // useApi 已弹后端错误（如重复举报）
  }
}

async function changeType(type: PostType) {
  if (type === activeType.value) return
  activeType.value = type
  showEditor.value = false
  syncUrl()
  await Promise.all([loadPosts(), loadCounts()])
}

async function applySearch() {
  syncUrl()
  await loadPosts()
}

async function clearSearch() {
  searchKeyword.value = ""
  searchProblemId.value = ""
  syncUrl()
  await loadPosts()
}

function prepareEditor() {
  if (!canPublish.value) return
  boardError.value = ""
  showEditor.value = true
}

async function searchProblems() {
  const seq = ++problemSearchSeq
  const q = problemQuery.value.trim()
  if (q.length < 2) {
    problemResults.value = []
    showProblemDropdown.value = false
    return
  }
  problemSearching.value = true
  try {
    const result = await api.get<{
      data: {
        items: Array<{
          entity_id: string
          entity_type: string
          title: string
          metadata: Record<string, unknown>
        }>
      }
    }>(
      `/api/v1/domains/${encodeURIComponent(scope.slug!)}/search`,
      { query: { q, type: "problem" }, silent: true },
    )
    if (seq !== problemSearchSeq || !scope.isCurrent()) return
    problemResults.value = result.data.items.map((item) => ({
      id: item.entity_id,
      display_id: (item.metadata.reference as { display_ref: string }).display_ref,
      title: typeof item.metadata.title === "string"
        ? item.metadata.title
        : item.title,
    }))
    showProblemDropdown.value = true
  } catch {
    if (seq !== problemSearchSeq) return
    problemResults.value = []
    showProblemDropdown.value = false
  } finally {
    if (seq === problemSearchSeq) problemSearching.value = false
  }
}

function selectProblem(p: ProblemSearchResult) {
  problemId.value = p.id
  problemQuery.value = `${p.display_id} ${p.title}`
  showProblemDropdown.value = false
  problemResults.value = []
}

function clearProblemSelection() {
  problemId.value = ""
  problemQuery.value = ""
  showProblemDropdown.value = false
}

function searchProblemIdChanged() {
  if (problemQuery.value.trim().length >= 2) searchProblems()
}

function delayCloseProblemDropdown() {
  setTimeout(() => {
    showProblemDropdown.value = false
  }, 150)
}

async function publish() {
  if (publishing.value || !canPublish.value) return
  publishing.value = true
  try {
    if (activeType.value === "discussion" && !boardId.value) {
      boardError.value = "请先选择板块"
      toast.error("请先选择板块")
      return
    }
    const body: Record<string, string> = { type: activeType.value, content: content.value }
    body.title = title.value
    if (activeType.value === "discussion") body.board_id = boardId.value
    if (activeType.value === "solution") {
      const pid = problemId.value || problemQuery.value.trim()
      if (!pid) {
        toast.error("请选择或填写关联题目 ID")
        return
      }
      body.problem_id = pid
    }
    const result = await api.post<{ data: { status: string } }>(
      scope.apiPath("posts"),
      body,
    )
    if (!scope.isCurrent()) return
    toast.success(result.data.status === "pending" ? "内容已提交审核" : "发布成功")
    title.value = ""
    content.value = ""
    problemId.value = ""
    problemQuery.value = ""
    showEditor.value = false
    await Promise.all([loadPosts(), loadCounts()])
  } catch {
    // useApi 已弹后端错误；保留已输入内容供用户修改
  } finally {
    publishing.value = false
  }
}

// ── SSR 初始数据：通过 useAsyncData 获取，结果随 payload 序列化到客户端 ──
const { data: initialData, error: initialError, status: initialStatus, refresh: retryInitial } = await useAsyncData(
  `${scope.key}:index:${route.fullPath}`,
  async () => {
    // 强制刷新：赛时静默随竞赛起止实时变化，不能沿用会话内缓存
    const cfg = await loadConfig(true)
    if (configError.value) throw configError.value
    const enabled = cfg?.enabled
      ? ENABLED_TYPES.filter((t) => cfg[typeFlag[t]] === true)
      : []
    const requested = route.query.type as PostType | undefined
    const requestedEnabled = requested && ENABLED_TYPES.includes(requested)
      ? (cfg?.[typeFlag[requested]] ?? false) === true
      : false
    const chosen = requestedEnabled
      ? (requested as PostType)
      : (enabled[0] ?? 'discussion')
    activeType.value = chosen
    if (!cfg?.enabled || enabled.length === 0) {
      return { activeType: chosen, posts: [], counts: null, nextCursor: null, boards: null }
    }

    const [postsRes, boards] = await Promise.all([
      api.get<{ data: PostRow[]; next_cursor: string | null }>(
        scope.apiPath('posts'),
        {
          query: {
            type: chosen,
            problem_id: searchProblemId.value.trim() || undefined,
            q: searchKeyword.value.trim() || undefined,
          },
          silent: true,
        },
      ),
      loadBoards(cfg),
    ])
    const posts = addPostPreviews(postsRes.data)
    const nextCursor = postsRes.next_cursor ?? null

    let counts: CommunityCounts | null = null
    try {
      const countsRes = await api.get<{ data: CommunityCounts }>(
        scope.apiPath('posts/counts'),
        { silent: true },
      )
      counts = countsRes.data
    } catch {
      counts = null
    }

    return { activeType: chosen, posts, counts, nextCursor, boards }
  },
)

// 将序列化后的结果同步到本地 refs（服务端与水合后都会执行）
watch(initialData, (value) => {
  if (value) {
    activeType.value = value.activeType
    posts.value = value.posts
    counts.value = value.counts
    boards.value = value.boards
    boardId.value = value.boards?.[0]?.id ?? ""
    nextCursor.value = value.nextCursor
    loading.value = false
  }
}, { immediate: true })

onMounted(() => {
  if (route.query.compose === '1') prepareEditor()
})
</script>

<template>
  <div :class="embedded ? 'w-full space-y-3' : 'mx-auto w-full max-w-4xl space-y-3 px-6 py-8'">
    <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border pb-3">
      <div class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 class="text-xl font-semibold leading-tight tracking-[-0.02em] text-text">社区</h1>
        <p class="text-sm text-text-muted">在题解、讨论和动态中一起成长。</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <UButton color="neutral" variant="outline" size="xs" v-if="config?.enabled && isLoggedIn" :to="scope.href('notifications')" icon="i-lucide-bell">本域通知</UButton>
        <UButton color="neutral" variant="outline" size="xs" v-if="config?.permissions.moderate" :to="scope.href('manage')" icon="i-lucide-shield">社区管理</UButton>
        <UButton
          v-if="config?.enabled && isLoggedIn && !config.read_only && !missingBoard"
          color="primary"
          size="xs"
          :disabled="!canPublish"
          :title="canPublish ? '发布内容' : config.contest_silence ? '本域公开赛进行期间暂停发布，赛后恢复' : '当前账号没有发布此类内容的权限'"
          @click="prepareEditor"
        >
          <UIcon name="i-lucide-plus" class="size-3.5" />发布内容
        </UButton>
      </div>
    </header>

    <UAlert v-if="initialError" color="error" :title="extractApiError(initialError).message">
      <template #actions><UButton variant="outline" :loading="initialStatus === 'pending'" @click="retryInitial()">重试加载社区</UButton></template>
    </UAlert>
    <div v-else-if="!config?.enabled" class="rounded-lg border border-border bg-bg-panel p-8 text-center text-text-secondary">社区功能暂未启用。</div>
    <div v-else-if="enabledTypes.length === 0" class="rounded-lg border border-border bg-bg-panel p-8 text-center text-text-secondary">所有内容模块均已关闭，暂无可用功能。</div>
    <template v-else>
      <div class="flex gap-1 overflow-x-auto border-b border-border" role="tablist">
        <button
          v-for="t in enabledTypes"
          :key="t"
          type="button"
          role="tab"
          :aria-selected="activeType === t"
          class="flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors hover:text-text"
          :class="activeType === t ? 'border-primary font-medium text-text' : 'border-transparent text-text-secondary'"
          @click="changeType(t)"
        >
          <UIcon :name="t === 'discussion' ? 'i-lucide-message-square' : t === 'solution' ? 'i-lucide-lightbulb' : 'i-lucide-pen-line'" class="size-4 shrink-0 opacity-80" />
          {{ typeLabel[t] }}
          <span v-if="counts && counts[t] > 0" class="rounded-[4px] bg-bg-sunken px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums text-text-secondary">{{ counts[t] }}</span>
        </button>
      </div>

      <form class="card-elevated flex flex-wrap gap-3 p-3.5" @submit.prevent="applySearch">
        <label class="min-w-52 flex-1"><span class="mb-1 block text-xs text-text-secondary">标题或正文</span><div class="relative"><UIcon name="i-lucide-search" class="absolute left-3 top-2.5 text-text-secondary size-4" /><input v-model="searchKeyword" class="w-full rounded border border-border py-2 pl-9 pr-3 text-sm" placeholder="搜索帖子标题或正文"></div></label>
        <label class="min-w-44 flex-1"><span class="mb-1 block text-xs text-text-secondary">关联题目 ID</span><input v-model="searchProblemId" class="w-full rounded border border-border px-3 py-2 text-sm" placeholder="例如 1001"></label>
        <div class="flex items-end gap-2"><UButton color="primary" type="submit"><UIcon name="i-lucide-search" class="size-4" />搜索</UButton><UButton color="primary" variant="outline" v-if="isFiltering"  type="button" @click="clearSearch">清除</UButton></div>
      </form>

      <UAlert v-if="missingBoard && !boards" class="mb-6" color="warning" title="讨论板块加载失败，暂时无法发布讨论。">
        <template #actions>
          <UButton variant="outline" :loading="initialStatus === 'pending'" @click="retryInitial()">重试加载板块</UButton>
        </template>
      </UAlert>
      <form v-if="showEditor" class="mb-6 rounded-lg border border-border bg-bg-panel p-5 shadow-card" @submit.prevent="publish">
        <div class="mb-3 flex items-center justify-between gap-2">
          <h2 class="font-semibold">发布{{ typeLabel[activeType] }}</h2>
        </div>
        <input v-model="title" class="mb-3 w-full rounded border border-border px-3 py-2" :placeholder="activeType === 'solution' ? '题解标题' : '讨论标题'" required>
        <div v-if="activeType === 'solution'" class="relative mb-3">
          <input v-model="problemQuery" class="w-full rounded border border-border px-3 py-2" placeholder="搜索题目（输入至少 2 个字符）或直接填题目 ID" @focus="searchProblemIdChanged" @input="searchProblems" @blur="delayCloseProblemDropdown">
          <span v-if="problemQuery" class="absolute right-2 top-2 cursor-pointer text-xs text-text-secondary hover:text-primary" @mousedown.prevent="clearProblemSelection">清除</span>
          <ul v-if="showProblemDropdown" class="absolute z-10 mt-1 max-h-48 w-full overflow-y-auto rounded border border-border bg-bg-panel shadow-modal">
            <li v-if="problemSearching" class="px-3 py-2 text-xs text-text-secondary">搜索中…</li>
            <li v-for="p in problemResults" :key="p.id" class="cursor-pointer px-3 py-2 text-sm hover:bg-primary-bg" @mousedown.prevent="selectProblem(p)">{{ p.display_id }} · {{ p.title }}</li>
            <li v-if="!problemSearching && problemResults.length === 0" class="px-3 py-2 text-xs text-text-secondary">无匹配题目</li>
          </ul>
          <p class="mt-1 text-xs text-text-muted">当前关联题目：{{ problemQuery || '未选择' }}（可手动输入题目 ID）</p>
        </div>
        <USelect v-if="activeType === 'discussion' && boards" v-model="boardId" :items="boards.map((b) => ({ label: b.name, value: b.id }))" class="mb-3 w-full" placeholder="选择板块" />
        <p v-if="boardError" class="mb-3 text-xs text-error-text">{{ boardError }}</p>
        <p v-if="config?.under_review" class="mb-3 rounded border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-text">
          新账号内容需经审核后公开：提交后仅你与审核员可见，审核通过会出现在列表中。
        </p>
        <MarkdownEditor
          v-model="content"
          default-mode="edit"
          height="280px"
          :maxlength="postMaxLength"
          :allow-external-images="config?.external_images_enabled === true"
          aria-label="帖子正文"
          :placeholder="`支持 Markdown、代码和公式（最长 ${postMaxLength} 字符）`"
        />
        <div class="mt-3 flex items-center justify-end gap-2">
          <UButton color="primary" variant="outline" type="button"  :disabled="publishing" @click="showEditor = false">取消</UButton><UButton color="primary" type="submit" :disabled="publishing || !content.trim() || content.length > postMaxLength">{{ publishing ? '发布中…' : '发布' }}</UButton>
        </div>
      </form>

      <UAlert v-if="error" color="error" :title="error">
        <template #actions><UButton variant="outline" :loading="loading" @click="loadPosts()">重试加载帖子</UButton></template>
      </UAlert>
      <div v-else-if="loading" class="py-12 text-center text-text-secondary">加载中…</div>
      <div v-else-if="posts.length === 0" class="rounded-lg border border-dashed border-border p-10 text-center text-text-secondary">
        <p v-if="isFiltering">没有匹配的帖子。</p>
        <template v-else-if="missingBoard && boards">
          <p>暂无可用的讨论板块。{{ config.permissions.moderate ? '请先创建或启用板块。' : '请联系社区管理员开通板块。' }}</p>
          <UButton v-if="config.permissions.moderate" class="mt-4" variant="outline" :to="scope.href('manage')">
            管理板块
          </UButton>
        </template>
        <p v-else>{{ canPublish ? '还没有内容，来发布第一篇吧。' : '还没有内容。' }}</p>
        <UButton color="primary" variant="outline" class="mt-4" v-if="isFiltering"  type="button" @click="clearSearch">清除筛选</UButton>
      </div>
      <div v-else class="space-y-4">
        <article v-for="item in posts" :key="item.post.id" class="rounded-lg border border-border bg-bg-panel p-5 shadow-card">
          <div class="mb-2 flex flex-wrap items-center gap-2">
            <span class="rounded bg-primary-bg px-2 py-0.5 text-xs text-primary">{{ typeLabel[item.post.type] }}</span>
            <span v-if="item.post.status === 'pending'" class="rounded bg-yellow-100 px-2 py-0.5 text-xs text-yellow-800">审核中</span>
            <span v-if="item.post.status === 'hidden'" class="rounded bg-verdict-wrong-bg px-2 py-0.5 text-xs text-error-text">已隐藏</span>
            <span v-if="item.post.is_locked" class="inline-flex items-center gap-1 rounded bg-bg-sunken px-2 py-0.5 text-xs text-text-secondary"><UIcon name="i-lucide-lock" class="size-[10px]" />已锁定</span>
          </div>
          <NuxtLink :to="scope.href(`posts/${item.post.public_id || item.post.id}`)" class="block no-underline">
            <h2 v-if="item.post.title" class="text-lg font-semibold text-text hover:text-primary">{{ item.post.title }}</h2>
            <p class="mt-2 line-clamp-3 text-sm leading-6 text-text-secondary">{{ item.preview }}</p>
          </NuxtLink>
          <div class="mt-4 flex items-center gap-4 text-xs text-text-secondary">
            <UserIdentity :user="item.author" size="sm" />
            <NuxtTime :datetime="item.post.created_at" relative locale="zh-CN" />
            <span v-if="isCommunityEdited(item.post.created_at, item.post.updated_at)" class="inline-flex items-center gap-1 rounded bg-bg-sunken px-1.5 py-0.5 text-xs text-text-secondary"><UIcon name="i-lucide-pencil" class="size-[10px]" />已编辑</span>
            <span aria-label="评论数" class="inline-flex items-center"><UIcon name="i-lucide-message-square" class="mr-1 size-3.5" />{{ item.comments }}</span>
            <UButton color="neutral" variant="ghost" size="xs" class="ml-auto" v-if="canReport && user?.id !== item.post.author_id" type="button" @click="reportPost(item)"><UIcon name="i-lucide-flag" class="size-3.5" />举报</UButton>
          </div>
        </article>
        <div v-if="nextCursor" class="text-center">
          <UButton color="primary" variant="outline" :disabled="loadingMore" @click="loadMore">{{ loadingMore ? '加载中…' : '加载更多' }}</UButton>
        </div>
      </div>
    </template>
  </div>
</template>
