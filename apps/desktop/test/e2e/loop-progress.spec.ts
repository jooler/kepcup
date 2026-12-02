import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page, _electron } from '@playwright/test';
import { startMockLlm, step, type MockLlmServer } from '@kepcup/testkit';
import { createBotAndOpenChat } from './helpers/create-bot';
import { rmHomeTolerant } from './helpers/home-cleanup';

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
  const startBackdrop = page.locator('[data-testid="start-chat-backdrop"]');
  if (await startBackdrop.isVisible()) {
    await startBackdrop.click({ timeout: 2_000 }).catch(() => {});
  }
}

test('loop narration: status line sits under the last message; process text is temporary status (D148)', async () => {
  test.setTimeout(180_000);
  const session = await startSession('kepcup-e2e-loop-progress-');
  const { page, llm } = session;
  const step1 = step().hold().replyToolCall('search_messages', { query: '背景' });
  const step2 = step()
    .hold()
    .replyTextAndToolCall('收到，我来处理…', 'search_messages', { query: '背景' });
  const step3 = step()
    .hold()
    .replyTextAndToolCall('让我再检索一些细节…', 'search_messages', { query: '细节' });
  const step4 = step().hold().replyText('调研完成：这是最终结论。');
  try {
    await waitReady(page);
    await createBotAndOpenChat(page, '小艾');

    // 每个关键 turn 都 hold：让「请稍等 → 工具动词 → 过程文字（临时状态）→
    // 下一条过程文字 → 最终回复」每个状态都稳定可断言（search_messages 执行
    // 只有毫秒级，不 hold 的话状态一闪而过）。D148：带工具调用的说明文字不落
    // 气泡，只刷新本 run 唯一一条状态；narration 优先于工具动词。
    llm.script('mock-main', [step1, step2, step3, step4]);

    const composer = page.locator('[data-testid="composer-input"]');
    await composer.fill('帮我调研一下');
    // Cmd/Ctrl+Enter 直接发送（Enter 只入队，见 direct-chat.spec.ts 草稿队列流）。
    await composer.press('ControlOrMeta+Enter');

    // 1) run 启动后、模型输出前：状态行「请稍等…」出现在消息流末尾
    //    （用户消息下方、下一条消息将出现的位置）。
    const status = page.locator('[data-testid="run-status"]');
    const statusText = page.locator('[data-testid="run-status-text"]');
    await expect(status).toBeVisible({ timeout: 15_000 });
    await expect(statusText).toContainText('请稍等', { timeout: 15_000 });
    // 状态行在消息列表内，而不是输入坞里（todo/loop-interim-updates.md 拍板 1）。
    await expect(
      page.locator('[data-testid="message-list"] [data-testid="run-status"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-testid="composer-dock"] [data-testid="run-status"]'),
    ).toHaveCount(0);

    // 2) 放行第一个请求：无文本的工具调用 → 状态行显示工具动词，且稳定。
    step1.release();
    await expect(statusText).toContainText('正在检索对话', { timeout: 15_000 });

    // 3) 放行第二个请求：过程文字成为临时状态（优先于工具动词），不落 Bot 气泡。
    step2.release();
    await expect(statusText).toContainText('收到，我来处理…', { timeout: 15_000 });
    await expect(page.locator('[data-testid="bot-bubble"]')).toHaveCount(0);

    // 4) 放行第三个请求：状态句换成下一条过程文字，仍不落气泡。
    step3.release();
    await expect(statusText).toContainText('让我再检索一些细节…', { timeout: 15_000 });
    await expect(page.locator('[data-testid="bot-bubble"]')).toHaveCount(0);

    // 5) 最终回复落成气泡，run 结束后状态行消失；过程文字不得残留在气泡里。
    step4.release();
    await expect(
      page.locator('[data-testid="bot-bubble"]').getByText('调研完成：这是最终结论。'),
    ).toBeVisible({ timeout: 15_000 });
    await expect(status).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('[data-testid="bot-bubble"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="bot-bubble"]').getByText('收到，我来处理…')).toHaveCount(
      0,
    );
    await expect(
      page.locator('[data-testid="bot-bubble"]').getByText('让我再检索一些细节…'),
    ).toHaveCount(0);
  } finally {
    step1.release();
    step2.release();
    step3.release();
    step4.release();
    await closeSession(session);
  }
});
