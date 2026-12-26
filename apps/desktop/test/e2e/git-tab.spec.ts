import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { startMockLlm, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat, rpc } from './helpers/create-bot';
import { rmHomeTolerant } from './helpers/home-cleanup';

/**
 * Bot detail Git tab (VS Code Source Control look):
 * - shown only when the conversation's bound workdir is a git repository;
 * - Changes view: commit input + Commit button, groups and hover actions;
 * - clicking a changed file opens the full-area diff detail page, back returns
 *   to the chat while the right panel stays on the Git tab;
 * - local stage / unstage / commit flows (staged commit and smart-commit dialog);
 * - Graph view: lanes + refs, click commit expands changed files, clicking a
 *   commit file opens that commit's diff in the main area.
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

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', ...args],
    { encoding: 'utf8' },
  );
}

test('git tab lists changes, commits, shows graph and opens diffs', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-git-tab-');
  const repo = mkdtempSync(path.join(tmpdir(), 'kepcup-e2e-git-repo-'));
  try {
    const { page } = session;
    await waitReady(page);
    const { conversationId } = await createBotAndOpenChat(page, 'Git 甲');

    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'fixture']);
    git(repo, ['config', 'user.email', 'fixture@localhost']);
    writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init commit']);
    writeFileSync(path.join(repo, 'b.txt'), 'base\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'feat: graph fixture']);
    git(repo, ['tag', 'v0.1']);

    await rpc(page, 'workdirs.select', { conversationId, path: repo });
    writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    writeFileSync(path.join(repo, 'new file.txt'), 'hello untracked\n');
    writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
    git(repo, ['add', 'staged.txt']);

    await openRightPanel(page);
    const gitTab = page.locator('[data-testid="right-panel-tab-git"]');
    await expect(gitTab).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="right-panel-tabs"] button')).toHaveText([
      '任务',
      '组件',
      'Git',
      '便签',
      '配置',
    ]);
    await gitTab.click();
    await expect(gitTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-testid="bot-git-tab"]')).toBeVisible({ timeout: 15_000 });

    // Commit input placeholder follows VS Code rules (branch name + Cmd/Ctrl hint).
    const commitInput = page.locator('[data-testid="bot-git-tab-commit-input"]');
    await expect(commitInput).toHaveAttribute('placeholder', /提交到 "main"/);
    await expect(page.locator('[data-testid="bot-git-tab-summary"]')).toContainText('main');
    await expect(page.locator('[data-testid="bot-git-tab-count-staged"]')).toHaveText('1');
    await expect(page.locator('[data-testid="bot-git-tab-count-changes"]')).toHaveText('2');

    // Graph view loads with commit history and refs (current branch + tag).
    const graph = page.locator('[data-testid="bot-git-graph"]');
    await expect(graph.locator('[data-testid="bot-git-graph-list"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(graph.locator('[data-testid="bot-git-graph-list"]')).toContainText(
      'feat: graph fixture',
    );
    await expect(graph.locator('[data-testid="bot-git-graph-ref-local-current"]')).toHaveText(
      /main/,
    );
    await expect(graph.locator('[data-testid="bot-git-graph-ref-tag"]')).toContainText('v0.1');

    const graphContainer = page.locator('[data-testid="bot-git-tab-graph-container"]');
    const changesView = page.locator('[data-testid="bot-git-tab-changes-view"]');
    const gitTabRoot = page.locator('[data-testid="bot-git-tab"]');

    // Dragging the separator above the Graph resizes the Graph pane height.
    const initialGraphBox = await graphContainer.boundingBox();
    const resizeHandle = page.locator('[data-testid="bot-git-tab-graph-resize-handle"]');
    const handleBox = await resizeHandle.boundingBox();
    expect(initialGraphBox).not.toBeNull();
    expect(handleBox).not.toBeNull();
    const handleX = handleBox!.x + handleBox!.width / 2;
    const handleY = handleBox!.y + handleBox!.height / 2;
    await page.mouse.move(handleX, handleY);
    await page.mouse.down();
    await page.mouse.move(handleX, handleY - 60, { steps: 4 });
    await page.mouse.up();
    const resizedGraphBox = await graphContainer.boundingBox();
    expect(resizedGraphBox).not.toBeNull();
    expect(resizedGraphBox!.height).toBeGreaterThan(initialGraphBox!.height + 48);

    // Collapsing a Changes group only hides its own rows: the Graph pane keeps
    // its exact height and remains mounted with its state.
    const changesGroupToggle = page.locator('[data-testid="bot-git-tab-toggle-changes"]');
    await changesGroupToggle.click();
    await expect(page.locator('[data-testid^="bot-git-tab-file-changes-"]')).toHaveCount(0);
    const graphBoxWhileGroupCollapsed = await graphContainer.boundingBox();
    expect(graphBoxWhileGroupCollapsed!.height).toBeCloseTo(resizedGraphBox!.height, 0);
    await changesGroupToggle.click();
    await expect(page.locator('[data-testid^="bot-git-tab-file-changes-"]').first()).toBeVisible();

    // Collapsing Graph shrinks it to its title bar pinned to the bottom and gives
    // the remaining space to Changes; expanding restores the dragged height.
    const graphToggle = graph.locator('[data-testid="bot-git-graph-toggle"]');
    await graphToggle.click();
    await expect(page.locator('[data-testid="bot-git-graph-body"]')).toHaveCount(0);
    const rootBox = await gitTabRoot.boundingBox();
    const collapsedGraphBox = await graphContainer.boundingBox();
    const changesBox = await changesView.boundingBox();
    expect(rootBox).not.toBeNull();
    expect(collapsedGraphBox).not.toBeNull();
    expect(changesBox).not.toBeNull();
    expect(collapsedGraphBox!.height).toBeLessThanOrEqual(34);
    expect(collapsedGraphBox!.height).toBeGreaterThanOrEqual(30);
    expect(
      Math.abs(collapsedGraphBox!.y + collapsedGraphBox!.height - (rootBox!.y + rootBox!.height)),
    ).toBeLessThanOrEqual(1);
    expect(Math.abs(changesBox!.y + changesBox!.height - collapsedGraphBox!.y)).toBeLessThanOrEqual(
      1,
    );
    await graphToggle.click();
    const restoredGraphBox = await graphContainer.boundingBox();
    expect(restoredGraphBox).not.toBeNull();
    expect(restoredGraphBox!.height).toBeCloseTo(resizedGraphBox!.height, 0);
    await expect(graph.locator('[data-testid="bot-git-graph-list"]')).toBeVisible();

    // Clicking the empty space in the Graph title row toggles collapse just like
    // the Changes group headers (icon + text + remaining row space).
    const graphLabelBox = await graphToggle.locator('span').last().boundingBox();
    const graphFilterBox = await graph
      .locator('[data-testid="bot-git-graph-filter"]')
      .boundingBox();
    expect(graphLabelBox).not.toBeNull();
    expect(graphFilterBox).not.toBeNull();
    const graphBlankX = (graphLabelBox!.x + graphLabelBox!.width + graphFilterBox!.x) / 2;
    const graphHeaderCenterY = async (): Promise<number> => {
      const box = await graph.locator('[data-testid="bot-git-graph-header"]').boundingBox();
      expect(box).not.toBeNull();
      return box!.y + box!.height / 2;
    };
    await page.mouse.click(graphBlankX, await graphHeaderCenterY());
    await expect(page.locator('[data-testid="bot-git-graph-body"]')).toHaveCount(0);
    // Collapsing moves the title bar to the bottom of the tab; re-read its position.
    await page.mouse.click(graphBlankX, await graphHeaderCenterY());
    await expect(graph.locator('[data-testid="bot-git-graph-list"]')).toBeVisible();

    // Commit draft survives switching away and back (shared per conversation + workdir state).
    await commitInput.fill('draft survives tab switch');
    await page.locator('[data-testid="right-panel-tab-detail"]').click();
    await expect(commitInput).toHaveCount(0);
    await gitTab.click();
    const restoredInput = page.locator('[data-testid="bot-git-tab-commit-input"]');
    await expect(restoredInput).toHaveValue('draft survives tab switch');
    await restoredInput.fill('');

    // Clicking a changed file opens the full-area diff detail view; the wide
    // layout keeps the right panel visible next to it.
    const row = page
      .locator('[data-testid^="bot-git-tab-file-changes-"]')
      .filter({ hasText: 'a.txt' });
    await expect(row).toBeVisible();
    await expect(row.locator('[data-testid$="-status"]')).toHaveText('M');
    await row.click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="git-diff-title"]')).toHaveText('a.txt');
    await expect(page.locator('[data-testid="git-diff-scope"]')).toHaveText('未暂存');
    await expect(page.locator('[data-testid="git-diff-loading"]')).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(
      page.locator('[data-testid="git-diff-content"] diffs-container').first(),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="git-diff-content"]')).toContainText('two', {
      timeout: 15_000,
    });
    await expect(page.locator('[data-testid="right-panel"]')).toBeVisible();
    await page.locator('[data-testid="git-diff-back"]').click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="chat-view"]')).toBeVisible();
    await expect(gitTab).toHaveAttribute('aria-selected', 'true');

    const stagedRow = page
      .locator('[data-testid^="bot-git-tab-file-staged-"]')
      .filter({ hasText: 'staged.txt' });
    await stagedRow.click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="git-diff-scope"]')).toHaveText('已暂存');
    await expect(page.locator('[data-testid="git-diff-content"]')).toContainText('staged', {
      timeout: 15_000,
    });
    await page.locator('[data-testid="git-diff-back"]').click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toHaveCount(0);

    // Hover actions: stage an untracked file, then unstage it again.
    const untrackedRow = page
      .locator('[data-testid^="bot-git-tab-file-changes-"]')
      .filter({ hasText: 'new file.txt' });
    await untrackedRow.hover();
    await untrackedRow.locator('[data-testid="bot-git-tab-action-stage"]').click();
    await expect(page.locator('[data-testid="bot-git-tab-count-staged"]')).toHaveText('2');
    await expect(page.locator('[data-testid="bot-git-tab-count-changes"]')).toHaveText('1');

    const stagedNewRow = page
      .locator('[data-testid^="bot-git-tab-file-staged-"]')
      .filter({ hasText: 'new file.txt' });
    await stagedNewRow.hover();
    await stagedNewRow.locator('[data-testid="bot-git-tab-action-unstage"]').click();
    await expect(page.locator('[data-testid="bot-git-tab-count-staged"]')).toHaveText('1');
    await expect(page.locator('[data-testid="bot-git-tab-count-changes"]')).toHaveText('2');

    // Commit staged changes: input clears, new commit appears in Graph.
    await commitInput.fill('feat: commit staged');
    const commitButton = page.locator('[data-testid="bot-git-tab-commit"]');
    await expect(commitButton).toBeEnabled();
    await commitButton.click();
    await expect(commitInput).toHaveValue('');
    await expect(page.locator('[data-testid="bot-git-tab-section-staged"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="bot-git-tab-count-changes"]')).toHaveText('2');
    expect(git(repo, ['log', '-1', '--pretty=%s']).trim()).toBe('feat: commit staged');
    await expect(graph.locator('[data-testid="bot-git-graph-list"]')).toContainText(
      'feat: commit staged',
    );

    // No staged changes → smart commit confirmation dialog (VS Code behavior).
    await commitInput.fill('chore: commit all');
    await commitButton.click();
    const dialog = page.locator('[data-testid="bot-git-tab-no-staged-dialog"]');
    await expect(dialog).toBeVisible();
    await page.locator('[data-testid="bot-git-tab-no-staged-confirm"]').click();
    await expect(dialog).toHaveCount(0);
    await expect(commitInput).toHaveValue('');
    await expect(page.locator('[data-testid="bot-git-tab-section-changes"]')).toHaveCount(0);
    expect(git(repo, ['log', '-1', '--pretty=%s']).trim()).toBe('chore: commit all');
    await expect(graph.locator('[data-testid="bot-git-graph-list"]')).toContainText(
      'chore: commit all',
    );

    // Discard requires a confirmation dialog and restores the tracked file.
    writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
    await page.locator('[data-testid="bot-git-tab-refresh"]').click();
    const discardRow = page
      .locator('[data-testid^="bot-git-tab-file-changes-"]')
      .filter({ hasText: 'a.txt' });
    await expect(discardRow).toBeVisible({ timeout: 15_000 });
    await discardRow.hover();
    await discardRow.locator('[data-testid="bot-git-tab-action-discard"]').click();
    const discardDialog = page.locator('[data-testid="bot-git-tab-discard-dialog"]');
    await expect(discardDialog).toBeVisible();
    await expect(page.locator('[data-testid="bot-git-tab-discard-body"]')).toContainText('a.txt');
    await page.locator('[data-testid="bot-git-tab-discard-confirm"]').click();
    await expect(discardDialog).toHaveCount(0);
    await expect(page.locator('[data-testid="bot-git-tab-section-changes"]')).toHaveCount(0);
    expect(readFileSync(path.join(repo, 'a.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe(
      'one\ntwo\n',
    );

    // Expand the newest commit in Graph and open one changed file's commit diff.
    const commitRow = graph
      .locator('[data-testid^="bot-git-graph-commit-"]')
      .filter({ hasText: 'chore: commit all' })
      .first();
    await commitRow.click();
    const commitFiles = commitRow
      .locator('[data-testid^="bot-git-graph-files-"]')
      .filter({ has: page.locator('[data-testid^="bot-git-graph-file-"]') });
    await expect(commitFiles).toBeVisible({ timeout: 15_000 });
    const commitFileRow = commitFiles
      .locator('[data-testid^="bot-git-graph-file-"]')
      .filter({ hasText: 'a.txt' });
    await expect(commitFileRow).toBeVisible();
    await commitFileRow.click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="git-diff-view"]')).toHaveAttribute(
      'data-kind',
      'commit',
    );
    await expect(page.locator('[data-testid="git-diff-scope"]')).toContainText('提交');
    await expect(page.locator('[data-testid="git-diff-loading"]')).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(page.locator('[data-testid="git-diff-content"]')).toContainText('two', {
      timeout: 15_000,
    });
    await page.locator('[data-testid="git-diff-back"]').click();
    await expect(page.locator('[data-testid="git-diff-view"]')).toHaveCount(0);
  } finally {
    await closeSession(session);
    rmSync(repo, { recursive: true, force: true });
  }
});
