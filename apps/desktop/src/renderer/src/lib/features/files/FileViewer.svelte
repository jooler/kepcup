<script lang="ts">
  import { Copy, Download, ExternalLink, FolderOpen, X } from '@lucide/svelte';
  import { Portal } from 'bits-ui';
  import { toast } from 'svelte-sonner';
  import {
    FILE_APP_OPEN_EXTERNAL_MESSAGE,
    FILE_APP_SCHEME,
    filePreviewSessionOutputSchema,
  } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { endpointSupports, IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import Markdown from '$lib/features/chats/Markdown.svelte';
  import { loadAttachmentBytes } from '$lib/features/chats/attachments.svelte';
  import { fileViewer, fileViewerRequestStale } from './file-viewer.svelte';
  import CodeViewer from './CodeViewer.svelte';
  import { codeLanguageOf } from './code-language';
  import { formatFileSize, isTextualKind } from './artifact-kind';
  import {
    isAbsolutePathLike,
    targetExtension,
    targetKind,
    targetKindLabelKey,
    targetLookupPath,
    targetName,
    targetPreviewable,
    targetUnsupportedMessageKey,
    type FileViewerAttachment,
    type FileViewerTarget,
  } from './file-viewer-target';
  import FileOpenActions from './FileOpenActions.svelte';
  import PptxViewer from './PptxViewer.svelte';
  import {
    base64ObjectUrl,
    base64ToBytes,
    decodeBase64Text,
    loadArtifactPreview,
    type FilePreviewPayload,
  } from './file-preview';
  import { checkZipSafety, OfficeLimitError } from './zip-safety';
  import type { SpreadsheetWorkbookView } from './spreadsheet-preview';
  import type { PptxSlideOutline } from './pptx-preview';

  /**
   * Unified file overlay: fills the middle + right columns (the left sidebar
   * stays visible), closes from the round button at its top-left. One entry
   * point for every file surfaced outside a message bubble:
   * - artifact: local files a Bot created / modified / deleted (message file card);
   * - attachment: message attachments (user upload / Bot media / quoted);
   * - path: bare paths from approval cards / workdir answers / task rows — never
   *   read into the renderer, only an explanation + reveal / open-with / copy.
   * Previewable files are read on demand and rendered by kind: image / video, HTML
   * as a full WebApp (directory preview protocol, scripts and network enabled,
   * isolated by the sandboxed iframe on its own kepcup-file origin, external
   * links handed to the system browser), Markdown, DOCX (docx-preview / mammoth
   * fallback), XLSX / CSV / ODS (SheetJS table view), PPTX (pptx-preview / text
   * outline fallback), code files (syntax highlighted by extension) and plain
   * text. Formats without a suitable in-app renderer show an actions panel (open
   * with the system app / open location / copy path / download) instead of a
   * blank frame.
   */
  const current = $derived(fileViewer.current);
  const target = $derived<FileViewerTarget | null>(current?.target ?? null);
  const artifact = $derived(target?.kind === 'artifact' ? target.artifact : null);
  const attachmentTarget = $derived(target?.kind === 'attachment' ? target.attachment : null);
  const pathTarget = $derived(target?.kind === 'path' ? target : null);
  const kind = $derived(target === null ? 'other' : targetKind(target));
  const extension = $derived(target === null ? '' : targetExtension(target));
  const lookupPath = $derived(target === null ? '' : targetLookupPath(target));
  const displayName = $derived(target === null ? '' : targetName(target));
  const kindLabel = $derived(
    target === null ? t('files.kind.other') : t(targetKindLabelKey(target)),
  );
  const panelMessage = $derived(
    target === null ? t('files.unsupported') : t(targetUnsupportedMessageKey(target)),
  );
  /** 本机绝对路径（附件由主进程解析；团队来源 / 远程路径为 null）。 */
  let resolvedPath = $state<string | null>(null);
  /** 正在向主进程解析附件绝对路径（期间不提示「位置不可用」）。 */
  let pathResolving = $state(false);
  /** 打开位置 / 打开方式可用的本机路径（远程路径 / 非绝对路径不参与）。 */
  const actionPath = $derived(
    pathTarget !== null
      ? pathTarget.pathKind === 'remote' || !isAbsolutePathLike(pathTarget.path)
        ? null
        : pathTarget.path
      : (artifact?.path ?? resolvedPath),
  );
  /** 复制路径：远程路径也可复制；团队附件没有本机路径时为 null。 */
  const copyPathValue = $derived(
    pathTarget !== null ? pathTarget.path : (artifact?.path ?? resolvedPath),
  );
  const panelPath = $derived(
    pathTarget !== null
      ? pathTarget.path
      : artifact !== null
        ? artifact.path
        : attachmentTarget !== null
          ? (resolvedPath ?? attachmentTarget.fileName)
          : '',
  );
  const canDownload = $derived(
    target !== null &&
      target.kind !== 'path' &&
      !(target.kind === 'artifact' && target.artifact.change === 'deleted'),
  );
  const locationNote = $derived.by(() => {
    if (target === null || actionPath !== null || pathResolving) return null;
    // 远程路径的说明已写在面板正文；其余情况是附件没有本机位置。
    if (target.kind === 'path') return null;
    if (target.kind === 'attachment' && target.attachment.source !== 'local') {
      return t('files.remoteAttachmentLocation');
    }
    if (!endpointSupports('reveal-in-file-manager')) return null;
    return t('files.locationUnavailable');
  });

  let loading = $state(false);
  let error = $state<string | null>(null);
  let payload = $state<FilePreviewPayload | null>(null);
  const sizeForDisplay = $derived(payload?.size ?? artifact?.size ?? attachmentTarget?.size);
  let text = $state('');
  let objectUrl = $state<string | null>(null);
  let docxResult = $state.raw<{
    html: string;
    css: string;
    renderer: 'docx-preview' | 'mammoth';
  } | null>(null);
  let docxCssHost = $state<HTMLDivElement | null>(null);
  let sheetBook = $state.raw<SpreadsheetWorkbookView | null>(null);
  let activeSheet = $state(0);
  let pptxBytes = $state.raw<Uint8Array | null>(null);
  let pptxFailed = $state(false);
  let pptxOutline = $state.raw<PptxSlideOutline[] | null>(null);
  let limitReason = $state<OfficeLimitError['reason'] | null>(null);
  const limitMessage = $derived(
    limitReason === 'malformed_zip' || limitReason === 'unsafe_path'
      ? t('files.invalidFile')
      : t('files.limit'),
  );
  const currentSheet = $derived(
    sheetBook === null || sheetBook.sheets.length === 0
      ? null
      : (sheetBook.sheets[Math.min(activeSheet, sheetBook.sheets.length - 1)] ?? null),
  );
  let closeButton = $state<HTMLButtonElement | null>(null);
  /** HTML 的目录预览会话（kepcup-file 源）；其余类型不走这条通道。 */
  let htmlSession = $state<{ token: string; size: number } | null>(null);
  let htmlFrame = $state<HTMLIFrameElement | null>(null);

  const left = $derived(narrowLayout.narrow ? '0px' : `${sidebarLayout.effectiveWidth}px`);
  // 窄屏时本浮层盖住整窗，mac 红绿灯叠在 header 左上角，关闭按钮要右移让位。
  const isMac = IS_MAC_DESKTOP;
  /** HTML 入口 = 协议 URL 的路径段（所在目录在 core 侧已按 artifact 路径登记）。 */
  const htmlEntry = $derived(artifact === null ? '' : (artifact.path.split(/[\\/]/).pop() ?? ''));

  $effect(() => {
    const request = current;
    const activeTarget = request?.target ?? null;
    payload = null;
    error = null;
    text = '';
    objectUrl = null;
    docxResult = null;
    sheetBook = null;
    activeSheet = 0;
    pptxBytes = null;
    pptxFailed = false;
    pptxOutline = null;
    limitReason = null;
    htmlSession = null;
    resolvedPath = null;
    pathResolving = false;
    loading = false;
    if (request === null || activeTarget === null) return;

    let cancelled = false;
    let createdUrl: string | null = null;
    const cleanup = (): void => {
      cancelled = true;
      if (createdUrl !== null) URL.revokeObjectURL(createdUrl);
    };

    // 路径目标不读字节：本机路径直接交给「打开位置 / 打开方式」，远程路径没有本机位置。
    if (activeTarget.kind === 'path') {
      if (activeTarget.pathKind !== 'remote') resolvedPath = activeTarget.path;
      return;
    }

    let pathResolveStarted = false;
    const beginPathResolve = (work: Promise<string | null>): void => {
      pathResolving = true;
      void work.then((local) => {
        if (cancelled) return;
        resolvedPath = local;
        pathResolving = false;
      });
    };
    if (activeTarget.kind === 'artifact') {
      resolvedPath = activeTarget.artifact.path;
    } else {
      // 消息附件：先按已知元数据解析本机绝对路径（不预览的附件同样要有「打开
      // 文件位置 / 打开方式」）；引用快照 / 汇总附件没有 relPath 时才在下面按
      // 需要读一次元数据补齐。团队来源没有本机路径。
      const ref = activeTarget.attachment;
      if (ref.source === 'local') {
        const knownConversationId = ref.conversationId ?? '';
        const knownRelPath = ref.relPath ?? '';
        if (knownConversationId.length > 0 && knownRelPath.length > 0) {
          pathResolveStarted = true;
          beginPathResolve(resolveAttachmentLocalPath(knownConversationId, knownRelPath));
        }
      }
    }

    // 没有内置渲染器的格式（PPT / DOC / ODT / ODP / 未知二进制 / 已删除文件 / 路径）
    // 不拉字节：直接落到操作面板（说明 + 打开文件位置 / 打开方式 / 下载），大文件
    // 不会先读进内存再报「暂不支持预览」。
    if (!targetPreviewable(activeTarget)) {
      // 不预览的附件同样要有「打开文件位置 / 打开方式」：引用快照这类没随带
      // 落盘元数据的附件补读一次元数据来解析本机路径（团队来源没有本机路径）。
      if (activeTarget.kind === 'attachment') {
        const ref = activeTarget.attachment;
        if (ref.source === 'local' && !pathResolveStarted) {
          pathResolveStarted = true;
          beginPathResolve(resolveAttachmentMetaPath(ref));
        }
      }
      return cleanup;
    }

    loading = true;
    void (async () => {
      try {
        if (activeTarget.kind === 'artifact' && kind === 'html') {
          // 完整 WebApp 档：不把字节拉进渲染层，页面与相对资源由 kepcup-file 协议按需服务。
          // 不在这里回退到 durablePath：附件库副本没有相对资源，且目录会话的读取范围
          // 会扩到该对话的全部附件；源文件不在时走错误面板（可下载 / 打开位置）。
          const session = filePreviewSessionOutputSchema.parse(
            await core.call('files.previewSession', {
              conversationId: request.conversationId ?? '',
              path: activeTarget.artifact.path,
            }),
          );
          if (!cancelled) htmlSession = session;
          return;
        }
        let data: FilePreviewPayload;
        if (activeTarget.kind === 'artifact') {
          data = await loadArtifactPreview(request.conversationId ?? '', activeTarget.artifact);
        } else {
          // 消息附件：字节经 attachments.get（本机 core / 团队连接 + 离线缓存）。
          const ref = activeTarget.attachment;
          const bytes = await loadAttachmentBytes(ref.id, ref.source);
          if (cancelled) return;
          data = {
            path: ref.fileName,
            name: bytes.attachment?.fileName ?? ref.fileName,
            mime: bytes.attachment?.mime ?? ref.mime,
            size: bytes.attachment?.size ?? ref.size,
            dataBase64: bytes.dataBase64,
          };
          if (ref.source === 'local' && !pathResolveStarted && bytes.attachment !== null) {
            pathResolveStarted = true;
            const local = await resolveAttachmentLocalPath(
              bytes.attachment.conversationId,
              bytes.attachment.relPath,
            );
            if (cancelled) return;
            resolvedPath = local;
          }
        }
        if (cancelled) return;
        payload = data;
        if (kind === 'image' || kind === 'video' || kind === 'pdf') {
          createdUrl = base64ObjectUrl(data.dataBase64, data.mime);
          objectUrl = createdUrl;
        } else if (isTextualKind(kind)) {
          text = decodeBase64Text(data.dataBase64);
        } else if (kind === 'document' && extension === '.docx') {
          const { renderDocxPreview } = await import('./docx-preview');
          const result = await renderDocxPreview(base64ToBytes(data.dataBase64));
          if (!cancelled) docxResult = result;
        } else if (kind === 'spreadsheet' && extension === '.csv') {
          const { buildCsvWorkbookView } = await import('./spreadsheet-preview');
          const book = buildCsvWorkbookView(decodeBase64Text(data.dataBase64));
          if (!cancelled) sheetBook = book;
        } else if (kind === 'spreadsheet') {
          const { buildSpreadsheetWorkbookView } = await import('./spreadsheet-preview');
          const book = buildSpreadsheetWorkbookView(base64ToBytes(data.dataBase64));
          if (!cancelled) sheetBook = book;
        } else if (kind === 'presentation' && extension === '.pptx') {
          const bytes = base64ToBytes(data.dataBase64);
          const safety = checkZipSafety(bytes);
          if (!safety.ok) throw new OfficeLimitError(safety.reason);
          if (!cancelled) pptxBytes = bytes;
        }
      } catch (cause) {
        if (!cancelled) {
          if (cause instanceof OfficeLimitError) {
            limitReason = cause.reason;
          } else {
            error = cause instanceof Error ? cause.message : String(cause);
          }
        }
      } finally {
        if (!cancelled) loading = false;
      }
    })();

    return cleanup;
  });

  // docx-preview 的页面样式（生成的 CSS 已消毒）：单独挂 <style>，随预览结果切换重建。
  $effect(() => {
    const host = docxCssHost;
    if (host === null) return;
    const css = docxResult?.css ?? '';
    host.innerHTML = '';
    if (css === '') return;
    const style = document.createElement('style');
    style.textContent = css;
    host.append(style);
    return () => {
      style.remove();
    };
  });

  async function handlePptxFallback(): Promise<void> {
    const bytes = pptxBytes;
    if (bytes === null || pptxFailed) return;
    pptxFailed = true;
    try {
      const { extractPptxOutline } = await import('./pptx-preview');
      const outline = await extractPptxOutline(bytes);
      if (pptxBytes === bytes) pptxOutline = outline;
    } catch {
      if (pptxBytes === bytes) pptxOutline = [];
    }
  }

  // 切换会话时文件卡属于旧对话：直接关闭，避免把旧会话文件继续展示在新会话上。
  // 必须按打开文件的归属会话判断：本组件挂在 App 根，取不到委派详情 / 卡片
  // 对话的会话上下文，读 chat.main 会在 Bot 对 Bot 交换会话里一打开就误关。
  $effect(() => {
    if (fileViewerRequestStale(fileViewer.current)) fileViewer.close();
  });

  // 非模态覆盖层：打开时把焦点移到关闭按钮，关闭时还给原来的元素。
  $effect(() => {
    if (!fileViewer.open) return;
    const previous = document.activeElement as HTMLElement | null;
    queueMicrotask(() => closeButton?.focus());
    return () => previous?.focus?.();
  });

  $effect(() => {
    if (!fileViewer.open) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.lightbox,
      onEscape: () => fileViewer.close(),
    });
  });

  // 预览页外链（docs/design/47）：主进程注入的桥接脚本拦截外链点击（target=_blank 被
  // sandbox 挡在 Blink 层，主进程导航守卫收不到）后 postMessage 过来，这里转交系统
  // 浏览器。只认「本 iframe 是 source + kepcup-file origin + 已知消息类型」；URL 的
  // scheme 白名单与打开限流都在主进程 `shell:openExternal` 兜底。失败 toast 去重：
  // 恶意页刷无效消息时不刷屏。
  let lastOpenLinkErrorAt = 0;
  $effect(() => {
    if (!fileViewer.open || htmlSession === null) return;
    const frame = htmlFrame;
    if (frame === null) return;
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== frame.contentWindow) return;
      if (!event.origin.toLowerCase().startsWith(`${FILE_APP_SCHEME}://`)) return;
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (data === null || typeof data !== 'object') return;
      if (data.type !== FILE_APP_OPEN_EXTERNAL_MESSAGE) return;
      if (typeof data.url !== 'string' || data.url === '') return;
      window.kepcup.openExternal(data.url).catch(() => {
        const at = Date.now();
        if (at - lastOpenLinkErrorAt < 3_000) return;
        lastOpenLinkErrorAt = at;
        toast.error(t('files.openLinkFailed'));
      });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  function close(event?: MouseEvent): void {
    event?.stopPropagation();
    fileViewer.close();
  }

  function download(): void {
    if (payload === null || target === null) return;
    const url = objectUrl ?? base64ObjectUrl(payload.dataBase64, payload.mime);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = displayName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    if (objectUrl === null) setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  let downloading = $state(false);

  /**
   * 下载兜底：不可预览格式（本次不再预读字节）与读取失败的格式也能拿到
   * 文件；远程端点没有系统「打开 / 显示位置」时，这是唯一出口。只在点击
   * 时读一次字节，读完立刻释放 objectURL。
   */
  async function downloadLazy(): Promise<void> {
    if (payload !== null) {
      download();
      return;
    }
    const request = current;
    const activeTarget = request?.target ?? null;
    if (activeTarget === null || downloading) return;
    if (activeTarget.kind === 'path') return;
    downloading = true;
    try {
      let data: FilePreviewPayload;
      if (activeTarget.kind === 'artifact') {
        data = await loadArtifactPreview(request?.conversationId ?? '', activeTarget.artifact);
      } else {
        const ref = activeTarget.attachment;
        const bytes = await loadAttachmentBytes(ref.id, ref.source);
        data = {
          path: ref.fileName,
          name: bytes.attachment?.fileName ?? ref.fileName,
          mime: bytes.attachment?.mime ?? ref.mime,
          size: bytes.attachment?.size ?? ref.size,
          dataBase64: bytes.dataBase64,
        };
      }
      const url = base64ObjectUrl(data.dataBase64, data.mime);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = displayName;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch {
      toast.error(t('files.loadFailed'));
    } finally {
      downloading = false;
    }
  }

  // D96 远程端点（web 构建）置灰桌面专属动作（capabilities 裁剪，不隐藏入口）：
  // 按钮仍可悬停看提示（title 换成「仅桌面」），handler 里兜底拦下。
  const canOpenExternal = $derived(endpointSupports('open-external'));
  const canReveal = $derived(endpointSupports('reveal-in-file-manager'));

  /**
   * 解析消息附件的本机绝对路径（主进程按 KEPCUP_HOME 解析并校验归属）。
   * 仅桌面本机会话可用；远程 / web 端点或解析失败返回 null。
   */
  async function resolveAttachmentLocalPath(
    conversationId: string,
    relPath: string,
  ): Promise<string | null> {
    const resolver = window.kepcup?.resolveAttachmentPath;
    if (typeof resolver !== 'function' || window.kepcup.isWeb === true) return null;
    try {
      return await resolver(conversationId, relPath);
    } catch {
      return null;
    }
  }

  /** 附件没有随带 relPath（引用快照 / 汇总附件）时，经 attachments 元数据解析本机路径。 */
  async function resolveAttachmentMetaPath(ref: FileViewerAttachment): Promise<string | null> {
    try {
      const bytes = await loadAttachmentBytes(ref.id, ref.source);
      if (bytes.attachment === null) return null;
      return await resolveAttachmentLocalPath(
        bytes.attachment.conversationId,
        bytes.attachment.relPath,
      );
    } catch {
      return null;
    }
  }

  async function copyPath(): Promise<void> {
    const value = copyPathValue;
    if (value === null || value.length === 0) return;
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('files.pathCopied'));
    } catch {
      toast.error(t('files.copyPathFailed'));
    }
  }

  async function openWithSystem(): Promise<void> {
    if (actionPath === null || !canOpenExternal) return;
    try {
      await window.kepcup.openPath(actionPath);
    } catch {
      toast.error(t('files.openFailed'));
    }
  }

  async function revealInFolder(): Promise<void> {
    if (actionPath === null || !canReveal) return;
    try {
      await window.kepcup.showItemInFolder(actionPath);
    } catch {
      toast.error(t('files.revealFailed'));
    }
  }
</script>

{#snippet actionButtons()}
  {#if target !== null}
    <div class="flex flex-wrap items-center justify-center gap-2">
      {#if actionPath !== null}
        <FileOpenActions path={actionPath} variant="panel" testId="file-viewer-actions" />
      {/if}
      {#if canDownload}
        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors hover:bg-accent disabled:opacity-50"
          disabled={downloading}
          onclick={() => void downloadLazy()}
          data-testid="file-viewer-download-panel"
        >
          <Download class="size-3.5" aria-hidden="true" />
          {t('files.download')}
        </button>
      {/if}
      {#if copyPathValue !== null && copyPathValue.length > 0}
        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors hover:bg-accent"
          onclick={() => void copyPath()}
          data-testid="file-viewer-copy-path"
        >
          <Copy class="size-3.5" aria-hidden="true" />
          {t('files.copyPath')}
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet actionsPanel(message: string)}
  <div class="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
    <p class="text-sm text-muted-foreground" data-testid="file-viewer-panel-message">{message}</p>
    {#if panelPath.length > 0}
      <p class="max-w-xl text-xs break-all text-muted-foreground">{panelPath}</p>
    {/if}
    {#if sizeForDisplay !== undefined}
      <p class="text-xs text-muted-foreground">{formatFileSize(sizeForDisplay)}</p>
    {/if}
    {#if locationNote !== null}
      <p class="max-w-xl text-xs text-muted-foreground" data-testid="file-viewer-location-note">
        {locationNote}
      </p>
    {/if}
    <div class="mt-1">
      {@render actionButtons()}
    </div>
  </div>
{/snippet}

{#if fileViewer.open && target !== null}
  <Portal>
    <div
      class="app-no-drag native-safe-area fixed inset-y-0 right-0 z-50 flex flex-col bg-background"
      style:left
      role="dialog"
      aria-label={displayName}
      data-testid="file-viewer"
      data-kind={kind}
      data-target-kind={target.kind}
    >
      <!-- 顶部即工具栏高度：header 自身是拖拽区（本浮层不挂 data-window-overlay，
           全局拖拽带不会盖住顶部），空白处拖窗口；文本与按钮挂 app-no-drag 不被
           拖拽占用。高度与按钮留空对齐左栏顶部容器（h-14 + size-9 居中，上下各
           10px）；圆形关闭按钮沿用左栏顶部按钮的样式。 -->
      <header
        class="app-drag relative flex h-14 shrink-0 items-center justify-center border-b bg-background px-20"
      >
        <button
          bind:this={closeButton}
          type="button"
          class="app-no-drag absolute top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-none transition-colors hover:text-foreground
            {narrowLayout.narrow && isMac ? 'left-20' : 'left-4'}"
          onclick={close}
          aria-label={t('files.close')}
          title={t('files.close')}
          data-testid="file-viewer-close"
        >
          <X class="size-5" aria-hidden="true" />
        </button>
        <div class="app-no-drag min-w-0 px-24 text-center">
          <div class="truncate text-sm font-medium" data-testid="file-viewer-title">
            {displayName}
          </div>
          <div class="truncate text-[11px] text-muted-foreground">
            {kindLabel}
            {#if payload !== null || htmlSession !== null}
              <span class="mx-1 opacity-50">·</span>
              {formatFileSize(payload?.size ?? htmlSession?.size)}
            {/if}
          </div>
        </div>
        {#if payload !== null || htmlSession !== null}
          <div
            class="app-no-drag absolute top-1/2 right-4 flex -translate-y-1/2 items-center gap-1"
          >
            <button
              type="button"
              class="flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground {canReveal &&
              actionPath !== null
                ? ''
                : 'opacity-50'}"
              aria-disabled={!canReveal || actionPath === null}
              onclick={() => void revealInFolder()}
              aria-label={t('files.reveal')}
              title={actionPath === null
                ? t('files.locationUnavailable')
                : canReveal
                  ? t('files.reveal')
                  : t('settings.desktopOnly')}
              data-testid="file-viewer-reveal"
            >
              <FolderOpen class="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground {canOpenExternal &&
              actionPath !== null
                ? ''
                : 'opacity-50'}"
              aria-disabled={!canOpenExternal || actionPath === null}
              onclick={() => void openWithSystem()}
              aria-label={t('files.openExternal')}
              title={actionPath === null
                ? t('files.locationUnavailable')
                : canOpenExternal
                  ? t('files.openExternal')
                  : t('settings.desktopOnly')}
              data-testid="file-viewer-open-external"
            >
              <ExternalLink class="size-4" aria-hidden="true" />
            </button>
            {#if payload !== null}
              <button
                type="button"
                class="flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onclick={download}
                aria-label={t('files.download')}
                title={t('files.download')}
                data-testid="file-viewer-download"
              >
                <Download class="size-4" aria-hidden="true" />
              </button>
            {/if}
          </div>
        {/if}
      </header>

      <div class="relative min-h-0 flex-1 overflow-hidden">
        {#if loading}
          <div class="flex h-full items-center justify-center text-sm text-muted-foreground">
            {t('files.loading')}
          </div>
        {:else if limitReason !== null}
          {@render actionsPanel(limitMessage)}
        {:else if error !== null}
          <div class="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
            <p class="text-sm text-destructive">{t('files.loadFailed')}</p>
            <p class="max-w-lg text-xs break-all text-muted-foreground">{error}</p>
            {#if locationNote !== null}
              <p
                class="max-w-lg text-xs text-muted-foreground"
                data-testid="file-viewer-location-note"
              >
                {locationNote}
              </p>
            {/if}
            <div class="mt-2">
              {@render actionButtons()}
            </div>
          </div>
        {:else if kind === 'image' && objectUrl !== null}
          <div class="flex h-full items-center justify-center bg-muted/30 p-6">
            <img
              src={objectUrl}
              alt={displayName}
              class="max-h-full max-w-full object-contain"
              data-testid="file-viewer-image"
            />
          </div>
        {:else if kind === 'video' && objectUrl !== null}
          <div class="flex h-full items-center justify-center bg-black p-6">
            <!-- svelte-ignore a11y_media_has_caption -->
            <video
              src={objectUrl}
              controls
              autoplay
              class="max-h-full max-w-full"
              data-testid="file-viewer-video"
            ></video>
          </div>
        {:else if kind === 'html' && htmlSession !== null}
          <!-- 完整 WebApp 档（kepcup-file://，docs/design/47）：脚本、网络、相对路径资源、
               localStorage 全部可用；隔离靠 sandbox 属性（无弹窗 / 无顶层导航 / 无下载）+
               独占协议源（与宿主不同源，碰不到 window.kepcup 与父窗口）。页内外链（含
               target=_blank）由主进程注入的桥接脚本 + 本组件的 message 监听转交系统浏览器。 -->
          <iframe
            title={displayName}
            bind:this={htmlFrame}
            sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
            referrerpolicy="no-referrer"
            src={`${FILE_APP_SCHEME}://${htmlSession.token}/${encodeURIComponent(htmlEntry)}`}
            class="h-full min-h-0 w-full flex-1 border-0 bg-white"
            data-testid="file-viewer-html"
          ></iframe>
        {:else if kind === 'markdown' && payload !== null}
          <div class="h-full overflow-auto">
            <div class="mx-auto max-w-4xl px-8 py-8">
              <div class="streamdown-wrap text-sm">
                <Markdown content={text} />
              </div>
            </div>
          </div>
        {:else if kind === 'pdf' && objectUrl !== null}
          <embed
            src={objectUrl}
            type="application/pdf"
            class="h-full w-full border-0"
            data-testid="file-viewer-pdf"
          />
        {:else if kind === 'document' && docxResult !== null}
          <div class="h-full overflow-auto bg-muted/30" data-testid="file-viewer-docx">
            <div bind:this={docxCssHost}></div>
            <div class="docx-preview-body min-h-full text-sm">
              <!-- eslint-disable-next-line svelte/no-at-html-tags -- docx-preview / mammoth output is sanitized by DOMPurify + DOM cleaner -->
              {@html docxResult.html}
            </div>
          </div>
        {:else if kind === 'spreadsheet' && sheetBook !== null}
          <div class="flex h-full min-h-0 flex-col" data-testid="file-viewer-sheet-view">
            {#if sheetBook.sheets.length > 1}
              <div class="flex shrink-0 gap-1 overflow-x-auto border-b px-3 py-2">
                {#each sheetBook.sheets as sheet, index (sheet.name)}
                  <button
                    type="button"
                    class="rounded-full px-3 py-1 text-xs transition-colors {index === activeSheet
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-accent'}"
                    onclick={() => (activeSheet = index)}>{sheet.name}</button
                  >
                {/each}
              </div>
            {/if}
            {#if sheetBook.truncatedSheets}
              <div
                class="shrink-0 border-b bg-muted/50 px-3 py-1.5 text-[11px] text-muted-foreground"
                data-testid="file-viewer-sheet-truncated-sheets"
              >
                {t('files.sheet.truncatedSheets', {
                  shown: sheetBook.sheets.length,
                  total: sheetBook.totalSheets,
                })}
              </div>
            {/if}
            {#if currentSheet === null || currentSheet.empty || currentSheet.rows.length === 0}
              <div
                class="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground"
                data-testid="file-viewer-sheet-empty"
              >
                {t('files.sheet.empty')}
              </div>
            {:else}
              {#if currentSheet.truncatedRows || currentSheet.truncatedColumns}
                <div
                  class="shrink-0 border-b bg-muted/50 px-3 py-1.5 text-[11px] text-muted-foreground"
                  data-testid="file-viewer-sheet-truncated"
                >
                  {#if currentSheet.truncatedRows}
                    {t('files.sheet.truncatedRows', {
                      shown: currentSheet.displayedRows,
                      total: currentSheet.totalRows,
                    })}
                  {/if}
                  {#if currentSheet.truncatedRows && currentSheet.truncatedColumns}
                    <span class="mx-1 opacity-50">·</span>
                  {/if}
                  {#if currentSheet.truncatedColumns}
                    {t('files.sheet.truncatedColumns', {
                      shown: currentSheet.displayedColumns,
                      total: currentSheet.totalColumns,
                    })}
                  {/if}
                </div>
              {/if}
              <div class="min-h-0 flex-1 overflow-auto">
                <table class="border-separate border-spacing-0 text-xs">
                  <colgroup>
                    {#each currentSheet.columnWidthsPx as width, c (c)}
                      <col style:width={`${width}px`} />
                    {/each}
                  </colgroup>
                  <tbody>
                    {#each currentSheet.rows as row, r (r)}
                      <tr>
                        {#each row as cell, c (c)}
                          {#if !cell.covered}
                            {#if cell.isHeader}
                              <th
                                scope="col"
                                class="sticky top-0 z-10 border-r border-b bg-muted px-2 py-1 text-left font-medium whitespace-nowrap"
                                rowspan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                                colspan={cell.colSpan > 1 ? cell.colSpan : undefined}
                              >
                                {cell.text}
                              </th>
                            {:else}
                              <td
                                class="border-r border-b px-2 py-1 whitespace-nowrap"
                                rowspan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                                colspan={cell.colSpan > 1 ? cell.colSpan : undefined}
                              >
                                {cell.text}
                              </td>
                            {/if}
                          {/if}
                        {/each}
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </div>
        {:else if kind === 'presentation' && extension === '.pptx' && pptxBytes !== null && !pptxFailed}
          <PptxViewer bytes={pptxBytes} onfallback={() => void handlePptxFallback()} />
        {:else if kind === 'presentation' && extension === '.pptx' && pptxFailed}
          <div class="h-full overflow-auto p-6">
            <div class="mx-auto max-w-3xl space-y-4">
              <div class="rounded-lg border bg-muted/30 px-4 py-3 text-center">
                <p class="text-xs text-muted-foreground">{t('files.pptx.fallback')}</p>
                <div class="mt-2">{@render actionButtons()}</div>
              </div>
              {#if pptxOutline === null}
                <div class="py-6 text-center text-sm text-muted-foreground">
                  {t('files.loading')}
                </div>
              {:else if pptxOutline.length === 0}
                <p class="text-sm text-muted-foreground" data-testid="file-viewer-pptx-empty">
                  {t('files.pptx.noText')}
                </p>
              {:else}
                <div class="space-y-3" data-testid="file-viewer-pptx-outline">
                  {#each pptxOutline as slide (slide.index)}
                    <section class="rounded-lg border p-4">
                      <h3 class="mb-1 text-xs font-medium text-muted-foreground">
                        {t('files.pptx.slide', { index: slide.index })}
                      </h3>
                      {#if slide.lines.length === 0}
                        <p class="text-xs text-muted-foreground">—</p>
                      {:else}
                        <ul class="list-disc space-y-1 pl-5 text-sm">
                          {#each slide.lines as line, i (i)}
                            <li class="break-words whitespace-pre-wrap">{line}</li>
                          {/each}
                        </ul>
                      {/if}
                    </section>
                  {/each}
                </div>
              {/if}
            </div>
          </div>
        {:else if kind === 'code' && payload !== null}
          <CodeViewer code={text} language={codeLanguageOf(lookupPath)} fileName={displayName} />
        {:else if kind === 'text' && payload !== null}
          <div class="h-full overflow-auto">
            <pre
              class="min-h-full p-6 font-mono text-xs leading-relaxed whitespace-pre-wrap">{text}</pre>
          </div>
        {:else}
          {@render actionsPanel(panelMessage)}
        {/if}
      </div>
    </div>
  </Portal>
{/if}
