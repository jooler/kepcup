import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { startMockLlm, step, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat, rpc } from './helpers/create-bot';
import { rmHomeTolerant } from './helpers/home-cleanup';

interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  home: string;
}

async function launchApp(options: {
  home: string;
  llmUrl: string;
  keystore?: 'memory' | 'file';
}): Promise<LaunchedApp> {
  const app = await _electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      KEPCUP_HOME: options.home,
      NODE_ENV: 'test',
      KEPCUP_KEYSTORE: options.keystore ?? 'file',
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

/**
 * 「+」面板的自动展开是启动恢复（bootstrap）的异步尾巴，可能落在测试早期
 * 交互之后；其全屏 backdrop 会拦截后续点击，关键交互前确保它已收起。
 */
async function ensureStartPanelClosed(page: Page): Promise<void> {
  const backdrop = page.locator('[data-testid="start-chat-backdrop"]');
  if (await backdrop.isVisible()) await backdrop.click();
  await expect(backdrop).toHaveCount(0);
}

test('direct send: Enter sends immediately, Cmd+Enter too, reply works', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-draft-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小艾');

    const composer = page.locator('[data-testid="composer-input"]');

    // No messages yet: the composer floats centered; the dock moves to the
    // bottom once the first message exists.
    await expect(page.locator('[data-testid="composer-dock"]')).toHaveAttribute(
      'data-centered',
      'true',
    );

    llm.script('mock-main', [step().replyText('收到，看到了')]);
    await composer.fill('第一条消息');
    await composer.press('Enter');

    await expect(page.locator('[data-testid="user-bubble"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('[data-testid="user-bubble"]').first()).toContainText('第一条消息');
    await expect(composer).toHaveText('');
    await expect(page.locator('[data-testid="composer-dock"]')).toHaveAttribute(
      'data-centered',
      'false',
    );
    await expect(page.locator('[data-testid="bot-bubble"]').first()).toContainText('收到，看到了', {
      timeout: 30_000,
    });

    // Cmd/Ctrl+Enter sends the current input immediately as well.
    llm.script('mock-main', [step().replyText('好的，第二条也收到')]);
    await composer.fill('再来一条');
    await composer.press('Meta+Enter');
    await expect(page.locator('[data-testid="user-bubble"]')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator('[data-testid="bot-bubble"]').nth(1)).toContainText(
      '好的，第二条也收到',
      {
        timeout: 30_000,
      },
    );
  } finally {
    await closeSession(session);
  }
});

test('conversation ask_user is a message-list entry (not a modal) and answers in place', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-chat-question-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小问答');

    llm.script('mock-main', [
      step().replyToolCall('ask_user', { question: '选哪个方案？', options: ['A 方案', 'B 方案'] }),
      step()
        .expect((req) => req.lastUserText().includes('B 方案'))
        .replyText('按 B 方案处理'),
    ]);
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('帮我选一个');
    await composer.press('Enter');

    // 提问是消息列表里的 Bot 侧条目，不是弹层：main 区域仍可见，卡片绑在 message-list 内。
    const card = page.locator(
      '[data-testid="message-list"] [data-testid="conversation-question-card"]',
    );
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.locator('[data-testid="conversation-question-text"]')).toContainText(
      '选哪个方案？',
    );
    await expect(page.locator('[data-testid="chat-view"]')).toBeVisible();
    await card.locator('[data-testid="conversation-question-option-1"]').click();
    await expect(card).toHaveAttribute('data-answered', 'true', { timeout: 30_000 });
    await expect(card.locator('[data-testid="conversation-question-answer"]')).toContainText(
      'B 方案',
    );
    await expect(page.locator('[data-testid="bot-bubble"]').last()).toContainText('按 B 方案处理', {
      timeout: 30_000,
    });
  } finally {
    await closeSession(session);
  }
});

