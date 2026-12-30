<script lang="ts">
  /** Shared profile form fields for bot create (dialog) and edit (right panel). */
  import { untrack } from 'svelte';
  import type {
    BotProfile,
    HostCapabilityId,
    HostCapabilityPrerequisite,
    InkcopAgent,
  } from '@kepcup/shared';
  import { t, listSeparator } from '$lib/i18n';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import { core } from '$lib/rpc/client.svelte';
  import { inkcopCollabEnabled } from '$lib/features/inkcop-collab';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import type { MessageKey } from '$lib/i18n';
  import { settingsStore, type ModelOption } from '$lib/stores/settings.svelte';
  import { agentsStore } from '$lib/stores/agents.svelte';
  import { appsStore } from '$lib/stores/apps.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import type { TeamTaskEngineOption } from '$lib/features/team/team-bots.svelte';
  import { appToolEstimate, shouldShowAcpAppsNotice } from './bot-apps';
  import BotPluginsSection from './BotPluginsSection.svelte';
  import BotPluginsTeamView from './BotPluginsTeamView.svelte';
  import {
    capabilityRows,
    taskEngineValue,
    estimatedTools,
    normalizeCapabilities,
    toggleCapability,
    toggleCapabilityOptIn,
    AGENT_OPTION_PREFIX,
  } from './agent-capabilities';
  import type { BotConfigSection } from './bot-config-sections';

  let {
    profile = $bindable(),
    /** 名字/简介在右栏头部资料卡已有点按直编，编辑场景传 false 隐藏（新建场景必填，保持显示）。 */
    showIdentity = true,
    /**
     * W8：编辑已有 Bot 时，切换浏览器资料要显式确认（关闭它已打开的网页、中断
     * 用过浏览器的任务）——给了它，下拉只改待确认值，确认后由调用方立即保存；
     * 不给（新建）则直接绑定。
     */
    onBrowserProfileConfirm,
    botId,
    /**
     * 右栏二级菜单的下钻模式：只渲染该条目的字段（详情页）；缺省整表渲染
     * （历史的新建表单）。字段区块与 data-settings-anchor 不变。
     */
    section,
    /**
     * 模型选项覆盖（右栏成员面编辑传 team.bots.modelOptions 的结果）：团队端点
     * 上本机 providers 恒空（providers.list 是 admin plane）、桌面融合是本机
     * 清单——都不代表服务器。缺省 undefined = 用本机 settings 推导（行为不变）。
     */
    modelOptions: modelOptionsOverride,
    /**
     * 团队来源（成员面）Bot：模型 / 任务引擎 / 插件等一律以服务端数据为准，
     * 插件由管理员在管理台绑定、成员侧只读展示（渲染 BotPluginsTeamView）；
     * 不触碰本机 agentsStore / appsStore / settings（providers、浏览器资料、
     * InkCop 协作都是本机能力，服务端成员面无对应数据或方法被拒）。
     */
    teamManaged = false,
    /** 当前对话来源（'local' 或 team:<hash>）：团队来源用于按来源取插件目录等。 */
    source = 'local' as SourceId,
    /** 团队来源只读（非所有者 / 清单未加载 / 加载失败）：整个表单禁用。 */
    teamReadOnly = false,
    /** 团队来源的服务端任务执行引擎（team.bots.modelOptions 可选字段）。 */
    teamTaskEngines = [] as TeamTaskEngineOption[],
    /** 服务端默认任务执行引擎 id（'' / 'builtin' = 内置；缺省 null = 服务端未提供）。 */
    teamDefaultTaskEngine = null as string | null,
    /** 服务端模型 / 引擎选项加载失败文案（团队来源展示，不回落本机清单）。 */
    teamModelOptionsError = null as string | null,
  }: {
    profile: BotProfile;
    showIdentity?: boolean;
    onBrowserProfileConfirm?: (next: string) => void | Promise<void>;
    /** 已有 Bot 时才能勾选邮箱绑定。新建对话框还没有 id。 */
    botId?: string;
    section?: BotConfigSection;
    modelOptions?: ModelOption[];
    /** 团队来源（成员面）：插件区块只读（BotPluginsTeamView），所有可选项以服务端为准。 */
    teamManaged?: boolean;
    source?: SourceId;
    teamReadOnly?: boolean;
    teamTaskEngines?: TeamTaskEngineOption[];
    teamDefaultTaskEngine?: string | null;
    teamModelOptionsError?: string | null;
  } = $props();

  /** 整表渲染（section 缺省）时所有条目都出；下钻模式只出该条目。 */
  const show = (part: BotConfigSection): boolean => section === undefined || section === part;

  /**
   * Only providers with a stored key offer models here; a stored model ref
   * whose provider key was removed stays selectable as a marked stale entry
   * so the current value still renders (and can be consciously cleared).
   */
  const modelOptions = $derived.by(() => {
    // 团队来源只用服务端 override（加载中 / 失败为空数组）：绝不回落本机 settings 的模型清单。
    const options =
      modelOptionsOverride ?? (teamManaged ? [] : settingsStore.availableModelOptions);
    const stale = [
      profile.runtime.model,
      profile.runtime.light_model,
      profile.runtime.background_model,
      ...(profile.runtime.agent.id === 'builtin' ? [profile.runtime.agent.model] : []),
    ].filter(
      (ref) => ref !== undefined && ref.length > 0 && !options.some((option) => option.ref === ref),
    );
    return [
      ...options,
      ...stale.map((ref) => ({ ref, label: t('contacts.modelUnavailable', { ref }) })),
    ];
  });
  // W8 共享浏览器资料：'' = 私有（默认）。团队来源无此能力（服务端投影剥掉 browserProfiles）。
  const browserProfiles = $derived(
    teamManaged ? [] : (settingsStore.settings?.browserProfiles ?? []),
  );
  /** W8：下拉里选中但还没确认的资料（null = 没有待确认的切换）。 */
  let pendingBrowserProfile = $state<string | null>(null);
  let browserProfileSaving = $state(false);
  const shownBrowserProfile = $derived(pendingBrowserProfile ?? profile.runtime.browser_profile);
  const sharedBrowserProfile = $derived(
    browserProfiles.find((entry) => entry.id === shownBrowserProfile) ?? null,
  );

  // A re-cloned profile (another bot, or the bot was updated) drops a pending choice.
  $effect(() => {
    void profile;
    pendingBrowserProfile = null;
  });

  function onBrowserProfileSelect(next: string): void {
    if (onBrowserProfileConfirm === undefined) {
      profile.runtime.browser_profile = next;
      return;
    }
    // Arrowing through the options only moves the pending choice; nothing is saved.
    pendingBrowserProfile = next === profile.runtime.browser_profile ? null : next;
  }

  async function confirmBrowserProfile(): Promise<void> {
    const next = pendingBrowserProfile;
    if (next === null || onBrowserProfileConfirm === undefined) return;
    browserProfileSaving = true;
    try {
      await onBrowserProfileConfirm(next);
    } finally {
      browserProfileSaving = false;
      pendingBrowserProfile = null;
    }
  }
  // --- 连接应用（D73 §5.7 / §5.9）：智能体能力区的工具数估计仍在这里算 ----------
  // 列表 / 选择器 / 无人值守提示已随 P2 注入模型移入「插件」区块
  // （BotPluginsSection）；这里保留 agent 区摘要依赖的派生。
  $effect(() => {
    // 团队来源不拉本机连接应用目录（apps.* 在服务端是成员拒绝面，也不代表服务端）。
    if (teamManaged) return;
    appsStore.start();
  });
  const selectedAppConnections = $derived(
    teamManaged
      ? []
      : appsStore.connections.filter((connection) =>
          profile.runtime.app_connection_ids.includes(connection.id),
        ),
  );
  /**
   * 拉所选连接的工具清单——查询会连到服务端，所以只在选中集合（id）变化、或缓存被清
   * （`invalidateTools`：状态推送 / 连接完成）时重拉。缓存本身要被追踪，否则失效后估计
   * 一直停在「未知」；`!== undefined` 守卫保证已缓存的不会重复拉、失败的（缓存仍空、无
   * 状态变化）不会循环。
   */
  const selectedAppKey = $derived(selectedAppConnections.map((c) => c.id).join(','));
  $effect(() => {
    if (teamManaged) return;
    const key = selectedAppKey;
    if (key.length === 0) return;
    const cache = appsStore.toolsByConnection;
    const ids = untrack(() => selectedAppConnections.map((c) => c.id));
    for (const id of ids) {
      if (cache[id] !== undefined) continue;
      // A failed query leaves the cache empty: the estimate reports it as unknown, never as 0.
      void appsStore.connectionTools(id).catch(() => undefined);
    }
  });
  const appTools = $derived(appToolEstimate(selectedAppConnections, appsStore.toolsByConnection));

  // --- §5.10：外部智能体 + `apps` 能力包的一次性残余风险说明 -------------------------
  const ACP_APPS_ACK_KEY = 'kepcup.apps.acpNoticeAck';
  let acpNoticeOpen = $state(false);

  function acpNoticeAcknowledged(): boolean {
    try {
      return localStorage.getItem(ACP_APPS_ACK_KEY) === '1';
    } catch {
      return false;
    }
  }

  /** 切到外部智能体、勾上 `apps` 包、或在智能体下选中应用账号时各检查一次。 */
  function maybeShowAcpAppsNotice(): void {
    if (
      shouldShowAcpAppsNotice({
        agentSelected: profile.runtime.agent.id.length > 0,
        appsCapabilityChecked: capabilityList.some((row) => row.id === 'apps' && row.checked),
        acknowledged: acpNoticeAcknowledged(),
      })
    ) {
      acpNoticeOpen = true;
    }
  }

  function confirmAcpNotice(): void {
    try {
      localStorage.setItem(ACP_APPS_ACK_KEY, '1');
    } catch {
      // Not persisted: the notice shows again next time.
    }
    acpNoticeOpen = false;
  }

  /** 「不注入应用」：取消 `apps` 包（不记已确认，下次勾选再提示）。 */
  function declineAcpNotice(): void {
    acpNoticeOpen = false;
    toggleAgentCapability('apps', false);
  }

  // --- 外部智能体（D72 §3）：主模型选择器扩展为「模型 / 智能体」 -----------------
  /** 首次把 Bot 切到外部智能体时弹框说明让渡项（每台设备一次）。 */
  const SWITCH_ACK_KEY = 'kepcup.agentSwitchAcknowledged';

  $effect(() => {
    // 团队来源不读本机外部智能体目录（agents.* 在服务端是 admin plane deny）；
    // 任务引擎候选只来自服务端的 teamTaskEngines。
    if (teamManaged) return;
    agentsStore.start();
    if (!agentsStore.loaded) void agentsStore.refresh().catch(() => undefined);
  });

  const selectedAgentId = $derived.by(() => {
    const id = profile.runtime.agent.id;
    return id.length > 0 && id !== 'builtin' ? id : '';
  });
  /** 团队来源的服务端引擎条目（仅服务端返回的目录，缺省时为空）。 */
  const teamEngine = $derived(
    teamManaged && selectedAgentId.length > 0
      ? (teamTaskEngines.find((entry) => entry.id === selectedAgentId) ?? null)
      : null,
  );
  /** 本机外部智能体（团队来源恒 null：不读本机 agentsStore）。 */
  const selectedAgent = $derived(
    !teamManaged && selectedAgentId.length > 0 ? agentsStore.get(selectedAgentId) : null,
  );
  /** 智能体组：列已启用的 Agent；当前值不在其中时仍保留一项以便显示。 */
  const agentOptions = $derived.by(() => {
    const options = teamManaged
      ? teamTaskEngines.map((entry) => ({
          id: entry.id,
          label:
            entry.status === 'needs_auth'
              ? `${entry.name}（${t('contacts.agentNeedsAuthTag')}）`
              : entry.name,
        }))
      : agentsStore.selectable.map((agent) => ({
          id: agent.id,
          label:
            agent.status === 'needs_auth'
              ? `${agent.name}（${t('contacts.agentNeedsAuthTag')}）`
              : agent.name,
        }));
    if (selectedAgentId.length > 0 && !options.some((option) => option.id === selectedAgentId)) {
      options.push({
        id: selectedAgentId,
        label: t('contacts.agentUnavailable', {
          id: (teamManaged ? teamEngine?.name : selectedAgent?.name) ?? selectedAgentId,
        }),
      });
    }
    return options;
  });
  /** 没有任何内置模型时隐藏「轻量模型」与「后台任务模型」（两者都只收内置模型）。 */
  // P3-8：codemode 只对内置引擎的任务生效。跟随应用默认时按 defaultTaskAgentId
  // 解析（'' = 内置）；显式目录 agent = 外部。
  const builtinEngineEffective = $derived.by(() => {
    const id = profile.runtime.agent.id;
    if (id === 'builtin') return true;
    if (id.length > 0) return false;
    if (teamManaged) {
      // 团队来源：默认引擎取服务端 defaultTaskEngine（空 / builtin = 内置）。
      const teamDefault = teamDefaultTaskEngine ?? '';
      return teamDefault.length === 0 || teamDefault === 'builtin';
    }
    return (settingsStore.settings?.defaultTaskAgentId ?? '').length === 0;
  });

  const showLightModel = $derived(
    (teamManaged
      ? (modelOptionsOverride?.length ?? 0) > 0
      : settingsStore.availableModelOptions.length > 0) || profile.runtime.light_model.length > 0,
  );
  /** 应用默认任务执行引擎的显示名（「跟随应用默认」选项的副标签）。 */
  const defaultEngineLabel = $derived.by(() => {
    if (teamManaged) {
      const id = teamDefaultTaskEngine ?? '';
      if (id.length === 0 || id === 'builtin') return t('contacts.taskEngineBuiltin');
      return teamTaskEngines.find((entry) => entry.id === id)?.name ?? id;
    }
    const id = settingsStore.settings?.defaultTaskAgentId ?? '';
    if (id.length === 0) return t('contacts.taskEngineBuiltin');
    return agentsStore.get(id)?.name ?? id;
  });

  let pendingAgentId = $state<string | null>(null);
  let switchDialogOpen = $state(false);
  let engineSelect = $state<HTMLSelectElement | undefined>();
  let optionsBusy = $state(false);
  let customModel = $state(false);
  const CUSTOM_MODEL = '__custom__';

  function acknowledged(): boolean {
    try {
      return localStorage.getItem(SWITCH_ACK_KEY) === '1';
    } catch {
      return false;
    }
  }

  function applyAgent(agentId: string): void {
    const sameAgent = profile.runtime.agent.id === agentId;
    const agent = teamManaged
      ? (() => {
          const entry = teamTaskEngines.find((item) => item.id === agentId);
          return entry === undefined
            ? undefined
            : { defaultModel: entry.defaultModel ?? '', tier: 'stable' };
        })()
      : agentsStore.get(agentId);
    customModel = false;
    profile.runtime.agent = {
      ...profile.runtime.agent,
      id: agentId,
      // 设置页里给该智能体配的默认模型：切过来时直接带上。
      ...(sameAgent ? {} : { model: agent?.defaultModel ?? '', effort: '', capabilities: null }),
      // 预览档 Agent 默认更严（§6）。
      ...(sameAgent
        ? {}
        : { permission: agent?.tier === 'preview' ? ('ask' as const) : ('workspace' as const) }),
    };
    maybeShowAcpAppsNotice();
  }

  /** 任务执行引擎三态切换：跟随应用默认 / 内置智能体 / 外部智能体。 */
  function onTaskEngineChange(value: string): void {
    if (value === 'default') {
      profile.runtime.agent = {
        id: '',
        model: '',
        effort: '',
        permission: 'workspace',
        capabilities: null,
      };
      customModel = false;
      return;
    }
    if (value === 'builtin') {
      profile.runtime.agent = {
        id: 'builtin',
        model: '',
        effort: '',
        permission: 'workspace',
        capabilities: null,
      };
      customModel = false;
      return;
    }
    const agentId = value.slice(AGENT_OPTION_PREFIX.length);
    if (agentId === profile.runtime.agent.id) return;
    if (!acknowledged()) {
      pendingAgentId = agentId;
      switchDialogOpen = true;
      // Keep showing the current engine until the notice is confirmed.
      if (engineSelect !== undefined) engineSelect.value = taskEngineValue(profile.runtime.agent);
      return;
    }
    applyAgent(agentId);
  }

  function confirmSwitch(): void {
    try {
      localStorage.setItem(SWITCH_ACK_KEY, '1');
    } catch {
      // Not persisted: the notice shows again next time.
    }
    if (pendingAgentId !== null) applyAgent(pendingAgentId);
    pendingAgentId = null;
    switchDialogOpen = false;
  }

  // Model / effort choices come from the agent's session config options (cached).
  $effect(() => {
    if (teamManaged) return;
    const id = selectedAgentId;
    if (id.length === 0 || agentsStore.options[id] !== undefined) return;
    void agentsStore.loadOptions(id).catch(() => undefined);
  });
  const agentChoices = $derived(
    teamManaged
      ? undefined
      : selectedAgentId.length > 0
        ? agentsStore.options[selectedAgentId]
        : undefined,
  );
  const modelChoices = $derived(agentChoices?.models ?? []);
  const agentDefaultModel = $derived(
    teamManaged ? (teamEngine?.defaultModel ?? '') : (selectedAgent?.defaultModel ?? ''),
  );
  /** Bot 留空时实际会用的模型：设置的默认模型，否则 Agent 自己的默认。 */
  const effectiveModel = $derived(
    profile.runtime.agent.model.length > 0 ? profile.runtime.agent.model : agentDefaultModel,
  );
  /** 当前模型下的推理强度选项；null = 还没读到（先隐藏，不阻塞其他设置）。 */
  const effortChoices = $derived.by(() => {
    if (selectedAgentId.length === 0) return null;
    if (effectiveModel.length === 0) return agentChoices?.efforts ?? null;
    return agentsStore.efforts[`${selectedAgentId}\u0000${effectiveModel}`] ?? null;
  });

  // 模型变化后按模型探测 thought_level（输入自定义模型时防抖）。
  $effect(() => {
    if (teamManaged) return;
    const id = selectedAgentId;
    const model = effectiveModel;
    if (id.length === 0 || model.length === 0) return;
    const timer = setTimeout(() => {
      void agentsStore.loadEfforts(id, model).catch(() => undefined);
    }, 250);
    return () => clearTimeout(timer);
  });

  // 当前模型没有推理强度选项时隐藏设置并使用默认，避免带上别的模型的值。
  $effect(() => {
    const choices = effortChoices;
    if (choices === null || profile.runtime.agent.effort.length === 0) return;
    if (!choices.some((choice) => choice.value === profile.runtime.agent.effort)) {
      profile.runtime.agent.effort = '';
    }
  });

  function onModelSelect(value: string): void {
    if (value === CUSTOM_MODEL) {
      customModel = true;
      return;
    }
    customModel = false;
    if (value !== profile.runtime.agent.model) profile.runtime.agent.effort = '';
    profile.runtime.agent.model = value;
  }

  async function detectAgentOptions(): Promise<void> {
    if (teamManaged || selectedAgentId.length === 0) return;
    optionsBusy = true;
    try {
      await agentsStore.loadOptions(selectedAgentId, true);
      if (effectiveModel.length > 0) {
        await agentsStore.loadEfforts(selectedAgentId, effectiveModel, true);
      }
    } catch {
      // The card shows the error from the store.
    } finally {
      optionsBusy = false;
    }
  }

  function prerequisiteReady(prerequisite: HostCapabilityPrerequisite): boolean {
    // 团队来源读不到服务端的能力包前提配置（settings.get 投影剥掉了）：按未就绪处理。
    if (teamManaged) return false;
    if (prerequisite.kind === 'web-search') {
      return (settingsStore.settings?.webSearch.provider ?? null) !== null;
    }
    return settingsStore.isCapabilityReady(prerequisite.capability);
  }

  const capabilityContext = $derived({
    nativeCapabilities: selectedAgent?.nativeCapabilities ?? {},
    prerequisiteReady,
  });
  /**
   * 能力包默认值取决于该 Agent 的原生能力声明：目录视图未加载前不允许勾选，
   * 免得按空声明算出的默认值被存成显式数组。
   */
  const capabilitiesReady = $derived(!teamManaged && agentsStore.loaded && selectedAgent !== null);
  const capabilityList = $derived(
    capabilityRows(profile.runtime.agent.capabilities, capabilityContext),
  );
  const toolEstimate = $derived(estimatedTools(capabilityList));

  function toggleAgentCapability(id: HostCapabilityId, checked: boolean): void {
    const next = toggleCapability(
      profile.runtime.agent.capabilities,
      id,
      checked,
      capabilityContext,
    );
    profile.runtime.agent.capabilities = normalizeCapabilities(next, capabilityContext);
    if (id === 'apps' && checked) maybeShowAcpAppsNotice();
  }

  /** 包内单独开关（如 `settings:change`：允许外部智能体修改设置，默认关闭）。 */
  function toggleAgentCapabilityOptIn(id: string, checked: boolean): void {
    const next = toggleCapabilityOptIn(
      profile.runtime.agent.capabilities,
      id,
      checked,
      capabilityContext,
    );
    profile.runtime.agent.capabilities = normalizeCapabilities(next, capabilityContext);
  }

  let boundariesText = $state(profile.boundaries.join('\n'));
  let allowlistText = $state(profile.runtime.network_allowlist.join('\n'));

  function syncBoundaries(): void {
    profile.boundaries = boundariesText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  function syncAllowlist(): void {
    profile.runtime.network_allowlist = allowlistText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  // --- InkCop 同机智能体关联（契约 v0.2） ---------------------------------
  // 团队来源没有本机 InkCop 协作（inkcop.listAgents 在服务端被拒）：恒关闭并隐藏区块。
  const inkcopCollabOn = $derived(!teamManaged && inkcopCollabEnabled(settingsStore.settings));
  let inkcopAgents = $state<InkcopAgent[]>([]);
  let inkcopAgentsLoading = $state(false);
  let inkcopAgentsOnline = $state<boolean | null>(null);
  let inkcopAgentsTip = $state<string | null>(null);

  async function refreshInkcopAgents(): Promise<void> {
    if (!inkcopCollabOn || teamManaged) {
      inkcopAgents = [];
      inkcopAgentsOnline = null;
      inkcopAgentsTip = null;
      return;
    }
    inkcopAgentsLoading = true;
    try {
      const result = (await core.call('inkcop.listAgents', {})) as {
        online: boolean;
        agents: InkcopAgent[];
        tip?: string;
      };
      inkcopAgentsOnline = result.online;
      inkcopAgents = result.agents ?? [];
      inkcopAgentsTip = result.tip ?? null;
    } catch (error) {
      inkcopAgentsOnline = false;
      inkcopAgents = [];
      inkcopAgentsTip = error instanceof Error ? error.message : String(error);
    } finally {
      inkcopAgentsLoading = false;
    }
  }

  $effect(() => {
    if (teamManaged) return;
    void inkcopCollabOn;
    void refreshInkcopAgents();
  });

  function inkcopAgentChecked(key: string): boolean {
    return (profile.runtime.inkcop_agent_keys ?? []).includes(key);
  }

  function toggleInkcopAgent(key: string, checked: boolean): void {
    const current = profile.runtime.inkcop_agent_keys ?? [];
    const next = checked
      ? [...current.filter((entry) => entry !== key), key]
      : current.filter((entry) => entry !== key);
    profile.runtime.inkcop_agent_keys = next;
    // v0.4：关联只存 keys，供 call_inkcop_agent 工具；不切换整轮 message_transport。
    profile.runtime.message_transport = '';
  }
</script>

<!-- 团队来源只读（非所有者 / 清单未加载）：整表禁用（fieldset disabled 覆盖原生控件与
     按钮），不复用本机写入链路。 -->
<fieldset
  class="m-0 min-w-0 space-y-4 border-0 p-0"
  disabled={teamReadOnly}
  data-testid="bot-profile-form"
  data-team-readonly={teamReadOnly ? 'true' : undefined}
>
  {#if teamReadOnly}
    <p
      class="rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground"
      data-testid="bot-profile-team-readonly"
    >
      {t('teamBot.readOnlyHint')}
    </p>
  {/if}
  {#if teamManaged && teamModelOptionsError !== null}
    <p class="text-xs text-amber-700 dark:text-amber-400" data-testid="bot-model-options-error">
      {teamModelOptionsError}
    </p>
  {/if}
  {#if section === undefined && showIdentity}
    <div class="grid gap-1.5">
      <Label for="bot-name">{t('contacts.name')}</Label>
      <Input
        id="bot-name"
        bind:value={profile.identity.name}
        placeholder={t('contacts.namePlaceholder')}
        data-testid="bot-name-input"
      />
    </div>
    <div class="grid gap-1.5">
      <Label for="bot-bio">{t('contacts.bio')}</Label>
      <Input
        id="bot-bio"
        bind:value={profile.identity.bio}
        placeholder={t('contacts.bioPlaceholder')}
        data-testid="bot-bio-input"
      />
    </div>
  {/if}
  <!-- 人设与语气：右栏二级菜单「人设与语气」条目的详情（整表渲染时同页）。 -->
  {#if show('persona')}
    <!-- data-settings-anchor：对话内设置卡「在设置中打开」的落点（settings-catalog 深链）。 -->
    <div class="grid gap-1.5" data-settings-anchor="bot-identity">
      <Label for="bot-personality">{t('contacts.personality')}</Label>
      <Textarea
        id="bot-personality"
        bind:value={profile.persona.personality}
        rows={2}
        data-testid="bot-personality-input"
      />
    </div>
    <div class="grid gap-1.5">
      <Label for="bot-tone">{t('contacts.tone')}</Label>
      <Textarea id="bot-tone" bind:value={profile.persona.tone} rows={2} />
    </div>
    <div class="grid gap-1.5">
      <Label for="bot-style">{t('contacts.style')}</Label>
      <Textarea id="bot-style" bind:value={profile.persona.style} rows={2} />
    </div>
    <div class="grid gap-1.5">
      <Label for="bot-values">{t('contacts.values')}</Label>
      <Textarea id="bot-values" bind:value={profile.persona.values} rows={2} />
    </div>
    <div class="grid gap-1.5">
      <Label for="bot-samples">{t('contacts.sampleDialogues')}</Label>
      <Textarea id="bot-samples" bind:value={profile.persona.sample_dialogues} rows={3} />
    </div>
  {/if}
  <!-- 职责与边界 -->
  {#if show('role')}
    <div class="grid gap-1.5" data-settings-anchor="bot-role">
      <Label for="bot-expertise">{t('contacts.expertise')}</Label>
      <Textarea id="bot-expertise" bind:value={profile.role.expertise} rows={2} />
    </div>
    <div class="grid gap-1.5">
      <Label for="bot-responsibilities">{t('contacts.responsibilities')}</Label>
      <Textarea id="bot-responsibilities" bind:value={profile.role.responsibilities} rows={2} />
    </div>
    <div class="grid gap-1.5">
      <Label for="bot-boundaries">{t('contacts.boundaries')}</Label>
      <Textarea id="bot-boundaries" bind:value={boundariesText} oninput={syncBoundaries} rows={2} />
    </div>
  {/if}
  <!-- 网络 -->
  {#if show('network')}
    <div class="grid gap-1.5" data-settings-anchor="bot-network">
      <Label for="bot-network-policy">{t('contacts.networkPolicy')}</Label>
      <select
        id="bot-network-policy"
        class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
        bind:value={profile.runtime.network_policy}
        data-testid="bot-network-policy"
      >
        <option value="open">{t('contacts.networkPolicyOpen')}</option>
        <option value="allowlist">{t('contacts.networkPolicyAllowlist')}</option>
        <option value="none">{t('contacts.networkPolicyNone')}</option>
      </select>
    </div>
    {#if profile.runtime.network_policy === 'allowlist'}
      <div class="grid gap-1.5">
        <Label for="bot-network-allowlist">{t('contacts.networkAllowlist')}</Label>
        <Textarea
          id="bot-network-allowlist"
          rows={2}
          bind:value={allowlistText}
          oninput={syncAllowlist}
          placeholder={t('contacts.networkAllowlistHint')}
        />
      </div>
    {/if}
  {/if}
  <!-- 浏览器资料（团队来源无此能力：服务端投影剥掉 browserProfiles） -->
  {#if show('browser') && !teamManaged}
    <div class="grid gap-1.5" data-settings-anchor="bot-browser-profile">
      <Label for="bot-browser-profile">{t('contacts.browserProfile')}</Label>
      <select
        id="bot-browser-profile"
        class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
        value={shownBrowserProfile}
        onchange={(event) => onBrowserProfileSelect(event.currentTarget.value)}
        disabled={browserProfileSaving}
        data-testid="bot-browser-profile"
      >
        <option value="">{t('contacts.browserProfilePrivate')}</option>
        {#each browserProfiles as entry (entry.id)}
          <option value={entry.id}
            >{t('contacts.browserProfileShared', { name: entry.name })}</option
          >
        {/each}
      </select>
      <p class="text-xs text-muted-foreground">{t('contacts.browserProfileHint')}</p>
      {#if pendingBrowserProfile !== null}
        <div
          class="space-y-2 rounded bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-300"
          data-testid="bot-browser-profile-confirm"
        >
          <p>{t('contacts.browserProfileSwitchConfirm')}</p>
          <div class="flex gap-2">
            <Button
              size="sm"
              disabled={browserProfileSaving}
              onclick={() => void confirmBrowserProfile()}
              data-testid="bot-browser-profile-confirm-yes"
            >
              {t('contacts.browserProfileSwitchYes')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={browserProfileSaving}
              onclick={() => (pendingBrowserProfile = null)}
              data-testid="bot-browser-profile-confirm-no"
            >
              {t('contacts.browserProfileSwitchNo')}
            </Button>
          </div>
        </div>
      {/if}
      {#if sharedBrowserProfile !== null}
        <p
          class="rounded bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-400"
          data-testid="bot-browser-profile-warning"
        >
          {t('contacts.browserProfileSharedWarning')}
        </p>
      {/if}
    </div>
  {/if}
  <!-- 模型与智能体：主模型（对话）/ 轻量模型 / 任务执行引擎 / 后台任务模型；
       外部智能体下钻的模型 / 推理强度 / 权限 / 能力包见下方明细块 -->
  {#if show('model')}
    <div class="grid gap-4" data-settings-anchor="bot-model">
      <div class="grid gap-1.5">
        <Label for="bot-model">{t('contacts.mainModel')}</Label>
        <select
          id="bot-model"
          class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
          bind:value={profile.runtime.model}
          data-testid="bot-model-select"
        >
          <option value="">{t('contacts.modelDefault')}</option>
          {#each modelOptions as option (option.ref)}
            <option value={option.ref}>{option.label}</option>
          {/each}
        </select>
      </div>
      {#if showLightModel}
        <div class="grid gap-1.5">
          <Label for="bot-light-model">{t('contacts.lightModel')}</Label>
          <select
            id="bot-light-model"
            class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
            bind:value={profile.runtime.light_model}
          >
            <option value="">{t('contacts.modelDefault')}</option>
            {#each modelOptions as option (option.ref)}
              <option value={option.ref}>{option.label}</option>
            {/each}
          </select>
          <p class="text-xs text-muted-foreground">{t('contacts.lightModelHint')}</p>
        </div>
      {/if}
      <div class="grid gap-1.5">
        <Label for="bot-task-engine">{t('contacts.taskEngine')}</Label>
        <select
          id="bot-task-engine"
          class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
          bind:this={engineSelect}
          value={taskEngineValue(profile.runtime.agent)}
          onchange={(event) => onTaskEngineChange(event.currentTarget.value)}
          data-testid="bot-task-engine-select"
        >
          <option value="default"
            >{t('contacts.taskEngineFollowDefault', { engine: defaultEngineLabel })}</option
          >
          <option value="builtin">{t('contacts.taskEngineBuiltin')}</option>
          {#if agentOptions.length > 0}
            <optgroup label={t('contacts.engineGroupAgents')}>
              {#each agentOptions as option (option.id)}
                <option value={`${AGENT_OPTION_PREFIX}${option.id}`}>{option.label}</option>
              {/each}
            </optgroup>
          {/if}
        </select>
        <p class="text-xs text-muted-foreground" data-testid="bot-agent-task-engine-hint">
          {t('contacts.taskEngineHint')}
        </p>
      </div>
      <!-- D145 M2：codemode 开关（shared settings-catalog bot.codemode）。缺省开；
           只影响内置引擎的任务面（对话轮不注册）。zod 缺省 true，未存值时按开。
           P3-8：任务引擎不是内置时标注不生效（跟随默认解析到外部智能体同样算）。 -->
      <div class="grid gap-1.5" data-settings-anchor="bot-codemode">
        <label class="flex items-center gap-2 text-sm" for="bot-codemode-toggle">
          <Checkbox
            id="bot-codemode-toggle"
            checked={profile.runtime.codemode_enabled ?? true}
            onCheckedChange={(checked) => (profile.runtime.codemode_enabled = checked === true)}
            data-testid="bot-codemode-toggle"
          />
          {t('settingCard.botConfig.codemodeLabel')}
        </label>
        <p class="text-xs text-muted-foreground">{t('settingCard.botConfig.codemodeHint')}</p>
        {#if !builtinEngineEffective}
          <p
            class="text-xs text-amber-600 dark:text-amber-400"
            data-testid="bot-codemode-engine-note"
          >
            {t('settingCard.botConfig.codemodeEngineNote')}
          </p>
        {/if}
      </div>
      {#if profile.runtime.agent.id === 'builtin'}
        <div class="grid gap-1.5">
          <Label for="bot-task-model">{t('contacts.taskModel')}</Label>
          <select
            id="bot-task-model"
            class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
            bind:value={profile.runtime.agent.model}
            data-testid="bot-task-model-select"
          >
            <option value="">{t('contacts.taskModelFollowMain')}</option>
            {#each modelOptions as option (option.ref)}
              <option value={option.ref}>{option.label}</option>
            {/each}
          </select>
        </div>
      {/if}
      {#if showLightModel}
        <div class="grid gap-1.5">
          <Label for="bot-background-model">{t('contacts.backgroundModel')}</Label>
          <select
            id="bot-background-model"
            class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
            bind:value={profile.runtime.background_model}
            data-testid="bot-background-model-select"
          >
            <option value="">{t('contacts.backgroundModelFollow')}</option>
            {#each modelOptions as option (option.ref)}
              <option value={option.ref}>{option.label}</option>
            {/each}
          </select>
        </div>
      {/if}
    </div>
    <!-- 外部智能体明细（模型 / 推理强度 / 权限 / 能力包）依赖本机 agentsStore 的
         session 配置探测与本机设置前提：团队来源不展示（引擎只读服务端目录）。 -->
    {#if selectedAgentId.length > 0 && !teamManaged}
      <div
        class="space-y-3 rounded-lg border px-3 py-3"
        data-testid="bot-agent-settings"
        data-settings-anchor="bot-agent"
      >
        <p class="text-xs text-muted-foreground">{t('contacts.agentIsolationNote')}</p>
        <div class="grid gap-4">
          <div class="grid gap-1.5">
            <div class="flex items-center gap-2">
              <Label for="bot-agent-model">{t('contacts.agentModel')}</Label>
              <Button
                size="sm"
                variant="ghost"
                class="ml-auto h-6 px-2 text-xs"
                disabled={optionsBusy}
                onclick={() => void detectAgentOptions()}
                data-testid="bot-agent-model-detect"
              >
                {optionsBusy
                  ? t('contacts.agentOptionsDetecting')
                  : t('contacts.agentOptionsProbe')}
              </Button>
            </div>
            <select
              id="bot-agent-model"
              class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
              value={customModel ? CUSTOM_MODEL : profile.runtime.agent.model}
              onchange={(event) => onModelSelect(event.currentTarget.value)}
              data-testid="bot-agent-model"
            >
              <option value="">
                {agentDefaultModel.length > 0
                  ? t('contacts.agentDefaultWithModel', { model: agentDefaultModel })
                  : t('contacts.agentDefault')}
              </option>
              {#each modelChoices as choice (choice.value)}
                <option value={choice.value}>{choice.name}</option>
              {/each}
              {#if !customModel && profile.runtime.agent.model.length > 0 && !modelChoices.some((choice) => choice.value === profile.runtime.agent.model)}
                <option value={profile.runtime.agent.model}>{profile.runtime.agent.model}</option>
              {/if}
              <option value={CUSTOM_MODEL}>{t('contacts.agentModelCustom')}</option>
            </select>
            {#if customModel}
              <input
                id="bot-agent-model-custom"
                class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                bind:value={profile.runtime.agent.model}
                placeholder={t('contacts.agentModelCustomPlaceholder')}
                data-testid="bot-agent-model-custom"
              />
            {/if}
            <p class="text-xs text-muted-foreground">{t('contacts.agentModelFreeHint')}</p>
          </div>
          {#if effortChoices !== null && effortChoices.length > 0}
            <div class="grid gap-1.5">
              <Label for="bot-agent-effort">{t('contacts.agentEffort')}</Label>
              <select
                id="bot-agent-effort"
                class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                bind:value={profile.runtime.agent.effort}
                data-testid="bot-agent-effort"
              >
                <option value="">{t('contacts.agentDefault')}</option>
                {#each effortChoices as choice (choice.value)}
                  <option value={choice.value}>{choice.name}</option>
                {/each}
              </select>
            </div>
          {/if}
          <div class="grid gap-1.5">
            <Label for="bot-agent-permission">{t('contacts.agentPermission')}</Label>
            <select
              id="bot-agent-permission"
              class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
              bind:value={profile.runtime.agent.permission}
              data-testid="bot-agent-permission"
            >
              <option value="read_only">{t('contacts.agentPermissionReadOnly')}</option>
              <option value="workspace">{t('contacts.agentPermissionWorkspace')}</option>
              <option value="ask">{t('contacts.agentPermissionAsk')}</option>
            </select>
          </div>
        </div>
        {#if agentChoices?.error}
          <p class="text-xs text-destructive">
            {t('contacts.agentOptionsError', { error: agentChoices.error })}
          </p>
        {/if}
        <div class="grid gap-1.5">
          <div class="flex items-center gap-2">
            <Label>{t('contacts.agentCapabilities')}</Label>
            <Button
              size="sm"
              variant="ghost"
              class="ml-auto h-7 px-2 text-xs"
              disabled={profile.runtime.agent.capabilities === null || !capabilitiesReady}
              onclick={() => (profile.runtime.agent.capabilities = null)}
              data-testid="bot-agent-capabilities-reset"
            >
              {t('contacts.agentCapabilitiesReset')}
            </Button>
          </div>
          <div class="space-y-1.5" data-testid="bot-agent-capabilities">
            {#each capabilityList as row (row.id)}
              <label class="flex items-start gap-2 text-sm" class:opacity-60={row.required}>
                <Checkbox
                  checked={row.checked}
                  disabled={row.required || !capabilitiesReady}
                  onCheckedChange={(checked) => toggleAgentCapability(row.id, checked === true)}
                  data-testid={`bot-agent-capability-${row.id}`}
                />
                <span class="space-y-0.5">
                  <span class="flex flex-wrap items-center gap-1.5">
                    {t(`agents.capabilities.${row.id}.name` as MessageKey)}
                    {#if row.required}
                      <span class="text-xs text-muted-foreground"
                        >{t('common.parenthesized', {
                          text: t('contacts.agentCapabilityRequired'),
                        })}</span
                      >
                    {/if}
                    {#if row.unconfigured}
                      <span class="text-xs text-amber-600 dark:text-amber-400"
                        >{t('common.parenthesized', {
                          text: t('contacts.agentCapabilityUnconfigured'),
                        })}</span
                      >
                    {/if}
                  </span>
                  <span class="block text-xs text-muted-foreground"
                    >{t(`agents.capabilities.${row.id}.description` as MessageKey)}</span
                  >
                  {#if row.nativeTools.length > 0}
                    <span class="block text-xs text-muted-foreground"
                      >{t('contacts.agentCapabilityNative')}{t('common.parenthesized', {
                        text: row.nativeTools.join(listSeparator()),
                      })}</span
                    >
                  {/if}
                </span>
              </label>
              {#if row.checked}
                {#each row.optIns as optIn (optIn.id)}
                  <!-- 包内单独开关（默认关闭，按 Bot 开启）：缩进挂在所属包下面 -->
                  <label class="ml-6 flex items-start gap-2 text-sm">
                    <Checkbox
                      checked={optIn.checked}
                      disabled={!capabilitiesReady}
                      onCheckedChange={(checked) =>
                        toggleAgentCapabilityOptIn(optIn.id, checked === true)}
                      data-testid={`bot-agent-capability-opt-in-${optIn.id.replace(':', '-')}`}
                    />
                    <span class="space-y-0.5">
                      <span class="block">{t(`${optIn.i18nKey}.name` as MessageKey)}</span>
                      <span class="block text-xs text-muted-foreground"
                        >{t(`${optIn.i18nKey}.description` as MessageKey)}</span
                      >
                    </span>
                  </label>
                {/each}
              {/if}
            {/each}
          </div>
          <p class="text-xs text-muted-foreground" data-testid="bot-agent-tool-count">
            {toolEstimate.mcp && profile.runtime.mcp_server_ids.length > 0
              ? t('contacts.agentToolCountMcp', { count: toolEstimate.count })
              : t('contacts.agentToolCount', { count: toolEstimate.count })}
            {#if capabilityList.some((row) => row.id === 'apps' && row.checked) && selectedAppConnections.length > 0}
              <span data-testid="bot-apps-agent-tool-count" data-count={appTools.count}>
                {appTools.unknown
                  ? t('contacts.appsAgentToolCountUnknown', { count: appTools.count })
                  : t('contacts.appsAgentToolCount', { count: appTools.count })}
              </span>
            {/if}
          </p>
          <p class="text-xs text-muted-foreground">{t('contacts.agentCapabilitiesHint')}</p>
        </div>
      </div>
    {/if}
  {/if}
  <!-- 插件（P2 注入模型）：应用 / MCP / 邮箱三区块收编为一张插件列表 + 展开细选；
       深链锚点 bot-plugins（bot-apps / bot-mcp 别名见 BotPluginsSection）。 -->
  {#if show('plugins')}
    {#if teamManaged}
      <BotPluginsTeamView {profile} {source} />
    {:else}
      <BotPluginsSection {profile} {botId} onConnectionSelected={maybeShowAcpAppsNotice} />
    {/if}
  {/if}
  {#if show('inkcop') && inkcopCollabOn}
    <div class="space-y-2" data-testid="bot-inkcop-agents" data-settings-anchor="bot-inkcop-agents">
      <div class="flex items-center justify-between gap-2">
        <Label>{t('contacts.inkcopAgents')}</Label>
        <Button
          size="sm"
          variant="ghost"
          disabled={inkcopAgentsLoading}
          onclick={() => void refreshInkcopAgents()}
          data-testid="bot-inkcop-agents-refresh"
        >
          {t('contacts.inkcopAgentsRefresh')}
        </Button>
      </div>
      <p class="text-xs text-muted-foreground">{t('contacts.inkcopAgentsHint')}</p>
      {#if inkcopAgentsLoading}
        <p class="text-xs text-muted-foreground" data-testid="bot-inkcop-agents-loading">
          {t('contacts.inkcopAgentsLoading')}
        </p>
      {:else if inkcopAgentsOnline === false}
        <p
          class="text-xs text-amber-700 dark:text-amber-400"
          data-testid="bot-inkcop-agents-offline"
        >
          {inkcopAgentsTip ?? t('contacts.inkcopAgentsOffline')}
        </p>
      {:else if inkcopAgents.length === 0}
        <p class="text-xs text-muted-foreground" data-testid="bot-inkcop-agents-empty">
          {inkcopAgentsTip ?? t('contacts.inkcopAgentsEmpty')}
        </p>
      {:else}
        <div class="space-y-1.5" data-testid="bot-inkcop-agents-list">
          {#each inkcopAgents as agent (agent.key)}
            <label
              class="flex items-start gap-2 rounded-md border px-2.5 py-2 text-sm"
              data-testid={`bot-inkcop-agent-${agent.key}`}
            >
              <Checkbox
                checked={inkcopAgentChecked(agent.key)}
                onCheckedChange={(checked) => toggleInkcopAgent(agent.key, checked === true)}
                data-testid={`bot-inkcop-agent-check-${agent.key}`}
              />
              <span class="grid min-w-0 gap-0.5">
                <span class="font-medium">{agent.name}</span>
                <span class="text-[11px] text-muted-foreground">
                  {agent.kind === 'main'
                    ? t('contacts.inkcopAgentKindMain')
                    : t('contacts.inkcopAgentKindApp')}
                  · {agent.key}
                </span>
                {#if agent.description}
                  <span class="line-clamp-3 text-[11px] text-muted-foreground"
                    >{agent.description}</span
                  >
                {/if}
              </span>
            </label>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</fieldset>

<!-- §5.10：外部智能体自带的 shell / fetch 不经 KepCup 网关——首次（每台设备一次）说明 -->
<Dialog bind:open={acpNoticeOpen}>
  <DialogContent data-testid="apps-acp-notice">
    <DialogHeader>
      <DialogTitle>{t('apps.acpNotice.title')}</DialogTitle>
      <DialogDescription>{t('apps.acpNotice.intro')}</DialogDescription>
    </DialogHeader>
    <ul class="list-disc space-y-1 pl-5 text-sm">
      <li>{t('apps.acpNotice.gateway')}</li>
      <li>{t('apps.acpNotice.bypass')}</li>
      <li>{t('apps.acpNotice.mitigation')}</li>
    </ul>
    <DialogFooter>
      <Button variant="outline" onclick={declineAcpNotice} data-testid="apps-acp-notice-decline"
        >{t('apps.acpNotice.decline')}</Button
      >
      <Button onclick={confirmAcpNotice} data-testid="apps-acp-notice-confirm"
        >{t('apps.acpNotice.confirm')}</Button
      >
    </DialogFooter>
  </DialogContent>
</Dialog>

<Dialog bind:open={switchDialogOpen}>
  <DialogContent data-testid="bot-agent-switch-dialog">
    <DialogHeader>
      <DialogTitle>
        {t('contacts.agentSwitchTitle', {
          name: (pendingAgentId !== null ? agentsStore.get(pendingAgentId)?.name : null) ?? '',
        })}
      </DialogTitle>
      <DialogDescription>{t('contacts.agentSwitchIntro')}</DialogDescription>
    </DialogHeader>
    <ul class="list-disc space-y-1 pl-5 text-sm">
      <li>{t('contacts.agentSwitchTools')}</li>
      <li>{t('contacts.agentSwitchPrompt')}</li>
      <li>{t('contacts.agentSwitchFeatures')}</li>
      <li>{t('contacts.agentSwitchHistory')}</li>
      <li>{t('contacts.agentSwitchReads')}</li>
    </ul>
    <DialogFooter>
      <Button
        variant="outline"
        onclick={() => {
          pendingAgentId = null;
          switchDialogOpen = false;
        }}>{t('contacts.agentSwitchCancel')}</Button
      >
      <Button onclick={confirmSwitch} data-testid="bot-agent-switch-confirm"
        >{t('contacts.agentSwitchConfirm')}</Button
      >
    </DialogFooter>
  </DialogContent>
</Dialog>
