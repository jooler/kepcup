<script lang="ts">
  import type { SettingItem, SettingValues } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { agentsStore } from '$lib/stores/agents.svelte';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import ProviderSetupForm from '$lib/features/settings/ProviderSetupForm.svelte';
  import CapabilityModelSection from '$lib/features/settings/CapabilityModelSection.svelte';
  import WebSearchSection from '$lib/features/settings/WebSearchSection.svelte';
  import AgentCard from '$lib/features/settings/AgentCard.svelte';
  import SensorCard from '$lib/features/settings/SensorCard.svelte';
  import MailAccountAddForm from '$lib/features/mail/MailAccountAddForm.svelte';
  import MailPluginCard from './MailPluginCard.svelte';
  import MailMailboxCard from './MailMailboxCard.svelte';
  import ConnectAppPanel from '$lib/features/apps/ConnectAppPanel.svelte';
  import AppConnectionDetail from '$lib/features/apps/AppConnectionDetail.svelte';
  import McpSection from '$lib/features/settings/McpSection.svelte';
  import McpInstanceCard from './McpInstanceCard.svelte';
  import BrowserProfilesSection from '$lib/features/settings/BrowserProfilesSection.svelte';
  import BrowserRealSection from '$lib/features/settings/BrowserRealSection.svelte';
  import EnvironmentSection from '$lib/features/settings/EnvironmentSection.svelte';
  import SandboxSection from '$lib/features/settings/SandboxSection.svelte';
  import AllowlistSection from '$lib/features/settings/AllowlistSection.svelte';
  import RemoteDevicesCard from '$lib/features/settings/RemoteDevicesCard.svelte';
  import DefaultModelsCard from './DefaultModelsCard.svelte';
  import BotModelCard from './BotModelCard.svelte';
  import BotConfigCard from './BotConfigCard.svelte';
  import BotSkillsCard from './BotSkillsCard.svelte';
  import LocalSkillsCard from './LocalSkillsCard.svelte';
  import FieldEditorCard from './FieldEditorCard.svelte';
  import EmbeddingSection from '$lib/features/settings/EmbeddingSection.svelte';
  import AppearanceSection from '$lib/features/settings/AppearanceSection.svelte';
  import UnattendedSection from '$lib/features/settings/UnattendedSection.svelte';
  import ProjectTitleCard from './ProjectTitleCard.svelte';
  import ProjectGoalCard from './ProjectGoalCard.svelte';
  import ProjectLeadCard from './ProjectLeadCard.svelte';
  import ProjectMembersCard from './ProjectMembersCard.svelte';
  import WorkdirSettingsDialog from '$lib/features/workdirs/WorkdirSettingsDialog.svelte';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import { embeddedAgentId } from './card-components';
  import { capabilityOfItem, prefillString, sensorOfItem } from './setting-card-model';

  /**
   * 设置卡的内嵌组件分发（`CardKey → 设置页组件`，todo/conversational-app-setup.md §4.1）：
   * 与设置页同一个组件、同一批保存服务，统一传 `embedded` / `prefill` / `onSaved`。
   * 调用方先用 `cardEmbeddable` 判过能嵌；`card-components.ts` 登记键 → 组件名（单测核对）。
   *
   * `onSaved` 的含义：组件自己的保存成功了。`default-models` / `bot-model` 自带
   * `settings.items.apply`（带 `expected` / `messageId`，core 直接把卡标 applied）；其余组件走
   * 各自原有的保存服务，宿主随后 `settings.cards.complete` 让 core 核对。
   */
  let {
    item,
    prefill,
    botId,
    conversationId = null,
    workdirId = null,
    expected = null,
    messageId,
    testidPrefix = 'setting-card',
    onSaved,
    onConflict,
  }: {
    item: SettingItem;
    /** 已过滤的非敏感预填（user-only 卡恒为 null）。 */
    prefill: SettingValues | null;
    /** bot 范围条目的作用 Bot（邮箱绑定 / 连接授权 / Bot 模型）。 */
    botId: string | null;
    /** 群范围条目的群会话。 */
    conversationId?: string | null;
    /** 工作目录范围条目的工作目录。 */
    workdirId?: string | null;
    expected?: SettingValues | null;
    messageId?: string | undefined;
    testidPrefix?: string;
    onSaved: () => void;
    onConflict?: (current: SettingValues | null) => void;
  } = $props();

  const capability = $derived(capabilityOfItem(item.id));
  const sensor = $derived(sensorOfItem(item.id));
  const agentId = $derived(
    embeddedAgentId({
      botId,
      conversationId,
      workdirId,
      prefill,
      agent: (id) => agentsStore.get(id),
      defaultTaskAgentId: settingsStore.settings?.defaultTaskAgentId ?? null,
    }),
  );
  const agent = $derived(agentId === null ? null : agentsStore.get(agentId));
  // P3：添加入口是邮件插件卡——已启用的邮件插件（表单字段由插件声明构建）。
  // 恰一个时直接进它的表单；多个时表单组件外再给一次选择（先取第一个作默认）。
  const mailSetupCandidates = $derived(
    plugins.plugins.filter((plugin) => plugin.enabled && plugin.providesInstances.includes('mail')),
  );
  let mailSetupPickedId = $state<string | null>(null);
  $effect(() => {
    // 候选集变化（安装 / 卸载邮件插件）时收敛选择。
    if (
      mailSetupPickedId !== null &&
      !mailSetupCandidates.some((row) => row.id === mailSetupPickedId)
    ) {
      mailSetupPickedId = null;
    }
  });
  const mailSetupPluginId = $derived(mailSetupPickedId ?? mailSetupCandidates[0]?.id ?? null);
  const mailSetupPickVisible = $derived(mailSetupCandidates.length > 1);
  const connectorId = $derived(prefillString(prefill, 'app'));
  const grantBot = $derived.by(() => {
    if (botId === null) return undefined;
    const bot = contacts.bots.find((entry) => entry.id === botId);
    return { id: botId, name: bot !== undefined && bot.name.length > 0 ? bot.name : botId };
  });

  const workdir = $derived(workdirId === null ? null : workdirs.boundOf(conversationId, workdirId));
  // 不在最近列表窗口的绑定按 id 回源（同右栏工作目录行）。
  $effect(() => {
    workdirs.ensure(workdirId);
  });

  $effect(() => {
    if (item.card !== 'agent') return;
    agentsStore.start();
    if (!agentsStore.loaded) void agentsStore.refresh().catch(() => undefined);
  });

  $effect(() => {
    if (item.card !== 'workdir-settings') return;
    workdirs.start();
    if (workdirs.recent.length === 0) void workdirs.refresh().catch(() => undefined);
  });
