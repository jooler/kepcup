<script lang="ts">
  import type { LocalSkill, LocalSkillsList, SettingValues } from '@kepcup/shared';
  import { untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import { applySettingItem } from './apply';
  import { prefillBoolean, prefillString } from './setting-card-model';

  /**
   * 本机技能（设置卡）：选择技能 → 启用开关 → 可见 Bot 多选。列表与扩展中心
   * 「本机技能」页同源（`skills.local.list`）；保存经 `settings.items.apply` 调
   * `skills.local.setBots` / `skills.local.setEnabled`。
   */
  let {
    prefill = null,
    expected = null,
    messageId,
    testid = 'setting-card-local-skills',
    onSaved,
    onConflict,
  }: {
    prefill?: SettingValues | null;
    expected?: SettingValues | null;
    messageId?: string | undefined;
    testid?: string;
    onSaved?: (values: SettingValues) => void;
    onConflict?: (current: SettingValues | null) => void;
  } = $props();

  let skills = $state<LocalSkill[]>([]);
  let loaded = $state(false);
  let skill = $state(untrack(() => prefillString(prefill, 'skill') ?? ''));
  let enabled = $state(untrack(() => prefillBoolean(prefill, 'enabled') ?? true));
  let botIds = $state<string[]>(untrack(() => prefillList(prefill, 'bots')));
  let busy = $state(false);

  function prefillList(values: SettingValues | null, field: string): string[] {
    const raw = values?.[field];
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  }

  $effect(() => {
    contacts.start();
    untrack(() => void load());
  });

  async function load(): Promise<void> {
    try {
      const result = (await core.call('skills.local.list', {})) as LocalSkillsList;
      skills = result.skills;
      if (skill.length === 0 && skills.length > 0) {
        const first = skills.find((entry) => entry.status !== 'skipped') ?? skills[0]!;
        skill = first.name;
        enabled = first.status === 'active';
        botIds = [...first.botIds];
      }
    } catch {
      skills = [];
    } finally {
      loaded = true;
    }
  }

  const selected = $derived(skills.find((entry) => entry.name === skill) ?? null);

  function pick(name: string): void {
    skill = name;
    const next = skills.find((entry) => entry.name === name);
    enabled = next?.status === 'active';
    botIds = [...(next?.botIds ?? [])];
  }

  function toggleBot(botId: string, on: boolean): void {
    botIds = on ? [...new Set([...botIds, botId])] : botIds.filter((id) => id !== botId);
  }

  async function apply(): Promise<void> {
    if (busy || skill.length === 0) return;
    busy = true;
    try {
      const out = await applySettingItem({
        itemId: 'skills.local',
        values: { skill, enabled, bots: botIds },
        expected,
        messageId,
      });
      if (out.status === 'conflict') {
        onConflict?.(out.current);
        return;
      }
      toast.success(t('settingCard.appliedToast'));
      onSaved?.(out.values);
      await load();
    } catch (error) {
      toast.error(
        t('settingCard.actionFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      busy = false;
    }
  }
</script>

<div class="grid gap-2" data-testid={testid}>
  {#if !loaded}
    <p class="text-xs text-muted-foreground">{t('settingCard.localSkills.loading')}</p>
  {:else if skills.length === 0}
    <p class="text-xs text-muted-foreground">{t('settingCard.localSkills.empty')}</p>
  {:else}
    <Label for={`${testid}-skill`}>{t('settingCard.localSkills.pick')}</Label>
    <select
      id={`${testid}-skill`}
      class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
      value={skill}
      onchange={(event) => pick((event.currentTarget as HTMLSelectElement).value)}
      data-testid={`${testid}-skill`}
    >
      {#each skills as entry (entry.name)}
        <option value={entry.name}>
          {entry.name}{entry.status === 'active' ? ' ✓' : ''}
        </option>
      {/each}
    </select>

    {#if selected?.status === 'skipped'}
      <p class="text-xs text-amber-600" data-testid={`${testid}-skipped`}>
        {selected.statusReason ?? t('extensionCenter.local.status.skipped')}
      </p>
    {:else if selected?.status === 'missing'}
      <p class="text-xs text-amber-600" data-testid={`${testid}-missing`}>
        {t('extensionCenter.local.status.missing')}
      </p>
    {:else}
      {#if selected?.updateAvailable}
        <p class="text-xs text-muted-foreground" data-testid={`${testid}-update-available`}>
          {t('settingCard.localSkills.updateAvailable')}
        </p>
      {/if}
      <label class="flex items-center gap-2 text-sm">
        <Checkbox bind:checked={enabled} data-testid={`${testid}-enabled`} />
        {t('extensionCenter.local.enable')}
      </label>

      <Label>{t('settingCard.localSkills.bots')}</Label>
      <div class="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2">
        {#each contacts.bots as bot (bot.id)}
          <label class="flex items-center gap-2 text-sm">
            <Checkbox
              checked={botIds.includes(bot.id)}
              onCheckedChange={(value) => toggleBot(bot.id, value === true)}
              data-testid={`${testid}-bot-${bot.id}`}
            />
            {bot.name}
          </label>
        {/each}
      </div>
      <p class="text-xs text-muted-foreground">{t('settingCard.localSkills.botsHint')}</p>
    {/if}

    <div class="flex justify-end">
      <Button
        size="sm"
        disabled={busy || skill.length === 0 || selected?.status === 'skipped'}
        onclick={() => void apply()}
        data-testid={`${testid}-apply`}
      >
        {t('settingCard.apply')}
      </Button>
    </div>
  {/if}
</div>
