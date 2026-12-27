<script lang="ts">
  import { Users } from '@lucide/svelte';
  import type { BotAvatarMask } from '@kepcup/shared';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import * as Avatar from '$lib/components/ui/avatar';
  import BotAvatar from './BotAvatar.svelte';
  import UserAvatar from './UserAvatar.svelte';
  import {
    PROJECT_AVATAR_USER_ID,
    projectAvatarFaces,
    projectAvatarSlots,
    shadowOffsetTowardCenter,
  } from './project-avatar-layout';

  let {
    members,
    leadBotId = null,
    class: klass = 'size-10',
    includeUser = true,
  }: {
    members: Array<{
      id: string;
      name: string;
      avatar?: string | null;
      /** 上传头像的遮罩形状；缺省 = 圆形。 */
      avatarMask?: BotAvatarMask | null;
      /** 上传头像的内边距（像素）；缺省 / 越界 = 0。 */
      avatarPadding?: number | null;
      /** 成员 Bot 的强调色（`bots.accent_color`）；缺省 = 回退预置头像内嵌色。 */
      accentColor?: string | null;
    }>;
    /** 项目负责人 bot id：画成最大的气泡；缺省或不在预览里时退回第一个 Bot。 */
    leadBotId?: string | null;
    class?: string;
    /** 项目组始终含当前用户；个别场景可关掉。 */
    includeUser?: boolean;
  } = $props();

  const faces = $derived(
    projectAvatarFaces(
      members,
      includeUser
        ? {
            id: PROJECT_AVATAR_USER_ID,
            name: settingsStore.userDisplayName,
            avatar: null as string | null,
          }
        : null,
      leadBotId,
    ),
  );
  // 负责人最大、用户第二、其余 Bot 按种子伪随机排布；气泡总数在 projectAvatarFaces 内封顶。
  const seed = $derived(faces.map((member) => member.id).join('|'));
  const slots = $derived(projectAvatarSlots(faces.length, seed));
</script>

{#if faces.length === 0}
  <Avatar.Root class={klass}>
    <Avatar.Fallback
      data-testid="project-avatar-stack"
      class="bg-emerald-600 text-primary-foreground"
    >
      <Users class="size-5" aria-hidden="true" />
    </Avatar.Fallback>
  </Avatar.Root>
{:else}
  <span
    class="relative inline-block shrink-0 {klass}"
    data-testid="project-avatar-stack"
    aria-hidden="true"
  >
    {#each faces as member, index (member.id)}
      {@const slot = slots[index]}
      {#if slot}
        {@const shadow = shadowOffsetTowardCenter(slot)}
        <!-- 不裁切瓦片：字影 drop-shadow / text-shadow 需要略微溢出；圆形由子头像自己裁。
             不加外框 / 底色 / 阴影：直接按大小与位置摆原始头像，形成气泡聚集感。 -->
        <span
          class="absolute"
          data-bubble-role={index === 0
            ? 'lead'
            : member.id === PROJECT_AVATAR_USER_ID
              ? 'user'
              : 'member'}
          style="left:{slot.x}%; top:{slot.y}%; width:{slot.size}%; height:{slot.size}%; transform:translate(-50%,-50%); z-index:{slot.z};"
        >
          {#if member.id === PROJECT_AVATAR_USER_ID}
            <UserAvatar class="size-full" glyphShadowOffset={shadow} />
          {:else}
            <BotAvatar
              botId={member.id}
              name={member.name}
              avatar={member.avatar ?? null}
              accentColor={member.accentColor ?? null}
              mask={member.avatarMask ?? null}
              padding={member.avatarPadding ?? null}
              class="size-full"
              animated={false}
              glyphShadowOffset={shadow}
            />
          {/if}
        </span>
      {/if}
    {/each}
  </span>
{/if}
