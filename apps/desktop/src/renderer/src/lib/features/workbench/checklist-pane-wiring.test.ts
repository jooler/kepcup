import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * 工作台「待办」tab 的模板接线（D90）：渲染层没有 DOM 测试基建（同目录 todo-order.test.ts /
 * memo-card-class.test.ts 也是读源码断言）；行为在 workbench.svelte.test.ts（store）与
 * checklist-model.test.ts（排序 / 筛选）里测。
 */

const view = readFileSync(new URL('./WorkbenchView.svelte', import.meta.url), 'utf8');
const pane = readFileSync(new URL('./ChecklistPane.svelte', import.meta.url), 'utf8');
const store = readFileSync(new URL('./workbench.svelte.ts', import.meta.url), 'utf8');

describe('左栏「备忘｜待办」tab（WorkbenchView）', () => {
  test('宽屏左栏顶部有备忘 / 待办两个 tab，默认停在备忘（store）', () => {
    expect(view).toContain("{#each ['memos', 'checklist'] as const as id (id)}");
    expect(view).toContain('data-testid={`workbench-left-tab-${id}`}');
    expect(view).toContain('aria-selected={workbench.leftTab === id}');
    expect(view).toContain('onclick={() => (workbench.leftTab = id)}');
    expect(store).toContain("leftTab = $state<'memos' | 'checklist'>('memos')");
  });

  test('左栏 tab 为简易下划线样式：激活项无背景、文字更亮、-mb-px 下指示器压住容器下边框', () => {
    const start = view.indexOf('data-testid={`workbench-left-tab-${id}`}');
    const tablistStart = view.lastIndexOf('宽屏左栏顶部 tab', start);
    const block = view.slice(tablistStart, start);
    // 激活态只有下边框指示器 + 更亮的文字，不再有 bg-muted 背景块。
    expect(block).toContain('border-b border-border');
    expect(block).toContain('-mb-px');
    expect(block).toContain("'border-foreground font-medium text-foreground'");
    expect(block).toContain("'border-transparent text-muted-foreground hover:text-foreground'");
    expect(block).not.toContain('bg-muted');
  });

  test('窄屏 tab 组包含待办，且宽屏 / 窄屏都按当前 tab 渲染 ChecklistPane 或 MemoPane', () => {
    expect(view).toContain("{#each ['todos', 'memos', 'checklist'] as const as id (id)}");
    expect(view).toContain("t('workbench.tabChecklist')");
    expect(view).toContain(
      "(!tabbed && workbench.leftTab === 'checklist') || (tabbed && tab === 'checklist')",
    );
    expect((view.match(/<ChecklistPane \/>/g) ?? []).length).toBe(1);
    expect((view.match(/<MemoPane \/>/g) ?? []).length).toBe(1);
  });

  test('左栏 tab 的无障碍接线：roving tabindex、aria-controls、方向键切换与 tabpanel', () => {
    expect(view).toContain('id={`workbench-left-tab-${id}`}');
    expect(view).toContain('aria-controls={`workbench-left-panel-${id}`}');
    expect(view).toContain('tabindex={workbench.leftTab === id ? 0 : -1}');
    expect(view).toContain('onkeydown={(event) => onLeftTabKeydown(event, id)}');
    expect(view).toContain("event.key === 'ArrowRight'");
    expect(view).toContain("event.key === 'ArrowLeft'");
    expect(view).toContain('role="tabpanel"');
    expect(view).toContain('id="workbench-left-panel-checklist"');
    expect(view).toContain("aria-labelledby={tabbed ? undefined : 'workbench-left-tab-checklist'}");
    expect(view).toContain('id="workbench-left-panel-memos"');
  });
});

