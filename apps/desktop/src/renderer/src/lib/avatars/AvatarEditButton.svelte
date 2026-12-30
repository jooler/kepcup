<script lang="ts">
  /**
   * 可点击头像（联系人备注头像 / 个人资料同款交互抽成公用组件）：
   * 点击头像 → 选本地图片 → {@link AvatarCropper} 裁切弹框 → 确认后把裁切编码结果
   * 交给 `onsaved`（保存失败 / 取消都不改动当前头像）。
   * - `maxBytes` 给定（备注头像 128 KiB）时由 AvatarCropper 迭代压缩并可能输出
   *   webp / jpeg；缺省仍输出 256px PNG（与既有个人头像上传一致）。
   * - 保存期间（内部 saving 或外部 busy）禁用再次打开选图，失败保留裁切弹框可重试。
   */
  import { LoaderCircle, Pencil } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import AvatarCropper from './AvatarCropper.svelte';
  import type { AvatarImageMime, AvatarPayload } from './upload-image';

  let {
    src = null,
    name,
    class: className = 'size-20',
    textClass = 'text-2xl',
    busy = false,
    disabled = false,
    maxBytes = null,
    onsaved,
    testId,
    inputTestId,
    pickTestId,
    ariaLabel,
    title,
  }: {
    /** 当前头像（公开头像 / 备注头像 / data URL）；null = 首字母占位。 */
    src?: string | null;
    /** 无头像时的首字母来源。 */
    name: string;
    /** 头像圆形尺寸 class（外层元素）。 */
    class?: string;
    /** 首字母字号 class。 */
    textClass?: string;
    /** 外部保存 / 加载在途。 */
    busy?: boolean;
    /** 不可编辑时只展示头像（不渲染选图按钮）。 */
    disabled?: boolean;
    /** 输出体积上限（字节）；null = 不压缩（PNG）。 */
    maxBytes?: number | null;
    onsaved: (result: {
      mime: AvatarImageMime;
      bytesBase64: string;
      dataUrl: string;
    }) => Promise<boolean> | boolean;
    testId?: string;
    inputTestId?: string;
    pickTestId?: string;
    ariaLabel?: string;
    title?: string;
  } = $props();

  const initial = $derived(Array.from(name.trim())[0]?.toUpperCase() ?? '?');

  let cropFile = $state<File | null>(null);
  let saving = $state(false);
  let inputEl: HTMLInputElement | null = $state(null);
  const working = $derived(saving || busy);

  function pickFile(): void {
    if (disabled || working) return;
    inputEl?.click();
  }

  function onPickFile(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|gif|svg)$/i.test(file.name)) {
      toast.error(t('avatars.edit.notImage'));
      return;
    }
    cropFile = file;
  }

  async function onCropConfirm(payload: AvatarPayload): Promise<void> {
    saving = true;
    try {
      const dataUrl = `data:${payload.mime};base64,${payload.bytesBase64}`;
      const ok = await onsaved({
        mime: payload.mime,
        bytesBase64: payload.bytesBase64,
        dataUrl,
      });
      if (ok === false) return;
      cropFile = null;
    } catch {
      toast.error(t('avatars.edit.saveFailed'));
    } finally {
      saving = false;
    }
  }
</script>

<div class="group relative shrink-0 {className}" data-testid={testId}>
  {#if src !== null && src.trim().length > 0}
    <img {src} alt="" class="size-full rounded-full border object-cover" draggable="false" />
  {:else}
    <span
      class="flex size-full items-center justify-center rounded-full border bg-foreground text-background {textClass}"
      aria-hidden="true"
    >
      {initial}
    </span>
  {/if}
  {#if !disabled}
    <button
      type="button"
      class="absolute inset-0 flex cursor-pointer items-center justify-center rounded-full bg-black/50 text-white transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait {working
        ? 'opacity-100'
        : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100'}"
      disabled={working}
      onclick={pickFile}
      aria-label={ariaLabel ?? (working ? t('avatars.edit.uploading') : t('avatars.edit.change'))}
      title={title ?? (working ? t('avatars.edit.uploading') : t('avatars.edit.change'))}
      data-testid={pickTestId}
    >
      {#if working}
        <LoaderCircle class="size-5 animate-spin" aria-hidden="true" />
      {:else}
        <Pencil class="size-5" aria-hidden="true" />
      {/if}
    </button>
    <input
      bind:this={inputEl}
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,.svg"
      class="hidden"
      onchange={onPickFile}
      data-testid={inputTestId}
    />
  {/if}
</div>

{#if cropFile !== null}
  <AvatarCropper
    file={cropFile}
    busy={working}
    {maxBytes}
    onconfirm={(payload) => void onCropConfirm(payload)}
    oncancel={() => {
      if (!saving) cropFile = null;
    }}
  />
{/if}
