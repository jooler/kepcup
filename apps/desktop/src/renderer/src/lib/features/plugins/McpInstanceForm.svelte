<script lang="ts">
  import { AppError, type PluginInstanceSummary } from '@kepcup/shared';
  import { untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t, errorText } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import PluginFieldForm from '$lib/features/plugins/PluginFieldForm.svelte';

  /**
   * MCP 实例表单（P4-M2）：宿主按插件声明的实例字段自动构建——厂商模版插件只有
   * 备注名 / 凭据字段（端点锁定），通用模版多出 MCP 服务地址；创建即落地
   * `settings.mcpServers`（headers 值进 secrets）。编辑用同一张表单：非敏感值
   * 预填、敏感字段只给「已设置」占位（缺省 = 保留存值，core 的 merge 语义）。
   * 扩展中心「已安装 → 工具插件 → 管理」与对话内设置卡共用。
   *
   * 清单声明 `instanceLogin` 时，字段下方再渲染「发送验证码 → 验证码 → 登录」：
   * 用**尚未保存**的表单值临时拉起该 MCPB、调插件自己的发码 / 登录工具，凭据仍由
   * 插件保存；登录成功后提示用户点保存完成添加。任一字段改动都会重置登录状态。
   */

  let {
    pluginId,
    instance = null,
    testidPrefix = 'mcp',
    onSaved,
  }: {
    /** 提供 mcp 实例能力的插件 id（已安装且启用）。 */
    pluginId: string;
    /** 编辑目标；null = 新建。 */
    instance?: PluginInstanceSummary | null;
    testidPrefix?: string;
    /** 保存成功回调。 */
    onSaved?: () => void;
  } = $props();

  const plugin = $derived(plugins.plugins.find((candidate) => candidate.id === pluginId) ?? null);
  /** 实例表单字段（core 按清单解析的安全投影；厂商锁定端点不出现）。 */
  const fields = $derived(plugin?.instanceFields ?? []);
  /** 编辑时有存值 secret 的敏感字段键（占位「已设置」；core 永不回传敏感明文）。 */
  const storedKeys = $derived(instance?.storedSensitiveKeys ?? []);
  /** MCPB 实例登录动作（清单声明；null = 该插件不需要/未声明登录）。 */
  const login = $derived(plugin?.instanceLogin ?? null);

  let values = $state<Record<string, unknown>>({});
  let busy = $state(false);
  let formError = $state('');

  /** 登录区状态：idle → sending → code → verifying → done / error。 */
  type LoginPhase = 'idle' | 'sending' | 'code' | 'verifying' | 'done' | 'error';
  let loginPhase = $state<LoginPhase>('idle');
  let loginCode = $state('');
  let loginError = $state('');
  const loginBusy = $derived(loginPhase === 'sending' || loginPhase === 'verifying');
  /** 每次表单值变化 +1：在途请求回来时据此丢弃对不上的结果（如中途改了手机号）。 */
  let loginGeneration = 0;

  // 编辑：非敏感存值预填一次（instance 变化重置；敏感值永不回显，输入框留空 = 保留）。
  // 只带当前清单声明的键：插件升级后删掉的旧字段（如 0.1.x 的 API token）留在行里，
  // 原样提交会被 core 以「未声明的配置项」拒绝——过滤掉它们，旧条目才能正常编辑。
  $effect(() => {
    if (instance === null) {
      values = {};
      return;
    }
    // untrack：字段列表刷新（插件列表重载）不应重跑预填、覆盖用户正在编辑的值。
    const declared = new Set(untrack(() => fields).map((field) => field.key));
    values = Object.fromEntries(
      Object.entries(instance.values).filter(([key]) => declared.has(key)),
    );
  });

  // 字段值一变，之前那次登录就不再对应当前表单（如改了手机号）：回到初始态，避免
  // 「已登录」的绿色提示指向另一个账号。
  let valuesFingerprint = '';
  $effect(() => {
    const next = JSON.stringify(values);
    if (valuesFingerprint === '') {
      valuesFingerprint = next;
      return;
    }
    if (next === valuesFingerprint) return;
    valuesFingerprint = next;
    loginGeneration += 1;
    loginPhase = 'idle';
    loginCode = '';
    loginError = '';
  });

  function explain(error: unknown): string {
    if (error instanceof AppError) return errorText(error.code, error.message);
    return error instanceof Error ? error.message : String(error);
  }

  /** 必填项就绪：非敏感必填有值；敏感必填有值或已有存值（编辑保留）。 */
  function ready(): boolean {
    return fields.every((field) => {
      if (!field.required) return true;
      const raw = values[field.key];
      if (typeof raw === 'string' && raw.trim().length > 0) return true;
      if (typeof raw === 'number') return true;
      if (typeof raw === 'boolean') return true;
      if (field.sensitive && storedKeys.includes(field.key)) return true;
      return false;
    });
  }

  /** 登录 RPC 的公共入参：插件 + （编辑时）实例 + 当前表单值。 */
  function loginInput(action: 'send-code' | 'submit'): Record<string, unknown> {
    return {
      pluginId,
      ...(instance !== null ? { instanceId: instance.id } : {}),
      values,
      action,
      ...(action === 'submit' ? { code: loginCode.trim() } : {}),
    };
  }

  async function sendLoginCode(): Promise<void> {
    if (login === null || loginBusy) return;
    const generation = loginGeneration;
    loginError = '';
    loginPhase = 'sending';
    try {
      await core.call('plugins.instances.login', loginInput('send-code'));
      if (generation !== loginGeneration) return;
      loginPhase = 'code';
    } catch (error) {
      if (generation !== loginGeneration) return;
      loginPhase = 'error';
      loginError = explain(error);
    }
  }

  async function submitLoginCode(): Promise<void> {
    if (login === null || loginBusy || loginCode.trim() === '') return;
    const generation = loginGeneration;
    loginError = '';
    loginPhase = 'verifying';
    try {
      await core.call('plugins.instances.login', loginInput('submit'));
      if (generation !== loginGeneration) return;
      loginPhase = 'done';
    } catch (error) {
      if (generation !== loginGeneration) return;
      // 回到验证码步骤：插件拒绝了这次验证码（错误 / 过期），用户可以直接改。
      loginPhase = 'code';
      loginError = explain(error);
    }
  }

  async function submit(): Promise<void> {
    formError = '';
    if (plugin === null || loginBusy) return;
    busy = true;
    try {
      if (instance !== null) {
        await core.call('plugins.instances.update', { id: instance.id, values });
        toast.success(t('mcp.updated'));
      } else {
        await core.call('plugins.instances.create', {
          pluginId: plugin.id,
          values,
        });
        toast.success(t('mcp.added'));
      }
      onSaved?.();
    } catch (error) {
      formError = explain(error);
    } finally {
      busy = false;
    }
  }
