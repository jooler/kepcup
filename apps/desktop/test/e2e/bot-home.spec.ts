import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { startMockLlm, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat, rpc } from './helpers/create-bot';
import { createProjectViaUi } from './helpers/create-project';
import { rmHomeTolerant } from './helpers/home-cleanup';

/**
 * Bot Home 底层能力与右栏已移除的「文件夹」tab：
 * - 私聊右栏 tab 列表不含文件夹 tab，DOM 里也没有 bot-home-tab；
 * - 底层 Bot Home RPC 仍可用：写入后 bots.home.info 返回摘要，bots.home.clear 后回到空态；
 * - 非私聊（项目组）：右栏不存在，便签 tab 也不渲染（文件夹 tab 全局不再出现）。
 * 非私聊时「便签隐藏」的顺序由 panel-tab-persist.test.ts 的 visiblePanelTabs 用例钉住
 * （项目外壳不渲染 RightPanel）。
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

test('bot detail hides removed files tab while bot home RPC still works', async () => {
  test.setTimeout(120_000);
  const session = await startSession('kepcup-e2e-bot-home-');
  try {
    const { page } = session;
    await waitReady(page);
    const { botId } = await createBotAndOpenChat(page, '文件夹甲');

    await openRightPanel(page);
    // 私聊 tab 顺序：任务 / 组件 / 便签 / 配置（文件夹 tab 已移除；配置从原首位改名并移到末位）。
    expect(await panelTabIds(page)).toEqual([
      'right-panel-tab-tasks',
      'right-panel-tab-widgets',
      'right-panel-tab-notes',
      'right-panel-tab-detail',
    ]);
    await expect(page.locator('[data-testid="right-panel-tab-files"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="bot-home-tab"]')).toHaveCount(0);

    // 底层能力仍在：像 Bot 任务那样在 home 里写文件后，RPC 能读到摘要（20 B / 2 文件 / 2 条目）。
    await seedBotHome(session.home, botId);
    const info = await botHomeInfo(page, botId);
    expect(info.exists).toBe(true);
    expect(info.files).toBe(2);
    expect(info.bytes).toBe(20);
    expect(info.entries).toHaveLength(2);

    // RPC 清空：home 被重建为空目录。
    const cleared = (await rpc(page, 'bots.home.clear', {
      id: botId,
      confirm: true,
    })) as { ok: boolean; bytes: number; files: number };
    expect(cleared.ok).toBe(true);
    const after = await botHomeInfo(page, botId);
    expect(after.exists).toBe(true);
    expect(after.files).toBe(0);
    expect(after.bytes).toBe(0);
    expect(after.entries).toEqual([]);
  } finally {
    await closeSession(session);
  }
});

test('project conversations render no bot detail right panel or notes tab', async () => {
  test.setTimeout(120_000);
  const session = await startSession('kepcup-e2e-bot-home-project-');
  try {
    const { page } = session;
    await waitReady(page);
    await createBotAndOpenChat(page, '项目甲');
    await createBotAndOpenChat(page, '项目乙');
    await createProjectViaUi(page, '文件夹项目', ['项目甲', '项目乙']);

    // 项目组外壳接管详情与成员；右栏只服务单聊，因此便签 tab 不渲染（文件夹 tab 已移除）。
    await expect(page.locator('[data-testid="project-header"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="right-panel-toggle"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="right-panel"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="right-panel-tab-notes"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="right-panel-tab-files"]')).toHaveCount(0);
  } finally {
    await closeSession(session);
  }
});
