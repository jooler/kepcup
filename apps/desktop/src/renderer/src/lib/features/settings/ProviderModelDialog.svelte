<script lang="ts">
  import type { ModelInput, ModelOutput, ProviderModel } from '@kepcup/shared';
  import { VENDOR_DESCRIPTORS } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { Dialog, DialogContent, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import {
    isModelOutputLocked,
    modelDialogInputs,
    modelDialogIssues,
    modelDialogOutputs,
    seedModelDialogIo,
    toggleModelInput,
    toggleModelOutput,
  } from './model-capabilities';

  /**
   * 模型新增 / 编辑弹框（docs/design/16-capability-models.md）：模型 ID（实例内唯一）、
   * 显示名、上下文窗口、左右两区勾选输入支持（文本 / 图片 / 视频 / 音频）与输出支持
   * （文本 / 图片 / 视频 / 音频 / 向量 / 排序 / 决策）。保存 = 在实例的 models 里按 id
   * upsert，只落 `input` / `output`（唯一事实源）；勾「决策」会清空并锁定其它输出，
   * 输入仍可选（决策模型能收图）。能力槽位的默认选择在「模型配置」里做。
   */
  let {
    instanceId,
    /** null = 新增。 */
    model = null,
    open = $bindable(false),
    onSaved,
  }: {
    instanceId: string;
    model?: ProviderModel | null;
    open?: boolean;
    onSaved?: () => void;
  } = $props();

  let modelId = $state('');
  let name = $state('');
  let contextWindow = $state(128_000);
  let inputs = $state<ModelInput[]>(['text']);
  let outputs = $state<ModelOutput[]>(['text']);
  let busy = $state(false);

  const instance = $derived(
    settingsStore.settings?.modelProviders.find((p) => p.id === instanceId) ?? null,
  );
  /** 允许的输入区选项：所有实例四选项（视频 / 音频输入当前仅元数据）。 */
  const allowedInputs = $derived(modelDialogInputs(instance));
  /** 允许的输出区选项：按实例适配器收口（pi 目录 / 百炼 / 方舟 / Anthropic / 自定义）。 */
  const allowedOutputs = $derived(modelDialogOutputs(instance));

  // 打开时从 props 播种草稿（open 翻转触发一次）。
  $effect(() => {
    if (!open) return;
    modelId = model?.id ?? '';
    name = model?.name ?? '';
    contextWindow = model?.contextWindow ?? 128_000;
    const io = seedModelDialogIo(model);
    inputs = io.input;
    outputs = io.output;
  });

  function toggleInput(value: ModelInput, checked: boolean): void {
    inputs = toggleModelInput(inputs, value, checked);
  }

  function toggleOutput(value: ModelOutput, checked: boolean): void {
    outputs = toggleModelOutput(outputs, value, checked);
  }

  async function save(): Promise<void> {
    const settings = settingsStore.settings;
    const current = instance;
    if (settings === null || current === null) return;
    const trimmedId = modelId.trim();
    if (trimmedId.length === 0) {
      toast.error(t('settings.modelDialogIdRequired'));
      return;
    }
    const duplicate =
      trimmedId !== (model?.id ?? '') && current.models.some((m) => m.id === trimmedId);
    if (duplicate) {
      toast.error(t('settings.modelDialogIdDuplicate', { id: trimmedId }));
      return;
    }
    const window = Math.floor(Number(contextWindow));
    if (!Number.isFinite(window) || window <= 0) {
      toast.error(t('settings.modelDialogContextInvalid'));
      return;
    }
    const issues = modelDialogIssues(inputs, outputs);
    const firstIssue = issues[0];
    if (firstIssue !== undefined) {
      toast.error(t(`settings.modelDialogIssue.${firstIssue}`));
      return;
    }
    const decisionApi = outputs.includes('decision') ? model?.decisionApi : undefined;
    const next: ProviderModel = {
      id: trimmedId,
      ...(name.trim().length > 0 ? { name: name.trim() } : {}),
      contextWindow: window,
      input: [...inputs],
      output: [...outputs],
      ...(decisionApi !== undefined ? { decisionApi } : {}),
    };
    busy = true;
    try {
      const models = current.models.some((m) => m.id === next.id)
        ? current.models.map((m) => (m.id === next.id ? next : m))
        : [...current.models, next];
      await settingsStore.update({
        modelProviders: settings.modelProviders.map((p) =>
          p.id === current.id ? { ...p, models } : p,
        ),
      });
      toast.success(t('settings.saved'));
      open = false;
      onSaved?.();
    } catch (error) {
      toast.error(String((error as Error).message ?? error));
    } finally {
      busy = false;
    }
  }
</script>

<Dialog bind:open>
  <DialogContent
    class="max-h-[72vh] max-w-xl grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden"
    data-testid="provider-model-dialog"
  >
    <DialogHeader>
      <DialogTitle>
        {model === null ? t('settings.modelDialogAddTitle') : t('settings.modelDialogTitle')}
      </DialogTitle>
    </DialogHeader>

    <div class="-mr-4 min-h-0 space-y-4 overflow-y-auto pr-4 pl-2">
      <div class="grid gap-1.5">
        <Label for="provider-model-id">{t('settings.modelDialogId')}</Label>
        <Input
          id="provider-model-id"
          class="font-mono"
          placeholder="model-id"
          bind:value={modelId}
          data-testid="provider-model-id"
        />
      </div>
      <div class="grid gap-1.5">
        <Label for="provider-model-name">{t('settings.modelDialogName')}</Label>
        <Input
          id="provider-model-name"
          placeholder={t('settings.modelDialogNamePlaceholder')}
          bind:value={name}
          data-testid="provider-model-name"
        />
      </div>
      <div class="grid gap-1.5">
        <Label for="provider-model-context">{t('settings.modelDialogContext')}</Label>
        <Input
          id="provider-model-context"
          type="number"
          min="1"
          bind:value={contextWindow}
          data-testid="provider-model-context"
        />
      </div>

      <div class="grid gap-3 sm:grid-cols-2">
        <div class="grid content-start gap-1.5" data-testid="provider-model-inputs">
          <Label>{t('settings.modelDialogInputs')}</Label>
          <p class="text-xs text-muted-foreground">{t('settings.modelDialogInputsHint')}</p>
          <div class="flex flex-wrap gap-2">
            {#each allowedInputs as value (value)}
              <label
                class="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm hover:bg-accent/40 {inputs.includes(
                  value,
                )
                  ? 'border-primary/40 bg-accent/40'
                  : ''}"
                data-testid={`provider-model-input-${value}`}
              >
                <Checkbox
                  checked={inputs.includes(value)}
                  onCheckedChange={(checked) => toggleInput(value, checked === true)}
                />
                {t(`settings.modelIo.input.${value}`)}
              </label>
            {/each}
          </div>
          <p class="text-xs text-muted-foreground">
            {t('settings.modelDialogInputVideoNote')}
          </p>
        </div>

        <div class="grid content-start gap-1.5" data-testid="provider-model-outputs">
          <Label>{t('settings.modelDialogOutputs')}</Label>
          <p class="text-xs text-muted-foreground">{t('settings.modelDialogOutputsHint')}</p>
          <div class="flex flex-wrap gap-2">
            {#each allowedOutputs as value (value)}
              {@const locked = isModelOutputLocked(outputs, value)}
              <label
                class="flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm {locked
                  ? 'cursor-not-allowed opacity-50'
                  : 'cursor-pointer hover:bg-accent/40'} {outputs.includes(value)
                  ? 'border-primary/40 bg-accent/40'
                  : ''}"
                aria-disabled={locked || undefined}
                data-testid={`provider-model-output-${value}`}
              >
                <Checkbox
                  checked={outputs.includes(value)}
                  disabled={locked}
                  onCheckedChange={(checked) => toggleOutput(value, checked === true)}
                />
                {t(`settings.modelIo.output.${value}`)}
              </label>
            {/each}
          </div>
        </div>
      </div>

      {#if instance?.vendor !== undefined && instance.vendor !== null}
        <p class="text-xs text-muted-foreground">
          {t('settings.modelDialogVendorNote', {
            capabilities: VENDOR_DESCRIPTORS[instance.vendor].capabilities
              .map((c) => t(`settings.capability.${c}`))
              .join(' / '),
          })}
        </p>
      {/if}
    </div>

    <div class="flex items-center justify-end gap-2 pt-2">
      <Button variant="outline" onclick={() => (open = false)} data-testid="provider-model-cancel">
        {t('settings.cancel')}
      </Button>
      <Button disabled={busy} onclick={() => void save()} data-testid="provider-model-save">
        {t('settings.save')}
      </Button>
    </div>
  </DialogContent>
</Dialog>