test('a send shows the run status without cancel until the reply lands', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-status-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小艾');
    const composer = page.locator('[data-testid="composer-input"]');

    // The first model call hangs until we release it: the status line stays.
    llm.script('mock-main', [
      step().hold().replyText('释放后才到达的第一条回复'),
      step().replyText('第二条回复'),
    ]);

    await composer.fill('先做一件事');
    await composer.press('Enter');

    await expect(page.locator('[data-testid="user-bubble"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('[data-testid="run-status"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="run-status-text"]')).toBeVisible();

    // Sidebar shows the running marker.
    await expect(page.locator('[data-testid="running-dot"]').first()).toBeVisible();

    // 状态行只展示不允许取消：没有取消入口，run 自己跑完。
    await expect(page.locator('[data-testid="run-cancel"]')).toHaveCount(0);

    // Release: the run completes on its own and the status line gives way.
    llm.releaseAll();
    await expect(page.locator('[data-testid="bot-bubble"]').first()).toContainText(
      '释放后才到达的第一条回复',
      {
        timeout: 30_000,
      },
    );
    await expect(page.locator('[data-testid="run-status"]')).toBeHidden({ timeout: 15_000 });

    // A follow-up message starts a new run that completes normally.
    await composer.fill('继续吧');
    await composer.press('Meta+Enter');
    await expect(page.locator('[data-testid="user-bubble"]')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator('[data-testid="bot-bubble"]').nth(1)).toContainText('第二条回复', {
      timeout: 30_000,
    });
  } finally {
    await closeSession(session);
  }
});

test('a failed run shows a closable banner: dismiss hides it across switches and successes', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-failbanner-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小艾');

    // 注入一次供应商故障使 run 失败：横幅出现，内容为「执行失败：…」。
    llm.script('mock-main', [step().failWith(500, '模拟供应商故障')]);
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('触发一次失败');
    await composer.press('Meta+Enter');
    await expect(page.locator('[data-testid="user-bubble"]')).toHaveCount(1, { timeout: 15_000 });

    const banner = page.locator('[data-testid="run-failed-banner"]');
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toContainText('执行失败');

    // 关闭按钮收起横幅；该失败不再回弹（本会话内）。
    await banner.locator('[data-testid="run-failed-dismiss"]').click();
    await expect(banner).toBeHidden({ timeout: 10_000 });

    // 切走（第二个 Bot 的会话）再切回：已关闭的失败不因重新加载会话而复现。
    // 以失败消息的用户气泡可见作为「会话切换完成」信号，避免发送竞态。
    await createBotAndOpenChat(page, '小诚');
    await page
      .locator('[data-testid^="conversation-item-"]')
      .filter({ hasText: '小艾' })
      .first()
      .click();
    await expect(page.locator('[data-testid="user-bubble"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('[data-testid="run-failed-banner"]')).toHaveCount(0);

    // 之后的成功发送既不复活旧横幅，也不被其阻挡。
    llm.script('mock-main', [step().replyText('这次成功了')]);
    await composer.fill('再来一次');
    await composer.press('Meta+Enter');
    await expect(page.locator('[data-testid="user-bubble"]')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator('[data-testid="bot-bubble"]').first()).toContainText('这次成功了', {
      timeout: 30_000,
    });
    await expect(page.locator('[data-testid="run-failed-banner"]')).toHaveCount(0);
  } finally {
    await closeSession(session);
  }
});

test('restart reopens the conversation last viewed (not the most recently messaged)', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-restore-');
  const { page, home, llm } = session;
  try {
    await waitReady(page);
    // 先建「小安」再建「小北」：建完各自自动打开。两条会话都没有消息，
    // 旧启发式（最近消息时间）重启后总会选中较新的「小北」。
    await createBotAndOpenChat(page, '小安');
    await createBotAndOpenChat(page, '小北');
    await expect(page.locator('[data-testid="right-panel-toggle"]')).toContainText('小北');

    // 回到「小安」的对话——这是关闭前最后查看的会话。
    await page.locator('[data-testid^="conversation-item-"]').filter({ hasText: '小安' }).click();
    await expect(page.locator('[data-testid="right-panel-toggle"]')).toContainText('小安');

    await session.app.close();

    const relaunched = await launchApp({ home, llmUrl: llm.url, keystore: 'file' });
    try {
      await waitReady(relaunched.page);
      // 恢复的正是上次查看的「小安」，而不是启发式挑出的「小北」。
      await expect(relaunched.page.locator('[data-testid="right-panel-toggle"]')).toContainText(
        '小安',
        { timeout: 15_000 },
      );
    } finally {
      await relaunched.app.close();
    }
  } finally {
    await llm.stop();
    await rmHomeTolerant(home);
  }
});

