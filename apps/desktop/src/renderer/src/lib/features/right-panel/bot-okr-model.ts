import type { OkrGoal } from '@kepcup/shared';

/**
 * 右栏「任务」tab 顶部 OKR 区的纯逻辑（不依赖 Svelte / DOM，可单测）：
 * 排序、进度、创建表单里「每行一个关键结果」的拆分。
 */

/** 目标的完成进度：已完成关键结果数 / 关键结果总数（没有关键结果 = 0/0）。 */
export function okrProgress(goal: OkrGoal): { done: number; total: number } {
  let done = 0;
  for (const kr of goal.keyResults) if (kr.done) done += 1;
  return { done, total: goal.keyResults.length };
}

/** 目标排序：createdAt 倒序，同毫秒按 id 倒序（与 core `okr_goals_order` 一致）。 */
export function sortOkrGoals(goals: readonly OkrGoal[]): OkrGoal[] {
  return [...goals].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
  });
}

/** 把「每行一个关键结果」的文本拆成标题列表（去掉空行与首尾空白）。 */
export function parseKeyResultLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
