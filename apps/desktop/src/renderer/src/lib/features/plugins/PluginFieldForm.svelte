<script lang="ts">
  import type { PluginFieldSummary } from '@kepcup/shared';
  import { Eye, EyeOff } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Button } from '$lib/components/ui/button';

  /**
   * 插件字段表单（D105 P3，从 PluginConsentPanel 的渲染循环抽出；P4 补齐路径选择器与
   * 敏感已存占位）：宿主按 `PluginFieldSummary` 列表自动构建表单，值整对象双向绑定。
   * 复用处——安装同意卡的 MCPB user_config、插件卡的实例表单、插件卡「设置」表单。
   * `idScope` 生成表单控件的 id / testid 前缀（同一页面多组字段时不冲突）。
   * directory / file 字段在桌面端点附系统路径选择按钮（值仍是路径字符串，手填也可）。
   * `masked` 字段（Token / Key 类）：隐藏态只读展示「`-` 及其之前 + 6 个 `*` + 末 4 位」，
   * 输入框后方眼睛按钮切换明文（明文态可编辑；值本身存 config，可随时保存）。
   * D152：`options` → 原生下拉（值仍是 string），`multiline` → textarea（敏感多行给
   * 「已设置，留空保持不变」占位，不套掩码单行）；敏感字段可选「清除 / 撤销」交互，
   * 由调用方通过 `onClearSensitive` + `clearedSensitiveKeys` 控制（不传则行为不变）。
   */

  let {
    fields,
    values = $bindable(),
    idScope,
    testid,
    /** 有存值 secret 的敏感字段键：输入框给「已保存」占位（值本身永不回显）。 */
    storedSensitiveKeys = [],
    /** 点击「清除 / 撤销」：调用方按当前状态切换（toggle），组件不持有 clear 列表。 */
    onClearSensitive = undefined,
    /** 已被用户标记「将清除」的敏感字段键（仅展示；真正删除由保存请求完成）。 */
    clearedSensitiveKeys = [],
    /** 下拉选项的展示文案（缺省 = 原样显示 option 字符串）。 */
    optionText = undefined,
  }: {
    fields: PluginFieldSummary[];
    /** 当前值（`Record<fieldKey, string | number | boolean | string[]>`）。 */
    values: Record<string, unknown>;
    /** 控件 id / testid 的命名空间（如 `plugins-consent` 或 `mail-instance`）。 */
    idScope: string;
    testid?: string | undefined;
    storedSensitiveKeys?: readonly string[];
    onClearSensitive?: ((key: string) => void) | undefined;
    clearedSensitiveKeys?: readonly string[];
    optionText?: ((field: PluginFieldSummary, option: string) => string) | undefined;
  } = $props();

  const canPick = $derived(
    window.kepcup?.platform?.selectDirectory !== undefined ||
      window.kepcup?.platform?.selectFile !== undefined,
  );

  /** 掩码段：固定 6 个 `*`（隐藏中间内容，不泄露长度）。 */
  const MASK = '******';
  /** 每个掩码字段是否处于明文态（key → revealed）。 */
  let revealed = $state<Record<string, boolean>>({});

  function stringValue(key: string): string {
    return (values[key] as string | undefined) ?? '';
  }

  function setValue(key: string, value: unknown): void {
    values = { ...values, [key]: value };
  }

  function toggleReveal(key: string): void {
    revealed = { ...revealed, [key]: !revealed[key] };
  }

  /**
   * 掩码规则（`masked` 字段）：首个 `-` 及其之前的内容原样显示，末 4 位显示，
   * 中间固定替换为 6 个 `*`（如 `eu-ab12******wx9z`）；无 `-` 时取前 4 位做前缀，
   * 内容过短（前缀 + 末 4 位已覆盖全串）时整体只显示 6 个 `*`。
   */
  function maskSecret(value: string): string {
    if (value.length <= 8) return MASK;
    const dash = value.indexOf('-');
    const prefix = dash >= 0 ? value.slice(0, dash + 1) : value.slice(0, 4);
    if (value.length - prefix.length - 4 <= 0) return MASK;
    return `${prefix}${MASK}${value.slice(-4)}`;
  }

  async function pickPath(field: PluginFieldSummary): Promise<void> {
    const picked =
      field.type === 'directory'
        ? await window.kepcup?.platform?.selectDirectory?.()
        : await window.kepcup?.platform?.selectFile?.([]);
    if (picked !== null && picked !== undefined) setValue(field.key, picked);
  }

  /** 已标记「将清除」的敏感字段（保存时由调用方放进 `clearSecrets`）。 */
  function isCleared(key: string): boolean {
    return clearedSensitiveKeys.includes(key);
  }

  /** 敏感字段有存值（或已标记清除）且调用方提供清除回调时，才渲染清除交互。 */
  function canClear(field: PluginFieldSummary): boolean {
    return (
      field.sensitive === true &&
      onClearSensitive !== undefined &&
      (storedSensitiveKeys.includes(field.key) || isCleared(field.key))
    );
  }

  /**
   * 敏感字段的已存占位：多行（私钥）用「已设置，留空保持不变」；已标记清除时不再
   * 暗示「留空会保留」，由清除行说明将删除。
   */
  function storedPlaceholder(field: PluginFieldSummary): string | undefined {
    if (field.sensitive !== true) return undefined;
    if (!storedSensitiveKeys.includes(field.key) || isCleared(field.key)) return undefined;
    return field.multiline === true
      ? t('plugins.fieldForm.storedMultiline')
      : t('plugins.fieldForm.stored');
  }