test('removing the conversation archives it (restorable from the contacts); deleting the bot removes its entry and closes its chat', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-delete-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小艾');

    llm.script('mock-main', [step().replyText('历史消息')]);
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('留下历史');
    await composer.press('Meta+Enter');
    await expect(page.locator('[data-testid="bot-bubble"]').first()).toContainText('历史消息', {
      timeout: 30_000,
    });

    // Remove the conversation from the list (archive): the row disappears and
    // the chat closes, but nothing is deleted — the address book keeps the
    // entry and can restore it.
    await ensureStartPanelClosed(page);
    await page.locator('[data-testid^="conversation-row-"]').first().click({ button: 'right' });
    await page.locator('[data-testid="context-remove-conversation"]').click();
    await expect(page.locator('[data-testid="chat-empty"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid^="conversation-row-"]')).toHaveCount(0);

    // The address book lists the bot as removed and can restore its chat.
    await page.locator('[data-testid="user-menu-trigger"]').click();
    await page.locator('[data-testid="menu-contacts"]').click();
    const removedBot = page.locator('li[data-testid^="bot-card-"]').filter({ hasText: '小艾' });
    await expect(removedBot.locator('[data-testid^="bot-archived-"]')).toBeVisible();
    await removedBot.locator('[data-testid^="bot-restore-"]').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="settings-page"]')).toBeHidden();
    await expect(page.locator('[data-testid^="conversation-row-"]')).toHaveCount(1);

    // Delete a bot from the contacts page: its data is kept, but the UI shows
    // the deletion — the sidebar no longer lists its direct chat and the open
    // chat closes (memory evidence jumps can still reopen it read-only).
    await createBotAndOpenChat(page, '小明');
    await ensureStartPanelClosed(page);
    llm.script('mock-main', [step().replyText('在')]);
    await composer.fill('再来一条');
    await composer.press('Meta+Enter');
    await expect(page.locator('[data-testid="bot-bubble"]').first()).toContainText('在', {
      timeout: 30_000,
    });
    await page.locator('[data-testid="user-menu-trigger"]').click();
    await page.locator('[data-testid="menu-contacts"]').click();
    // 条目上不再有删除按钮：点条目进「数字员工详情」，详情里的「移除员工」行触发删除。
    await page
      .locator('li[data-testid^="bot-card-"]')
      .filter({ hasText: '小明' })
      .locator('[data-testid^="bot-edit-"]')
      .click();
    const botDetail = page.locator('[data-testid="bot-contact-detail"]');
    await expect(botDetail).toBeVisible();
    await botDetail.locator('[data-testid="bot-remove"]').click();
    await expect(page.locator('[data-testid="bot-delete-dialog"]')).toBeVisible();
    await page.locator('[data-testid="bot-delete-confirm"]').click();
    // 删除完成前确认框仍在（deleting 中），先等它和详情一起关闭再按 Esc，
    // 否则第一次 Esc 会被仍在关闭中的确认框消费。
    await expect(page.locator('[data-testid="bot-delete-dialog"]')).toBeHidden({ timeout: 60_000 });
    await expect(
      page.locator('li[data-testid^="bot-card-"]').filter({ hasText: '小明' }),
    ).toBeHidden({ timeout: 60_000 });
    await expect(page.locator('[data-testid="bot-contact-detail"]')).toBeHidden();

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="settings-page"]')).toBeHidden();
    await expect(page.locator('[data-testid="chat-empty"]')).toBeVisible({ timeout: 10_000 });
    // Only 小艾's restored chat is left; 小明's is gone with its bot.
    await expect(page.locator('[data-testid^="conversation-row-"]')).toHaveCount(1);
  } finally {
    await closeSession(session);
  }
});

test('a Mermaid code fence renders as a diagram, not a plain code block', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-mermaid-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '图表丙');

    llm.script('mock-main', [step().replyText('```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```')]);
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('画个流程图');
    await composer.press('Enter');

    // streamdown 的 Mermaid 插件是 opt-in：没有 plugins.mermaid 时这里只会是
    // 普通 code-block。挂上插件后应出现 SVG，且不能落到错误分支。
    const diagram = page.locator('[data-streamdown-mermaid]').first();
    await expect(diagram).toBeVisible({ timeout: 60_000 });
    await expect(diagram.locator('[data-mermaid-svg] svg')).toBeVisible({ timeout: 60_000 });
    await expect(diagram.locator('[data-streamdown-mermaid-error]')).toHaveCount(0);
    await expect(diagram).toContainText('开始');
  } finally {
    await closeSession(session);
  }
});

test('KaTeX math renders instead of staying as plain dollar signs', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-math-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '公式丁');

    // Streamdown 的 math 插件同样是 opt-in：不挂 plugins.math 时 `$$...$$`
    // 只会按纯文本输出。挂上后应渲染 KaTeX 结构。
    llm.script('mock-main', [step().replyText('$$E = mc^2$$')]);
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('写个公式');
    await composer.press('Enter');

    const blockMath = page.locator('[data-streamdown-block-math]').first();
    await expect(blockMath).toBeVisible({ timeout: 60_000 });
    await expect(blockMath.locator('.katex')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-testid="bot-bubble"]')).not.toContainText('$$');
  } finally {
    await closeSession(session);
  }
});

