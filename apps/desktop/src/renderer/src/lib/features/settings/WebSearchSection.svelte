<script lang="ts">
  import type { ProviderKeyPreview, SettingValues, WebSearchProviderId } from '@kepcup/shared';
  import { untrack } from 'svelte';
  import { t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Badge } from '$lib/components/ui/badge';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Switch } from '$lib/components/ui/switch';
  import { Pencil, Trash2 } from '@lucide/svelte';

  /**
   * 「联网检索」section（docs/design/21-web-search.md，D62，多 Key 池）：
   * - 设置页（embedded=false）：两栏布局，形态对齐大模型供应商的多 Key 设置——
   *   左栏三家检索供应商列表（带 Key 状态点与「当前使用」标记），右栏为选中
   *   供应商的 Key 池（每条 Key 可备注别名 / 启停 / 单独测试 / 删除，可继续追加
   *   新 Key）。Key 存密钥表多 Key 池（`websearch:{provider}` +
   *   `websearch:{provider}:key:{NNNN}`），调用时在启用中的 Key 间轮询；列表只回
   *   掩码预览，明文永不出 core。
   * - 对话内设置卡（embedded=true）：紧凑形态（供应商下拉 + Key 输入 + 测试 +
   *   保存），保存成功后回调 onSaved（inline setup 的继续对话钩子）。prefill：
   *   对话内设置卡里 Bot 给的非敏感预填（`provider`；Key 永远由用户自己填）。
   */
  let {
    testid,
    embedded = false,
    prefill = null,
    onSaved,
  }: {
    /** data-testid 前缀。 */
    testid: string;
    /** 紧凑形态：不渲染 section 标题与说明（对话内卡片场景）。 */
    embedded?: boolean;
    /** 非敏感预填（对话内设置卡）。 */
    prefill?: SettingValues | null;
    onSaved?: () => void;
  } = $props();

  const PROVIDERS: Array<{ id: WebSearchProviderId; name: string; consoleUrl: string }> = [
    { id: 'tavily', name: 'Tavily', consoleUrl: 'https://app.tavily.com' },
    { id: 'brave', name: 'Brave Search', consoleUrl: 'https://api-dashboard.search.brave.com' },
    { id: 'bocha', name: '博查 Bocha', consoleUrl: 'https://open.bochaai.com' },
  ];

  const stored = $derived(settingsStore.settings?.webSearch.provider ?? null);

  function keyPreviewsOf(provider: WebSearchProviderId): ProviderKeyPreview[] {
    return settingsStore.searchKeys.find((state) => state.provider === provider)?.keyPreviews ?? [];
  }

  function hasKeyOf(provider: WebSearchProviderId): boolean {
    return settingsStore.searchKeys.find((state) => state.provider === provider)?.hasKey ?? false;
  }

  /** 左栏状态点：ready = 有启用中的 Key；incomplete = 有 Key 但已全部停用；unconfigured = 未配置。 */
  function statusOf(provider: WebSearchProviderId): 'ready' | 'incomplete' | 'unconfigured' {
    if (hasKeyOf(provider)) return 'ready';
    return keyPreviewsOf(provider).length > 0 ? 'incomplete' : 'unconfigured';
  }

  // --- 设置页：两栏（左供应商列表 / 右 Key 池） --------------------------------

  /** 左栏选中的供应商；缺省跟随当前启用的供应商（只在用户未手动选过时同步）。 */
  let selected = $state<WebSearchProviderId>('tavily');
  let selectedPicked = $state(false);

  $effect(() => {
    const active = stored;
    if (!selectedPicked && active !== null) selected = active;
  });

  const selectedProvider = $derived(
    PROVIDERS.find((item) => item.id === selected) ?? PROVIDERS[0]!,
  );
  const selectedPreviews = $derived(keyPreviewsOf(selected));

  /** 追加新 Key 的输入框内容（失焦 / 回车提交）。 */
  let newKey = $state('');
  let busy = $state(false);
  let testingKeyIndex = $state<number | null>(null);
  let removingKeyIndex = $state<number | null>(null);
  /** 别名输入草稿（键 = `${provider}:${index}`）：编辑中不被刷新回写覆盖，失焦 / 回车提交。 */
  let aliasDrafts = $state<Record<string, string>>({});
  /** 正在编辑别名的行下标；null = 列表态（别名以文字 + 笔图标展示）。 */
  let editingAliasIndex = $state<number | null>(null);
  /** 编辑中的别名输入框：提交失败后重新聚焦（blur 已发生，autofocus 不会二次生效）。 */
  let aliasInput: HTMLInputElement | null = $state(null);

  function selectProvider(id: WebSearchProviderId): void {
    if (selected === id) return;
    selected = id;
    selectedPicked = true;
    // 切换供应商时清掉本栏的编辑态（别名草稿 / 新 Key 输入），不跨供应商残留。
    aliasDrafts = {};
    editingAliasIndex = null;
    newKey = '';
  }

  function aliasDraftKey(index: number): string {
    return `${selected}:${index}`;
  }

  /** 增删 Key 后下标会移位，丢弃别名草稿与编辑态（已提交的值在刷新里回显）。 */
  function clearAliasDrafts(): void {
    aliasDrafts = {};
    editingAliasIndex = null;
  }

  async function commitNewKey(): Promise<void> {
    const value = newKey.trim();
    if (value.length === 0 || busy) return;
    busy = true;
    try {
      await settingsStore.addSearchKey(selected, value);
      newKey = '';
    } catch (error) {
      toast.error(String((error as Error).message ?? error));
    } finally {
      busy = false;
    }
  }

  function onNewKeyKeydown(event: KeyboardEvent & { currentTarget: HTMLInputElement }): void {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    }
  }

  /** 设为 / 取消当前检索供应商（settings.webSearch.provider）。 */
  async function setActive(checked: boolean): Promise<void> {
    try {
      await settingsStore.update({ webSearch: { provider: checked ? selected : null } });
    } catch (error) {
      toast.error(String((error as Error).message ?? error));
      await settingsStore.refresh().catch(() => undefined);
    }
  }

  async function removeKeyAt(index: number): Promise<void> {
    if (removingKeyIndex !== null) return;
    removingKeyIndex = index;
    try {
      await settingsStore.removeSearchKeyAt(selected, index);
      clearAliasDrafts();
    } catch (error) {
      toast.error(String((error as Error).message ?? error));
    } finally {
      removingKeyIndex = null;
    }
  }

  /** 进入别名编辑：草稿预填当前别名。删除进行中不进入（下标即将移位）。 */
  function startEditAlias(index: number): void {
    if (removingKeyIndex !== null) return;
    const preview = selectedPreviews[index];
    if (preview === undefined) return;
    aliasDrafts[aliasDraftKey(index)] = preview.alias ?? '';
    editingAliasIndex = index;
  }

  /** 退出别名编辑且不保存（Esc）。 */
  function cancelAliasEdit(): void {
    if (editingAliasIndex === null) return;
    delete aliasDrafts[aliasDraftKey(editingAliasIndex)];
    editingAliasIndex = null;
  }

  /** 别名提交（失焦 / 回车）：空串清除别名，其余 trim 后落库；未改动时仅退出编辑。 */
  async function commitAlias(index: number): Promise<void> {
    const preview = selectedPreviews[index];
    const draftKey = aliasDraftKey(index);
    const draft = aliasDrafts[draftKey];
    const exitEdit = (): void => {
      if (editingAliasIndex === index) editingAliasIndex = null;
    };
    if (preview === undefined || draft === undefined) {
      exitEdit();
      return;
    }
    const value = draft.trim();
    if (value === (preview.alias ?? '')) {
      delete aliasDrafts[draftKey];
      exitEdit();
      return;
    }
    try {
      await settingsStore.setSearchKeyMeta(selected, index, { alias: value });
      delete aliasDrafts[draftKey];
      exitEdit();
    } catch (error) {
      // 提交失败保持编辑态，草稿留在输入框里可改后重试；blur 已发生，重新聚焦。
      toast.error(String((error as Error).message ?? error));
      aliasInput?.focus();
    }
  }

  function onAliasKeydown(event: KeyboardEvent & { currentTarget: HTMLInputElement }): void {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelAliasEdit();
    }
  }

  /** 启停单个 Key：停用的 Key 调用时跳过（全部停用 = 无可用 Key）。失败时用权威状态回写开关。 */
  async function toggleKeyAt(index: number, checked: boolean): Promise<void> {
    try {
      await settingsStore.setSearchKeyMeta(selected, index, { enabled: checked });
    } catch (error) {
      toast.error(String((error as Error).message ?? error));
      await settingsStore.refreshSearchKeys().catch(() => undefined);
    }
  }

  /** 只测这一条已存 Key（停用的 Key 也可显式测试）；明文不出 core。 */
  async function testKeyAt(index: number): Promise<void> {
    if (testingKeyIndex !== null) return;
    testingKeyIndex = index;
    try {
      const result = await settingsStore.testSearch(selected, undefined, index);
      if (result.ok) {
        toast.success(t('settings.providerKeyTestOk'));
      } else {
        toast.error(
          t('settings.providerKeyTestFailed', {
            reason: result.error ?? t('settings.webSearchTestFailed'),
          }),
        );
      }
    } catch (error) {
      toast.error(
        t('settings.providerKeyTestFailed', { reason: String((error as Error).message ?? '') }),
      );
    } finally {
      testingKeyIndex = null;
    }
  }

  // --- 对话内设置卡：紧凑表单（embedded） -------------------------------------

  let embedProvider = $state<WebSearchProviderId | ''>('');
  let embedKey = $state('');
  const embedStored = $derived(stored);
  /** 有未保存的修改（供应商 / key 任一变化）。 */
  const embedDirty = $derived(
    embedProvider !== '' && (embedStored !== embedProvider || embedKey.length > 0),
  );

  // 同步已存配置到表单；用户编辑中（dirty）不覆盖。
  $effect(() => {
    if (!embedded || embedDirty) return;
    embedProvider = stored ?? '';
    embedKey = '';
  });

  // 预填（设置卡）：在上面的同步之后套用一次；与已存值不同即成为「编辑中」。
  let prefillApplied = false;
  $effect(() => {
    if (!embedded || prefillApplied || prefill === null) return;
    prefillApplied = true;
    const wanted = prefill.provider;
    const known = PROVIDERS.find((entry) => entry.id === wanted);
    if (known !== undefined) untrack(() => (embedProvider = known.id));
  });

  const embedPreviews = $derived(
    embedProvider === '' ? [] : keyPreviewsOf(embedProvider as WebSearchProviderId),
  );

  /** 落盘供应商并（如填了新 Key）追加到该供应商的 Key 池。 */
  async function persistEmbed(): Promise<void> {
    if (embedProvider === '') throw new Error(t('settings.webSearchMissingProvider'));
    await settingsStore.update({ webSearch: { provider: embedProvider } });
    if (embedKey.trim().length > 0) {
      await settingsStore.addSearchKey(embedProvider, embedKey.trim());
      embedKey = '';
    }
  }

  async function saveEmbed(): Promise<void> {
    busy = true;
    try {
      await persistEmbed();
      toast.success(t('settings.saved'));
      onSaved?.();
    } catch (error) {
      toast.error(String((error as Error).message ?? error));
    } finally {
      busy = false;
    }
  }

  async function testEmbed(): Promise<void> {
    if (embedProvider === '') return;
    testingKeyIndex = -1;
    try {
      // 按设计「未保存先测」（不落库）：输入框有 key 用入参（服务端不存），
      // 留空则测已存 Key 池里首个启用的 Key。落库只经「保存」按钮。
      const result = await settingsStore.testSearch(
        embedProvider,
        embedKey.trim().length > 0 ? embedKey.trim() : undefined,
      );
      if (result.ok) {
        toast.success(
          t('settings.webSearchTestOk', {
            count: result.resultCount ?? 0,
            ms: result.elapsedMs ?? 0,
          }),
        );
      } else {
        toast.error(
          t('settings.testFailed', {
            reason: result.error ?? t('settings.webSearchTestFailed'),
          }),
        );
      }
    } catch (error) {
      toast.error(String((error as Error).message ?? error));
    } finally {
      testingKeyIndex = null;
    }
  }
