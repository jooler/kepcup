import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 气泡式项目头像的静态守护：
 * - 只按大小 / 位置摆原始头像，不额外套圆形外框、描边、底色或容器阴影；
 * - 负责人 / 用户 / 其他成员三种角色都有明确标记；
 * - 左栏等所有渲染入口都把项目的 leadBotId 传给头像堆叠（负责人 = 最大气泡）。
 */
const stackSource = readFileSync(new URL('./ProjectAvatarStack.svelte', import.meta.url), 'utf8');

const CALL_SITES: Array<{ label: string; path: string }> = [
  { label: 'left sidebar', path: '../features/sidebar/AppSidebar.svelte' },
  { label: 'contacts', path: '../features/contacts/ContactsSection.svelte' },
  { label: 'team conversations', path: '../features/team/TeamConversationsGroup.svelte' },
  { label: 'workbench member avatar', path: '../features/workbench/MemberAvatar.svelte' },
];

function readCallSite(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

describe('ProjectAvatarStack bubble styling', () => {
  it('places raw avatars by size / position without rings, borders, backgrounds or shadows', () => {
    const tile = /<span\s+class="absolute"[\s\S]*?>/.exec(stackSource)?.[0] ?? '';
    expect(tile).not.toBe('');
    expect(tile).toContain('data-bubble-role');
    expect(tile).toContain('left:{slot.x}%');
    expect(tile).toContain('top:{slot.y}%');
    expect(tile).toContain('width:{slot.size}%');
    expect(tile).toContain('height:{slot.size}%');
    expect(tile).toContain('translate(-50%,-50%)');
    expect(tile).toContain('z-index:{slot.z};');
    // 气泡外圈只做定位：不加 rounded / border / ring / bg / shadow 一组装饰。
    expect(tile).not.toMatch(/\b(?:rounded|border|ring|bg-|shadow-)/);
  });

  it('marks the lead / user / member bubbles by role', () => {
    expect(stackSource).toContain("? 'lead'");
    expect(stackSource).toContain("? 'user'");
    expect(stackSource).toContain(": 'member'");
  });

  it('passes leadBotId into the face ordering and keeps the empty placeholder', () => {
    expect(stackSource).toMatch(/projectAvatarFaces\([\s\S]*?leadBotId,\s*\)/);
    expect(stackSource).toContain('data-testid="project-avatar-stack"');
    expect(stackSource).toContain('<Users');
  });
});

describe('ProjectAvatarStack call sites', () => {
  it.each(CALL_SITES)('$label passes leadBotId to every ProjectAvatarStack', ({ path }) => {
    const source = readCallSite(path);
    const tags = source.match(/<ProjectAvatarStack[\s\S]*?\/>/g) ?? [];
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) expect(tag).toContain('leadBotId=');
  });

  it('the left sidebar feeds the project conversation leadBotId', () => {
    const sidebar = readCallSite('../features/sidebar/AppSidebar.svelte');
    expect(sidebar).toContain('leadBotId={conversation.leadBotId ?? null}');
  });
});
