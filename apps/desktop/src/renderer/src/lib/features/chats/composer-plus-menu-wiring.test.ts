import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

const composer = read('./Composer.svelte');
const picker = read('./ComposerEmojiPicker.svelte');
const chatView = read('./ChatView.svelte');
const connectWindow = read('../connect-im/ConnectChatWindow.svelte');
const taskInject = read('../tasks/TaskInjectDock.svelte');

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

  it('「+」按钮改为下拉菜单：第一项本地文件、第二项 emoji 行 + 下级完整选择器', () => {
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
    expect(composer).toContain('data-testid="composer-emoji-row"');
    expect(composer).toContain('data-testid="composer-emoji-quick-item"');
    expect(composer).toContain('onclick={() => insertEmoji(quick)}');
    expect(composer).toContain('data-testid="composer-emoji-more"');
    expect(composer).toContain('ComposerEmojiPicker');
    expect(composer).toContain('<ComposerEmojiPicker onpick={insertEmoji} />');
    // 点击 emoji 不让编辑器失焦（保持光标位置）；插入走既有 insertText（光标处）。
    expect(composer).toContain('onpointerdown={(event) => event.preventDefault()}');
    expect(composer).toContain('function insertEmoji(emoji: string): void {');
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
    expect(picker).toContain('onclick={() => onpick(entry.char)}');
    expect(picker).toContain('onpointerdown={keepEditorFocus}');
    expect(picker).toContain('event.preventDefault()');
  });
});
