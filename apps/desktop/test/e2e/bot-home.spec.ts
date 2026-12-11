import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { startMockLlm, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat, rpc } from './helpers/create-bot';
import { createProjectViaUi } from './helpers/create-project';
import { rmHomeTolerant } from './helpers/home-cleanup';

/**
 * D154 Bot 详情「文件夹」tab：
 * - 新 Bot 创建即有空 home：路径 / 空状态 / 打开目录（桌面，不实际点击）；
 * - 外部写入文件后刷新：摘要占用、文件数与顶层条目；
 * - 清空：二次确认（不影响工作目录 / 对话 / 记忆）→ RPC 清空 → 列表回到空态；
 * - 非私聊（项目组）：右栏不存在，便签 / 文件夹 tab 都不渲染。
 * 非私聊时「便签隐藏、文件夹第 4 项」的顺序由 panel-tab-persist.test.ts 的
 * visiblePanelTabs 用例钉住（项目外壳不渲染 RightPanel）。
 */

interface Session {
  app: ElectronApplication;
  page: Page;
  home: string;
  llm: MockLlmServer;
}

async function startSession(prefix: string): Promise<Session> {
  const llm = await startMockLlm();
  const home = await mkdtemp(path.join(tmpdir(), prefix));
  const app = await _electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      KEPCUP_HOME: home,
      NODE_ENV: 'test',
      KEPCUP_KEYSTORE: 'file',
      KEPCUP_ONBOARDING: 'off',
      KEPCUP_FILE_KEYSTORE_PATH: path.join(home, '.test-master-key'),
      KEPCUP_MOCK_LLM_URL: llm.url,
    },
  });
  const page = await app.firstWindow();
  return { app, page, home, llm };
}

async function closeSession(session: Session): Promise<void> {
  await session.app.close();
  await session.llm.stop();
  await rmHomeTolerant(session.home);
}

async function waitReady(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="app-shell"]')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="ping-result"]')).toContainText('ping ✓', {
    timeout: 60_000,
  });
  await expect(
    page
      .locator('[data-testid="chat-view"]')
      .or(page.locator('[data-testid="start-chat-panel"]'))
      .or(page.locator('[data-testid="onboarding"]')),
  ).toBeVisible({ timeout: 60_000 });
  const backdrop = page.locator('[data-testid="start-chat-backdrop"]');
  if (await backdrop.isVisible()) await backdrop.click({ timeout: 2_000 }).catch(() => {});
}

async function openRightPanel(page: Page): Promise<void> {
  if (!(await page.locator('[data-testid="right-panel"]').isVisible())) {
    await page.locator('[data-testid="right-panel-toggle"]').click();
  }
  await expect(page.locator('[data-testid="right-panel"]')).toBeVisible({ timeout: 15_000 });
}

/** Tab ids in DOM order (exact order + presence, not just labels). */
async function panelTabIds(page: Page): Promise<string[]> {
  return page
    .locator('[data-testid="right-panel-tabs"] button')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') ?? ''));
}

/** Writes a home the way a bot task would (canonical path: core compares realpath). */
async function seedBotHome(home: string, botId: string): Promise<void> {
  const canonicalHome = await realpath(home);
  const botHome = path.join(canonicalHome, 'bots', botId, 'home');
  await mkdir(path.join(botHome, 'sub'), { recursive: true });
  await writeFile(path.join(botHome, 'notes.txt'), 'hello bot home');
  await writeFile(path.join(botHome, 'sub', 'inner.txt'), 'nested');
}

async function botHomeInfo(
  page: Page,
  botId: string,
): Promise<{ exists: boolean; bytes: number; files: number; entries: Array<{ name: string }> }> {
  return (await rpc(page, 'bots.home.info', { id: botId })) as {
    exists: boolean;
    bytes: number;
    files: number;
    entries: Array<{ name: string }>;
  };
}