</script>

{#snippet clearControl(field: PluginFieldSummary)}
  {#if canClear(field)}
    <div
      class="flex flex-wrap items-center gap-2 text-xs"
      data-testid={`${idScope}-clear-row-${field.key}`}
    >
      {#if isCleared(field.key)}
        <span class="text-destructive">{t('plugins.fieldForm.clearing')}</span>
        <Button
          size="sm"
          variant="ghost"
          onclick={() => onClearSensitive?.(field.key)}
          data-testid={`${idScope}-undo-clear-${field.key}`}
        >
          {t('plugins.fieldForm.undoClear')}
        </Button>
      {:else}
        <Button
          size="sm"
          variant="outline"
          onclick={() => onClearSensitive?.(field.key)}
          data-testid={`${idScope}-clear-${field.key}`}
        >
          {t('plugins.fieldForm.clear')}
        </Button>
      {/if}
    </div>
  {/if}
{/snippet}

<div class="space-y-2" data-testid={testid}>
  {#each fields as field (field.key)}
    <div class="grid gap-1">
      <Label for={`${idScope}-${field.key}`} class="text-xs">
        {field.title}
        {#if field.required}<span class="text-destructive">· {t('plugins.consent.required')}</span>{/if}
        {#if field.sensitive}<span class="text-muted-foreground"
            >· {t('plugins.consent.sensitive')}</span
          >{/if}
      </Label>
      {#if field.type === 'boolean'}
        <Checkbox
          id={`${idScope}-${field.key}`}
          checked={values[field.key] === true}
          onCheckedChange={(checked) => setValue(field.key, checked === true)}
        />
      {:else if field.options !== undefined && field.multiple !== true}
        <!-- D152：string 枚举（如 SSH 认证方式）。值仍是 string；空值 + required 用字段
             标题作占位（禁用），非必填可以选回空。`multiple` 同时声明时不做单选
             误渲染，回落到下面的多值 textarea。 -->
        <select
          id={`${idScope}-${field.key}`}
          class="h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
          value={stringValue(field.key)}
          onchange={(event) => setValue(field.key, event.currentTarget.value)}
          data-testid={`${idScope}-field-${field.key}`}
        >
          {#if stringValue(field.key) === ''}
            <option value="" disabled={field.required}>{field.title}</option>
          {/if}
          {#each field.options as option (option)}
            <option value={option}>{optionText?.(field, option) ?? option}</option>
          {/each}
        </select>
      {:else if field.multiline === true}
        <!-- D152：多行文本（私钥 / 口令）；敏感字段不套掩码单行，空值给「已设置」占位。 -->
        <textarea
          id={`${idScope}-${field.key}`}
          class="min-h-24 rounded-md border border-input bg-background px-3 py-1.5 text-sm {field.sensitive
            ? 'font-mono'
            : ''}"
          spellcheck="false"
          placeholder={storedPlaceholder(field)}
          value={stringValue(field.key)}
          oninput={(event) => setValue(field.key, event.currentTarget.value)}
          data-testid={`${idScope}-field-${field.key}`}></textarea>
      {:else if field.multiple}
        <textarea
          id={`${idScope}-${field.key}`}
          class="min-h-16 rounded-md border border-input bg-background px-3 py-1.5 text-sm"
          value={(values[field.key] as string | undefined) ?? ''}
          oninput={(event) => setValue(field.key, event.currentTarget.value)}
          data-testid={`${idScope}-field-${field.key}`}></textarea>
      {:else if (field.type === 'directory' || field.type === 'file') && canPick}
        <div class="flex items-center gap-2">
          <Input
            id={`${idScope}-${field.key}`}
            class="h-8 flex-1"
            value={(values[field.key] as string | undefined) ?? ''}
            oninput={(event) => setValue(field.key, event.currentTarget.value)}
            data-testid={`${idScope}-field-${field.key}`}
          />
          <Button
            size="sm"
            variant="outline"
            onclick={() => void pickPath(field)}
            data-testid={`${idScope}-pick-${field.key}`}
          >
            {field.type === 'directory' ? t('plugins.pickFolder') : t('plugins.pickFile')}
          </Button>
        </div>
      {:else if field.type === 'string' && field.masked && !field.sensitive}
        <!-- 掩码字段：非明文态且已有值 = 只读展示掩码（防止在掩码文本上继续输入产生
             垃圾值），眼睛按钮切明文编辑；空值态可直接输入——首个 oninput 自动进入
             明文态，避免「敲一个字符就被掩码锁死」。 -->
        <div class="flex items-center gap-2">
          <Input
            id={`${idScope}-${field.key}`}
            class="h-8 flex-1"
            type="text"
            autocomplete="off"
            readonly={revealed[field.key] !== true && stringValue(field.key) !== ''}
            value={revealed[field.key] === true || stringValue(field.key) === ''
              ? stringValue(field.key)
              : maskSecret(stringValue(field.key))}
            oninput={(event) => {
              if (revealed[field.key] !== true) {
                revealed = { ...revealed, [field.key]: true };
              }
              setValue(field.key, event.currentTarget.value);
            }}
            data-testid={`${idScope}-field-${field.key}`}
          />
          <Button
            size="sm"
            variant="outline"
            onclick={() => toggleReveal(field.key)}
            aria-label={revealed[field.key] === true
              ? t('plugins.fieldForm.hide')
              : t('plugins.fieldForm.reveal')}
            title={revealed[field.key] === true
              ? t('plugins.fieldForm.hide')
              : t('plugins.fieldForm.reveal')}
            data-testid={`${idScope}-reveal-${field.key}`}
          >
            {#if revealed[field.key] === true}
              <EyeOff class="size-3.5" aria-hidden="true" />
            {:else}
              <Eye class="size-3.5" aria-hidden="true" />
            {/if}
          </Button>
        </div>
      {:else}
        <Input
          id={`${idScope}-${field.key}`}
          class="h-8"
          type={field.sensitive ? 'password' : field.type === 'number' ? 'number' : 'text'}
          autocomplete="off"
          min={field.type === 'number' && field.min !== undefined ? field.min : undefined}
          max={field.type === 'number' && field.max !== undefined ? field.max : undefined}
          placeholder={storedPlaceholder(field)}
          value={(values[field.key] as string | undefined) ?? ''}
          oninput={(event) => setValue(field.key, event.currentTarget.value)}
          data-testid={`${idScope}-field-${field.key}`}
        />
      {/if}
      {@render clearControl(field)}
      {#if field.description !== undefined && field.description.length > 0}
        <p class="text-xs text-muted-foreground">{field.description}</p>
      {/if}
    </div>
  {/each}
</div>
