import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  COMPACT_AVATAR_SIZE_CLASS,
  COMPACT_AVATAR_SPACER_CLASS,
  leftAvatarSpacerClass,
} from './message-avatar-column';

/**
 * 项目组（群聊）消息列表的头像列对齐：
 * 项目组里 Bot / 团队对端成员的消息在左侧带 28px 头像（size-7 + gap-2），
 * 消息流里的非气泡元素（任务卡 / 报告卡 / 委派药丸 / 提问卡 / 系统提示 /
 * 状态行等）必须用同尺寸占位 + 同一个 gap 让出头像列，左缘才能与气泡列对齐。
 * 单聊 / 卡片等无左侧头像列的场景保持原样（返回 null）。
 */
const bubble = readFileSync(new URL('./MessageBubble.svelte', import.meta.url), 'utf8');
const row = readFileSync(new URL('./ChatMessageRow.svelte', import.meta.url), 'utf8');
const taskStatus = readFileSync(new URL('../tasks/TaskStatusLine.svelte', import.meta.url), 'utf8');
const projectTurnStatus = readFileSync(
  new URL('./ProjectTurnStatusLine.svelte', import.meta.url),
  'utf8',
);

describe('消息列表左侧头像列共享规则', () => {
  it('项目组头像 28px（size-7）+ 行内 gap 8px（gap-2）', () => {
    expect(COMPACT_AVATAR_SIZE_CLASS).toBe('size-7');
    expect(COMPACT_AVATAR_SPACER_CLASS).toBe('size-7 shrink-0');
  });

  it('leftAvatarSpacerClass 按会话类型选择左侧头像占位类', () => {
    expect(leftAvatarSpacerClass({ type: 'project' })).toBe('size-7 shrink-0');
    expect(leftAvatarSpacerClass({ type: 'bot_direct' })).toBe('size-10 shrink-0');
    // 单聊 / 卡片 / dm 无左侧头像列：保持现状。
    expect(leftAvatarSpacerClass({ type: 'direct' })).toBeNull();
    expect(leftAvatarSpacerClass({ type: 'card' })).toBeNull();
    expect(leftAvatarSpacerClass({ type: 'dm' })).toBeNull();
    expect(leftAvatarSpacerClass(null)).toBeNull();
    expect(leftAvatarSpacerClass(undefined)).toBeNull();
  });
});

describe('MessageBubble：项目组非消息行元素让出头像列', () => {
  it('左侧分支统一用 avatarSpacer（20 处），右对齐分支保持 exchange-only 占位（2 处）', () => {
    expect(bubble.match(/\{@render avatarSpacer\(\)\}/g)?.length).toBe(20);
    expect(bubble.match(/\{@render exchangeAvatarSpacer\(\)\}/g)?.length).toBe(2);
    expect(bubble).toContain('leftAvatarSpacerClass(session.view?.conversation)');
  });

  it('模板里每个带包装行的分支都渲染占位：左对齐 / 按发起方对齐 → avatarSpacer，固定右对齐 → exchangeAvatarSpacer', () => {
    const template = bubble.slice(bubble.indexOf('{#if hiddenBot}'));
    const branches = template
      .split(/^(?=\{:(?:else if .+|else)\}$)/m)
      .slice(1)
      .map((block) => {
        const label = block.split('\n')[0]?.trim() ?? '';
        // 静态类（class="…"）或动态类（class={exchangeCardRow} / class="{exchangeCardRow} …"）。
        const div = block.match(/<div\b[^>]*\bclass=(?:"([^"]*)"|\{([^}]*)\})/);
        const classes = div === null ? null : (div[1] ?? `{${div[2] ?? ''}}`);
        return { label, block, classes };
      })
      .filter(
        (branch): branch is { label: string; block: string; classes: string } =>
          branch.classes !== null,
      );
    const rightAligned = branches.filter((branch) => branch.classes.includes('flex-row-reverse'));
    const dynamicAligned = branches.filter(
      (branch) =>
        !branch.classes.includes('flex-row-reverse') &&
        /exchangeCardRow(Full)?/.test(branch.classes),
    );
    const leftAligned = branches.filter(
      (branch) =>
        !branch.classes.includes('flex-row-reverse') &&
        !/exchangeCardRow(Full)?/.test(branch.classes),
    );
    // 固定右对齐：IM 入站卡 + 工作台派发卡；动态对齐：bot_direct 卡片按发起方左右（13 处）。
    expect(leftAligned).toHaveLength(7);
    expect(dynamicAligned).toHaveLength(13);
    expect(rightAligned).toHaveLength(2);
    // 新增左对齐条目若漏掉占位 / 漏掉 gap-2，这里会失败（P2 复审意见）。
    for (const branch of leftAligned) {
      expect(branch.block, branch.label).toContain('{@render avatarSpacer()}');
      expect(branch.classes, branch.label).toContain('{EXCHANGE_ROW_GAP_CLASS}');
    }
    // 动态对齐条目同样要渲染左侧占位（行容器类由 exchangeCardRowClass 给出，左对齐时同静态左对齐）。
    for (const branch of dynamicAligned) {
      expect(branch.block, branch.label).toContain('{@render avatarSpacer()}');
    }
    for (const branch of rightAligned) {
      expect(branch.block, branch.label).toContain('{@render exchangeAvatarSpacer()}');
      expect(branch.classes, branch.label).toContain('{EXCHANGE_ROW_GAP_CLASS}');
    }
  });

  it('卡片 / 系统提示等左侧行与消息气泡同 gap，右对齐分支仍镜像到右侧', () => {
    expect(bubble).toContain('class="flex {EXCHANGE_ROW_GAP_CLASS} py-1"');
    expect(bubble).toContain('class="flex w-full {EXCHANGE_ROW_GAP_CLASS} py-1"');
    expect(
      bubble.match(/flex w-full flex-row-reverse \{EXCHANGE_ROW_GAP_CLASS\} py-1/g)?.length,
    ).toBe(2);
    expect(bubble).toContain('class="flex w-full items-start {EXCHANGE_ROW_GAP_CLASS} py-1"');
  });
});