test('bot folder tab shows path / empty state, entries after refresh, and clears after confirmation', async () => {
  test.setTimeout(120_000);
  const session = await startSession('kepcup-e2e-bot-home-');
  try {
    const { page } = session;
    await waitReady(page);
    const { botId } = await createBotAndOpenChat(page, '文件夹甲');

    await openRightPanel(page);
    // 私聊 tab 顺序：详情 / 组件 / 任务 / 便签 / 文件夹。
    expect(await panelTabIds(page)).toEqual([
      'right-panel-tab-detail',
      'right-panel-tab-widgets',
      'right-panel-tab-tasks',
      'right-panel-tab-notes',
      'right-panel-tab-files',
    ]);
    const filesTab = page.locator('[data-testid="right-panel-tab-files"]');
    await filesTab.click();
    await expect(filesTab).toHaveAttribute('aria-selected', 'true');

    await expect(page.locator('[data-testid="bot-home-tab"]')).toBeVisible();
    // D154 补充 3：新 Bot 创建即有空 home，tab 显示推导出的完整路径与空状态。
    await expect(page.locator('[data-testid="bot-home-path"]')).toContainText(
      new RegExp(`bots[/\\\\]${botId}[/\\\\]home`),
    );
    await expect(page.locator('[data-testid="bot-home-empty"]')).toBeVisible();
    // 桌面端点提供「打开目录」；不实际点击（会拉起系统文件管理器）。
    await expect(page.locator('[data-testid="bot-home-open"]')).toBeVisible();
    await expect(page.locator('[data-testid="bot-home-refresh"]')).toBeVisible();

    // 像 Bot 任务那样在 home 里写文件（20 B / 2 个文件 / 2 个顶层条目）。
    await seedBotHome(session.home, botId);
    await page.locator('[data-testid="bot-home-refresh"]').click();
    await expect(page.locator('[data-testid="bot-home-files"]')).toHaveText('2', {
      timeout: 15_000,
    });
    await expect(page.locator('[data-testid="bot-home-size"]')).toHaveText('20 B');
    await expect(page.locator('[data-testid="bot-home-entry"]')).toHaveCount(2);
    const notesRow = page
      .locator('[data-testid="bot-home-entry"]')
      .filter({ hasText: 'notes.txt' });
    // 条目大小是文件自身的字节数（14 B），摘要 20 B 含子目录里的 inner.txt。
    await expect(notesRow).toContainText('14 B');
    const subRow = page.locator('[data-testid="bot-home-entry"]').filter({ hasText: 'sub' });
    // 目录大小显示 —，不递归展示内部文件。
    await expect(subRow).toContainText('—');

    // 清空先弹二次确认，文案明确不影响工作目录 / 对话 / 记忆。
    await page.locator('[data-testid="bot-home-clear"]').click();
    const dialog = page.locator('[data-testid="bot-home-clear-dialog"]');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="bot-home-clear-body"]')).toContainText(
      '不影响工作目录、对话与记忆',
    );
    await page.locator('[data-testid="bot-home-clear-confirm"]').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // RPC 清空成功：home 被重建为空目录，列表回到空态。
    await expect(page.locator('[data-testid="bot-home-entry"]')).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(page.locator('[data-testid="bot-home-empty"]')).toBeVisible();
    const after = await botHomeInfo(page, botId);
    expect(after.exists).toBe(true);
    expect(after.files).toBe(0);
    expect(after.bytes).toBe(0);
    expect(after.entries).toEqual([]);
  } finally {
    await closeSession(session);
  }
});

test('project conversations render no bot detail right panel or notes / files tabs', async () => {
  test.setTimeout(120_000);
  const session = await startSession('kepcup-e2e-bot-home-project-');
  try {
    const { page } = session;
    await waitReady(page);
    await createBotAndOpenChat(page, '项目甲');
    await createBotAndOpenChat(page, '项目乙');
    await createProjectViaUi(page, '文件夹项目', ['项目甲', '项目乙']);

    // 项目组外壳接管详情与成员；右栏只服务单聊，因此便签 / 文件夹 tab 不渲染。
    await expect(page.locator('[data-testid="project-header"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="right-panel-toggle"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="right-panel"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="right-panel-tab-notes"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="right-panel-tab-files"]')).toHaveCount(0);
  } finally {
    await closeSession(session);
  }
});
