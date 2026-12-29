<script lang="ts">
  import { onMount } from 'svelte';
  import { ArrowLeft, MessageSquareText } from '@lucide/svelte';
  import type { Conversation, ProjectSettingsSection } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { connections, type SourceId } from '$lib/rpc/connections.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import type { ProjectMemberView } from '$lib/stores/chat.svelte';
  import { Button } from '$lib/components/ui/button';
  import ProjectAvatarStack from '$lib/avatars/ProjectAvatarStack.svelte';
  import ProjectSettingsContent from '$lib/features/project/ProjectSettingsContent.svelte';

  /**
   * 通讯录「项目组详情」（原地详情页，点击条目进入，不直接进会话）：
   * - 顶部卡片：项目头像堆叠 + 名称 / 目标，右侧「发送消息」图标按钮（无文字）；
   * - 内容复用项目组设置组件（ProjectSettingsContent：概览 / 成员 / 插件 / 授权 /
   *   定时任务与触发器与网页监看 / 危险区），与聊天区项目组「设置」视图同一份；
   * - 成员名册按 conversationId 经会话来源拉取（本机 core / 团队连接），失败保留
   *   错误态与重试按钮，乱序响应按请求序号丢弃；
   * - 团队来源（source !== 'local'）下依赖本机 core 的写控件由内容本体禁用并提示。
   * 父组件按 (source, projectId) 建 key，切换项目即重建实例。
   */
  let {
    project,
    source = 'local',
    onBack,
    onSendMessage,
  }: {
    project: Conversation;
    source?: SourceId;
    onBack: () => void;
    onSendMessage: () => void;
  } = $props();

  const projectId = $derived(project.id);

  let section = $state<ProjectSettingsSection>('overview');
  let members = $state<ProjectMemberView[]>([]);
  let membersError = $state<string | null>(null);
  let membersLoading = $state(false);
  /** 请求序号：并发刷新（成员变更 / 重试）时旧响应不得覆盖新值。 */
  let membersSeq = 0;

  function call(method: string, input?: unknown): Promise<unknown> {
    return source === 'local'
      ? core.call(method, input)
      : connections.get(source).call(method, input);
  }

  async function reloadMembers(): Promise<void> {
    const seq = ++membersSeq;
    membersLoading = true;
    membersError = null;
    try {
      const result = (await call('conversations.members', { conversationId: projectId })) as {
        members: ProjectMemberView[];
      };
      if (seq !== membersSeq) return;
      members = result.members;
    } catch {
      if (seq !== membersSeq) return;
      membersError = t('contacts.membersLoadFailed');
    } finally {
      if (seq === membersSeq) membersLoading = false;
    }
  }

  onMount(() => {
    void reloadMembers();
  });

  // 「授权」分区：按该会话来源加载授权列表（前台标记 false，不抢右栏的当前会话镜像）。
  $effect(() => {
    if (section !== 'grants') return;
    void permissions
      .loadForConversation(projectId, {
        foreground: false,
        source,
        call: (method, input) => call(method, input),
      })
      .catch(() => undefined);
  });
</script>

<div class="space-y-4" data-testid="project-contact-detail" data-project-id={projectId}>
  <div class="flex items-center gap-2">
    <Button
      variant="ghost"
      size="icon"
      class="size-8 shrink-0"
      onclick={onBack}
      aria-label={t('contacts.back')}
      title={t('contacts.back')}
      data-testid="project-contact-back"
    >
      <ArrowLeft class="size-4" aria-hidden="true" />
    </Button>
    <h3 class="min-w-0 flex-1 truncate text-sm font-medium">{t('contacts.projectDetailTitle')}</h3>
  </div>

  <div class="flex items-center gap-3 rounded-xl border p-4">
    <ProjectAvatarStack
      members={project.memberPreviews ?? []}
      leadBotId={project.leadBotId ?? null}
      class="size-10"
    />
    <div class="min-w-0 flex-1">
      <p class="truncate text-base font-semibold" data-testid="project-contact-name">
        {project.title ?? t('project.untitled')}
      </p>
      {#if project.goal}
        <p class="truncate text-xs text-muted-foreground">{project.goal}</p>
      {/if}
    </div>
    <Button
      variant="outline"
      size="icon"
      class="size-8 shrink-0"
      onclick={onSendMessage}
      aria-label={t('contacts.sendMessage')}
      title={t('contacts.sendMessage')}
      data-testid="project-detail-send-message"
    >
      <MessageSquareText class="size-4" aria-hidden="true" />
    </Button>
  </div>

  {#if membersError !== null}
    <div
      class="flex items-center justify-between gap-2 rounded-md border border-destructive/40 p-2 text-xs text-destructive"
      data-testid="project-contact-members-error"
    >
      <span class="min-w-0 flex-1">{membersError}</span>
      <Button
        variant="outline"
        size="sm"
        class="h-7 shrink-0 px-2 text-xs"
        disabled={membersLoading}
        onclick={() => void reloadMembers()}
        data-testid="project-contact-members-retry"
      >
        {t('contacts.peopleRetry')}
      </Button>
    </div>
  {/if}

  <ProjectSettingsContent
    conversation={project}
    {members}
    {section}
    {source}
    onSection={(next) => (section = next)}
    onMembersChanged={reloadMembers}
  />
</div>
