import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { startMockLlm, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat, rpc } from './helpers/create-bot';
import { rmHomeTolerant } from './helpers/home-cleanup';

/**
 * Bot detail Git tab:
 * - shown only when the conversation's bound workdir is a git repository;
 * - VS Code-like staged/changes groups with status letters;
 * - clicking a changed file opens the full-area diff detail page, back returns to
 *   the chat while the right panel stays on the Git tab.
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

function git(cwd: string, args: string[]): void {
  execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', ...args],
    { encoding: 'utf8' },
  );
}

test('git tab lists changes and opens a full diff detail view from a file row', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-git-tab-');
  const repo = mkdtempSync(path.join(tmpdir(), 'kepcup-e2e-git-repo-'));
  try {
    const { page } = session;
    await waitReady(page);
    const { conversationId } = await createBotAndOpenChat(page, 'Git 甲');

    git(repo, ['init', '-q', '-b', 'main']);
    writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);

    await rpc(page, 'workdirs.select', { conversationId, path: repo });
    writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    writeFileSync(path.join(repo, 'new file.txt'), 'hello untracked\n');
    writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
    git(repo, ['add', 'staged.txt']);

    await openRightPanel(page);
    const gitTab = page.locator('[data-testid="right-panel-tab-git"]');
    await expect(gitTab).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="right-panel-tabs"] button')).toHaveText([
      '详情',
      '组件',
      '任务',
      'Git',
      '便签',
      '文件夹',
    ]);
    await gitTab.click();
    await expect(gitTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-testid="bot-git-tab"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="bot-git-tab-branch"]')).toHaveText('main');
    await expect(page.locator('[data-testid="bot-git-tab-count-staged"]')).toHaveText('1');
    await expect(page.locator('[data-testid="bot-git-tab-count-changes"]')).toHaveText('2');
    await expect(page.locator('[data-testid="bot-git-tab-summary"]')).toContainText('3');

    const row = page
      .locator('[data-testid^="bot-git-tab-file-changes-"]')
      .filter({ hasText: 'a.txt' });
    await expect(row).toBeVisible();
    await expect(row.locator('[data-testid^="bot-git-tab-status-"]')).toHaveText('M');
    await row.click();

    await expect(page.locator('[data-testid="git-diff-view"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="git-diff-title"]')).toHaveText('a.txt');
    await expect(page.locator('[data-testid="git-diff-scope"]')).toHaveText('未暂存');
    await expect(page.locator('[data-testid="git-diff-loading"]')).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(page.locator('[data-testid="git-diff-content"] diffs-container')).toHaveCount(1);
    // Wide layout keeps the right panel visible next to the diff detail view.
    await expect(page.locator('[data-testid="right-panel"]')).toBeVisible();

    await page.locator('[data-testid="git-diff-back"]').click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="chat-view"]')).toBeVisible();
    await expect(gitTab).toHaveAttribute('aria-selected', 'true');

    // A staged row opens the staged scope.
    const stagedRow = page
      .locator('[data-testid^="bot-git-tab-file-staged-"]')
      .filter({ hasText: 'staged.txt' });
    await stagedRow.click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="git-diff-scope"]')).toHaveText('已暂存');
    await page.locator('[data-testid="git-diff-back"]').click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toHaveCount(0);
  } finally {
    await closeSession(session);
    rmSync(repo, { recursive: true, force: true });
  }
});