</script>

{#if embedded}
  <section class="space-y-3" data-testid={`${testid}-section`}>
    <div class="space-y-3 rounded-xl border px-4 py-3.5">
      <div class="grid gap-3 sm:grid-cols-2">
        <div class="grid gap-1.5">
          <Label for={`${testid}-provider`}>{t('settings.webSearchProviderLabel')}</Label>
          <select
            id={`${testid}-provider`}
            class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
            bind:value={embedProvider}
            data-testid={`${testid}-provider`}
          >
            <option value="">—</option>
            {#each PROVIDERS as item (item.id)}
              <option value={item.id}>{item.name}</option>
            {/each}
          </select>
        </div>
        <div class="grid gap-1.5">
          <Label for={`${testid}-key`}>{t('settings.providerKey')}</Label>
          <Input
            id={`${testid}-key`}
            class="h-9"
            type="password"
            placeholder={t('settings.providerKeyAddPlaceholder')}
            bind:value={embedKey}
            disabled={embedProvider === ''}
            data-testid={`${testid}-key`}
          />
          {#if embedProvider !== ''}
            <p class="text-xs text-muted-foreground">
              {t('settings.webSearchKeyHint', {
                url: PROVIDERS.find((item) => item.id === embedProvider)?.consoleUrl ?? '',
              })}
            </p>
            {#if embedPreviews.length > 0}
              <p class="text-xs text-muted-foreground">
                {t('settings.providerKeyCount', { count: embedPreviews.length })}
              </p>
            {/if}
          {/if}
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={busy || !embedDirty}
          onclick={() => void saveEmbed()}
          data-testid={`${testid}-save`}
        >
          {t('settings.save')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || testingKeyIndex !== null || embedProvider === ''}
          onclick={() => void testEmbed()}
          data-testid={`${testid}-test`}
        >
          {testingKeyIndex !== null ? t('settings.testing') : t('settings.test')}
        </Button>
        {#if embedStored !== null}
          <Badge variant="outline">
            {PROVIDERS.find((item) => item.id === embedStored)?.name ?? embedStored}
          </Badge>
        {:else}
          <Badge variant="outline">{t('settings.webSearchNotConfigured')}</Badge>
        {/if}
      </div>
    </div>
  </section>
{:else}
  <section class="space-y-3" data-testid={`${testid}-section`}>
    <h3 class="text-sm font-medium">{t('settings.webSearchTitle')}</h3>
    <p class="text-xs text-muted-foreground">{t('settings.webSearchHint')}</p>

    <!-- 两栏卡：左栏供应商列表，右栏选中供应商的 Key 池（形态对齐大模型供应商）。 -->
    <div
      class="flex flex-col gap-0 overflow-hidden rounded-xl border sm:flex-row"
      data-testid={`${testid}-two-pane`}
    >
      <aside class="shrink-0 border-b p-2 sm:w-56 sm:border-r sm:border-b-0">
        <nav class="flex gap-1 sm:flex-col" data-testid={`${testid}-nav`}>
          {#each PROVIDERS as item (item.id)}
            {@const status = statusOf(item.id)}
            <button
              type="button"
              class="flex shrink-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors {selected ===
              item.id
                ? 'bg-accent text-accent-foreground'
                : 'hover:bg-accent/50'}"
              onclick={() => selectProvider(item.id)}
              data-testid={`${testid}-nav-${item.id}`}
            >
              <span class="truncate">{item.name}</span>
              {#if stored === item.id}
                <span
                  class="ml-auto text-[10px] text-primary"
                  data-testid={`${testid}-nav-active-${item.id}`}
                >
                  {t('settings.webSearchActive')}
                </span>
              {/if}
              <span
                class="size-2 shrink-0 rounded-full {stored === item.id
                  ? ''
                  : 'ml-auto'} {status === 'ready'
                  ? 'bg-emerald-500'
                  : status === 'incomplete'
                    ? 'bg-amber-500'
                    : 'bg-muted-foreground/40'}"
                title={t(`settings.providerStatus.${status}`)}
                data-testid={`${testid}-nav-status-${item.id}`}
              ></span>
            </button>
          {/each}
        </nav>
      </aside>

      <div class="min-w-0 flex-1 space-y-4 p-4 sm:p-5" data-testid={`${testid}-detail-${selected}`}>
        <div class="flex flex-wrap items-center gap-2">
          <h4 class="text-sm font-semibold">{selectedProvider.name}</h4>
          <label class="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={stored === selected}
              onCheckedChange={(checked) => void setActive(checked === true)}
              data-testid={`${testid}-active`}
            />
            {t('settings.webSearchActive')}
          </label>
        </div>

        <div class="grid gap-1.5">
          <Label for={`${testid}-key`}>{t('settings.providerKey')}</Label>
          <Input
            id={`${testid}-key`}
            class="h-9"
            type="password"
            placeholder={t('settings.providerKeyAddPlaceholder')}
            bind:value={newKey}
            disabled={busy}
            onblur={() => void commitNewKey()}
            onkeydown={onNewKeyKeydown}
            data-testid={`${testid}-key`}
          />
          <p class="text-xs text-muted-foreground">
            {t('settings.webSearchKeyHint', { url: selectedProvider.consoleUrl })}
          </p>
          {#if selectedPreviews.length > 0}
            <p class="text-xs text-muted-foreground" data-testid={`${testid}-key-count`}>
              {t('settings.providerKeyCount', { count: selectedPreviews.length })}
            </p>
            {#if selectedPreviews.some((preview) => !preview.enabled)}
              <p class="text-xs text-muted-foreground">
                {t('settings.providerKeyDisabledCount', {
                  count: selectedPreviews.filter((preview) => !preview.enabled).length,
                })}
              </p>
            {/if}
            <ul class="space-y-1">
              {#each selectedPreviews as preview, index (index)}
                <li
                  class="flex flex-wrap items-center gap-2 rounded-md border px-2 py-1 {preview.enabled
                    ? ''
                    : 'opacity-55'}"
                  data-testid={`${testid}-key-item-${index}`}
                >
                  {#if editingAliasIndex === index}
                    <Input
                      bind:ref={aliasInput}
                      class="h-7 w-32 shrink-0 text-xs"
                      placeholder={t('settings.providerKeyAliasPlaceholder')}
                      aria-label={t('settings.providerKeyAlias')}
                      value={aliasDrafts[aliasDraftKey(index)] ?? preview.alias ?? ''}
                      oninput={(event) =>
                        (aliasDrafts[aliasDraftKey(index)] = event.currentTarget.value)}
                      onblur={() => void commitAlias(index)}
                      onkeydown={onAliasKeydown}
                      autofocus
                      data-testid={`${testid}-key-alias-${index}`}
                    />
                  {:else}
                    <!-- 列表态：别名以文字展示（未设置时显示占位），点笔图标进入编辑。 -->
                    <button
                      type="button"
                      class="group flex max-w-44 min-w-0 cursor-pointer items-center gap-1 rounded text-left text-xs {preview.alias
                        ? ''
                        : 'text-muted-foreground/60'}"
                      onclick={() => startEditAlias(index)}
                      title={t(
                        preview.alias
                          ? 'settings.providerKeyAliasEdit'
                          : 'settings.providerKeyAliasAdd',
                      )}
                      data-testid={`${testid}-key-alias-${index}`}
                    >
                      <span class="truncate">
                        {preview.alias ?? t('settings.providerKeyAliasAdd')}
                      </span>
                      <Pencil
                        class="size-3 shrink-0 text-muted-foreground {preview.alias
                          ? 'opacity-60 group-hover:opacity-100'
                          : 'opacity-40 group-hover:opacity-100'}"
                      />
                    </button>
                  {/if}
                  <code
                    class="min-w-0 flex-1 truncate text-xs"
                    data-testid={`${testid}-key-mask-${index}`}
                  >
                    {preview.mask}
                  </code>
                  <span
                    class="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                    title={t('settings.providerKeyToggle')}
                  >
                    <Switch
                      checked={preview.enabled}
                      onCheckedChange={(checked) => void toggleKeyAt(index, checked)}
                      aria-label={t('settings.providerKeyToggle')}
                      data-testid={`${testid}-key-toggle-${index}`}
                    />
                    <!-- button 不是 labelable 元素，文字点击显式转发为启停。 -->
                    <button
                      type="button"
                      class="cursor-pointer"
                      onclick={() => void toggleKeyAt(index, !preview.enabled)}
                    >
                      {t('settings.providerKeyEnabled')}
                    </button>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    class="h-6 shrink-0 px-2 text-xs"
                    disabled={testingKeyIndex !== null}
                    onclick={() => void testKeyAt(index)}
                    data-testid={`${testid}-key-test-${index}`}
                  >
                    {testingKeyIndex === index
                      ? t('settings.testing')
                      : t('settings.providerKeyTest')}
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    class="size-6 shrink-0 text-muted-foreground hover:text-destructive"
                    disabled={removingKeyIndex !== null}
                    aria-label={t('settings.providerKeyRemove')}
                    onclick={() => void removeKeyAt(index)}
                    data-testid={`${testid}-key-remove-${index}`}
                  >
                    <Trash2 class="size-3.5" />
                  </Button>
                </li>
              {/each}
            </ul>
          {:else}
            <div
              class="flex h-16 items-center justify-center rounded-lg border border-dashed text-xs text-muted-foreground"
              data-testid={`${testid}-key-empty`}
            >
              {t('settings.webSearchKeyListEmpty')}
            </div>
          {/if}
        </div>
      </div>
    </div>
  </section>
{/if}
