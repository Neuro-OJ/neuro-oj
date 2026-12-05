// deno-lint-ignore no-import-prefix -- jsr: 前缀由 deno.lock 固定版本
import { assertEquals } from 'jsr:@std/assert@^1';
import {
  extractDomainSlugFromPath,
  isSafeSupportDocUrl,
  SUPPORT_CATEGORY_LABELS,
  SUPPORT_STATUS_LABELS,
  supportCategoryColor,
  supportPriorityColor,
  supportStatusColor,
} from '../../utils/support.ts';

Deno.test('support utils: isSafeSupportDocUrl 仅放行站内路径与 http(s) 协议', () => {
  assertEquals(isSafeSupportDocUrl('/docs/intro/faq'), true);
  assertEquals(isSafeSupportDocUrl('https://docs.neuro-oj.dev/faq'), true);
  assertEquals(isSafeSupportDocUrl('http://localhost:5173/docs'), true);
  assertEquals(isSafeSupportDocUrl('javascript:alert(1)'), false);
  assertEquals(isSafeSupportDocUrl('data:text/html,<b>x</b>'), false);
  assertEquals(isSafeSupportDocUrl(''), false);
  assertEquals(isSafeSupportDocUrl(null), false);
});

Deno.test('support utils: extractDomainSlugFromPath 正确识别工作空间路径', () => {
  assertEquals(extractDomainSlugFromPath('/d/ai-lab/problems'), 'ai-lab');
  assertEquals(extractDomainSlugFromPath('/d/team-1'), 'team-1');
  assertEquals(extractDomainSlugFromPath('/admin/support'), undefined);
  assertEquals(extractDomainSlugFromPath('/'), undefined);
});

Deno.test('support utils: 状态/分类/优先级文案与颜色映射完整', () => {
  assertEquals(SUPPORT_STATUS_LABELS.ai_handling, 'AI 接待中');
  assertEquals(SUPPORT_CATEGORY_LABELS.ban_appeal, '封禁申诉');
  assertEquals(supportStatusColor('open'), 'warning');
  assertEquals(supportStatusColor('resolved'), 'success');
  assertEquals(supportCategoryColor('ban_appeal'), 'error');
  assertEquals(supportPriorityColor('urgent'), 'error');
});
