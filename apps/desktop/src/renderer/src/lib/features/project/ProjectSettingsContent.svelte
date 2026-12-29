<script lang="ts">
  import type { Conversation, ProjectSettingsSection } from '@kepcup/shared';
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
  }: {
    conversation: Conversation;
    members: ProjectMemberView[];
    section: ProjectSettingsSection;
    onSection: (section: ProjectSettingsSection) => void;
    onMembersChanged?: () => void | Promise<void>;
  } = $props();

  const conversationId = $derived(conversation.id);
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
    {#if section === 'overview'}
      <section data-testid="project-settings-section-overview">
        <ProjectSettingsOverview
          {conversationId}
          {conversation}
          {members}
          onManageMembers={() => onSection('members')}
        />
      </section>
    {:else if section === 'members'}
      <section data-testid="project-settings-section-members">
        <ProjectSettingsMembers
          {conversationId}
          {members}
          leadBotId={conversation.leadBotId ?? null}
          {onMembersChanged}
        />
      </section>
    {:else if section === 'plugins'}
      <!-- P2 注入模型：项目会话内的叠加授权（锚点 project-plugins，静态写）。 -->
      <section data-testid="project-settings-section-plugins">
        <ProjectSettingsPlugins {conversationId} {conversation} />
      </section>
    {:else if section === 'grants'}
      <section data-testid="project-settings-section-grants">
        <ProjectSettingsGrants {members} {conversationId} />
      </section>
    {:else if section === 'schedules'}
      <section data-testid="project-settings-section-schedules">
        <ProjectSettingsSchedules {conversationId} />
      </section>
    {:else if section === 'danger'}
      <section data-testid="project-settings-section-danger">
        <ProjectSettingsDanger {conversationId} />
      </section>
    {/if}
  </div>
</div>
