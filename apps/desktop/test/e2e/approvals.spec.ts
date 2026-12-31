import { mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { startMockLlm, step, viaTask, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat } from './helpers/create-bot';
import { openBotConfigDetails } from './helpers/bot-config-menu';
import { rmHomeTolerant } from './helpers/home-cleanup';

/**
 * D75: conversation turns never wait on the user — an out-of-scope write fails
 * fast there and access approvals happen in tasks (修复批 D M4). Design 13:
 * ordinary reads outside the workspace are allowed; a write still raises the
 * card. The turn starts a write task, the task's write raises the approval,
 * its result wakes a turn that relays it (`relay`, the visible reply).
 */
function writeOutsideInTask(target: string, relay: string) {
  return viaTask({
    title: '写外部文件',
    writes: true,
    // The ack must not contain `relay`: the tests wait for the relay bubble.
    ack: '好的，我去写',
    taskSteps: [
      step().replyToolCall('write', { path: target, content: 'e2e-external-content' }),
      step().replyText('文件已写好'),
    ],
    relay,
  });
}

/** A real file outside every workspace (write tools must reach the gateway). */
function externalFile(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const file = path.join(dir, 'note.txt');
  writeFileSync(file, 'e2e-external-content');
  return file;
}

interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  home: string;
}

async function launchApp(options: { home: string; llmUrl: string }): Promise<LaunchedApp> {
  const app = await _electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      KEPCUP_HOME: options.home,
      NODE_ENV: 'test',
      KEPCUP_KEYSTORE: 'file',
      // P13-B e2e seam: 非引导用例不出现首启向导（packaged 产物恒为 on）。
      KEPCUP_ONBOARDING: 'off',
      KEPCUP_FILE_KEYSTORE_PATH: path.join(options.home, '.test-master-key'),
      KEPCUP_MOCK_LLM_URL: options.llmUrl,
    },
  });
  const page = await app.firstWindow();
  return { app, page, home: options.home };
}

interface Session {
  app: ElectronApplication;
  page: Page;
  home: string;
  llm: MockLlmServer;
}

async function startSession(prefix: string): Promise<Session> {
  const llm = await startMockLlm();
  const home = await mkdtemp(path.join(tmpdir(), prefix));
  const launched = await launchApp({ home, llmUrl: llm.url });
  return { ...launched, llm };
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
  // 等启动恢复收尾：chat-view（恢复了对话）/ 空态引导面板 / 首启向导三者
  // 之一都只在 bootstrap 完成后出现。ping ✓ 早于 bootstrap 结束，慢机器上
  // 直接往下走会与异步尾巴竞态。「+」面板的全屏 backdrop 会拦截后续一切
  // 点击，收尾后确保它已收起（面板只开一次，收掉后不会再出现）。
  await expect(
    page
      .locator('[data-testid="chat-view"]')
      .or(page.locator('[data-testid="start-chat-panel"]'))
      .or(page.locator('[data-testid="onboarding"]')),
  ).toBeVisible({ timeout: 60_000 });
  const startBackdrop = page.locator('[data-testid="start-chat-backdrop"]');
  if (await startBackdrop.isVisible()) {
    // 可能有更高层的模态（如首启沙箱准备向导）盖住 backdrop：收不掉就交给
    // 各测试自己的既有处理（它们大多自带 try-click 收尾），不在这里硬等。
    await startBackdrop.click({ timeout: 2_000 }).catch(() => {});
  }
}

test('access approval card appears above the composer and leaves the transcript', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-approval-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小授');

    const target = externalFile('kepcup-e2e-external-');
    llm.script('mock-main', writeOutsideInTask(target, '读完了'));

    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('读一下外部文件');
    await composer.press('ControlOrMeta+Enter');

    // The interactive card appears above the composer (dock) with focus.
    const card = page.locator('[data-testid^="approval-card-"]');
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toBeFocused();

    // 键盘操作：三档时长（1 仅这一次 / 2 本任务内 / 3 本对话内），按 3 选择
    // 「本对话内一直允许」，Enter 批准。
    await card.press('3');
    await card.press('Enter');

    // The popup goes away. The transcript does not keep a folded record.
    await expect(card).toBeHidden({ timeout: 60_000 });
    await expect(page.locator('[data-testid^="approval-record-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="chat-view"]').getByText('读完了')).toBeVisible({
      timeout: 60_000,
    });

    // 右栏授权标签显示该授权并可撤销（右栏默认收起，先经顶部药丸展开）。
    if (!(await page.locator('[data-testid="right-panel"]').isVisible())) {
      await page.locator('[data-testid="right-panel-toggle"]').click();
    }
    // 授权详情在「配置」首页的「详情」二级页面里：先进入详情页再点「有效授权」行。
    await openBotConfigDetails(page);
    await page.locator('[data-testid="bot-menu-row-access"]').click();
    const grantItem = page.locator('[data-testid^="grant-item-"]');
    await expect(grantItem).toBeVisible({ timeout: 15_000 });
    await grantItem.locator('[data-testid^="grant-revoke-"]').click();
    await expect(page.locator('[data-testid="grants-empty"]')).toBeVisible({ timeout: 15_000 });
  } finally {
    await closeSession(session);
  }
});

