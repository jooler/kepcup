import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

const composer = read('./Composer.svelte');
const picker = read('./ComposerEmojiPicker.svelte');
const chatView = read('./ChatView.svelte');
const connectWindow = read('../connect-im/ConnectChatWindow.svelte');
const taskInject = read('../tasks/TaskInjectDock.svelte');

/** 截取某个函数体（静态守卫收窄到该函数，避免被文件里其它同名字面量“假通过”）。 */
function functionBody(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) return '';
  const end = source.indexOf(endMarker, start + startMarker.length);
  return end < 0 ? '' : source.slice(start, end);
}
const selectScreenshotBody = functionBody(
  composer,
  'async function selectScreenshot()',
  'function insertEmoji(',
);

describe('公用 Composer 场景配置与「+」菜单（静态守卫）', () => {
  it('Composer 走场景配置合成按钮可见 / 禁用 / 提示', () => {
    expect(composer).toContain("from './composer-config'");
    expect(composer).toContain('resolveComposerButtons(');
    expect(composer).toContain('resolveComposerScene(');
    expect(composer).toContain('const composerButtons = $derived.by(');
    expect(composer).toContain('composerButtons.voiceChat.visible');
    expect(composer).toContain('composerButtons.voiceInput.visible');
    expect(composer).toContain('composerButtons.send.disabled');
    expect(composer).toContain('composerButtons.attach.disabled');
    expect(composer).toContain('composerButtons.emoji.disabled');
  });

  it('各复用场景接入同一公用组件并传入场景', () => {
    expect(chatView).toContain("import Composer from './Composer.svelte'");
    expect(chatView).toContain('scene={composerScene}');
    expect(chatView).toContain('isProject');
    expect(chatView).toContain("'team-dm'");
    expect(chatView).toContain("'project'");
    expect(connectWindow).toContain('scene="connect"');
    expect(connectWindow).toContain('connect={composerAdapter}');
    expect(taskInject).toContain('scene="task-inject"');
  });

  it('「+」按钮改为下拉菜单：本地文件、截图、emoji 行 + 下级完整选择器', () => {
    expect(composer).toContain('data-testid="composer-attach"');
    expect(composer).not.toContain('onclick={pickFiles}');
    expect(composer).toContain('onclick={togglePlusMenuOpen}');
    expect(composer).toContain('aria-haspopup="menu"');
    expect(composer).toContain('aria-expanded={plusMenu.menuOpen}');
    expect(composer).toContain('data-testid="composer-plus-menu"');
    expect(composer).toContain('role="menu"');
    expect(composer).toContain('data-testid="composer-pick-file"');
    expect(composer).toContain('role="menuitem"');
    expect(composer).toContain('onclick={selectLocalFile}');
    // 第二项「截图」：与本地文件同样的附件能力门控（隐藏 / 禁用复用 composerButtons.attach），
    // 点击先关菜单再调主进程 captureScreenshot，结果走 uploadFiles 同一附件路径。
    expect(composer).toContain('data-testid="composer-pick-screenshot"');
    expect(composer).toContain("t('composer.pickScreenshot')");
    expect(composer).toContain('onclick={() => void selectScreenshot()}');
    expect(composer).toContain(
      'disabled={readOnly || composerButtons.attach.disabled || screenshotBusy}',
    );
    // 收窄到 selectScreenshot 函数体断言，避免命中 attachPastedText 等其它同名调用（假通过）。
    expect(selectScreenshotBody).toContain('plusMenu = pickScreenshotFromPlusMenu();');
    expect(selectScreenshotBody).toContain('window.kepcup?.captureScreenshot');
    expect(selectScreenshotBody).toContain('screenshotDataUrlToFile(result.dataUrl)');
    expect(selectScreenshotBody).toContain('uploadFiles([file]);');
    expect(selectScreenshotBody).toContain("computerPermissionOpen?.('screen-recording')");
    expect(selectScreenshotBody).toContain('.catch(() => {})');
    expect(selectScreenshotBody).not.toContain('pickFiles(');
    expect(composer).toContain('data-testid="composer-emoji-row"');
    expect(composer).toContain('data-testid="composer-emoji-quick-item"');
    expect(composer).toContain('onclick={(event) => insertEmoji(quick, event)}');
    expect(composer).toContain('data-testid="composer-emoji-more"');
    expect(composer).toContain('ComposerEmojiPicker');
    // 完整 emoji 面板内嵌在「+」菜单下方（不再浮在右侧），并随菜单收起。
    expect(composer).toContain('<ComposerEmojiPicker onpick={insertEmoji} embedded />');
    // 点「>」展开时隐藏「选择本地文件」，只保留 emoji 行 + 下方内嵌面板；
    // 隐藏文件项与渲染面板共用同一个 derived 条件（emoji.visible 变 false 时不会剩空菜单）。
    expect(composer).toContain(
      'const emojiPanelOpen = $derived(plusMenu.emojiPickerOpen && composerButtons.emoji.visible);',
    );
    expect(composer).toContain('{#if composerButtons.attach.visible && !emojiPanelOpen}');
    expect(composer).toContain('{#if emojiPanelOpen}');
    // ARIA：role=menu 里的快捷 emoji / 「>」按钮也补上 menuitem 角色。
    expect(composer).toContain('role="menuitem"');
    expect(composer).toMatch(
      /role="menuitem"[\s\S]{0,200}onpointerdown=\{\(event\) => event\.preventDefault\(\)\}/,
    );
    expect(composer).toMatch(/bind:this=\{emojiMoreBtnEl\}[\s\S]{0,120}role="menuitem"/);
    expect(composer).toContain('data-testid="composer-plus-popover"');
    // 点击 emoji 不让编辑器失焦（保持光标位置）；插入走既有 insertText（光标处），
    // 默认立即关闭菜单；按住 Cmd/Ctrl 点击时保留菜单连续插入。
    expect(composer).toContain('onpointerdown={(event) => event.preventDefault()}');
    expect(composer).toContain('function insertEmoji(emoji: string, event?: MouseEvent): void {');
    expect(composer).toContain('const keepOpen = shouldKeepPlusMenuOpen(event);');
    expect(composer).toContain('plusMenu = pickEmojiFromPlusMenu(plusMenu, { keepOpen });');
    expect(composer).toContain('insertText(emoji);');
    // Esc 分层与点击外部关闭。
    expect(composer).toContain('escapePlusMenu(plusMenu)');
    expect(composer).toContain("window.addEventListener('pointerdown', onPointerDown, true)");
  });

  it('完整 emoji 选择器：分类、搜索、点击插入', () => {
    expect(picker).toContain("from './emoji-data'");
    expect(picker).toContain('searchEmojis(query)');
    expect(picker).toContain('role="tablist"');
    expect(picker).toContain('role="tab"');
    expect(picker).toContain('aria-selected={category.id === activeCategory.id}');
    expect(picker).toContain('data-testid="composer-emoji-search"');
    expect(picker).toContain('data-testid="composer-emoji-categories"');
    expect(picker).toContain('data-testid="composer-emoji-grid"');
    expect(picker).toContain('data-testid="composer-emoji-item"');
    expect(picker).toContain('onclick={(event) => onpick(entry.char, event)}');
    expect(picker).toContain('onpointerdown={keepEditorFocus}');
    expect(picker).toContain('event.preventDefault()');
    // embedded 模式（内嵌在「+」菜单里）去掉独立浮层的边框与宽度。
    expect(picker).toContain('embedded = false');
    expect(picker).toContain('class={embedded');
    expect(picker).toContain("'flex w-full flex-col gap-1.5 border-t border-border pt-2'");
  });
});
