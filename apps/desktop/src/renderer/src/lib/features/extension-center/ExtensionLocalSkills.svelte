<script lang="ts">
  import type { LocalSkill, LocalSkillsList } from '@kepcup/shared';
  import { untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { RefreshCw, X } from '@lucide/svelte';
  import { errorText, t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import { Switch } from '$lib/components/ui/switch';
  import ProjectMemberPicker from '$lib/features/project/ProjectMemberPicker.svelte';

  /**
   * 扩展中心 →「本机技能」分组（第一阶段）：`~/.agents/skills`、`~/.claude/skills`、
   * `~/.codex/skills` 的静态扫描结果。
   *
   * 扫描只读文件、不执行任何代码；启用时物化成技能库的只读副本（与「技能导入」同一模型），
   * 代码只在沙箱里执行，Bot 提示词里只出现技能描述。启停 / 可见 Bot / 更新 / 移除记录都走
   * `skills.local.*`，每次调用返回整份列表，直接覆盖本地状态。
   */

  let { bleed = false }: { bleed?: boolean } = $props();

  let listing = $state<LocalSkillsList>({ skills: [], roots: [], scannedAt: null });
  let loading = $state(true);
  let scanning = $state(false);
  /** 正在操作的技能名（防重复点击）。 */
  let busy = $state<string | null>(null);

  $effect(() => {
    contacts.start();
    untrack(() => void reload(false));
  });

  const skills = $derived(listing.skills);

  async function reload(scan: boolean): Promise<void> {
    scanning = scan;
    try {
      const result = (await core.call(scan ? 'skills.local.scan' : 'skills.local.list', {
        ...(scan ? { scan: true } : {}),
      })) as LocalSkillsList;
      listing = result;
    } catch (error) {
      toast.error(t('extensionCenter.local.failed', { error: failureText(error) }));
    } finally {
      loading = false;
      scanning = false;
    }
  }

  async function run(name: string, action: () => Promise<LocalSkillsList>): Promise<void> {
    if (busy !== null) return;
    busy = name;
    try {
      listing = await action();
    } catch (error) {
      toast.error(t('extensionCenter.local.failed', { error: failureText(error) }));
    } finally {
      busy = null;
    }
  }

  function toggle(skill: LocalSkill, enabled: boolean): Promise<void> {
    return run(skill.name, async () => {
      const result = (await core.call('skills.local.setEnabled', {
        name: skill.name,
        enabled,
      })) as LocalSkillsList;
      toast.success(
        t(enabled ? 'extensionCenter.local.enabledToast' : 'extensionCenter.local.disabledToast', {
          name: skill.name,
        }),
      );
      return result;
    });
  }

  function addBot(skill: LocalSkill, botId: string): Promise<void> {
    return run(skill.name, async () => {
      const result = (await core.call('skills.local.setBots', {
        name: skill.name,
        botIds: [...skill.botIds, botId],
      })) as LocalSkillsList;
      return result;
    });
  }

  function removeBot(skill: LocalSkill, botId: string): Promise<void> {
    return run(skill.name, async () => {
      const result = (await core.call('skills.local.setBots', {
        name: skill.name,
        botIds: skill.botIds.filter((id) => id !== botId),
      })) as LocalSkillsList;
      return result;
    });
  }

  function update(name: string): Promise<void> {
    return run(name, async () => {
      const result = (await core.call('skills.local.update', { name })) as LocalSkillsList;
      toast.success(t('extensionCenter.local.updatedToast', { name }));
      return result;
    });
  }

  function forget(skill: LocalSkill): Promise<void> {
    if (!confirm(t('extensionCenter.local.confirmForget', { name: skill.name }))) {
      return Promise.resolve();
    }
    return run(skill.name, async () => {
      const result = (await core.call('skills.local.forget', { name: skill.name })) as LocalSkillsList;
      toast.success(t('extensionCenter.local.forgotToast', { name: skill.name }));
      return result;
    });
  }

  function botName(botId: string): string {
    return contacts.bots.find((bot) => bot.id === botId)?.name ?? botId;
  }

  /** 启停开关的禁用条件（忙碌 / 跳过 / 缺失都不可切换）。 */
  function toggleDisabledFor(skill: LocalSkill): boolean {
    return busy !== null || skill.status === 'skipped' || skill.status === 'missing';
  }

  function statusLabel(skill: LocalSkill): string {
    switch (skill.status) {
      case 'active':
        return t('extensionCenter.local.status.active');
      case 'missing':
        return t('extensionCenter.local.status.missing');
      case 'skipped':
        return t('extensionCenter.local.status.skipped');
      default:
        return t('extensionCenter.local.status.disabled');
    }
  }

  function compatibilityLabel(skill: LocalSkill): string | null {
    if (skill.compatibility === null) return null;
    switch (skill.compatibility) {
      case 'compatible':
        return t('extensionCenter.local.compat.compatible');
      case 'partial':
        return t('extensionCenter.local.compat.partial');
      default:
        return t('extensionCenter.local.compat.incompatible');
    }
  }

  function failureText(error: unknown): string {
    return error instanceof Error ? errorText(undefined, error.message) : String(error);
  }
</script>

<div
  class="min-h-0 w-full flex-1 overflow-x-hidden overflow-y-auto pt-3 {bleed
    ? 'px-6 pb-4 sm:px-16 sm:pb-6'
    : 'pr-0.5 pb-4'}"
  data-testid="extension-local"
>
  <div class="flex flex-col gap-3">
    <div class="rounded-lg border p-3 text-xs text-muted-foreground">
      <p>{t('extensionCenter.local.intro')}</p>
      <ul class="mt-2 space-y-1">
        {#each listing.roots as root (root.root)}
          <li
            class="flex items-center gap-2 font-mono text-[11px]"
            data-testid={`extension-local-root-${root.root}`}
          >
            <span class="min-w-0 truncate" title={root.path}>{root.path}</span>
            <Badge variant={root.exists ? 'secondary' : 'outline'}>
              {root.exists
                ? t('extensionCenter.local.rootExists')
                : t('extensionCenter.local.rootMissing')}
            </Badge>
          </li>
        {/each}
      </ul>
      <div class="mt-2 flex justify-end">
        <Button
          size="sm"
          variant="outline"
          disabled={scanning || busy !== null}
          onclick={() => void reload(true)}
          data-testid="extension-local-rescan"
        >
          <RefreshCw class="mr-1 size-3.5 {scanning ? 'animate-spin' : ''}" />
          {scanning ? t('extensionCenter.local.rescanning') : t('extensionCenter.local.rescan')}
        </Button>
      </div>
    </div>

    {#if loading}
      <p class="text-xs text-muted-foreground">{t('extensionCenter.local.loading')}</p>
    {:else if skills.length === 0}
      <p class="text-sm text-muted-foreground" data-testid="extension-local-empty">
        {t('extensionCenter.local.empty')}
      </p>
    {:else}
      {#each skills as skill (skill.name)}
        <div
          class="rounded-lg border p-3"
          data-testid={`extension-local-skill-${skill.name}`}
        >
          <div class="flex flex-wrap items-start gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-medium">{skill.name}</span>
                <Badge
                  variant={skill.status === 'active'
                    ? 'secondary'
                    : skill.status === 'missing'
                      ? 'destructive'
                      : 'outline'}
                >
                  {statusLabel(skill)}
                </Badge>
                {#if skill.updateAvailable}
                  <Badge variant="outline">{t('extensionCenter.local.updateAvailable')}</Badge>
                {/if}
                {#if compatibilityLabel(skill) !== null}
                  <Badge variant="outline">{compatibilityLabel(skill)}</Badge>
                {/if}
                {#if skill.risks.length > 0}
                  <Badge variant="outline">
                    {t('extensionCenter.local.risks', { count: skill.risks.length })}
                  </Badge>
                {/if}
              </div>
              {#if skill.description.length > 0}
                <p class="mt-1 text-xs text-muted-foreground">{skill.description}</p>
              {/if}
              <p
                class="mt-1 truncate font-mono text-[11px] text-muted-foreground"
                title={skill.sourcePath}
              >
                {skill.sourcePath}
              </p>
              {#if skill.statusReason !== null}
                <p class="mt-1 text-xs text-amber-600">{skill.statusReason}</p>
              {/if}
            </div>
            <div class="flex shrink-0 items-center gap-2">
              {#if skill.updateAvailable}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onclick={() => void update(skill.name)}
                  data-testid={`extension-local-skill-${skill.name}-update`}
                >
                  {t('extensionCenter.local.update')}
                </Button>
              {/if}
              {#if skill.status === 'missing'}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onclick={() => void forget(skill)}
                  data-testid={`extension-local-skill-${skill.name}-forget`}
                >
                  {t('extensionCenter.local.forget')}
                </Button>
              {/if}
              <span class="flex items-center gap-1.5 text-xs">
                <Switch
                  checked={skill.status === 'active'}
                  disabled={toggleDisabledFor(skill)}
                  onCheckedChange={(value) => void toggle(skill, value === true)}
                  aria-label={t('extensionCenter.local.enable')}
                  data-testid={`extension-local-skill-${skill.name}-enabled`}
                />
                <!-- button 不是 labelable 元素，文字点击显式转发为启停；tabindex=-1 避免多一个 tab 停点。 -->
                <button
                  type="button"
                  class="cursor-pointer"
                  tabindex="-1"
                  disabled={toggleDisabledFor(skill)}
                  onclick={() => void toggle(skill, skill.status !== 'active')}
                >
                  {t('extensionCenter.local.enable')}
                </button>
              </span>
            </div>
          </div>

          <div class="mt-2 flex flex-wrap items-center gap-1.5">
            <span class="text-xs text-muted-foreground">{t('extensionCenter.local.bots')}</span>
            {#each skill.botIds as botId (botId)}
              <span
                class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
                data-testid={`extension-local-skill-${skill.name}-bot-${botId}`}
              >
                {botName(botId)}
                <button
                  type="button"
                  class="text-muted-foreground hover:text-foreground"
                  title={t('extensionCenter.local.removeBotTitle')}
                  aria-label={t('extensionCenter.local.removeBotTitle')}
                  disabled={busy !== null}
                  onclick={() => void removeBot(skill, botId)}
                  data-testid={`extension-local-skill-${skill.name}-bot-${botId}-remove`}
                >
                  <X class="size-3" />
                </button>
              </span>
            {/each}
            {#if skill.botIds.length === 0}
              <span class="text-xs text-muted-foreground">
                {t('extensionCenter.local.noBots')}
              </span>
            {/if}
            {#if skill.status !== 'skipped' && skill.status !== 'missing'}
              <div class="w-56">
                <ProjectMemberPicker
                  excludeIds={skill.botIds}
                  includeSystemBots
                  variant="dropdown"
                  testid={`extension-local-skill-${skill.name}-add-bot`}
                  onPick={(botId) => addBot(skill, botId)}
                />
              </div>
            {/if}
          </div>
        </div>
      {/each}
    {/if}
  </div>
</div>
