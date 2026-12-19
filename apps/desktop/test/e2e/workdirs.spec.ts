import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { isTaskRequest, startMockLlm, step, viaTask, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat } from './helpers/create-bot';
import { openBotConfigMenu } from './helpers/bot-config-menu';
import { rmHomeTolerant } from './helpers/home-cleanup';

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
  return { ...launched, home, llm };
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

/** Forces the native directory picker to return `dir` (no real dialog in e2e). */
async function mockDirectoryPicker(app: ElectronApplication, dir: string): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
}

function makeWorkdirDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  return dir;
}

/** 工作目录在统一二级菜单的行里：展开右栏、回菜单、点行打开选择器。 */
async function openWorkdirSelector(page: Page): Promise<void> {
  if (!(await page.locator('[data-testid="right-panel"]').isVisible())) {
    await page.locator('[data-testid="right-panel-toggle"]').click();
  }
  // 先切到配置 tab 并回到菜单首页（工作目录是高频项，在配置页顶部）。
  await openBotConfigMenu(page);
  await page.locator('[data-testid="bot-config-row-workdir"]').click();
}

test('workdir selection, switching block while running; no changes card after writes', async () => {
  test.setTimeout(300_000);
  const session = await startSession('kepcup-e2e-workdir-');
  const { page, app, llm } = session;
  const workdir = makeWorkdirDir('kepcup-e2e-proj-');
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小项');

    // 单步绑定：配置行 → 系统对话框（已被 mock）→ 待确认的目录设置弹框（无移除按钮）→
    // 保存才正式绑定并落系统消息
    await mockDirectoryPicker(app, workdir);
    await openWorkdirSelector(page);
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).toBeVisible({
      timeout: 15_000,
    });
    // 首次绑定的待确认弹框没有上层管理弹框：不显示 `<` 返回按钮。
    await expect(page.locator('[data-testid="workdir-settings-back"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="workdir-remove"]')).toHaveCount(0);
    await page.locator('[data-testid="workdir-save"]').click();
    await expect(page.locator('[data-testid="bot-config-row-workdir"]')).toContainText(
      path.basename(workdir),
      { timeout: 15_000 },
    );
    await expect(
      page.locator('[data-testid="system-message"]').filter({ hasText: '工作目录已绑定' }),
    ).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).not.toBeVisible();

    // 左栏预览跟到工作目录通知自身文本（未读徽标亮着时不能停留在上一条消息）。
    // 绑定只落一条 workdir 通知（授权范围说明不再发消息）。
    await expect(
      page
        .locator('[data-testid^="conversation-item-"]', { hasText: '小项' })
        .first()
        .locator('[data-testid="conversation-preview"]'),
    ).toContainText('工作目录已绑定', { timeout: 15_000 });

    // 已绑定：再点配置行打开多目录管理列表（主目录徽标 / 设为主目录 / 添加其它目录），
    // 行内「设置」进入目录设置（含「移除当前目录」）；Escape 关闭设置。
    await openWorkdirSelector(page);
    await expect(page.locator('[data-testid="workdir-manager-dialog"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-testid="workdir-primary-badge"]')).toBeVisible();
    await page.locator('[data-testid="workdir-binding-settings"]').click();
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-testid="workdir-remove"]')).toBeVisible();
    await expect(page.locator('[data-testid="workdir-settings-back"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).not.toBeVisible();
    // 从管理弹框进入目录设置：Esc 关闭设置弹框后回到管理弹框，而不是整个关闭。
    await expect(page.locator('[data-testid="workdir-manager-dialog"]')).toBeVisible();

    // 左上角 `<` 返回按钮同样回到管理弹框。
    await page.locator('[data-testid="workdir-binding-settings"]').click();
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).toBeVisible({
      timeout: 15_000,
    });
    await page.locator('[data-testid="workdir-settings-back"]').click();
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="workdir-manager-dialog"]')).toBeVisible();

    // 「取消」同样回到管理弹框；管理弹框自己的取消才关闭整个流程。
    await page.locator('[data-testid="workdir-binding-settings"]').click();
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).toBeVisible({
      timeout: 15_000,
    });
    await page.locator('[data-testid="workdir-settings-cancel"]').click();
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="workdir-manager-dialog"]')).toBeVisible();
    await page.locator('[data-testid="workdir-manager-close"]').click();
    await expect(page.locator('[data-testid="workdir-manager-dialog"]')).not.toBeVisible();

    // 执行中禁用切换：挂起一个 run
    llm.script('mock-main', [step().hold().replyText('挂起中')]);
    await page.locator('[data-testid="composer-input"]').fill('占住执行');
    await page.locator('[data-testid="composer-input"]').press('ControlOrMeta+Enter');
    await expect(page.locator('[data-testid="run-status"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="bot-config-row-workdir"]')).toBeDisabled();
    await expect(page.locator('[data-testid="workdir-switch-blocked-hint"]')).toBeVisible();

    // 放行后恢复可用
    llm.releaseAll();
    await expect(page.locator('[data-testid="run-status"]')).not.toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="bot-config-row-workdir"]')).toBeEnabled();

    // 一次有改动的写任务：磁盘文件保留，对话中不再出现改动摘要卡 / diff / 回退。
    llm.script(
      'mock-main',
      viaTask({
        title: '写演示文件',
        taskSteps: [
          step().replyToolCall('write', { path: 'demo.txt', content: 'demo-content-v1' }),
          step().replyText('demo.txt 已写入'),
        ],
        relay: '写好了',
      }),
    );
    await page.locator('[data-testid="composer-input"]').fill('写一个文件');
    await page.locator('[data-testid="composer-input"]').press('ControlOrMeta+Enter');

    // 侧栏预览与消息气泡都带这句话：只认气泡。
    await expect(
      page.locator('[data-testid="bot-bubble"]').filter({ hasText: '写好了' }).first(),
    ).toBeVisible({ timeout: 120_000 });
    expect(existsSync(path.join(workdir, 'demo.txt'))).toBe(true);
    await expect(page.locator('[data-testid="run-changes-card"]')).toHaveCount(0);
    expect(readFileSync(path.join(workdir, 'README.md'), 'utf8')).toBe('# demo\n');
  } finally {
    rmSync(workdir, { recursive: true, force: true });
    await closeSession(session);
  }
});