</script>

<form
  class="space-y-3"
  onsubmit={(event) => {
    event.preventDefault();
    void submit();
  }}
  data-testid={instance !== null ? `${testidPrefix}-edit-form` : `${testidPrefix}-add-form`}
>
  <p class="text-xs text-muted-foreground">
    {t('mcp.instanceFormNote', { plugin: plugin?.name ?? pluginId })}
  </p>
  {#if plugin !== null && !plugin.enabled}
    <p class="text-xs text-muted-foreground" data-testid={`${testidPrefix}-plugin-disabled`}>
      {t('mcp.pluginDisabled', { plugin: plugin.name })}
    </p>
  {/if}
  {#if plugin === null}
    <p class="text-sm text-muted-foreground" data-testid={`${testidPrefix}-plugin-missing`}>
      {t('mcp.pluginMissing')}
    </p>
  {:else if fields.length === 0}
    <p class="text-xs text-muted-foreground" data-testid={`${testidPrefix}-fields-loading`}>
      {t('apps.catalog.loading')}
    </p>
  {:else}
    <PluginFieldForm
      {fields}
      bind:values
      idScope={`${testidPrefix}-instance`}
      testid={`${testidPrefix}-instance-fields`}
      storedSensitiveKeys={storedKeys}
    />
  {/if}
  {#if login !== null && fields.length > 0 && plugin !== null}
    <div class="grid gap-2" data-testid={`${testidPrefix}-login`}>
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onclick={() => void sendLoginCode()}
          disabled={busy || loginBusy || !plugin.enabled || !ready() || loginPhase === 'done'}
          data-testid={`${testidPrefix}-login-send`}
        >
          {loginPhase === 'sending' ? t('mcp.loginSending') : t('mcp.loginSendCode')}
        </Button>
      </div>
      {#if loginPhase === 'code' || loginPhase === 'verifying' || loginPhase === 'done'}
        <div class="flex items-end gap-2">
          <div class="grid flex-1 gap-1">
            <Label for={`${testidPrefix}-login-code`} class="text-xs">
              {t('mcp.loginCodeLabel')}
            </Label>
            <Input
              id={`${testidPrefix}-login-code`}
              class="h-8"
              type="text"
              inputmode="numeric"
              autocomplete="one-time-code"
              placeholder={t('mcp.loginCodePlaceholder')}
              value={loginCode}
              oninput={(event) => {
                loginCode = event.currentTarget.value;
              }}
              disabled={loginPhase === 'done'}
              data-testid={`${testidPrefix}-login-code`}
            />
          </div>
          {#if loginCode.trim() !== '' && loginPhase !== 'done'}
            <Button
              type="button"
              size="sm"
              onclick={() => void submitLoginCode()}
              disabled={loginBusy}
              data-testid={`${testidPrefix}-login-submit`}
            >
              {loginPhase === 'verifying' ? t('mcp.loginVerifying') : t('mcp.loginSubmit')}
            </Button>
          {/if}
        </div>
      {/if}
      {#if loginPhase === 'done'}
        <p
          class="text-xs text-emerald-700 dark:text-emerald-400"
          data-testid={`${testidPrefix}-login-ok`}
        >
          {login.successText ?? t('mcp.loginSuccess')}
        </p>
      {/if}
      {#if loginError}
        <p class="text-xs text-destructive" data-testid={`${testidPrefix}-login-error`}>
          {loginError}
        </p>
      {/if}
    </div>
  {/if}
  {#if formError}
    <p class="text-sm text-destructive" data-testid={`${testidPrefix}-form-error`}>{formError}</p>
  {/if}
  <Button
    type="submit"
    disabled={busy ||
      loginBusy ||
      plugin === null ||
      !plugin.enabled ||
      fields.length === 0 ||
      !ready()}
    data-testid={`${testidPrefix}-save`}
  >
    {busy ? t('mcp.saving') : t('mcp.save')}
  </Button>
</form>
