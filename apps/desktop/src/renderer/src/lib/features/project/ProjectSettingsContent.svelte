<script lang="ts">
  import type { Conversation, ProjectSettingsSection } from '@kepcup/shared';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { t } from '$lib/i18n';
  import type { ProjectMemberView } from '$lib/stores/chat.svelte';
  import ProjectSettingsDanger from './ProjectSettingsDanger.svelte';
  import ProjectSettingsGrants from './ProjectSettingsGrants.svelte';
  import ProjectSettingsMembers from './ProjectSettingsMembers.svelte';
  import ProjectSettingsOverview from './ProjectSettingsOverview.svelte';
  import ProjectSettingsPlugins from './ProjectSettingsPlugins.svelte';
  import ProjectSettingsSchedules from './ProjectSettingsSchedules.svelte';
  import { projectSettingsNav } from './project-settings-nav';

  /**
   * 项目组设置内容本体（master-detail 导航 + 当前分区的卡片），由调用方给全数据：
   * - ProjectSettingsPage：聊天区项目组「设置」视图，数据取当前会话与
   *   shell.projectSettingsSection；
   * - 通讯录「项目组详情」：原地详情页，数据取通讯录里的项目会话与成员名册
   *   （见 features/contacts/ProjectContactDetail.svelte）。
   * 两处共用同一份导航、testid 与分区组件，行为一致。
   */
  let {
    conversation,
    members,
    section,
    onSection,
    onMembersChanged,
    source = 'local',
  }: {
    conversation: Conversation;
    members: ProjectMemberView[];
    section: ProjectSettingsSection;
    onSection: (section: ProjectSettingsSection) => void;
    onMembersChanged?: () => void | Promise<void>;
    /**
     * 会话来源：'local' 或团队来源 `team:<hash>`。团队来源下依赖本机 core 的写入
     * （改名 / 改目标、成员增删 / 设负责人、插件授权、危险区删除）禁用并提示，
     * 不让点击直接报错；定时任务 / 监看 / 触发器与授权读走该来源连接。
     */
    source?: SourceId;
  } = $props();

  const conversationId = $derived(conversation.id);
  const readOnlyWrites = $derived(source !== 'local');
</script>

<div class="flex flex-col gap-4 md:flex-row md:items-start md:gap-8">
  <!-- 分区切换在所有宽度都可达：详情区同屏只渲染当前分区，导航藏掉窄屏
       用户就到不了成员/危险区（窗口最小宽 375）。同一个 nav 两副形态：
       md 以下横向滚动的 segmented 行（滚动时吸顶），md 起恢复竖排分类
       列表；数据与 testid 出自同一份 project-settings-nav 模型。 -->
  <nav
    aria-label={t('projectSettings.title')}
    class="sticky top-0 z-10 flex shrink-0 gap-1 overflow-x-auto rounded-md bg-background py-1 md:top-6 md:w-40 md:flex-col md:gap-0.5 md:overflow-visible md:rounded-none md:py-0"
  >
    {#each projectSettingsNav() as item (item.id)}
      <button
        type="button"
        class="shrink-0 cursor-pointer rounded-md px-2 py-1.5 text-left text-sm whitespace-nowrap transition-colors hover:bg-accent md:w-full {section ===
        item.id
          ? 'bg-accent font-medium'
          : 'text-muted-foreground'}"
        onclick={() => onSection(item.id)}
        data-testid={item.testid}
      >
        {t(item.labelKey)}
      </button>
    {/each}
  </nav>

  <div class="min-w-0 flex-1 text-sm">
    {#if readOnlyWrites}
      <p
        class="mb-3 rounded-md border border-dashed p-2 text-xs text-muted-foreground"
        data-testid="project-settings-readonly-hint"
      >
        {t('projectSettings.teamReadOnlyHint')}
      </p>
    {/if}
    {#if section === 'overview'}
      <section data-testid="project-settings-section-overview">
        <ProjectSettingsOverview
          {conversationId}
          {conversation}
          {members}
          readOnly={readOnlyWrites}
          onManageMembers={() => onSection('members')}
        />
      </section>
    {:else if section === 'members'}
      <section data-testid="project-settings-section-members">
        <ProjectSettingsMembers
          {conversationId}
          {members}
          {source}
          readOnly={readOnlyWrites}
          leadBotId={conversation.leadBotId ?? null}
          {onMembersChanged}
        />
      </section>
    {:else if section === 'plugins'}
      <!-- P2 注入模型：项目会话内的叠加授权（锚点 project-plugins，静态写）。 -->
      <section data-testid="project-settings-section-plugins">
        <ProjectSettingsPlugins {conversationId} {conversation} readOnly={readOnlyWrites} />
      </section>
    {:else if section === 'grants'}
      <section data-testid="project-settings-section-grants">
        <ProjectSettingsGrants {members} {conversationId} {source} />
      </section>
    {:else if section === 'schedules'}
      <section data-testid="project-settings-section-schedules">
        <ProjectSettingsSchedules {conversationId} {source} />
      </section>
    {:else if section === 'danger'}
      <section data-testid="project-settings-section-danger">
        <ProjectSettingsDanger {conversationId} readOnly={readOnlyWrites} />
      </section>
    {/if}
  </div>
</div>
