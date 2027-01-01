import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 右栏「任务」tab 顶部 OKR 区的模板接线守卫（2027-01-02）——只守行为测试覆盖
 * 不到的「模板 / 样式接线」：
 * - BotTasksTab 是任务 tab 的根：主态先渲染 OKR 区再渲染任务面板；OKR 二级页
 *   顶替整个 tab；挂载 / 换 Bot 调 botOkr.load，进已完成目标才 loadDone；
 * - OKR 区（BotOkrSection）：新建行内表单、进行中目标一个条目（标题 + 进度 +
 *   chevron）、「已完成目标」条目只在 doneCount > 0 时渲染且右侧显示 doneCount
 *   （轻量总数，不是已加载条数）；
 * - OKR 二级页（BotOkrPages / BotOkrGoalDetail）：已完成列表懒加载 + 失败重试；
 *   目标关键结果勾选 / 行内编辑 / 删除二次确认 / 添加（到上限不显示输入框）；
 *   已完成目标只读（勾选框禁用、无编辑删除入口）；`{#key}` 按目标 id 重挂。
 *
 * 状态迁移与 RPC 编排见 bot-okr.svelte.test.ts、bot-okr-view.svelte.test.ts、
 * bot-okr-model.test.ts。
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('任务 tab 顶部 OKR 区（模板接线）', () => {
  const root = read('./BotTasksTab.svelte');
  const rightPanel = read('./RightPanel.svelte');
  const section = read('./BotOkrSection.svelte');
  const pages = read('./BotOkrPages.svelte');
  const detail = read('./BotOkrGoalDetail.svelte');

  it('任务 tab 根：主态 OKR 区在任务列表上方；二级页顶替整个 tab；RightPanel 改渲染 BotTasksTab', () => {
    expect(rightPanel).toContain("import BotTasksTab from './BotTasksTab.svelte';");
    expect(rightPanel).toContain('<BotTasksTab botId={bot.id} source={panelSource} />');
    expect(rightPanel).not.toContain('<BotTasksPanel');
    expect(root).toContain("{#if okrView.view === 'main'}");
    const sectionIdx = root.indexOf('<BotOkrSection');
    const panelIdx = root.indexOf('<BotTasksPanel');
    expect(sectionIdx).toBeGreaterThan(-1);
    expect(panelIdx).toBeGreaterThan(sectionIdx);
    expect(root).toContain('<BotOkrPages {botId} {source} {okrView} />');
    expect(root).toContain('const okrView = new BotOkrViewState({');
    expect(root).toContain('$effect(() => okrView.sync());');
    expect(root).toContain('void botOkr.load(id, src);');
    expect(root).toContain('okrView.openDone();');
    expect(root).toContain('void botOkr.loadDone(source);');
    expect(root).toContain('onOpenGoal={(goalId) => okrView.openGoal(goalId)}');
  });

  it('OKR 区：新建行内表单；进行中目标一个条目（标题 + 进度 + chevron）；空态只留标题行', () => {
    expect(section).toContain("t('rightPanel.okrTitle')");
    expect(section).toContain('data-testid={`${testid}-new`}');
    expect(section).toContain('{#if creating}');
    expect(section).toContain('data-testid={`${testid}-new-title`}');
    expect(section).toContain('data-testid={`${testid}-new-key-results`}');
    expect(section).toContain('const lines = parseKeyResultLines(newKeyResults);');
    // 新建至少要有 1 个关键结果（没有关键结果的目标永远不完成、也不触发提醒）。
    expect(section).toContain('if (lines.length === 0)');
    expect(section).toContain("t('rightPanel.okrKeyResultsRequired')");
    expect(section).toContain('lines.length > OKR_KEY_RESULTS_MAX');
    expect(section).toContain('await botOkr.create(botId, { title, keyResults: lines }, source);');
    // 提交进行中 Esc 不可取消新建。
    expect(section).toContain('if (saving) return;');
    // 输入框补可访问名。
    expect(section).toContain("aria-label={t('rightPanel.okrGoalTitlePlaceholder')}");
    expect(section).toContain("aria-label={t('rightPanel.okrKeyResultsPlaceholder')}");
    expect(section).toContain('{#each goals as goal (goal.id)}');
    expect(section).toContain('onclick={() => onOpenGoal(goal.id)}');
    expect(section).toContain('data-testid="bot-okr-progress"');
    expect(section).toContain("t('rightPanel.okrProgress', { done, total })");
    expect(section).toContain('<ChevronRight');
    // 没有任何目标时不会凭空显示空态文案（只留 OKR 标题 + 新建按钮）。
    expect(section).not.toContain('rightPanel.okrEmpty');
  });

  it('OKR 区「已完成目标」条目：只在 doneCount > 0 时渲染，右侧显示轻量总数（不是已加载条数）', () => {
    expect(section).toContain('{#if (doneCount ?? 0) > 0}');
    expect(section).toContain('onclick={onOpenDone}');
    expect(section).toContain('data-testid={`${testid}-done-entry`}');
    expect(section).toContain("t('rightPanel.okrDoneEntry')");
    expect(section).toContain("t('rightPanel.okrDoneCount', { count: doneCount ?? 0 })");
    expect(section).not.toContain("t('rightPanel.okrDoneCount', { count: doneGoals.length })");
    expect(section).toContain('const doneCount = $derived(sameBot ? slice.doneCount : null);');
    // 不预取已完成列表：section 里不出现 loadDone。
    expect(section).not.toContain('loadDone');
  });

  it('OKR 区：标题行有手动刷新按钮（botOkr.refresh），加载 / 刷新中禁用', () => {
    expect(section).toContain('data-testid={`${testid}-refresh`}');
    expect(section).toContain("t('common.refresh')");
    expect(section).toContain('await botOkr.refresh(source);');
    expect(section).toContain('disabled={loading || refreshing}');
    expect(section).toContain('onclick={() => void refreshOkr()}');
  });

  it('OKR 区加载失败才给重试（点击重拉 load）', () => {
    expect(section).toContain('{#if loadFailed && !loaded}');
    expect(section).toContain('onclick={() => void botOkr.load(botId, source)}');
    expect(section).toContain("t('rightPanel.okrLoadFailed')");
  });

  it('二级页：已完成目标列表（DetailHeader 返回 + 懒加载失败重试 + 空态 + 行点击进只读目标页）', () => {
    expect(pages).toContain("{#if okrView.view === 'done'}");
    expect(pages).toContain(
      "t('rightPanel.okrDoneGroup', { count: doneCount ?? doneGoals.length })",
    );
    expect(pages).toContain('onBack={() => okrView.back()}');
    expect(pages).toContain('testid={`${testid}-done-back`}');
    expect(pages).toContain('{#each doneGoals as goal (goal.id)}');
    expect(pages).toContain('onclick={() => okrView.openDoneGoal(goal.id)}');
    expect(pages).toContain('data-testid={`bot-okr-done-item-${goal.id}`}');
    expect(pages).toContain('{:else if doneLoadFailed && !doneLoading}');
    expect(pages).toContain('onclick={() => void botOkr.loadDone(source)}');
    expect(pages).toContain("t('rightPanel.okrDoneEmpty')");
    expect(pages).toContain('{#if doneLoaded && doneGoals.length > 0}');
    // 只有已完成列表才按需拉取：pages 只在重试按钮处出现 loadDone。
    expect(pages.match(/botOkr\.loadDone\(source\)/g) ?? []).toHaveLength(1);
  });

  it('二级页：目标页按 view 区分可编辑 / 只读，{#key} 按目标 + 视图重挂（重置临时态）', () => {
    expect(pages).toContain("{#key `${okrView.view}:${okrView.goalId ?? ''}`}");
    expect(pages).toContain("editable={okrView.view === 'goal'}");
    expect(pages).toContain('<BotOkrGoalDetail');
    expect(pages).toContain('onBack={() => okrView.back()}');
  });

  it('目标关键结果页：勾选 / 行内编辑 / 删除二次确认 / 添加（到上限不显示）', () => {
    // 勾选走 botOkr.updateKeyResult（只认后端返回值，前端不自己算状态）。
    expect(detail).toContain('botOkr.updateKeyResult(keyResultId, { done }, source)');
    expect(detail).toContain(
      'onCheckedChange={(checked) => void toggleKr(kr.id, checked === true)}',
    );
    expect(detail).toContain('disabled={!editable || toggling}');
    // 勾选框显示值走乐观值 + 后端权威值：请求失败撤掉乐观值即回滚到 kr.done。
    expect(detail).toContain('checked={shownDone(kr)}');
    expect(detail).not.toContain('checked={kr.done}');
    expect(detail).toContain('optimisticDone = { ...optimisticDone, [keyResultId]: done };');
    expect(detail).toContain('delete clear[keyResultId];');
    expect(detail).toContain('return optimisticDone[kr.id] ?? kr.done;');
    // 仅可编辑视图显示编辑 / 删除入口。
    expect(detail).toContain('{#if editable && deletingKrId !== kr.id}');
    expect(detail).toContain('disabled={!editable || toggling}');
    expect(detail).toContain('onclick={() => startEditKr(kr.id, kr.title)}');
    expect(detail).toContain('onclick={() => (deletingKrId = kr.id)}');
    // 删除关键结果 / 目标都是行内二次确认。
    expect(detail).toContain('{#if editable && deletingKrId === kr.id}');
    expect(detail).toContain("t('rightPanel.okrDeleteKeyResultConfirm')");
    expect(detail).toContain('onclick={() => void deleteKr(kr.id)}');
    expect(detail).toContain('{#if editable && deletingGoal}');
    expect(detail).toContain("t('rightPanel.okrDeleteGoalConfirm')");
    expect(detail).toContain('onclick={() => void deleteGoal()}');
    // 删除目标成功后返回上一级。
    expect(detail).toContain('await botOkr.deleteGoal(goal.id, source);');
    expect(detail).toContain('onBack();');
    // 添加关键结果：到上限不显示输入框。
    expect(detail).toContain('{#if editable && goal.keyResults.length < OKR_KEY_RESULTS_MAX}');
    expect(detail).toContain('await botOkr.addKeyResult(goal.id, title, source);');
    // 目标重命名。
    expect(detail).toContain('await botOkr.updateGoal(goal.id, title, source);');
    // 已完成目标只读：勾选框禁用 + 无编辑 / 删除 / 添加 / 重命名入口（全部由 editable 门控）。
    expect(detail).toContain('{#if editable}\n          <Button');
    // 输入框补可访问名。
    expect(detail).toContain("aria-label={t('rightPanel.okrEditGoal')}");
    expect(detail).toContain("aria-label={t('rightPanel.okrEditKeyResult')}");
    expect(detail).toContain("aria-label={t('rightPanel.okrAddKeyResultPlaceholder')}");
  });

  it('目标页：已完成状态徽标只在 status=completed 时显示（状态来自后端派生）', () => {
    expect(detail).toContain("{#if goal.status === 'completed'}");
    expect(detail).toContain("t('rightPanel.okrGoalCompleted')");
    expect(detail).not.toContain('keyResults.every(');
  });

  it('目标页：目标被删 / 找不到时给出兜底文案与返回', () => {
    expect(detail).toContain('{#if goal === null}');
    expect(detail).toContain("t('rightPanel.okrGoalUnavailable')");
    expect(detail).toContain("<DetailHeader title={t('rightPanel.okrTitle')} {onBack}");
  });

  it('i18n：本组 okr key 中英成对且占位符一致', () => {
    const zh = read('../../i18n/locales/zh-CN.ts');
    const en = read('../../i18n/locales/en-US.ts');
    const keys = [
      'rightPanel.okrTitle',
      'rightPanel.okrNew',
      'rightPanel.okrGoalTitlePlaceholder',
      'rightPanel.okrKeyResultsPlaceholder',
      'rightPanel.okrCreate',
      'rightPanel.okrGoalTitleRequired',
      'rightPanel.okrKeyResultTitleRequired',
      'rightPanel.okrKeyResultsRequired',
      'rightPanel.okrKeyResultTooLong',
      'rightPanel.okrTooManyKeyResults',
      'rightPanel.okrCreateFailed',
      'rightPanel.okrUpdateFailed',
      'rightPanel.okrDeleteFailed',
      'rightPanel.okrToggleFailed',
      'rightPanel.okrAddKeyResultFailed',
      'rightPanel.okrDeleteKeyResultFailed',
      'rightPanel.okrProgress',
      'rightPanel.okrDoneEntry',
      'rightPanel.okrDoneCount',
      'rightPanel.okrDoneGroup',
      'rightPanel.okrDoneEmpty',
      'rightPanel.okrLoadFailed',
      'rightPanel.okrGoalCompleted',
      'rightPanel.okrKeyResultsHeading',
      'rightPanel.okrNoKeyResults',
      'rightPanel.okrAddKeyResultPlaceholder',
      'rightPanel.okrAdd',
      'rightPanel.okrEditGoal',
      'rightPanel.okrDeleteGoal',
      'rightPanel.okrDeleteGoalConfirm',
      'rightPanel.okrEditKeyResult',
      'rightPanel.okrDeleteKeyResult',
      'rightPanel.okrDeleteKeyResultConfirm',
      'rightPanel.okrMarkDone',
      'rightPanel.okrMarkOpen',
      'rightPanel.okrGoalUnavailable',
    ];
    const placeholders = (value: string): string[] => (value.match(/\{\w+\}/g) ?? []).sort();
    for (const key of keys) {
      const zhLine = zh.match(new RegExp(`'${key}':\\s*'((?:[^'\\\\]|\\\\.)*)'`));
      const enLine = en.match(new RegExp(`'${key}':\\s*'((?:[^'\\\\]|\\\\.)*)'`));
      expect(zhLine, `zh ${key}`).not.toBeNull();
      expect(enLine, `en ${key}`).not.toBeNull();
      expect(placeholders(enLine![1]!), `en ${key}`).toEqual(placeholders(zhLine![1]!));
    }
    // 组件引用的 key 全部在词典里（反向：模板里出现的 rightPanel.okr* 都已登记）。
    const used = new Set<string>();
    for (const source of [root, section, pages, detail]) {
      for (const match of source.matchAll(/rightPanel\.okr[A-Za-z]+/g)) used.add(match[0]);
    }
    for (const key of used) expect(keys, key).toContain(key);
  });
});
