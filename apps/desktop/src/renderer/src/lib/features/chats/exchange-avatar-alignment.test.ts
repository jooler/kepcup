import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EXCHANGE_AVATAR_SIZE_CLASS,
  EXCHANGE_AVATAR_SPACER_CLASS,
  EXCHANGE_ROW_GAP_CLASS,
  isExchangeConversation,
} from './exchange-message';

/**
 * Bot↔Bot（bot_direct）消息列表的头像列对齐：
 * 消息气泡由 ChatMessageRow 渲染（头像 40px + gap 8px）；消息流里的其它元素
 * （任务卡 / 委派卡 / 报告卡 / 审批卡 / 提问卡 / 系统提示 / 状态行等）必须用
 * 同尺寸占位 + 同一个 gap 让出头像列，左缘才能与气泡列对齐。这里在源码层
 * 钉住共享常量与各分支的接线，避免后续新增分支又漏掉占位。
 */
const bubble = readFileSync(new URL('./MessageBubble.svelte', import.meta.url), 'utf8');
const row = readFileSync(new URL('./ChatMessageRow.svelte', import.meta.url), 'utf8');
const taskStatus = readFileSync(new URL('../tasks/TaskStatusLine.svelte', import.meta.url), 'utf8');
const runStatusAvatar = readFileSync(new URL('./run-status-avatar.ts', import.meta.url), 'utf8');

describe('Bot↔Bot 头像列共享常量', () => {
  it('头像 40px（size-10）+ 行内 gap 8px（gap-2）', () => {
    expect(EXCHANGE_AVATAR_SIZE_CLASS).toBe('size-10');
    expect(EXCHANGE_AVATAR_SPACER_CLASS).toBe('size-10 shrink-0');
    expect(EXCHANGE_ROW_GAP_CLASS).toBe('gap-2');
  });

  it('只有 bot_direct 会话走交换会话形态', () => {
    expect(isExchangeConversation({ type: 'bot_direct' })).toBe(true);
    expect(isExchangeConversation({ type: 'dm' })).toBe(false);
    expect(isExchangeConversation({ type: 'project' })).toBe(false);
    expect(isExchangeConversation(null)).toBe(false);
    expect(isExchangeConversation(undefined)).toBe(false);
  });
});

describe('MessageBubble：非消息行元素让出头像列', () => {
  it('左侧头像占位走 leftAvatarSpacerClass（bot_direct / 项目组），右对齐分支仍只镜像交换会话', () => {
    expect(bubble).toContain('{#snippet avatarSpacer()}');
    expect(bubble).toContain('{#if avatarSpacerClass !== null}');
    expect(bubble).toContain('<div class={avatarSpacerClass} aria-hidden="true"></div>');
    expect(bubble).toContain('leftAvatarSpacerClass(session.view?.conversation)');
    expect(bubble).toContain('{#snippet exchangeAvatarSpacer()}');
    expect(bubble).toContain('{#if exchangeChat}');
    expect(bubble).toContain('<div class={EXCHANGE_AVATAR_SPACER_CLASS} aria-hidden="true"></div>');
    expect(bubble).toContain('isExchangeConversation(session.view?.conversation)');
  });

  it('所有卡片 / 系统提示分支都渲染头像占位（22 处：20 处左侧 + 2 处右对齐镜像）', () => {
    expect(bubble.match(/\{@render avatarSpacer\(\)\}/g)?.length).toBe(20);
    expect(bubble.match(/\{@render exchangeAvatarSpacer\(\)\}/g)?.length).toBe(2);
    // 旧的通栏左对齐 / 右对齐包装类不再残留。
    expect(bubble).not.toContain('class="flex py-1"');
    expect(bubble).not.toContain('class="flex w-full py-1"');
    expect(bubble).not.toContain('class="flex w-full justify-end py-1"');
  });

  it('左对齐分支统一用 gap-2 的 flex 行；右对齐分支镜像到头像列内侧', () => {
    expect(bubble).toContain('class="flex {EXCHANGE_ROW_GAP_CLASS} py-1"');
    expect(bubble).toContain('class="flex w-full {EXCHANGE_ROW_GAP_CLASS} py-1"');
    expect(bubble).toContain('class="flex w-full flex-row-reverse {EXCHANGE_ROW_GAP_CLASS} py-1"');
    // 右对齐的 IM 入站卡与工作台派发卡各一处。
    expect(
      bubble.match(/flex w-full flex-row-reverse \{EXCHANGE_ROW_GAP_CLASS\} py-1/g)?.length,
    ).toBe(2);
  });

  it('系统提示条同样让出头像列', () => {
    expect(bubble).toContain('class="flex w-full items-start {EXCHANGE_ROW_GAP_CLASS} py-1"');
  });
});

describe('ChatMessageRow / TaskStatusLine 复用同一头像列', () => {
  it('消息行与提示行使用共享头像尺寸 / 占位 / gap 常量', () => {
    expect(row).toContain('EXCHANGE_AVATAR_SIZE_CLASS');
    expect(row).toContain('EXCHANGE_AVATAR_SPACER_CLASS');
    expect(row).toContain('EXCHANGE_ROW_GAP_CLASS');
    expect(row).toContain('isExchangeConversation(session.view?.conversation)');
    expect(row).not.toContain('size-10 shrink-0');
  });

  it('已隐藏消息占位在 bot_direct 里也按发送侧让出头像列', () => {
    const hidden = row.slice(
      row.indexOf('{#if isHidden}'),
      row.indexOf('{:else}', row.indexOf('{#if isHidden}')),
    );
    expect(hidden).toContain('{EXCHANGE_ROW_GAP_CLASS}');
    expect(hidden).toContain('{rowAvatarSpacerClass}');
    expect(hidden).toContain("userSide ? 'flex-row-reverse' : 'flex-row'");
    // 占位类由同一份派生决定：交换会话 40px、项目组 / 团队成员 28px。
    expect(row).toContain('EXCHANGE_AVATAR_SPACER_CLASS');
    expect(row).toContain('COMPACT_AVATAR_SPACER_CLASS');
  });

  it('任务状态行按 leftAvatarSpacerClass 渲染同尺寸头像占位', () => {
    expect(taskStatus).toContain('leftAvatarSpacerClass(session.view?.conversation)');
    expect(taskStatus).toContain('{EXCHANGE_ROW_GAP_CLASS}');
    expect(taskStatus).toContain('<div class={avatarSpacerClass} aria-hidden="true"></div>');
  });

  it('执行状态行的 bot_direct 头像尺寸也取自同一常量', () => {
    expect(runStatusAvatar).toContain(
      "import { EXCHANGE_AVATAR_SPACER_CLASS } from './exchange-message'",
    );
    expect(runStatusAvatar).toContain(
      "type === 'bot_direct' ? EXCHANGE_AVATAR_SPACER_CLASS : 'size-7 shrink-0'",
    );
  });
});
