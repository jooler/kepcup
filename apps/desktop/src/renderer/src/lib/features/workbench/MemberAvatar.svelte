<script lang="ts">
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import ProjectAvatarStack from '$lib/avatars/ProjectAvatarStack.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';

  /** 工作台里的成员头像：Bot 用 Bot 头像，项目组用成员头像堆叠（查不到成员时是默认图标）。 */
  let {
    kind,
    id,
    name,
    class: klass = 'size-6',
  }: { kind: 'bot' | 'project'; id: string; name: string; class?: string } = $props();

  const bot = $derived(
    kind === 'bot' ? (contacts.bots.find((item) => item.id === id) ?? null) : null,
  );
  const projectConversation = $derived(
    kind === 'project'
      ? (chat.conversations.find((conversation) => conversation.id === id) ?? null)
      : null,
  );
  const previews = $derived(projectConversation?.memberPreviews ?? []);
</script>

{#if kind === 'project'}
  <ProjectAvatarStack
    members={previews}
    leadBotId={projectConversation?.leadBotId ?? null}
    class={klass}
  />
{:else}
  <BotAvatar
    botId={id}
    {name}
    avatar={bot?.avatar ?? null}
    accentColor={bot?.accentColor ?? null}
    mask={bot?.avatarMask ?? null}
    padding={bot?.avatarPadding ?? null}
    class={klass}
    fallbackClass="text-xs"
    animated={false}
  />
{/if}