test('a Markdown table fullscreen only covers the conversation pane and keeps its toolbar clickable', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-table-fullscreen-');
  const { page, llm, app } = session;
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '表格乙');

    // 左栏、右栏都开着：表格全屏只盖对话 pane，两侧保持可见、可操作。
    await page.locator('[data-testid="right-panel-toggle"]').click();
    const rightPanel = page.locator('[data-testid="right-panel"]');
    await expect(rightPanel).toBeVisible({ timeout: 15_000 });
    const sidebar = page.locator('[data-testid="sidebar"]');
    await expect(sidebar).toBeVisible();

    llm.script('mock-main', [
      step().replyText('| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 3 |\n| 香蕉 | 5 |'),
    ]);
    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('列个表');
    await composer.press('Enter');

    const tableWrapper = page.locator('[data-streamdown="table-wrapper"]');
    await expect(tableWrapper).toBeVisible({ timeout: 60_000 });
    // 表格没有下载必要：工具条只保留复制与全屏。
    await expect(tableWrapper.locator('button[title="Download table"]')).toHaveCount(0);
    await expect(tableWrapper.locator('[data-testid="table-fullscreen"]')).toBeVisible();
    const copyButton = tableWrapper.locator('[data-testid="table-copy"]');
    await expect(copyButton).toBeVisible();

    // 复制菜单 portal 到 body：选项点得到，且真的写进剪贴板。
    await copyButton.click();
    const copyMenu = page.locator('[data-testid="table-copy-menu"]');
    await expect(copyMenu).toBeVisible();
    const menuBox = await copyMenu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(
      await page.evaluate(
        ({ x, y }) =>
          document.elementFromPoint(x, y)?.closest('[data-testid="table-copy-menu"]') !== null,
        { x: menuBox!.x + menuBox!.width / 2, y: menuBox!.y + menuBox!.height / 2 },
      ),
    ).toBe(true);
    await copyMenu.locator('[data-testid="table-copy-markdown"]').click();
    await expect(copyMenu).toBeHidden();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toContain('苹果');

    await tableWrapper.locator('[data-testid="table-fullscreen"]').click();

    // 全屏浮层挂在对话 pane 内（不是依赖包那个整窗 fixed 浮层）。
    const viewer = page.locator('[data-testid="table-viewer"]');
    await expect(viewer).toBeVisible();
    await expect(viewer.locator('[data-testid="table-viewer-content"]')).toContainText('苹果');
    await expect(page.locator('[data-streamdown="table-fullscreen"]')).toHaveCount(0);

    // 不是整窗浮层：全局拖拽带不激活。
    const dragBand = page.locator('[data-testid="window-drag-band"]');
    await expect(dragBand).toHaveAttribute('data-active', 'false');

    // 左栏与右栏都保持可见，且没有被浮层盖住（真实命中仍落在各自栏内）。
    await expect(rightPanel).toBeVisible();
    await expect(sidebar).toBeVisible();
    const geometry = await page.evaluate(() => {
      const box = (selector: string): DOMRect =>
        document.querySelector(selector)!.getBoundingClientRect();
      const viewerBox = box('[data-testid="table-viewer"]');
      const sidebarBox = box('[data-testid="sidebar"]');
      const rightBox = box('[data-testid="right-panel"]');
      const hit = (selector: string, rect: DOMRect): boolean =>
        document
          .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          ?.closest(selector) !== null;
      return {
        viewerLeft: viewerBox.left,
        viewerRight: viewerBox.right,
        sidebarRight: sidebarBox.right,
        rightLeft: rightBox.left,
        hitSidebar: hit('[data-testid="sidebar"]', sidebarBox),
        hitRight: hit('[data-testid="right-panel"]', rightBox),
      };
    });
    expect(geometry.viewerLeft).toBeGreaterThanOrEqual(geometry.sidebarRight - 1);
    expect(geometry.viewerRight).toBeLessThanOrEqual(geometry.rightLeft + 1);
    expect(geometry.hitSidebar).toBe(true);
    expect(geometry.hitRight).toBe(true);

    // 浮层里的表格保留复制菜单（全屏按钮关闭，不再套一层）。
    await expect(viewer.locator('[data-testid="table-fullscreen"]')).toHaveCount(0);
    await viewer.locator('button[title="Copy table"]').click();
    const stockMenu = page.locator('#table-download-popover');
    await expect(stockMenu).toBeVisible();
    // 库自带的复制菜单 portal 到 body：app.css 补的层级 / 间距与选项文字行盒几何
    // 仍成立（TableViewer 浮层内与右栏 Wiki / 文件预览共用这段 CSS）。
    expect(await stockMenu.evaluate((el) => getComputedStyle(el).zIndex)).toBe('50');
    expect(await stockMenu.evaluate((el) => getComputedStyle(el).paddingTop)).toBe('4px');
    expect(
      await stockMenu.evaluate((el) =>
        Array.from(el.querySelectorAll('button')).every((button) => {
          const box = button.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(button);
          const text = range.getBoundingClientRect();
          return (
            text.top >= box.top &&
            text.bottom <= box.bottom &&
            text.left >= box.left &&
            text.right <= box.right
          );
        }),
      ),
    ).toBe(true);
    const stockMenuBox = await stockMenu.boundingBox();
    expect(stockMenuBox).not.toBeNull();
    expect(
      await page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.closest('#table-download-popover') !== null,
        {
          x: stockMenuBox!.x + stockMenuBox!.width / 2,
          y: stockMenuBox!.y + stockMenuBox!.height / 2,
        },
      ),
    ).toBe(true);
    await stockMenu.locator('button[title="Copy table as CSV"]').click();
    await expect(stockMenu).toBeHidden();

    // 真点击关闭：关闭后回到对话，左右栏仍在。
    await viewer.locator('[data-testid="table-viewer-close"]').click();
    await expect(viewer).toBeHidden();
    await expect(rightPanel).toBeVisible();
    await expect(sidebar).toBeVisible();
  } finally {
    await closeSession(session);
  }
});