</script>

{#if item.card === 'default-models'}
  <DefaultModelsCard
    itemId={item.id}
    {prefill}
    {expected}
    {messageId}
    testid={`${testidPrefix}-default-models`}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'field-editor'}
  <FieldEditorCard
    {item}
    {prefill}
    {expected}
    {messageId}
    testid={`${testidPrefix}-fields`}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'embedding'}
  <EmbeddingSection embedded {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'appearance'}
  <AppearanceSection
    embedded
    focus={item.id === 'general.language' ? 'language' : 'theme'}
    {prefill}
    {messageId}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'unattended' || item.card === 'taint-guard'}
  <UnattendedSection
    embedded
    focus={item.id === 'unattended.disable'
      ? 'disable'
      : item.id === 'connections.taint-guard'
        ? 'taint'
        : 'enable'}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'bot-config' && botId !== null}
  <BotConfigCard
    itemId={item.id}
    {botId}
    {prefill}
    {expected}
    {messageId}
    testid={`${testidPrefix}-bot-config`}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'bot-skills' && botId !== null}
  <BotSkillsCard
    {botId}
    {prefill}
    {expected}
    {messageId}
    testid={`${testidPrefix}-bot-skills`}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'local-skills'}
  <LocalSkillsCard
    {prefill}
    {expected}
    {messageId}
    testid={`${testidPrefix}-local-skills`}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'bot-model' && botId !== null}
  <BotModelCard
    itemId={item.id}
    {botId}
    {prefill}
    {expected}
    {messageId}
    testid={`${testidPrefix}-bot-model`}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'project-title' && conversationId !== null}
  <ProjectTitleCard
    {conversationId}
    {prefill}
    {expected}
    {messageId}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'project-goal' && conversationId !== null}
  <ProjectGoalCard
    {conversationId}
    {prefill}
    {expected}
    {messageId}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'project-lead' && conversationId !== null}
  <ProjectLeadCard
    {conversationId}
    {prefill}
    {expected}
    {messageId}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'project-members' && conversationId !== null}
  <ProjectMembersCard {conversationId} {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'tool-policy'}
  <AppConnectionDetail embedded before={expected} {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'mcp-servers'}
  <McpSection
    embedded
    before={expected}
    {prefill}
    {messageId}
    onSaved={() => onSaved()}
    {onConflict}
  />
{:else if item.card === 'mcp-instance' && botId !== null}
  <McpInstanceCard
    {botId}
    {prefill}
    testid={`${testidPrefix}-mcp-instance`}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'browser-profiles'}
  <BrowserProfilesSection embedded {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'browser-real'}
  <BrowserRealSection embedded {prefill} {messageId} onSaved={() => onSaved()} />
{:else if item.card === 'environment-toolchains'}
  <EnvironmentSection embedded {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'environment-sandbox'}
  <SandboxSection embedded {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'environment-allowlist'}
  <AllowlistSection embedded {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'remote-devices'}
  <RemoteDevicesCard embedded onSaved={() => onSaved()} />
{:else if item.card === 'workdir-settings' && workdir !== null}
  <WorkdirSettingsDialog
    embedded
    focus={item.id === 'workdir.ports' ? 'ports' : 'protect'}
    {workdir}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'provider-setup'}
  <ProviderSetupForm
    mode="add"
    target="dashscope"
    embedded
    {prefill}
    testidPrefix={`${testidPrefix}-provider`}
    blockSaveAfterFailedTest
    onSaved={() => onSaved()}
  />
{:else if item.card === 'capability-model' && capability !== null}
  <CapabilityModelSection
    {capability}
    testid={`${testidPrefix}-capability`}
    embedded
    {prefill}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'web-search'}
  <WebSearchSection
    testid={`${testidPrefix}-web-search`}
    embedded
    {prefill}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'agent' && agent !== null}
  <AgentCard {agent} embedded {prefill} onSaved={() => onSaved()} />
{:else if item.card === 'sensor' && sensor !== null}
  <SensorCard kind={sensor} embedded onSaved={() => onSaved()} />
{:else if item.card === 'mail-account' && botId !== null}
  {#if mailSetupPluginId === null}
    <p class="text-sm text-muted-foreground" data-testid={`${testidPrefix}-mail-no-plugin`}>
      {t('mail.noPlugin')}
    </p>
  {:else}
    <MailAccountAddForm
      pluginId={mailSetupPluginId}
      bindBotId={botId}
      testidPrefix={`${testidPrefix}-mail`}
      onSaved={() => onSaved()}
    />
    {#if mailSetupPickVisible}
      <div class="space-y-1">
        {#each mailSetupCandidates as candidate (candidate.id)}
          <button
            type="button"
            class="w-full rounded-lg border px-3 py-1.5 text-left text-sm hover:bg-accent/40"
            onclick={() => (mailSetupPickedId = candidate.id)}
            data-testid={`${testidPrefix}-mail-pick-${candidate.id}`}
          >
            {candidate.name}
          </button>
        {/each}
      </div>
    {/if}
  {/if}
{:else if item.card === 'mail-plugin' && botId !== null}
  <MailPluginCard
    {botId}
    {prefill}
    testid={`${testidPrefix}-mail-plugin`}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'mail-mailbox' && botId !== null}
  <MailMailboxCard
    {botId}
    {prefill}
    testid={`${testidPrefix}-mail-mailbox`}
    onSaved={() => onSaved()}
  />
{:else if item.card === 'connect-app' && connectorId !== null}
  <ConnectAppPanel
    target={{ kind: 'catalog', connectorId }}
    {grantBot}
    allowDisconnect={false}
    testid={`${testidPrefix}-connect`}
    onSaved={() => onSaved()}
  />
{/if}