describe('ChatMessageRow：项目组消息行 / 隐藏占位 / 提示行共用头像列', () => {
  it('导入并复用 28px 头像尺寸与占位常量', () => {
    expect(row).toContain(
      "import { COMPACT_AVATAR_SIZE_CLASS, COMPACT_AVATAR_SPACER_CLASS } from './message-avatar-column'",
    );
    expect(row).toContain('COMPACT_AVATAR_SPACER_CLASS');
    expect(row).toContain('COMPACT_AVATAR_SIZE_CLASS');
  });

  it('项目组 Bot 消息行用 28px 头像占位类（与实际头像同宽）', () => {
    expect(row).toContain('{:else if !isUser && isProjectChat}');
    expect(row).toContain('class="mt-0.5 {COMPACT_AVATAR_SPACER_CLASS}"');
  });

  it('rowAvatarSpacerClass 覆盖项目组 Bot 消息，隐藏占位按它让出头像列', () => {
    const derived = row.slice(
      row.indexOf('const rowAvatarSpacerClass'),
      row.indexOf('const hintsAvatarClass'),
    );
    // 与模板中实际渲染头像的四个分支条件逐一对应。
    expect(derived).toContain('exchangeChat');
    expect(derived).toContain('teamPeer !== null');
    expect(derived).toContain('teamDirectSelfSenderId !== null');
    expect(derived).toContain('!isUser && isProjectChat');
    expect(derived).toContain('COMPACT_AVATAR_SPACER_CLASS');
    const hidden = row.slice(
      row.indexOf('{#if isHidden}'),
      row.indexOf('{:else}', row.indexOf('{#if isHidden}')),
    );
    expect(hidden).toContain('{rowAvatarSpacerClass}');
    expect(hidden).not.toContain('{EXCHANGE_AVATAR_SPACER_CLASS}');
  });

  it('提示行（文件卡 / 来源标签等）按同一份头像槽位让出 28px', () => {
    const hints = row.slice(
      row.indexOf('const hintsAvatarClass'),
      row.indexOf('const avatarBadgeName'),
    );
    expect(hints).toContain('rowAvatarSpacerClass !== null');
    expect(hints).toContain('COMPACT_AVATAR_SIZE_CLASS');
  });
});

describe('状态行在项目组里同样让出 28px 头像列', () => {
  it('TaskStatusLine 按 leftAvatarSpacerClass 渲染占位', () => {
    expect(taskStatus).toContain('leftAvatarSpacerClass(session.view?.conversation)');
    expect(taskStatus).toContain('{#if avatarSpacerClass !== null}');
    expect(taskStatus).toContain('<div class={avatarSpacerClass} aria-hidden="true"></div>');
  });

  it('ProjectTurnStatusLine 渲染 28px 占位并对齐气泡列', () => {
    expect(projectTurnStatus).toContain(
      "import { COMPACT_AVATAR_SPACER_CLASS } from './message-avatar-column'",
    );
    expect(projectTurnStatus).toContain(
      '<div class={COMPACT_AVATAR_SPACER_CLASS} aria-hidden="true"></div>',
    );
    expect(projectTurnStatus).toContain('gap-2');
    expect(projectTurnStatus).toContain('data-testid="project-turn-status"');
  });
});