// D140-1：写任务默认并行——同一 workdir 的两个对话写任务共享租约、各写各的
// 文件同时进行（不再有任务层的「等写域」排队）；独占只有外部智能体 / 宿主动作。
test('two write tasks from different conversations write their own files in parallel on one workdir (D140-1)', async () => {
  test.setTimeout(300_000);
  const session = await startSession('kepcup-e2e-parallel-');
  const { page, app, llm } = session;
  const workdir = makeWorkdirDir('kepcup-e2e-parallel-proj-');
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '甲');

    // 甲绑定工作目录，写一个文件后挂在工具调用上（任务保持执行中）。
    await mockDirectoryPicker(app, workdir);
    await openWorkdirSelector(page);
    // 待确认的目录设置弹框 → 保存正式绑定。
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).toBeVisible({
      timeout: 15_000,
    });
    await page.locator('[data-testid="workdir-save"]').click();
    await expect(
      page.locator('[data-testid="system-message"]').filter({ hasText: '工作目录已绑定' }),
    ).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).not.toBeVisible();

    const aHeld = step().hold().replyText('甲完成');
    llm.script(
      'mock-main',
      viaTask({
        title: '甲写一个',
        ack: '甲开始工作',
        taskSteps: [step().replyToolCall('write', { path: '甲.txt', content: 'from-a' }), aHeld],
      }),
    );
    await page.locator('[data-testid="composer-input"]').fill('开始工作');
    await page.locator('[data-testid="composer-input"]').press('ControlOrMeta+Enter');
    // 单任务的底部状态行已移除（2026-12 去重）：任务卡即状态。
    await expect(
      page.locator('[data-testid^="task-card-"]').filter({ hasText: '甲写一个' }),
    ).toBeVisible({ timeout: 30_000 });
    // 甲的任务写完后停在 hold 上（脚本随后替换为乙的）。
    await expect.poll(() => aHeld.consumed, { timeout: 30_000 }).toBe(true);

    // 乙：另一个对话绑定同一工作目录，写自己的文件——共享租约让它立刻开始，
    // 在甲还执行中时写完。
    // 系统对话框 mock 仍指向同一目录：重走单步绑定（同路径复用同一条 Workdir 记录）。
    await createBotAndOpenChat(page, '乙');
    await openWorkdirSelector(page);
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).toBeVisible({
      timeout: 15_000,
    });
    await page.locator('[data-testid="workdir-save"]').click();
    await expect(
      page.locator('[data-testid="system-message"]').filter({ hasText: '工作目录已绑定' }),
    ).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('[data-testid="workdir-settings-dialog"]')).not.toBeVisible();

    llm.script(
      'mock-main',
      viaTask({
        title: '乙也写一个',
        ack: '乙去写',
        taskSteps: [
          step().replyToolCall('write', { path: '乙.txt', content: 'from-b' }),
          step().replyText('乙.txt 已写入'),
        ],
        relay: '写完了',
      }),
    );
    await page.locator('[data-testid="composer-input"]').fill('也写一个');
    await page.locator('[data-testid="composer-input"]').press('ControlOrMeta+Enter');

    const bCard = page.locator('[data-testid^="task-card-"]').filter({ hasText: '乙也写一个' });
    await expect(bCard).toHaveAttribute('data-task-state', 'completed', { timeout: 60_000 });
    // D140-1：乙的文件在甲仍执行时已经落盘——真并行，没有「等写域」。
    expect(existsSync(path.join(workdir, '乙.txt'))).toBe(true);
    expect(readFileSync(path.join(workdir, '乙.txt'), 'utf8')).toBe('from-b');
    await expect(
      page.locator('[data-testid="bot-bubble"]').filter({ hasText: '写完了' }),
    ).toBeVisible({ timeout: 60_000 });

    // 回到甲的对话：任务仍在执行（没有被乙挡住），取消它 → 唤醒轮回复。
    await page.locator('[data-testid^="conversation-item-"]', { hasText: '甲' }).first().click();
    const aCard = page.locator('[data-testid^="task-card-"]').filter({ hasText: '甲写一个' });
    await expect(aCard).toHaveAttribute('data-task-state', 'running', { timeout: 30_000 });
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => !isTaskRequest(req) && req.lastUserText().includes('用户从任务卡主动取消'))
        .replyText('好，甲已停止'),
    ]);
    await aCard.locator('[data-testid="task-cancel"]').click();
    await expect(aCard).toHaveAttribute('data-task-state', 'cancelled', { timeout: 30_000 });
    await expect(
      page.locator('[data-testid="bot-bubble"]').filter({ hasText: '好，甲已停止' }),
    ).toBeVisible({ timeout: 30_000 });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
    await closeSession(session);
  }
});