describe('ChecklistPane 接线', () => {
  test('常驻输入框新建 + 搜索框 + 状态筛选（全部 / 未完成 / 已完成）', () => {
    expect(pane).toContain('bind:value={workbench.checklistDraft}');
    expect(pane).toContain("t('workbench.checklist.inputPlaceholder')");
    expect(pane).toContain('onkeydown={onAddKeydown}');
    expect(pane).toContain('workbench.setChecklistQuery(event.currentTarget.value)');
    expect(pane).toContain('{#each CHECKLIST_STATUSES as status (status)}');
    expect(pane).toContain('workbench.setChecklistStatus(status)');
    expect(pane).toContain('data-testid={`checklist-filter-${status}`}');
  });

  test('筛选行：左侧状态筛选段，右侧搜索框（同一行、靠右、定宽可收缩）', () => {
    const rowStart = pane.indexOf('data-testid="checklist-filter-row"');
    expect(rowStart).toBeGreaterThan(-1);
    const row = pane.slice(
      pane.lastIndexOf('<div', rowStart),
      pane.indexOf('data-testid="checklist-list"', rowStart),
    );
    // 筛选段在前、搜索盒在后，两者同处筛选行容器。
    const groupIdx = row.indexOf('role="group"');
    const searchIdx = row.indexOf('data-testid="checklist-search"');
    expect(groupIdx).toBeGreaterThan(-1);
    expect(searchIdx).toBeGreaterThan(groupIdx);
    // 行内两端对齐（筛选段不收缩不换行，搜索盒靠右）、搜索盒定宽 w-40 且可随窄面板收缩。
    expect(row).toContain(
      'class="flex shrink-0 items-center gap-2" data-testid="checklist-filter-row"',
    );
    // 筛选段自身也不收缩（整串匹配：行容器同样带 shrink-0，不能泛匹配）。
    expect(row).toContain('class="flex shrink-0 items-center gap-1"');
    expect(row).toContain('class="relative ml-auto w-40 min-w-0 shrink"');
    expect(row).toContain('whitespace-nowrap');
    // 搜索框唯一，且位于筛选行内（上面已校验 searchIdx 在筛选段之后）。
    expect((pane.match(/data-testid="checklist-search"/g) ?? []).length).toBe(1);
  });

  test('行内操作走 store 的增删改查；勾选框 / 行内编辑 / 删除二次确认', () => {
    expect(pane).toContain('await workbench.createChecklist(title)');
    expect(pane).toContain('await workbench.updateChecklist(item.id, patch)');
    expect(pane).toContain('await workbench.setChecklistDone(item.id, done)');
    expect(pane).toContain('await workbench.deleteChecklist(id)');
    expect(pane).toContain(
      'onCheckedChange={(checked) => void toggleDone(item, checked === true)}',
    );
    // 删除不是静默的：先点删除出现确认行，再确认才调用删除。
    expect(pane).toContain('deleteConfirmId = deleteConfirmId === item.id ? null : item.id');
    expect(pane).toContain('data-testid="checklist-delete-confirm"');
    expect(pane).toContain('onclick={() => void remove(item.id)}');
    expect(pane).toContain('data-testid="checklist-delete-confirm-button"');
  });

  test('标题 / 备注上限走 shared 常量，不硬编码数字', () => {
    expect(pane).toContain('CHECKLIST_TITLE_MAX_CHARS');
    expect(pane).toContain('CHECKLIST_NOTES_MAX_CHARS');
    expect(pane).not.toMatch(/maxlength=\{\s*(200|2000)\s*\}/);
  });

  test('无障碍与并发：勾选框 aria-label 带标题、按 id 并发的勾选态、编辑 / 删除确认自动聚焦', () => {
    expect(pane).toContain("t('workbench.checklist.markOpen', { title: item.title })");
    expect(pane).toContain("t('workbench.checklist.markDone', { title: item.title })");
    // 勾选态按条目 id 记录（不同行可同时勾选），不再是一个全局互斥的 togglingId。
    expect(pane).toContain('let togglingIds = $state<string[]>([]);');
    expect(pane).toContain('disabled={!canEdit(item) || isToggling(item.id)}');
    expect(pane).not.toContain('togglingId === item.id');
    expect(pane).toContain('if (!canEdit(item) || isToggling(item.id)) return;');
    // 行内编辑 / 删除确认出现时把焦点移进去。
    expect(pane).toContain('bind:this={rootEl}');
    expect(pane).toContain('[data-testid="checklist-edit-title"]');
    expect(pane).toContain('[data-testid="checklist-delete-confirm-button"]');
    expect(pane).toContain('.focus();');
  });

  test('Bot 创建条目标出 Bot 来源（能取到 Bot 名就显示名字，取不到显示 Bot 标签）', () => {
    expect(pane).toContain("if (item.source !== 'bot') return null;");
    expect(pane).toContain('contacts.bots.find((bot) => bot.id === item.botId)?.name');
    expect(pane).toContain("t('workbench.checklist.byBot')");
    expect(pane).toContain('data-testid="checklist-bot-badge"');
  });

  test('展开看说明与时间；编辑表单带保存 / 取消', () => {
    expect(pane).toContain('onclick={() => toggleExpanded(item.id)}');
    expect(pane).toContain('data-testid="checklist-notes"');
    expect(pane).toContain('data-testid="checklist-age"');
    expect(pane).toContain('data-testid="checklist-edit-title"');
    expect(pane).toContain('data-testid="checklist-edit-notes"');
    expect(pane).toContain('data-testid="checklist-edit-save"');
    expect(pane).toContain('data-testid="checklist-edit-cancel"');
  });

  test('作者权限：只有用户自建条目可编辑（勾选禁用、编辑 / 删除入口隐藏），并说明只读原因', () => {
    expect(pane).toContain('function canEdit(item: ChecklistItem): boolean {');
    expect(pane).toContain('return canEditChecklistItem(item);');
    // 编辑 / 删除按钮整组包在 canEdit 条件里；数字员工创建的条目对用户只读。
    expect(pane).toContain('{#if canEdit(item)}');
    expect(pane).toContain("t('workbench.checklist.readOnlyHint', {");
    expect(pane).toContain('data-testid="checklist-readonly-hint"');
    // 勾选操作在逻辑层也兜底拦住（不只靠 disabled）。
    expect(pane).toContain('if (!canEdit(item) || isToggling(item.id)) return;');
  });

  test('反馈界面：数量角标、展开后按需拉取、列表、输入框与提交', () => {
    expect(pane).toContain('checklistFeedbackCount(item)');
    expect(pane).toContain('data-testid="checklist-feedback-count"');
    expect(pane).toContain("t('workbench.checklist.feedbackCountHint'");
    // 展开时加载反馈、收起清草稿。
    expect(pane).toContain('void workbench.loadChecklistFeedback(id);');
    expect(pane).toContain("feedbackDraft = '';");
    // 加载中 / 空 / 列表三态 + 作者、时间、内容。
    expect(pane).toContain('data-testid="checklist-feedback-loading"');
    expect(pane).toContain('data-testid="checklist-feedback-empty"');
    expect(pane).toContain('data-testid="checklist-feedback-list"');
    expect(pane).toContain('data-testid="checklist-feedback-item"');
    expect(pane).toContain('data-testid="checklist-feedback-author"');
    expect(pane).toContain('data-testid="checklist-feedback-age"');
    expect(pane).toContain('data-testid="checklist-feedback-content"');
    expect(pane).toContain('contacts.bots.find((bot) => bot.id === entry.authorBotId)?.name');
    expect(pane).toContain("t('workbench.checklist.feedbackAuthorUser')");
    // 输入框上限走 shared 常量；空内容 / 发送中禁用提交。
    expect(pane).toContain('CHECKLIST_FEEDBACK_MAX_CHARS');
    expect(pane).toContain('disabled={feedbackSending || feedbackDraft.trim().length === 0}');
    expect(pane).toContain('await workbench.addChecklistFeedback(item.id, content)');
    expect(pane).toContain('data-testid="checklist-feedback-input"');
    expect(pane).toContain('data-testid="checklist-feedback-submit"');
    // core 回执 notified 为真提示「已通知 <Bot名>」，否则提示已发送。
    expect(pane).toContain("t('workbench.checklist.feedbackNotified', {");
    expect(pane).toContain("t('workbench.checklist.feedbackSent')");
    // 反馈加载失败有失败态与重试入口（不再一直停在「正在加载」）。
    expect(pane).toContain('data-testid="checklist-feedback-error"');
    expect(pane).toContain("t('workbench.checklist.feedbackLoadFailed')");
    expect(pane).toContain('data-testid="checklist-feedback-retry"');
    expect(pane).toContain('onclick={() => void workbench.loadChecklistFeedback(item.id)}');
  });

  test('编辑 / 删除也有逻辑层 canEdit 兜底（不只靠入口隐藏）', () => {
    expect(pane).toContain('if (!canEdit(item) || editSaving) return;');
    expect(pane).toContain('if (target === undefined || !canEdit(target)) return;');
  });
});

describe('store 接线（workbench.svelte.ts）', () => {
  test('订阅 checklist.changed，并按 status / query 调 checklist.list', () => {
    expect(store).toContain("core.onEvent('checklist.changed'");
    expect(store).toContain("core.call('checklist.list', {");
    expect(store).toContain('status,');
    expect(store).toContain('...(query.length > 0 ? { query } : {})');
  });

  test('四个写操作各自调用对应 RPC', () => {
    expect(store).toContain("core.call('checklist.create', { title: trimmed })");
    expect(store).toContain("core.call('checklist.update', payload)");
    expect(store).toContain("core.call('checklist.setDone', { id, done })");
    expect(store).toContain("core.call('checklist.delete', { id })");
  });

  test('反馈读写走 checklist.listFeedback / checklist.addFeedback，事件带 feedbackId 时刷新已加载条目', () => {
    expect(store).toContain("core.call('checklist.listFeedback', { itemId })");
    expect(store).toContain("core.call('checklist.addFeedback', {");
    expect(store).toContain('this.checklistFeedback[itemId] !== undefined');
    expect(store).toContain('this.#soon(`checklist-feedback:${itemId}`');
    expect(store).toContain('this.dropChecklistFeedback(id)');
  });
});
