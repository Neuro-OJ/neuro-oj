// 构建后验收：独立模拟 Core，检查真实 Nitro SSR、浏览器水合与请求数量。
import { chromium } from 'playwright';
import { strict as assert } from 'node:assert';

const requests = [];
let brokenAnnouncements = false;
let draftAssignment = false;
let inboxFixture = false;
let revokedNotice = false;
const inbox = [
  {
    notification: {
      id: 'account-notice',
      type: 'moderation',
      post_id: null,
      assignment_id: null,
      data: { message: '账号通知详情' },
      read_at: null,
      created_at: '2026-10-01T10:00:00Z',
    },
    actor: null,
    domain: null,
  },
  {
    notification: {
      id: 'teaching-notice',
      type: 'assignment',
      post_id: null,
      assignment_id: 'a',
      data: {},
      read_at: null,
      created_at: '2026-10-01T09:00:00Z',
    },
    actor: null,
    domain: { id: 'domain', slug: 'school', name: '空间首屏' },
  },
];
/**
 * 富文本净化验收载荷（2026-11-02 rc/v0.11 审计 F1）。
 *
 * 省略分号的数字实体 `&#58` 是当时的实际绕过：旧正则净化器只识别带分号的形式，
 * 于是 href 通过协议检查、被浏览器解析成 `javascript:` URL，点击即执行。
 */
const XSS_PROBE_MARKDOWN = '<a href="javascript&#58window.__xss=1;void(0)">click-me</a>';

const isLayoutApi = (requestPath) =>
  requestPath === '/api/v1/instance' ||
  requestPath === '/api/v1/site/meta' ||
  requestPath === '/api/v1/auth/ban-status' ||
  requestPath === '/api/v1/auth/me' ||
  requestPath === '/api/v1/me/domains' ||
  requestPath === '/api/v1/notifications' ||
  requestPath === '/api/v1/support/config' ||
  /^\/api\/v1\/domains\/[^/]+$/.test(requestPath) ||
  /^\/api\/v1\/domains\/[^/]+\/(announcements\/banner|community\/config)$/
    .test(
      requestPath,
    );
const user = (id) => ({
  id,
  username: id,
  email: `${id}@test.invalid`,
  role: 'user',
  is_admin: false,
  must_change_password: false,
  email_verified: true,
  has_local_password: true,
  created_at: '2026-10-01',
  updated_at: '2026-10-01',
});
const page = { data: [], total: 0, page: 1, per_page: 50 };
const teachingItems = [1001, 1002].map((number) => ({
  id: `item-${number}`,
  binding_id: `b-${number}`,
  reference: { display_ref: String(number), qualified_ref: String(number) },
  requirement: 'accepted',
  minimum_score: null,
  resource_available: true,
  answer_version_id: 'version',
  policy_revision: 1,
}));
const teachingCells = (actor) =>
  teachingItems.map((item) => ({
    user_id: actor,
    item_id: item.id,
    status: 'not_started',
    score: null,
    accepted: false,
    updating: false,
    source_submission_id: null,
    source_kind: null,
  }));
