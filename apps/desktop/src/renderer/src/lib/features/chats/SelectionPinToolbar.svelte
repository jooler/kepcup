<script lang="ts">
  import { Copy, Pin, StickyNotePlus, TextCursorInput } from '@lucide/svelte';
  import { untrack } from 'svelte';
  import { Portal } from 'bits-ui';
  import { errorText, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { getChatSession } from './chat-session-context';
  import {
    SELECTION_TOOLBAR_HEIGHT,
    placeSelectionToolbar,
    selectionToolbarWidth,
  } from './selection-pin';
  import { prepareSelectionInsert } from './selection-insert';
  import { voiceMode } from './voice-mode.svelte';
  import { stickies } from './stickies.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { appendConversationNote, notesAppendTarget } from '$lib/features/right-panel/note-append';

  /**
   * 消息选中文本的浮动工具栏：列表内选中非空文本时浮出，pin 按钮
   * 把选中文本钉成当前对话的便签（改全局在便签卡片上切换，见
   * StickiesLayer），copy 按钮把选中文本写入剪贴板；私聊里另有
   * 「追加到便签」按钮，把选中文本写成右栏便签 tab 的一条新便签；
   * 「插入到输入框」把选中文字插进当前会话输入框的光标处（纯逻辑见
   * selection-insert.ts），宿主没有可写入输入框（composerInsertable 为假）
   * 或语音模式接管该对话（编辑器被语音条替换卸载）时隐藏。
   * 浮层 portal 到 body 末尾 + app-no-drag（app.css：no-drag 矩形沿
   * DOM 顺序覆盖 header 的 drag 矩形，原地挂会被顶部拖拽区吞掉点击）。
   * fixed 定位由选区矩形推导，滚动/选区变化时跟随。
   */
  let {
    container,
    composerInsertable = true,
  }: { container: HTMLElement | null; composerInsertable?: boolean } = $props();
  const session = getChatSession();

  /** 「追加到便签」的目标对话：仅本机私聊有便签 tab，其余对话不显示该按钮。 */
  const notesTarget = $derived(
    notesAppendTarget(session.source, session.view?.conversation ?? null),
  );

  /**
   * 是否显示「插入到输入框」：语音模式接管本对话时 Composer 渲染语音条并卸载
   * 编辑器（ed 为 null），插入请求没有落点，按钮必须一起隐藏。
   */
  const insertAvailable = $derived(
    composerInsertable && !voiceMode.owns(session.view?.conversation.id ?? null),
  );

  // size-6 按钮 + gap-0.5 + p-1 + 边框的宽度计算在 selection-pin.ts，供定位居中用。
  const toolbarWidth = $derived(
    selectionToolbarWidth({ notes: notesTarget !== null, insert: insertAvailable }),
  );

  let toolbar = $state<{ x: number; y: number; text: string } | null>(null);
  let frame = 0;

  function selectionHit(): { text: string; rect: DOMRect } | null {
    const el = container;
    const sel = window.getSelection();
    if (el === null || sel === null || sel.isCollapsed || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    // 列表外的选区（便签自身文本、输入框等）不触发。
    if (!el.contains(range.commonAncestorContainer)) return null;
    const text = sel.toString();
    if (text.trim().length === 0) return null;
    return { text, rect: range.getBoundingClientRect() };
  }

  function updateAt(width: number): void {
    const hit = selectionHit();
    if (hit === null) {
      toolbar = null;
      return;
    }
    toolbar = {
      text: hit.text,
      ...placeSelectionToolbar(
        hit.rect,
        window.innerWidth,
        window.innerHeight,
        width,
        SELECTION_TOOLBAR_HEIGHT,
      ),
    };
  }

  function update(): void {
    updateAt(toolbarWidth);
  }

  // selectionchange 同步更新：rAF 在失焦/遮挡的窗口会被节流，工具栏会
  // 迟到数秒；该事件本身低频（选区变化才发），同步代价可忽略。
  // 滚动高频，保留 rAF 合帧。
  function scheduleUpdate(): void {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  }

  function hide(): void {
    cancelAnimationFrame(frame);
    toolbar = null;
  }

  $effect(() => {
    document.addEventListener('selectionchange', update);
    // 捕获阶段收内层滚动容器（消息列表、便签正文）的 scroll，让工具栏跟随选区。
    window.addEventListener('scroll', scheduleUpdate, true);
    window.addEventListener('resize', hide);
    return () => {
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('scroll', scheduleUpdate, true);
      window.removeEventListener('resize', hide);
      cancelAnimationFrame(frame);
    };
  });

  // 切换对话即收起：旧选区已不属于新对话的列表。
  $effect(() => {
    void session.view?.conversation.id;
    toolbar = null;
  });

  // 显示期间按钮增减（追加便签 / 插入按钮的出现与消失、语音模式切换）会改变
  // 工具栏宽度：按新宽度重新居中，避免仍按旧宽度偏移约半个按钮。
  $effect(() => {
    const width = toolbarWidth;
    if (untrack(() => toolbar) === null) return;
    untrack(() => updateAt(width));
  });

  function pin(): void {
    const conversationId = session.view?.conversation.id;
    if (conversationId === undefined || toolbar === null) return;
    stickies.pin(toolbar.text, conversationId, 'conversation');
    window.getSelection()?.removeAllRanges();
    toolbar = null;
  }

  /** 追加选中文本到右栏「便签」（新便签在最上方）；与 pin 的浮动便签相互独立。 */
  async function appendToNotes(): Promise<void> {
    const target = notesTarget;
    const text = toolbar?.text;
    if (target === null || text === undefined) return;
    // 先展开右栏并切到便签 tab：追加结果要直接落在用户眼前（窄屏为全屏覆盖层）。
    shell.openConversationNotes();
    window.getSelection()?.removeAllRanges();
    toolbar = null;
    try {
      // 成功后不弹提示：右栏便签已展开，新便签直接可见即反馈。
      await appendConversationNote(target, text);
    } catch (error) {
      toast.error(errorText(codeOf(error), t('rightPanel.notesSaveFailed')));
    }
  }

  /** 选中文字插入当前会话输入框光标处：空 / 超长文本安全拒绝，插入后收起工具栏与选区。 */
  function insertIntoComposer(): void {
    const text = toolbar?.text;
    if (text === undefined) return;
    const prepared = prepareSelectionInsert(text);
    window.getSelection()?.removeAllRanges();
    toolbar = null;
    if (!prepared.ok) {
      if (prepared.reason === 'too_long') toast.error(t('messages.selectionInsertTooLong'));
      return;
    }
    session.requestComposerInsertAtCursor(prepared.text);
  }

  function codeOf(error: unknown): string | undefined {
    return (error as { code?: string } | undefined)?.code;
  }

  async function copy(): Promise<void> {
    const text = toolbar?.text;
    if (text === undefined) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板写入会因权限 / 失焦被拒：给出明确失败提示，不假装已复制。
      toast.error(t('messages.copyFailed'));
      return;
    }
    toast.success(t('messages.copied'));
  }
</script>

{#if toolbar}
  <Portal>
    <div
      class="app-no-drag fixed z-50 flex items-center gap-0.5 rounded-lg border bg-popover p-1 shadow-xl"
      style="left: {toolbar.x}px; top: {toolbar.y}px;"
      data-testid="selection-toolbar"
    >
      <button
        type="button"
        class="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        title={t('chats.pinToConversation')}
        aria-label={t('chats.pinToConversation')}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => pin()}
        data-testid="pin-conversation"
      >
        <Pin class="size-3.5" aria-hidden="true" />
      </button>
      {#if notesTarget !== null}
        <button
          type="button"
          class="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title={t('messages.appendToNotes')}
          aria-label={t('messages.appendToNotes')}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => void appendToNotes()}
          data-testid="append-selection-to-notes"
        >
          <StickyNotePlus class="size-3.5" aria-hidden="true" />
        </button>
      {/if}
      {#if insertAvailable}
        <button
          type="button"
          class="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title={t('messages.insertToComposer')}
          aria-label={t('messages.insertToComposer')}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => insertIntoComposer()}
          data-testid="insert-selection-to-composer"
        >
          <TextCursorInput class="size-3.5" aria-hidden="true" />
        </button>
      {/if}
      <button
        type="button"
        class="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        title={t('messages.copy')}
        aria-label={t('messages.copy')}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => copy()}
        data-testid="copy-selection"
      >
        <Copy class="size-3.5" aria-hidden="true" />
      </button>
    </div>
  </Portal>
{/if}
