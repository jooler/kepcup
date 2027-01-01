<script lang="ts">
  import { t } from '$lib/i18n';
  import AppearanceSection from './AppearanceSection.svelte';
  import GeneralSection from './GeneralSection.svelte';
  import HardwareSection from './HardwareSection.svelte';
  import ContactsSection from '$lib/features/contacts/ContactsSection.svelte';
  import TeamSection from '$lib/features/team/TeamSection.svelte';
  import SandboxSection from './SandboxSection.svelte';
  import AllowlistSection from './AllowlistSection.svelte';
  import EnvironmentSection from './EnvironmentSection.svelte';
  import ProfileSection from './ProfileSection.svelte';
  import ConnectSection from './ConnectSection.svelte';
  import RemoteSection from './RemoteSection.svelte';
  import TeamServerSection from './TeamServerSection.svelte';
  import UsageSection from './UsageSection.svelte';
  import StorageSection from './StorageSection.svelte';
  import WebSearchSection from './WebSearchSection.svelte';
  import BrowserProfilesSection from './BrowserProfilesSection.svelte';
  import BrowserRealSection from './BrowserRealSection.svelte';
  import ComputerUseSection from './ComputerUseSection.svelte';
  import PowerSection from './PowerSection.svelte';
  import ModelsAgentsSection from './ModelsAgentsSection.svelte';
  import SchedulesSection from './SchedulesSection.svelte';
  import DiagnosticsSection from './DiagnosticsSection.svelte';
  import AboutSection from './AboutSection.svelte';
  import ExtensionCenterBody from '$lib/features/extension-center/ExtensionCenterBody.svelte';
  import { ENDPOINT_KIND } from '$lib/features/web-shell/endpoint';
  import type { SettingsPageSection } from './sections';

  /**
   * 设置页主体内容（分类 id → 对应分区组件，含 data-settings-section /
   * data-settings-anchor 锚点）：宽屏设置页（SettingsPage）与窄屏设置页
   * （NarrowSettings）共用。容器与滚动归调用方。
   *
   * 'extension-center' 是宽屏设置页的伪分区：渲染扩展中心主体（市场 / 已安装 /
   * 设置页签），不带 data-settings-section——它不是设置分区，深链走
   * extension-center surface（shared 覆盖测试按扩展中心页签校验）。
   *
   * `bleed`：扩展中心自己铺满整行并给滚动容器内边距（宽屏设置页为 true），
   * 让滚动条贴应用右缘；其它调用方由外层容器给留白。
   */
  let { section, bleed = false }: { section: SettingsPageSection; bleed?: boolean } = $props();

  /**
   * 通用分区的二级子视图（任务引擎 / 对话引擎 / 对话信息展示）。进入后收起
   * 上方的外观，只留该组自己的条目。离开通用分区时复位，回来先看到完整列表。
   */
  let generalDrilled = $state(false);

  $effect.pre(() => {
    if (section !== 'general') generalDrilled = false;
  });

  function setGeneralDrilled(drilled: boolean): void {
    generalDrilled = drilled;
  }
</script>

{#if section === 'general'}
  <div data-settings-section="general" class="space-y-6">
    {#if !generalDrilled}
      <div data-settings-anchor="appearance">
        <AppearanceSection />
      </div>
    {/if}
    <!-- web 端点只保留外观（主题 / 语言是渲染层本地设置，mode-watcher 与 i18n
         均落本地，不依赖 settings.update）：开机自启 / 工作台开关 / 任务 Loop /
         应用更新都是桌面 OS 能力或 admin plane 的 settings 写（成员侧被团队
         服务器拒绝），整块不渲染（2026-11 web 端点通用分区精简）。 -->
    {#if ENDPOINT_KIND === 'desktop'}
      <div data-settings-anchor="general">
        <GeneralSection onDrilled={setGeneralDrilled} />
      </div>
    {/if}
  </div>
{:else if section === 'hardware'}
  <div data-settings-section="hardware" class="space-y-6">
    <div data-settings-anchor="hardware">
      <HardwareSection />
    </div>
  </div>
{:else if section === 'models'}
  <!-- 「模型与智能体」一个左栏条目、内部分页：「模型」与「智能体」两个分区 id
       仍是深链事实源，页签落在对应一侧。两个子分区都接管纵向空间（两栏卡撑满
       剩余高度，滚动归右栏详情自己）。 -->
  <div data-settings-section="models" class="flex min-h-0 flex-1 flex-col">
    <ModelsAgentsSection tab="models" />
  </div>
{:else if section === 'agents'}
  <div
    data-settings-section="agents"
    data-settings-anchor="agents"
    class="flex min-h-0 flex-1 flex-col"
  >
    <ModelsAgentsSection tab="agents" />
  </div>
{:else if section === 'search'}
  <div data-settings-section="search" class="space-y-6">
    <div data-settings-anchor="web-search">
      <WebSearchSection testid="settings-web-search" />
    </div>
  </div>
{:else if section === 'browser'}
  <div data-settings-section="browser" class="space-y-6">
    <div data-settings-anchor="browser-profiles">
      <BrowserProfilesSection />
    </div>
    <div data-settings-anchor="browser-real">
      <h2 class="mb-3 text-base font-semibold">{t('browserReal.title')}</h2>
      <BrowserRealSection />
    </div>
  </div>
{:else if section === 'computer-use'}
  <div data-settings-section="computer-use" class="space-y-6">
    <div data-settings-anchor="computer-use">
      <ComputerUseSection />
    </div>
  </div>
{:else if section === 'power'}
  <div data-settings-section="power" class="space-y-6">
    <div data-settings-anchor="power-control">
      <PowerSection />
    </div>
  </div>
{:else if section === 'contacts'}
  <div data-settings-section="contacts">
    <ContactsSection />
  </div>
{:else if section === 'team'}
  <div data-settings-section="team" class="space-y-6">
    <TeamSection />
  </div>
{:else if section === 'schedules'}
  <div data-settings-section="schedules" class="space-y-6">
    <div data-settings-anchor="schedules">
      <SchedulesSection />
    </div>
  </div>
{:else if section === 'remote'}
  <div data-settings-section="remote" class="space-y-6">
    <RemoteSection />
  </div>
{:else if section === 'team-server'}
  <div data-settings-section="team-server">
    <TeamServerSection />
  </div>
{:else if section === 'profile'}
  <div data-settings-section="profile">
    <ProfileSection />
  </div>
{:else if section === 'connect'}
  <div data-settings-section="connect" class="flex min-h-0 flex-1 flex-col">
    <ConnectSection />
  </div>
{:else if section === 'environment'}
  <div data-settings-section="environment" class="space-y-6">
    <div data-settings-anchor="environment">
      <EnvironmentSection />
    </div>
    <div data-settings-anchor="sandbox" class="space-y-3">
      <SandboxSection />
      <p class="text-xs text-muted-foreground" data-testid="sandbox-confirm-note">
        {t('settings.sandboxNoteP03')}
      </p>
    </div>
    <div data-settings-anchor="allowlist">
      <AllowlistSection />
    </div>
  </div>
{:else if section === 'extension-center'}
  <ExtensionCenterBody {bleed} />
{:else if section === 'usage'}
  <div data-settings-section="usage">
    <UsageSection />
  </div>
{:else if section === 'storage'}
  <div data-settings-section="storage">
    <div data-settings-anchor="storage">
      <StorageSection />
    </div>
  </div>
{:else if section === 'diagnostics'}
  <div data-settings-section="diagnostics">
    <DiagnosticsSection />
  </div>
{:else if section === 'about'}
  <div data-settings-section="about">
    <AboutSection />
  </div>
{/if}