const fixture = Deno.serve(
  { hostname: '127.0.0.1', port: 0, onListen() {} },
  async (request) => {
    const url = new URL(request.url), path = url.pathname;
    const actor = request.headers.get('authorization')?.replace('Bearer ', '') ?? null;
    requests.push({ path, actor, query: url.search });
    if (path.endsWith('/events')) {
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(': ready\n\n'));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (path === '/api/v1/auth/me') return Response.json({ data: user(actor) });
    if (path === '/api/v1/me/domains') {
      return Response.json({
        data: inboxFixture ? [{ id: 'domain', slug: 'school', name: '空间首屏' }] : [],
      });
    }
    if (path === '/api/v1/site/meta') {
      return Response.json({
        data: {
          icp_number: '测试备案',
          icp_url: '',
          police_number: '',
          police_url: '',
          build: null,
        },
      });
    }
    if (path === '/api/v1/instance') {
      return Response.json({
        data: { access: 'public', default_domain_slug: 'school', modules: {} },
      });
    }
    if (path === '/api/v1/auth/ban-status') {
      return Response.json({
        ip_banned: false,
        user_banned: false,
      });
    }
    if (path === '/api/v1/support/config') {
      return Response.json({
        data: {
          enabled: true,
          ai_enabled: false,
          contest_restricted: false,
          contest_ai_policy: 'restrict',
          unread_count: 0,
          max_ai_turns: 10,
        },
      });
    }
    if (/^\/api\/v1\/domains\/[^/]+$/.test(path)) {
      if (path.endsWith('/missing')) {
        return Response.json({ error: '空间不存在', code: 'NOT_FOUND' }, {
          status: 404,
        });
      }
      if (path.endsWith('/forbidden')) {
        return Response.json({ error: '没有访问权限', code: 'FORBIDDEN' }, {
          status: 403,
        });
      }
      return Response.json({
        data: {
          id: 'domain',
          slug: url.pathname.split('/').pop(),
          name: '空间首屏',
          description: 'SSR 检查',
          status: 'active',
          preset: 'school',
          owner_id: 'owner',
          revision: 1,
          actor_id: actor,
          is_member: !!actor,
          platform_admin: false,
          permissions: actor === 'coach' ? ['classroom:create'] : [],
          configuration: {
            access: 'public',
            discoverable: true,
            join_policy: 'invite',
            homepage: 'education',
            features: {
              community: true,
              classroom: true,
              assignment: true,
              analytics: false,
            },
          },
        },
      });
    }
    if (path.endsWith('/community/config')) {
      return Response.json({
        data: {
          enabled: true,
          guest_read_enabled: true,
          permissions: {},
        },
      });
    }
    if (path === '/api/v1/notifications') {
      if (inboxFixture) {
        const visible = inbox.filter((item) =>
          !url.searchParams.get('domain_id') ||
          item.domain?.id === url.searchParams.get('domain_id')
        );
        return Response.json({
          data: visible,
          total: visible.length,
          unread_count: visible.filter((item) => !item.notification.read_at).length,
        });
      }
      return Response.json({ ...page, unread_count: 5 });
    }
    if (
      inboxFixture && path === '/api/v1/notifications/read' &&
      request.method === 'POST'
    ) {
      for (const item of inbox) {
        if (
          !url.searchParams.get('domain_id') ||
          item.domain?.id === url.searchParams.get('domain_id')
        ) {
          item.notification.read_at = new Date().toISOString();
        }
      }
      return new Response(null, { status: 204 });
    }
    if (inboxFixture && path.startsWith('/api/v1/notifications/')) {
      const item = inbox.find((item) => item.notification.id === path.split('/')[4]);
      if (
        !item || (revokedNotice && item.notification.id === 'teaching-notice')
      ) {
        return Response.json({ error: '通知不存在' }, { status: 404 });
      }
      if (request.method === 'POST') {
        item.notification.read_at = new Date().toISOString();
        return new Response(null, { status: 204 });
      }
      return Response.json({ data: item });
    }
    if (path.endsWith('/announcements/banner')) {
      return Response.json({
        data: null,
      });
    }
    // 富文本净化验收（审计 F1）：公告详情页在 SSR 阶段渲染 Markdown 正文。
    if (path.endsWith('/announcements/xss-probe')) {
      return Response.json({
        data: {
          id: 'xss-probe',
          title: '净化验收',
          content: XSS_PROBE_MARKDOWN,
          domain_id: 'domain',
          scope: 'domain',
          is_pinned: false,
          created_at: '2026-10-01',
          updated_at: '2026-10-01',
        },
      });
    }
    if (path.endsWith('/announcements')) {
      if (brokenAnnouncements) {
        return Response.json({ error: '公告暂不可用' }, { status: 503 });
      }
      return Response.json({
        data: [{
          id: 'notice',
          title: '公告首屏',
          excerpt: '公告摘要',
          domain_id: 'domain',
          scope: 'domain',
          is_pinned: false,
          created_at: '2026-10-01',
        }],
        meta: { page: 1, total: 1, total_pages: 1 },
      });
    }
    if (path.endsWith('/trainings/t')) {
      return Response.json({
        data: {
          id: 't',
          title: '题单首屏',
          description: '循序练习',
          can_edit: false,
          items: Array.from(
            { length: 21 },
            (_, position) => ({
              problem_id: String(position),
              binding_id: String(position),
              position,
              display_ref: String(1001 + position),
              qualified_ref: String(1001 + position),
              resource_available: true,
            }),
          ),
        },
      });
    }
    if (path.endsWith('/problem-summaries') && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const references = Array.isArray(body?.references) ? body.references : [];
      return Response.json({
        data: {
          items: references.map((reference) => ({
            reference: String(reference),
            availability: 'available',
            title: '题目首屏',
            kind: 'oi',
            answer_version_id: 'v1',
            answer_version: 1,
            progress: null,
          })),
        },
      });
    }
    if (/\/problems\/\d+$/.test(path)) {
      return Response.json({
        content: { title: '题目摘要', kind: 'oi' },
        statistics: { progress: 'solved' },
      });
    }
    if (path.endsWith('/problems')) {
      return Response.json({
        total: 1,
        items: [{
          binding_id: 'problem',
          title: '题目首屏',
          kind: 'oi',
          version: 1,
          reference: { display_ref: '1001' },
        }],
      });
    }
    if (path.endsWith('/contests')) {
      return Response.json({
        data: [{
          id: 'contest-1',
          domain_id: 'domain',
          revision: 1,
          title: '比赛首屏',
          type: 'acm',
          status: 'running',
          start_time: '2026-10-01T00:00:00.000Z',
          end_time: '2026-10-01T05:00:00.000Z',
          problem_count: 3,
        }],
        pagination: { page: 1, per_page: 3, total: 1, total_pages: 1 },
      });
    }
    if (path.endsWith('/trainings')) {
      return Response.json({
        items: [{
          id: 't',
          title: '题单首屏',
          description: '循序练习',
          source_domain_slug: 'school',
          visibility: 'public',
          state: 'published',
          can_edit: false,
          revision: 1,
        }],
        page: 1,
        limit: 3,
        total: 1,
      });
    }
    if (path.endsWith('/activity')) {
      return Response.json({
        data: {
          recent: [],
          today: { total: 0, full_score: 0, not_full_score: 0 },
          total: { total: 0, full_score: 0, not_full_score: 0 },
        },
      });
    }
    if (path.endsWith('/checkin/today')) {
      return Response.json({
        data: { checked_in: false, streak: 2 },
      });
    }
    if (
      path.endsWith('/my-learning') || path.endsWith('/teaching')
    ) return Response.json({ data: { assignments: [] } });
    if (path.endsWith('/classrooms/c')) {
      return Response.json({
        data: {
          id: 'c',
          domain_id: 'domain',
          name: '班级首屏',
          description: '班级说明',
          stage_tag: '',
          status: 'active',
          revision: 1,
          membership: actor === 'student' ? { role: 'student', status: 'active' } : null,
          manages_domain: actor === 'coach',
          capabilities: [],
        },
      });
    }
    if (path.endsWith('/classrooms/c/members')) {
      return Response.json({
        data: [],
      });
    }
    if (path.endsWith('/classrooms/c/assignments')) {
      return Response.json({
        data: [],
      });
    }
    if (path.endsWith('/assignments/a')) {
      return Response.json({
        data: {
          id: 'a',
          classroom_id: 'c',
          title: '作业首屏',
          description: '作业说明',
          state: draftAssignment ? 'draft' : 'published',
          revision: 1,
          published_at: draftAssignment ? null : '2026-10-01',
          source_training_id: null,
          deadline_at: null,
          items: draftAssignment ? [] : teachingItems,
        },
      });
    }
    if (path.endsWith('/matrix')) {
      return Response.json({
        data: {
          ...page,
          items: teachingItems,
          rows: Array.from(
            { length: 40 },
            (_, i) => ({
              user_id: `student-${i}`,
              username: `学生${i}`,
              recipient_status: 'active',
              cells: teachingCells(`student-${i}`),
            }),
          ),
          updating: false,
          scope: 'on_time',
        },
      });
    }
    if (path.endsWith('/progress')) {
      return Response.json({
        data: {
          items: teachingItems,
          cells: teachingCells('student'),
          updating: false,
          scope: 'on_time',
          recipient_status: 'active',
        },
      });
    }
    if (/\/(feedback|help-requests|history)$/.test(path)) {
      return Response.json(
        { data: page },
      );
    }
    return Response.json({ error: `未配置模拟接口 ${path}` }, { status: 404 });
  },
);
const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const port = listener.addr.port;
listener.close();
const base = `http://127.0.0.1:${port}`;
const logPath = await Deno.makeTempFile({
  prefix: 'noj-bff-ssr-',
  suffix: '.log',
});
const log = await Deno.open(logPath, { write: true });
const process = new Deno.Command(Deno.execPath(), {
  args: [
    'run',
    '-A',
    '--unstable-byonm',
    '--unstable-node-globals',
    '.output/server/index.mjs',
  ],
  env: {
    PORT: String(port),
    HOST: '127.0.0.1',
    NUXT_API_BASE: `http://127.0.0.1:${fixture.addr.port}`,
    NUXT_NOJ_ENV: 'development',
    NODE_ENV: 'production',
  },
  stdout: 'piped',
  stderr: 'piped',
}).spawn();
const stdout = process.stdout.pipeTo(log.writable, { preventClose: true });
const stderr = process.stderr.pipeTo(
  new WritableStream({
    write(chunk) {
      return Deno.stderr.write(chunk).then(() => {});
    },
  }),
);
let browser;
try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/bff/v1/domains/school/home`);
      if (r.ok) {
        await r.arrayBuffer();
        ready = true;
        break;
      }
    } catch { /* 等待服务监听 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(ready, `生产构建未就绪，日志：${logPath}`);
  const html = await (await fetch(`${base}/d/school`)).text();
  for (const text of ['空间首屏', '公告首屏']) {
    assert(html.includes(text), `SSR 缺少 ${text}`);
  }
  // 首页三个卡片经由首页 BFF 聚合，在服务端直出首屏内容。
  for (const text of ['题目首屏', '比赛首屏', '题单首屏']) {
    assert(
      html.includes(text),
      `首页卡片 SSR 缺少 ${text}`,
    );
  }
  const problemsHtml = await (await fetch(`${base}/d/school/problems`)).text();
  assert(problemsHtml.includes('题目首屏'), '题库页 SSR 缺少题目首屏');
  assert.equal((await fetch(`${base}/d/missing`)).status, 404);
  assert.equal((await fetch(`${base}/d/forbidden`)).status, 403);
  const unauthenticated = await fetch(`${base}/d/school/classrooms/c`, {
    redirect: 'manual',
  });
  assert.equal(unauthenticated.status, 302);
  assert(unauthenticated.headers.get('location')?.startsWith('/login'));
  for (const path of ['/settings', '/admin', '/d/school/solve/1001']) {
    const shell = await (await fetch(base + path)).text();
    assert(
      !shell.includes('公告首屏') && !shell.includes('个人资料编辑'),
      `${path} 应仅返回客户端外壳`,
    );
  }
  // routeRules 大小写/点段回归（依赖升级 GHSA-vjh5-4x84-xrqp / GHSA-9v7c-q64q-vv33）：
  // `/settings` 是 ssr:false 的客户端页面；变体路径若绕过服务端 routeRules，就会把页面
  // 内容 SSR 出来。这里断言它们与规范路径同样只返回客户端外壳。
  for (const variant of ['/SETTINGS', '/./settings']) {
    const shell = await (await fetch(base + variant)).text();
    assert(
      !shell.includes('个人资料编辑') && !shell.includes('公告首屏'),
      `${variant} 绕过了 ssr:false routeRules（依赖升级回归）`,
    );
  }

  browser = await chromium.launch({ headless: true });
  for (const role of ['guest', 'student', 'coach', 'member']) {
    const context = await browser.newContext();
    if (role !== 'guest') {
      await context.addCookies([
        { name: 'noj:token', value: role, url: base },
        {
          name: 'noj:session',
          value: JSON.stringify({ ...user(role), userId: role }),
          url: base,
        },
      ]);
    }
    const tab = await context.newPage();
    const errors = [], api = [];
    tab.on('pageerror', (error) => errors.push(error.message));
    tab.on('console', (message) => {
      if (/hydration/i.test(message.text())) errors.push(message.text());
    });
    tab.on('request', (request) => {
      if (/^\/api\/(bff|v1)\//.test(new URL(request.url()).pathname)) {
        api.push(new URL(request.url()).pathname);
      }
    });
    const paths = role === 'guest' ? ['/d/school/trainings/t?page=2', '/d/school'] : [
      '/d/school/trainings/t?page=2',
      '/d/school',
      '/d/school/classrooms/c',
      '/d/school/assignments/a',
    ];
    for (const path of paths) {
      requests.length = 0;
      api.length = 0;
      const documentResponse = await tab.goto(base + path, {
        waitUntil: 'domcontentloaded',
      });
      assert.equal(
        documentResponse.status(),
        200,
        `${role} ${path} 应成功渲染`,
      );
      await tab.waitForFunction(() => document.querySelector('#__nuxt')?.__vue_app__);
      await tab.waitForTimeout(200);
      assert.deepEqual(errors, [], `${role} ${path} 水合错误`);
      const expectedTitle = path.includes('/trainings/')
        ? '题单首屏'
        : path.endsWith('/classrooms/c')
        ? '班级首屏'
        : path.endsWith('/assignments/a')
        ? '作业首屏'
        : '公告首屏';
      assert(
        (await tab.locator('body').innerText()).includes(expectedTitle),
        `${role} ${path} 未显示主要内容`,
      );
      const initialApi = api.filter((path) => !path.endsWith('/events'));
      const unexpectedHydration = initialApi.filter((requestPath) => !isLayoutApi(requestPath));
      assert.deepEqual(
        unexpectedHydration,
        [],
        `${role} ${path} 水合阶段出现未预期的页面请求：${unexpectedHydration}`,
      );
      assert.equal(
        requests.some((request) => request.path === '/api/v1/auth/me'),
        role !== 'guest',
      );
      if (path.endsWith('/assignments/a')) {
        assert.equal(
          requests.some((request) => request.path.endsWith('/progress')),
          role === 'student',
        );
        assert.equal(
          requests.some((request) => request.path.endsWith('/matrix')),
          role === 'coach',
        );
      }
      const counts = new Map();
      for (
        const request of requests.filter((request) => !request.path.endsWith('/events') && !isLayoutApi(request.path))
      ) {
        const params = new URLSearchParams(request.query);
        params.sort();
        const key = `${request.actor}:${request.path}?${params}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      assert.deepEqual(
        [...counts].filter(([, count]) => count > 1),
        [],
        `${role} ${path} Core 重复请求`,
      );
      console.log(
        JSON.stringify({
          role,
          path,
          coreRequests: requests.filter((request) => !request.path.endsWith('/events')).length,
          hydrationApiRequests: initialApi.length,
        }),
      );
      if (path.includes('/trainings/')) {
        api.length = 0;
        await tab.getByRole('link', { name: '上一页', exact: true }).click();
        await tab.waitForURL('**/trainings/t?page=1');
        await tab.locator(
          'section[aria-labelledby="training-problems"] ol > li',
        ).nth(19).waitFor();
        assert.equal(
          await tab.locator(
            'section[aria-labelledby="training-problems"] ol > li',
          ).count(),
          20,
        );
        assert.equal(
          api.filter((path) => path.startsWith('/api/bff/')).length,
          1,
          '题单翻页只发送一次聚合请求',
        );
        const nonBffPageApi = api.filter((path) =>
          !path.startsWith('/api/bff/') &&
          !path.endsWith('/events') &&
          !isLayoutApi(path)
        );
        assert.equal(nonBffPageApi.length, 0, '翻页不得逐题浏览器取数');
      }
    }
    if (role === 'coach') {
      await tab.setViewportSize({ width: 390, height: 844 });
      const toggles = tab.locator(
        'ul[aria-label="学生成绩摘要"] button[aria-expanded]',
      );
      assert.equal(await toggles.count(), 40);
      assert.equal(
        await toggles.filter({ has: tab.locator('[aria-expanded="true"]') })
          .count(),
        0,
      );
      await toggles.nth(0).click();
      assert.equal(await toggles.nth(0).getAttribute('aria-expanded'), 'true');
      await toggles.nth(1).click();
      assert.equal(await toggles.nth(0).getAttribute('aria-expanded'), 'false');
      assert.equal(await toggles.nth(1).getAttribute('aria-expanded'), 'true');
      assert.equal(
        await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      api.length = 0;
      await tab.getByRole('button', { name: '刷新成绩' }).click();
      await tab.waitForTimeout(200);
      assert(api.some((path) => path.endsWith('/matrix')));
      assert(
        !api.some((path) => path.startsWith('/api/bff/')),
        '局部刷新不重新聚合整个视图',
      );
    }
    // 通过 NuxtLink 进行 SPA 导航，初次数据只发送一个 BFF 请求。
    await tab.goto(base + '/d/school');
    await tab.waitForFunction(() =>
      document.querySelector('#__nuxt')?.__vue_app__?.config.globalProperties
        .$nuxt?.isHydrating === false
    );
    await tab.waitForTimeout(100);
    api.length = 0;
    await tab.evaluate(() => {
      const app = document.querySelector('#__nuxt').__vue_app__;
      return app.config.globalProperties.$router.push('/d/another');
    });
    await tab.waitForTimeout(300);
    assert.equal(api.filter((path) => path.startsWith('/api/bff/')).length, 1);
    assert(
      await tab.locator('a[href="/d/another/problems"]').count(),
      '跨空间导航应显示目标空间链接',
    );
    assert.equal(
      api.filter((path) =>
        !path.startsWith('/api/bff/') && !path.endsWith('/events') &&
        !isLayoutApi(path)
      )
        .length,
      0,
      `SPA 组件额外取数：${api}`,
    );
    await context.close();
  }
  draftAssignment = true;
  const draftContext = await browser.newContext();
  await draftContext.addCookies([{
    name: 'noj:token',
    value: 'coach',
    url: base,
  }, {
    name: 'noj:session',
    value: JSON.stringify({ ...user('coach'), userId: 'coach' }),
    url: base,
  }]);
  const draftTab = await draftContext.newPage();
  const draftApi = [];
  draftTab.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/(v1|bff)\//.test(path) && !path.endsWith('/events')) {
      draftApi.push(path);
    }
  });
  const draftResponse = await draftTab.goto(base + '/d/school/assignments/a');
  assert.equal(draftResponse.status(), 200);
  await draftTab.waitForFunction(() =>
    document.querySelector('#__nuxt')?.__vue_app__?.config.globalProperties
      .$nuxt?.isHydrating === false
  );
  assert((await draftTab.locator('body').innerText()).includes('发布预览'));
  assert.deepEqual(
    draftApi.filter((path) => !isLayoutApi(path)),
    [],
    '草稿预览也应复用聚合数据',
  );
  await draftContext.close();
  // 使用真实 Nuxt UI 控件检查统一收件箱，覆盖组件 stub 无法发现的选择器和移动端问题。
  inboxFixture = true;
  const inboxContext = await browser.newContext();
  await inboxContext.addCookies([
    { name: 'noj:token', value: 'student', url: base },
    {
      name: 'noj:session',
      value: JSON.stringify({ ...user('student'), userId: 'student' }),
      url: base,
    },
  ]);
  const inboxTab = await inboxContext.newPage(), inboxErrors = [];
  inboxTab.on('pageerror', (error) => inboxErrors.push(error.message));
  for (const width of [1440, 390]) {
    await inboxTab.setViewportSize({ width, height: 900 });
    await inboxTab.goto(base + '/notifications');
    await inboxTab.getByRole('heading', { name: '通知', exact: true })
      .waitFor();
    await inboxTab.getByRole('button', { name: /收到作业/ }).waitFor({
      timeout: 10000,
    }).catch(async (error) => {
      console.log(
        JSON.stringify({
          errors: inboxErrors,
          body: await inboxTab.locator('body').innerText(),
          requests: requests.slice(-12),
        }),
      );
      throw error;
    });
    assert.equal(
      await inboxTab.getByRole('button', { name: /更新了内容审核状态/ })
        .count(),
      1,
    );
    assert.deepEqual(inboxErrors, [], `统一通知 ${width} 页面错误`);
    assert.equal(
      await inboxTab.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      `通知 ${width} 横向溢出`,
    );
    await inboxTab.getByRole('combobox', { name: '通知所属域' }).click();
    await inboxTab.getByRole('option', { name: '空间首屏', exact: true })
      .click();
    await inboxTab.getByRole('button', { name: /更新了内容审核状态/ }).waitFor({
      state: 'hidden',
    });
    await inboxTab.getByRole('button', { name: /收到作业/ }).waitFor();
    await inboxTab.getByRole('combobox', { name: '通知所属域' }).click();
    await inboxTab.getByRole('option', { name: '全部域', exact: true }).click();
    await inboxTab.getByRole('button', { name: /更新了内容审核状态/ })
      .waitFor();
  }
  await inboxTab.getByRole('button', { name: /更新了内容审核状态/ }).click();
  await inboxTab.waitForURL('**/notifications/account-notice');
  await inboxTab.getByText('账号通知详情', { exact: true }).waitFor();
  assert(inbox[0].notification.read_at, '打开账号通知应标记已读');
  await inboxTab.goto(base + '/notifications');
  await inboxTab.getByRole('button', { name: /收到作业/ }).waitFor();
  await inboxTab.getByRole('button', { name: '全部已读', exact: true }).click();
  await inboxTab.getByText('当前筛选有 0 条未读通知', { exact: true })
    .waitFor();
  revokedNotice = true;
  await inboxTab.getByRole('button', { name: /收到作业/ }).click();
  await inboxTab.getByRole('alert').filter({ hasText: '通知不存在' }).waitFor();
  assert.equal(
    new URL(inboxTab.url()).pathname,
    '/notifications',
    '撤权后应留在收件箱',
  );
  revokedNotice = false;
  await inboxTab.getByRole('button', { name: /收到作业/ }).click();
  await inboxTab.waitForURL('**/d/school/assignments/a');
  assert.deepEqual(inboxErrors, [], '通知筛选、已读和目标跳转不应产生页面错误');
  await inboxContext.close();

  // ── 富文本净化：SSR 首屏 + 水合后 + 点击（审计 F1） ──
  {
    const probePath = '/d/school/announcements/xss-probe';
    const ssrHtml = await (await fetch(base + probePath)).text();
    assert(
      ssrHtml.includes('click-me'),
      'SSR 未渲染公告正文（净化验收无法判定）',
    );
    assert(
      !/\bhref\s*=\s*"\s*javascript:/i.test(ssrHtml) &&
        !/\bhref\s*=\s*'[^']*javascript:/i.test(ssrHtml),
      'SSR 输出残留可执行的 javascript: href',
    );
    assert(
      !/\bhref\s*=\s*"[^"]*&#(?:58|x3a|x3A);?/i.test(ssrHtml),
      'SSR 输出残留实体形式的危险 href（实体未被解析器消解）',
    );

    const probeContext = await browser.newContext();
    const probeTab = await probeContext.newPage();
    const probeErrors = [];
    probeTab.on('pageerror', (error) => probeErrors.push(error.message));
    await probeTab.goto(base + probePath, { waitUntil: 'domcontentloaded' });
    await probeTab.waitForFunction(() => document.querySelector('#__nuxt')?.__vue_app__);
    await probeTab.waitForTimeout(200);

    const hrefs = await probeTab.evaluate(() =>
      Array.from(document.querySelectorAll('article a'))
        .map((anchor) => anchor.getAttribute('href') ?? '')
    );
    assert(
      !hrefs.some((href) => /^\s*javascript:/i.test(href)),
      `水合后出现危险 href：${JSON.stringify(hrefs)}`,
    );
    const clicked = await probeTab.evaluate(() => {
      const anchor = Array.from(document.querySelectorAll('article a'))
        .find((node) => node.textContent?.includes('click-me'));
      if (!anchor) return 'missing';
      anchor.click();
      return String(globalThis.__xss ?? 'undefined');
    });
    assert.notEqual(
      clicked,
      'missing',
      '净化把整条链接丢掉了（应当只剥 href）',
    );
    assert.equal(clicked, 'undefined', '点击富文本链接后执行了脚本');
    assert.deepEqual(probeErrors, [], '净化验收页面存在水合/运行期错误');
    await probeContext.close();
  }

  brokenAnnouncements = true;
  const degraded = await fetch(`${base}/api/bff/v1/domains/school/home`);
  assert.equal(degraded.status, 200);
  assert.equal(
    (await degraded.json()).sections.announcements.error.statusCode,
    503,
  );
  console.log(
    'BFF 生产 SSR、身份分支、浏览器水合、SPA 单请求和局部刷新验收通过',
  );
} finally {
  await browser?.close();
  process.kill('SIGTERM');
  await process.status;
  await stdout;
  await stderr;
  log.close();
  await fixture.shutdown();
}
