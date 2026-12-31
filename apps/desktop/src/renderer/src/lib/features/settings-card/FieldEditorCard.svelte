<script lang="ts">
  import type { SettingFieldSpec, SettingItem, SettingValues } from '@kepcup/shared';
  import { untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { settingFieldHint, settingFieldText, settingOptionText, t } from '$lib/i18n';
  import { agentsStore } from '$lib/stores/agents.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import ModelSelectField from '$lib/features/settings/ModelSelectField.svelte';
  import { applySettingItem } from './apply';
  import {
    concurrencyLimitSubmission,
    controlDefault,
    fieldControl,
    seedValues,
    valuesFromState,
    type FieldControlKind,
  } from './field-editor-model';

  /**
   * `card: 'field-editor'` 的通用卡片（todo/settings-catalog-registry.md §4.3.5）：默认按
   * 目录字段的元数据渲染（toggle / text / number / 静态下拉 / 智能体 / 厂商 / 模型），
   * 新增简单条目零改动出卡；种子值按 `fields[].path`（缺省 = 字段名）从 settings 快照取。
   * 四个有联动或 i18n 语义的条目保留专用分支（SPECIAL_ITEM_IDS）。
   * 保存走 `settings.items.apply`（条目级 CAS，与设置页落到同一个 core 服务）。
   */
  let {
    item,
    prefill = null,
    expected = null,
    messageId,
    testid = 'setting-card-fields',
    /** 即改即存（设置页）：改动直接保存，不渲染「应用」按钮；对话内卡片不传。 */
    saveOnChange = false,
    onSaved,
    onConflict,
  }: {
    item: SettingItem;
    prefill?: SettingValues | null;
    expected?: SettingValues | null;
    messageId?: string | undefined;
    testid?: string;
    saveOnChange?: boolean;
    onSaved?: (values: SettingValues) => void;
    onConflict?: (current: SettingValues | null) => void;
  } = $props();

  /** 专用分支：并发上限（provider 联动 limit + 「默认」伪选项）、开机启动（i18n 标签与
   * OS 级提示）、组件审查模型（i18n 提示）、默认任务执行引擎（「内置智能体」空选项）。 */
  const SPECIAL_ITEM_IDS = new Set([
    'models.concurrency',
    'general.launch-at-login',
    'models.widget-review',
    'models.task-engine',
  ]);
  const special = $derived(SPECIAL_ITEM_IDS.has(item.id));
  /** 勾选即存（不渲染保存按钮）：单开关条目，改动立即生效（remote.enabled 是
   * 「允许手机遥控」总开关，侧栏「连接手机」门槛勾选走的是同一份设置）。 */
  const AUTO_APPLY_ITEM_IDS = new Set(['remote.enabled']);
  // 专用分支的控件是具名历史实现（无统一 input 钩子），即改即存只覆盖通用渲染。
  const autoApply = $derived((saveOnChange && !special) || AUTO_APPLY_ITEM_IDS.has(item.id));

  const hasPrefill = untrack(() => prefill !== null && Object.keys(prefill).length > 0);
  const seeded = untrack(() =>
    seedValues(item, hasPrefill ? prefill : null, settingsStore.settings),
  );

  /** 按控件类型分桶的可绑定状态（Svelte 绑定需要具体类型，不能绑 unknown）。 */
  function bucket<K extends FieldControlKind>(kind: K) {
    const out: Record<string, unknown> = {};
    for (const field of item.fields) {
      if (field.sensitive || fieldControl(field) !== kind) continue;
      const value = seeded[field.name] ?? controlDefault(field);
      if (kind === 'number')
        out[field.name] = typeof value === 'number' ? value : controlDefault(field);
      else if (kind === 'toggle') out[field.name] = value === true;
      else out[field.name] = typeof value === 'string' ? value : '';
    }
    return out;
  }

  let toggles: Record<string, boolean> = $state(
    untrack(() => bucket('toggle') as Record<string, boolean>),
  );
  let texts: Record<string, string> = $state(
    untrack(() => bucket('text') as Record<string, string>),
  );
  let numbers: Record<string, number> = $state(
    untrack(() => bucket('number') as Record<string, number>),
  );
  let selects: Record<string, string> = $state(
    untrack(() => bucket('select-static') as Record<string, string>),
  );
  let agentSelects: Record<string, string> = $state(
    untrack(() => bucket('select-agents') as Record<string, string>),
  );
  let providerSelects: Record<string, string> = $state(
    untrack(() => bucket('select-providers') as Record<string, string>),
  );
  let models: Record<string, string> = $state(
    untrack(() => bucket('model') as Record<string, string>),
  );
  // 专用分支的具名控件（历史默认与绑定类型同旧实现）。
  let model = $state(typeof seeded.model === 'string' ? seeded.model : '');
  let provider = $state(typeof seeded.provider === 'string' ? seeded.provider : 'default');
  let limit = $state(typeof seeded.limit === 'number' ? seeded.limit : 4);
  let agent = $state(typeof seeded.agent === 'string' ? seeded.agent : '');
  let enabled = $state(seeded.enabled !== false);
  let busy = $state(false);
  let synced = false;

  function resync(): void {
    const current = seedValues(item, null, settingsStore.settings);
    const of = (name: string): unknown => current[name];
    for (const field of item.fields) {
      if (field.sensitive) continue;
      const value = of(field.name);
      switch (fieldControl(field)) {
        case 'toggle':
          if (typeof value === 'boolean') toggles[field.name] = value;
          break;
        case 'text':
          if (typeof value === 'string') texts[field.name] = value;
          break;
        case 'number':
          if (typeof value === 'number') numbers[field.name] = value;
          break;
        case 'select-static':
          if (typeof value === 'string') selects[field.name] = value;
          break;
        case 'select-agents':
          if (typeof value === 'string') agentSelects[field.name] = value;
          break;
        case 'select-providers':
          if (typeof value === 'string') providerSelects[field.name] = value;
          break;
        case 'model':
          if (typeof value === 'string') models[field.name] = value;
          break;
        default:
          break;
      }
    }
    if (typeof current.model === 'string') model = current.model;
    if (typeof current.provider === 'string') provider = current.provider;
    if (typeof current.limit === 'number') limit = current.limit;
    if (typeof current.agent === 'string') agent = current.agent;
    if (typeof current.enabled === 'boolean') enabled = current.enabled;
  }

  $effect(() => {
    if (hasPrefill || settingsStore.settings === null || synced) return;
    synced = true;
    resync();
  });

  const needsAgents = $derived(item.fields.some((field) => field.options === 'agents'));
  $effect(() => {
    if (!needsAgents) return;
    agentsStore.start();
    if (!agentsStore.loaded) void agentsStore.refresh().catch(() => undefined);
  });

  /** 当前选中的智能体（专用 agent 控件或通用 select-agents 字段），用于选项目录补全。 */
  const currentAgentId = $derived.by(() => {
    const generic = item.fields.find(
      (field) => !field.sensitive && fieldControl(field) === 'select-agents',
    );
    const id = generic === undefined ? agent : (agentSelects[generic.name] ?? '');
    return id.length > 0 ? agentsStore.get(id) : null;
  });
  const agentOptions = $derived.by(() => {
    const list = agentsStore.agents.filter((entry) => entry.enabled);
    const current = currentAgentId;
    return current !== null && !list.includes(current) ? [...list, current] : list;
  });
  const providerOptions = $derived(settingsStore.providers);

  function values(): SettingValues {
    const state: SettingValues = {};
    for (const field of item.fields) {
      if (field.sensitive) continue;
      // 专用分支的控件绑定具名状态，优先于通用桶（两者只对专用条目分开维护）。
      if (special) {
        if (field.name === 'model') {
          state.model = model;
          continue;
        }
        if (field.name === 'provider') {
          state.provider = provider;
          continue;
        }
        if (field.name === 'limit') {
          state.limit = limit;
          continue;
        }
        if (field.name === 'agent') {
          state.agent = agent;
          continue;
        }
        if (field.name === 'enabled') {
          state.enabled = enabled;
          continue;
        }
      }
      switch (fieldControl(field)) {
        case 'toggle':
          state[field.name] = toggles[field.name] ?? false;
          break;
        case 'text':
          state[field.name] = texts[field.name] ?? '';
          break;
        case 'number':
          // 保留空输入（Svelte 数字框清空为 null），由 valuesFromState 提交 NaN 交给
          // 适配器拒绝：不能回落到字段默认值静默保存。
          state[field.name] = numbers[field.name] as never;
          break;
        case 'select-static':
          state[field.name] = selects[field.name] ?? '';
          break;
        case 'select-agents':
          state[field.name] = agentSelects[field.name] ?? '';
          break;
        case 'select-providers':
          state[field.name] = providerSelects[field.name] ?? '';
          break;
        case 'model':
          state[field.name] = models[field.name] ?? '';
          break;
        default:
          // 不支持的字段不提交（卡上已提示去设置页改）。
          break;
      }
    }
    const submitted = valuesFromState(item, state);
    if (special && item.id === 'models.concurrency' && 'limit' in submitted) {
      // 并发上限：空值 / 非法输入不回落到字段默认（min: 1 会被静默保存成 1），
      // 交给共享校验与适配器拒绝并提示。
      submitted.limit = concurrencyLimitSubmission(limit) as never;
    }
    return submitted;
  }

  /** 勾选即存条目的连续拨动排队串行执行：每次 apply 取当时的状态快照，
   * 快速来回拨动最终值 = 最后一次勾选（失败时 resync 回持久化值）。 */
  let applyQueue: Promise<void> = Promise.resolve();

  /**
   * 即改即存的调度：开关 / 下拉是离散选择，立即提交；文本 / 数字在输入停顿
   * `APPLY_DEBOUNCE_MS` 后静默提交，失焦 / 回车再正式提交。排队串行保证飞行
   * 中的提交不会丢掉之后的新值。
   */
  const APPLY_DEBOUNCE_MS = 600;
  let applyTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelPendingApply(): void {
    if (applyTimer !== null) {
      clearTimeout(applyTimer);
      applyTimer = null;
    }
  }

  function requestApply(delayMs: number, silent: boolean): void {
    if (!autoApply) return;
    cancelPendingApply();
    if (delayMs <= 0) {
      applyQueue = applyQueue.then(() => apply(silent));
      return;
    }
    applyTimer = setTimeout(() => {
      applyTimer = null;
      applyQueue = applyQueue.then(() => apply(silent));
    }, delayMs);
  }

  /**
   * 输入事件：停顿 `APPLY_DEBOUNCE_MS` 后静默提交。打字中途的值可能还不完整
   * （URL 半截、数字越界），静默失败不打扰、不把草稿拨回去；失焦 / 回车才是
   * 正式提交，失败会提示并恢复已存值。IME 组合期间不调度。
   */
  function onFieldInput(event?: Event): void {
    if ((event as InputEvent | undefined)?.isComposing === true) return;
    requestApply(APPLY_DEBOUNCE_MS, true);
  }

  /** 失焦 / 回车：撤掉挂起的静默提交，正式提交一次。 */
  function commitField(): void {
    requestApply(0, false);
  }

  function onFieldKeydown(event: KeyboardEvent & { currentTarget: HTMLInputElement }): void {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    }
  }

  // 卸载（关设置弹框 / 切分区）补提交挂起的编辑；非即存模式没有挂起项。
  $effect(() => {
    return () => {
      if (!autoApply || applyTimer === null) return;
      applyTimer = null;
      applyQueue = applyQueue.then(() => apply(false));
    };
  });

  function onToggleChange(name: string, checked: boolean): void {
    toggles[name] = checked;
    requestApply(0, false);
  }

  /** 静态下拉 / 药丸分段：选中后按即改即存策略提交（对话卡里等「应用」按钮）。 */
  function onStaticSelect(name: string, value: string): void {
    selects[name] = value;
    requestApply(0, false);
  }

  function pillClass(name: string, value: string): string {
    return selects[name] === value
      ? 'bg-primary text-primary-foreground shadow-sm'
      : 'text-muted-foreground hover:bg-background/60 hover:text-foreground';
  }

  /** roving tabindex：有选中项时只有选中项可 Tab 进入；没有选中项时首项兜底。 */
  function pillTabIndex(field: SettingFieldSpec, value: string, index: number): number {
    const options = field.staticOptions ?? [];
    const current = selects[field.name];
    const hasCurrent = options.some((option) => option.value === current);
    if (hasCurrent) return current === value ? 0 : -1;
    return index === 0 ? 0 : -1;
  }

  /** 单选组方向键 / Home / End：换选项并把焦点移到对应药丸。 */
  function onPillKeydown(
    event: KeyboardEvent & { currentTarget: HTMLButtonElement },
    field: SettingFieldSpec,
    index: number,
  ): void {
    const options = field.staticOptions ?? [];
    if (options.length === 0) return;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = (index + 1) % options.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (index - 1 + options.length) % options.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = options.length - 1;
        break;
      default:
        return;
    }
    const option = options[next];
    if (option === undefined) return;
    event.preventDefault();
    onStaticSelect(field.name, option.value);
    const buttons = Array.from(
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ??
        [],
    );
    buttons[next]?.focus();
  }

  /** 提交值与持久化快照逐字段相同（开关 / 下拉 / 数字 / 文本都是标量）。 */
  function isUnchanged(next: SettingValues): boolean {
    const current = seedValues(item, null, settingsStore.settings);
    return Object.entries(next).every(([name, value]) => current[name] === value);
  }

  async function apply(silent = false): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const next = values();
      // 即改即存下，失焦 / 卸载也会触发提交：与已存值一致就别写，避免给
      // `settings.changed` 的订阅者（如中转地址变更重连）制造假事件。
      if (autoApply && isUnchanged(next)) return;
      const out = await applySettingItem({ itemId: item.id, values: next, expected, messageId });
      if (out.status === 'conflict') {
        onConflict?.(out.current);
        return;
      }
      if (!autoApply) toast.success(t('settingCard.appliedToast'));
      await settingsStore.refresh().catch(() => undefined);
      onSaved?.(out.values);
    } catch (error) {
      // 静默提交只是输入途中的尝试：值还不合法就等下一位输入，不提示也不回滚。
      if (silent) return;
      toast.error(
        t('settingCard.actionFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      // 即改即存没有保存按钮可退回：失败立刻把控件拨回持久化值，别让改动态骗人。
      if (autoApply) resync();
    } finally {
      busy = false;
    }
  }
</script>

<div class="grid gap-2" data-testid={testid}>
  {#each item.fields as field (field.name)}
    {#if field.sensitive}
      <!-- 敏感字段永不经卡片渲染（只可能在 form 卡的专用组件里由用户手填） -->
    {:else if special && field.name === 'model'}
      <Label for={`${testid}-model`}>{t('settings.widgetReviewModel')}</Label>
      <ModelSelectField bind:value={model} id={`${testid}-model`} testid={`${testid}-model`} />
      <p class="text-xs text-muted-foreground">{t('settings.widgetReviewModelHint')}</p>
    {:else if special && field.name === 'provider'}
      <Label for={`${testid}-provider`}>{settingFieldText(item.id, field.name, field.label)}</Label>
      <select
        id={`${testid}-provider`}
        class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={provider}
        data-testid={`${testid}-provider`}
      >
        <option value="default">{t('settingCard.concurrencyDefault')}</option>
        {#each providerOptions as option (option.id)}
          <option value={option.id}>{option.name}</option>
        {/each}
      </select>
    {:else if special && field.name === 'limit'}
      <Label for={`${testid}-limit`}>{t('settings.concurrency')}</Label>
      <input
        id={`${testid}-limit`}
        type="number"
        min="1"
        step="1"
        class="flex h-9 w-24 rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={limit}
        data-testid={`${testid}-limit`}
      />
      {#if field.hint !== undefined}
        <p class="text-xs text-muted-foreground">
          {settingFieldHint(item.id, field.name, field.hint)}
        </p>
      {/if}
    {:else if special && field.name === 'agent'}
      <Label for={`${testid}-agent`}>{t('settings.taskEngine')}</Label>
      <select
        id={`${testid}-agent`}
        class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={agent}
        data-testid={`${testid}-agent`}
      >
        <option value="">{t('settings.taskEngineBuiltin')}</option>
        {#each agentOptions as option (option.id)}
          <option value={option.id}>{option.name}</option>
        {/each}
      </select>
      <p class="text-xs text-muted-foreground">{t('settings.taskEngineHint')}</p>
    {:else if special && field.name === 'enabled'}
      <label class="flex items-start gap-2 text-sm">
        <Checkbox bind:checked={enabled} data-testid={`${testid}-enabled`} />
        <span class="grid gap-0.5">
          <span>{t('settings.launchAtLogin')}</span>
          <span class="text-xs text-muted-foreground">{t('settings.launchAtLoginHint')}</span>
        </span>
      </label>
    {:else if fieldControl(field) === 'toggle'}
      <label class="flex items-start gap-2 text-sm">
        <Checkbox
          bind:checked={toggles[field.name]}
          onCheckedChange={(checked) => onToggleChange(field.name, checked === true)}
          data-testid={`${testid}-${field.name}`}
        />
        <span class="grid gap-0.5">
          <span>{settingFieldText(item.id, field.name, field.label)}</span>
          {#if field.hint !== undefined}
            <span class="text-xs text-muted-foreground">
              {settingFieldHint(item.id, field.name, field.hint)}
            </span>
          {/if}
        </span>
      </label>
    {:else if fieldControl(field) === 'text'}
      <Label for={`${testid}-${field.name}`}>
        {settingFieldText(item.id, field.name, field.label)}
      </Label>
      <input
        id={`${testid}-${field.name}`}
        type="text"
        class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={texts[field.name]}
        oninput={(event) => onFieldInput(event)}
        oncompositionstart={() => cancelPendingApply()}
        oncompositionend={() => onFieldInput()}
        onblur={commitField}
        onkeydown={onFieldKeydown}
        data-testid={`${testid}-${field.name}`}
      />
      {#if field.hint !== undefined}
        <p class="text-xs text-muted-foreground">
          {settingFieldHint(item.id, field.name, field.hint)}
        </p>
      {/if}
    {:else if fieldControl(field) === 'number'}
      <Label for={`${testid}-${field.name}`}>
        {settingFieldText(item.id, field.name, field.label)}
      </Label>
      <input
        id={`${testid}-${field.name}`}
        type="number"
        min={field.min}
        max={field.max}
        step={field.step}
        class="flex h-9 w-40 rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={numbers[field.name]}
        oninput={(event) => onFieldInput(event)}
        oncompositionstart={() => cancelPendingApply()}
        oncompositionend={() => onFieldInput()}
        onblur={commitField}
        onkeydown={onFieldKeydown}
        data-testid={`${testid}-${field.name}`}
      />
      {#if field.hint !== undefined}
        <p class="text-xs text-muted-foreground">
          {settingFieldHint(item.id, field.name, field.hint)}
        </p>
      {/if}
    {:else if fieldControl(field) === 'select-static'}
      {#if field.presentation === 'pill'}
        <!-- 药丸形分段切换：选项少、需要一眼看出当前档位时用它代替下拉菜单。 -->
        <span id={`${testid}-${field.name}-label`} class="text-sm leading-none font-medium"
          >{settingFieldText(item.id, field.name, field.label)}</span
        >
        <div
          class="inline-flex w-fit items-center gap-0.5 rounded-full border bg-muted/40 p-0.5"
          role="radiogroup"
          aria-labelledby={`${testid}-${field.name}-label`}
          data-testid={`${testid}-${field.name}`}
        >
          {#each field.staticOptions ?? [] as option, index (option.value)}
            <button
              type="button"
              role="radio"
              class="rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none {pillClass(
                field.name,
                option.value,
              )}"
              aria-checked={selects[field.name] === option.value}
              tabindex={pillTabIndex(field, option.value, index)}
              onclick={() => onStaticSelect(field.name, option.value)}
              onkeydown={(event) => onPillKeydown(event, field, index)}
              data-testid={`${testid}-${field.name}-${option.value}`}
            >
              {settingOptionText(item.id, field.name, option.value, option.label)}
            </button>
          {/each}
        </div>
      {:else}
        <Label for={`${testid}-${field.name}`}>
          {settingFieldText(item.id, field.name, field.label)}
        </Label>
        <select
          id={`${testid}-${field.name}`}
          class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
          bind:value={selects[field.name]}
          onchange={() => requestApply(0, false)}
          data-testid={`${testid}-${field.name}`}
        >
          {#each field.staticOptions ?? [] as option (option.value)}
            <option value={option.value}>
              {settingOptionText(item.id, field.name, option.value, option.label)}
            </option>
          {/each}
        </select>
      {/if}
      {#if field.hint !== undefined}
        <p class="text-xs text-muted-foreground">
          {settingFieldHint(item.id, field.name, field.hint)}
        </p>
      {/if}
    {:else if fieldControl(field) === 'select-agents'}
      <Label for={`${testid}-${field.name}`}>
        {settingFieldText(item.id, field.name, field.label)}
      </Label>
      <select
        id={`${testid}-${field.name}`}
        class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={agentSelects[field.name]}
        onchange={() => requestApply(0, false)}
        data-testid={`${testid}-${field.name}`}
      >
        {#each agentOptions as option (option.id)}
          <option value={option.id}>{option.name}</option>
        {/each}
      </select>
    {:else if fieldControl(field) === 'select-providers'}
      <Label for={`${testid}-${field.name}`}>
        {settingFieldText(item.id, field.name, field.label)}
      </Label>
      <select
        id={`${testid}-${field.name}`}
        class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={providerSelects[field.name]}
        onchange={() => requestApply(0, false)}
        data-testid={`${testid}-${field.name}`}
      >
        {#each providerOptions as option (option.id)}
          <option value={option.id}>{option.name}</option>
        {/each}
      </select>
    {:else if fieldControl(field) === 'model'}
      <Label for={`${testid}-${field.name}`}>
        {settingFieldText(item.id, field.name, field.label)}
      </Label>
      <ModelSelectField
        bind:value={models[field.name]}
        id={`${testid}-${field.name}`}
        testid={`${testid}-${field.name}`}
        onchange={() => requestApply(0, false)}
      />
    {:else}
      <div class="grid gap-0.5 text-sm">
        <span>{settingFieldText(item.id, field.name, field.label)}</span>
        <span class="text-xs text-muted-foreground">{t('settingCard.fieldUnsupported')}</span>
      </div>
    {/if}
  {/each}
  {#if !autoApply}
    <div class="flex justify-end">
      <Button
        size="sm"
        disabled={busy}
        onclick={() => void apply()}
        data-testid={`${testid}-apply`}
      >
        {t('settingCard.apply')}
      </Button>
    </div>
  {/if}
</div>