test('left sidebar shows the pending marker while an approval waits; Esc denies', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-pending-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小待');

    const target = externalFile('kepcup-e2e-pending-');
    llm.script('mock-main', writeOutsideInTask(target, '被拒了就算了'));

    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('读外部');
    await composer.press('ControlOrMeta+Enter');

    const card = page.locator('[data-testid^="approval-card-"]');
    await expect(card).toBeVisible({ timeout: 60_000 });

    // 左栏对话项出现「有待确认」标记。
    await expect(page.locator('[data-testid="pending-badge"]').first()).toBeVisible({
      timeout: 15_000,
    });

    // Esc 拒绝；弹出卡片消失，对话里不留记录，任务继续完成，结果由对话轮转述。
    await card.press('Escape');
    await expect(card).toBeHidden({ timeout: 60_000 });
    await expect(page.locator('[data-testid^="approval-record-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="chat-view"]').getByText('被拒了就算了')).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.locator('[data-testid="pending-badge"]')).toBeHidden();
  } finally {
    await closeSession(session);
  }
});

test('bypass mode: enable dialog requires the risk checkbox; non-blacklisted writes auto-approve; blacklisted commands are refused with a reason', async () => {
  test.setTimeout(240_000);
  const session = await startSession('kepcup-e2e-bypass-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小控');

    // 对话头部的权限级别入口：切到完全控制（黑名单模式），升档必须勾选风险确认。
    const menu = page.locator('[data-testid="permission-mode-menu"]');
    await expect(menu).toHaveAttribute('data-mode', 'manual', { timeout: 15_000 });
    await menu.click();
    await page.locator('[data-testid="permission-mode-item-bypass"]').click();
    const dialog = page.locator('[data-testid="permission-mode-dialog"]');
    await expect(dialog).toBeVisible();
    const confirm = page.locator('[data-testid="permission-mode-confirm"]');
    await expect(confirm).toBeDisabled();
    await page.locator('[data-testid="permission-mode-acknowledge"]').click();
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(menu).toHaveAttribute('data-mode', 'bypass', { timeout: 15_000 });

    // 非黑名单操作直接放行：任务里越界写文件不弹卡，折叠记录标注自动批准。
    const target = externalFile('kepcup-e2e-bypass-');
    llm.script('mock-main', writeOutsideInTask(target, '自动批准了'));
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('写外部文件');
    await composer.press('ControlOrMeta+Enter');
    await expect(page.locator('[data-testid="chat-view"]').getByText('自动批准了')).toBeVisible({
      timeout: 120_000,
    });
    const autoRecord = page.locator('[data-testid^="approval-record-"]');
    await expect(autoRecord).toHaveCount(1);
    await expect(autoRecord).toHaveAttribute('data-approval-status', 'approved');
    await expect(autoRecord).toContainText('自动批准');
    await expect(page.locator('[data-testid^="approval-card-"]')).toHaveCount(0);

    // 黑名单命令直接拒绝并带回拒绝原因（不弹卡）。
    llm.script(
      'mock-main',
      viaTask({
        title: '跑黑名单命令',
        writes: false,
        ack: '好的，我去跑',
        taskSteps: [
          step().replyToolCall('bash', { command: 'rm -rf /' }),
          step().replyText('命令被拒绝'),
        ],
        relay: '被安全策略拒绝了',
      }),
    );
    await composer.fill('删根目录');
    await composer.press('ControlOrMeta+Enter');
    await expect(
      page.locator('[data-testid="chat-view"]').getByText('被安全策略拒绝了'),
    ).toBeVisible({ timeout: 120_000 });
    await expect(page.locator('[data-testid^="approval-card-"]')).toHaveCount(0);
  } finally {
    await closeSession(session);
  }
});