test('user markdown text stays visible on the default mono accent bubble', async () => {
  test.setTimeout(120_000);
  const session = await startSession('kepcup-e2e-user-markdown-color-');
  const { page, llm } = session;
  try {
    await waitReady(page);
    const { conversationId } = await createBotAndOpenChat(page, '排版甲');
    llm.script('mock-main', [step().replyText('收到')]);

    // 直接经 RPC 发原文：输入框的 tiptap 不解析 `**`，这里要的是真实 markdown。
    await rpc(page, 'messages.send', {
      conversationId,
      text: '### 标题\n\n- **列表加粗**\n- `行内代码`\n\n> 引用\n\n**独立加粗**',
    });

    const bubble = page.locator('[data-testid="user-bubble"]').first();
    await expect(bubble).toContainText('列表加粗', { timeout: 15_000 });
    await expect(bubble).toContainText('独立加粗');
    // Markdown 管线是懒加载的：未就绪时走纯文本兜底，同样能看到「列表加粗」，
    // 但没有 data-streamdown-* 节点。等真实 streamdown 节点出来再量色，
    // 否则慢机（ubuntu CI）会读到 null。
    await expect(bubble.locator('[data-streamdown-ul]')).toBeVisible({ timeout: 30_000 });
    await expect(bubble.locator('[data-streamdown-strong]').first()).toBeVisible();
    await expect(bubble.locator('[data-streamdown-codespan]')).toBeVisible();
    await expect(bubble.locator('blockquote')).toBeVisible();

    // 默认「黑白」强调色的气泡底色恰好等于页面前景色（--foreground）。
    // streamdown 的 ul/ol、strong span、codespan 等都带 text-foreground；
    // 没收回 currentColor 时这些文字会和气泡同色，肉眼完全看不到。按计算
    // 样式断言它们都继承气泡文字色，而不是主题前景色。
    const colors = await bubble.evaluate((el) => {
      const colorOf = (selector: string): string | null => {
        const node = el.querySelector(selector);
        return node === null ? null : getComputedStyle(node).color;
      };
      return {
        bubble: getComputedStyle(el).color,
        background: getComputedStyle(el).backgroundColor,
        list: colorOf('[data-streamdown-ul]'),
        strong: colorOf('[data-streamdown-strong]'),
        codespan: colorOf('[data-streamdown-codespan]'),
        blockquote: colorOf('blockquote'),
      };
    });
    expect(colors.bubble).not.toBe(colors.background);
    for (const color of [colors.list, colors.strong, colors.codespan, colors.blockquote]) {
      expect(color).toBe(colors.bubble);
    }
  } finally {
    await closeSession(session);
  }
});
