<script lang="ts">
  import ProjectMembersEditor from './ProjectMembersEditor.svelte';
  import ProjectHumanMembers from '$lib/features/team/ProjectHumanMembers.svelte';

  /**
   * Members card of the project details page (D92 §11.3). T7: team-sourced
   * projects additionally render the human-members panel (add / remove /
   * transfer lead) below the bot roster.
   */
  import type { ProjectMemberView } from '$lib/stores/chat.svelte';

  let {
    conversationId,
    members,
    leadBotId,
    onMembersChanged,
  }: {
    conversationId: string;
    /** 显式成员名册（通讯录「项目组详情」页用；缺省取当前会话）。 */
    members?: ProjectMemberView[];
    /** 显式成员名册对应的负责人 id。 */
    leadBotId?: string | null;
    /** 成员变更成功后回调（显式名册的调用方据此重拉）。 */
    onMembersChanged?: () => void | Promise<void>;
  } = $props();
</script>

<ProjectMembersEditor {conversationId} {members} {leadBotId} onChanged={onMembersChanged} />
<ProjectHumanMembers {conversationId} />
