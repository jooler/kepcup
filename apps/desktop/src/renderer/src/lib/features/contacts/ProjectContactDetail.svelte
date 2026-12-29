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
  import ProjectSettingsContent from '$lib/features/project/ProjectSettingsContent.svelte';

  /**
   * 通讯录「项目组详情」（原地详情页，点击条目进入，不直接进会话）：
   * - 内容复用项目组设置组件（ProjectSettingsContent：概览 / 成员 / 插件 / 授权 /
   *   定时任务与触发器与网页监看 / 危险区），与聊天区项目组「设置」视图同一份；
   * - 成员名册按 conversationId 经会话所属来源拉取（本机 core / 团队连接）；
   * - 底部「发送消息」= 原点击条目的进入项目会话（由上层注入，已归档先恢复）。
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

  function call(method: string, input?: unknown): Promise<unknown> {
    return source === 'local'
      ? core.call(method, input)
      : connections.get(source).call(method, input);
  }

  async function reloadMembers(): Promise<void> {
    try {
      const result = (await call('conversations.members', { conversationId: projectId })) as {
        members: ProjectMemberView[];
      };
      members = result.members;
    } catch {
      members = [];
    }
  }

  onMount(() => {
    void reloadMembers();
  });

  // 「授权」分区：按该会话加载授权列表（前台标记 false，不抢右栏的当前会话镜像）。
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

  <ProjectSettingsContent
    conversation={project}
    {members}
    {section}
    onSection={(next) => (section = next)}
    onMembersChanged={reloadMembers}
  />

  <div class="border-t pt-3">
    <Button class="w-full gap-2" onclick={onSendMessage} data-testid="project-detail-send-message">
      <MessageSquareText class="size-4" aria-hidden="true" />
      {t('contacts.sendMessage')}
    </Button>
  </div>
</div>
