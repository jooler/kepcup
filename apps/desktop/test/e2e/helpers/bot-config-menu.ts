import { expect, type Locator, type Page } from '@playwright/test';

type Root = Page | Locator;

/**
 * 切到右栏 Bot 详情的「配置」tab 并回到配置首页（已在首页也安全）。
 * 右栏默认停在第一个 tab（任务），配置 tab 位于末位；若正在某个详情页则逐级
 * 返回首页（从「详情」二级页下钻的详情返回先回二级页，再返回配置首页）。
 */
export async function openBotConfigMenu(root: Root): Promise<void> {
  await root.locator('[data-testid="right-panel-tab-detail"]').click();
  const back = root.locator('[data-testid="bot-detail-back"]');
  const homeRow = root.locator('[data-testid="bot-menu-row-details"]');
  for (let step = 0; step < 3 && !(await homeRow.isVisible()); step += 1) {
    if (!(await back.isVisible())) break;
    await back.click();
    await expect(homeRow)
      .toBeVisible({ timeout: 3_000 })
      .catch(() => undefined);
  }
  await expect(root.locator('[data-testid="bot-menu"]')).toBeVisible();
  await expect(homeRow).toBeVisible();
}

/**
 * 进入「配置」首页的「详情」二级页面：人设 / 记忆 / Skills / Wiki / 定时任务 /
 * 监控 / 安全与授权 / 移除员工都在这个二级页面里。
 */
export async function openBotConfigDetails(root: Root): Promise<void> {
  await openBotConfigMenu(root);
  await root.locator('[data-testid="bot-menu-row-details"]').click();
  await expect(root.locator('[data-testid="bot-menu-details"]')).toBeVisible();
}
