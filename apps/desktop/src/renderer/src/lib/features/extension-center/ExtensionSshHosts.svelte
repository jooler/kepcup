<script lang="ts">
  import { onMount } from 'svelte';
  import { Server, ShieldAlert } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import {
    AppError,
    SSH_MAX_JUMP_DEPTH,
    type PluginFieldSummary,
    type PluginInstanceSummary,
    type SshConfigCandidate,
    type SshGrantSummary,
    type SshHostKeySummary,
    type SshHostProbeKey,
    type SshHostStatus,
    type SshHostStatusPayload,
    type SshHostSummary,
    type SshHostTestOutput,
  } from '@kepcup/shared';
  import { t, errorText } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import {
    SSH_AUDIT_ACTION_PREFIX,
    mergeSshHostStatusEvent,
    sshHostDisplayStatus,
    sshHostStatusBadge,
    type SshHostStatusSessions,
  } from '$lib/features/bot-panel/bot-plugins';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import PluginFieldForm from '$lib/features/plugins/PluginFieldForm.svelte';
  import {
    applySshConfigCandidate,
    initialSshHostValues,
    sshConfigCandidateDisplay,
    sshHostAuthLabelKey,
    sshHostCreatePayload,
    sshHostListFacts,
    sshHostFormFieldTextKeys,
    sshHostsForPlugin,
    sshHostUpdatePayload,
    sshJumpCandidates,
    sshJumpChainText,
    toggleClearSensitiveKey,
    toggleSshJumpHost,
    validateSshHostForm,
    validateSshJumpSelection,
  } from './ssh-host-form';
  import {
    sshAuthFailedTextKey,
    sshHostKeyConfirmPayload,
    sshKeySourceLabelKey,
    sshTestErrorTextKey,
    sshTestView,
    type SshTestView,
  } from './ssh-test-view';
  import {
    shouldRefreshGrantsAfterRevoke,
    sshGrantScopeLabelKey,
    sshGrantTimeTexts,
    sshGrantVerbLabelKey,
  } from './ssh-grants';

  /**
   * 扩展中心「已安装 → SSH 运维 → 管理」（D152 Phase 1B / 2B，65 号文档 §5.2 / §5.3 /
   * §6.3 / §7.4 / §9.5）：主机列表 + 添加 / 编辑 / 删除，以及测试连接、指纹确认、
   * 首次信任 / 显式替换、已信任密钥展示。主机字段由 core 的 `ssh-host` kind 内置，
   * 表单复用通用 `PluginFieldForm`；敏感值只显示「已设置」占位，可显式清除
   * （`clearSecrets`），永不回显。
   *
   * 安全边界：
   * - 创建 / 编辑不联网；测试连接只由用户点击触发，结果只对本 host 有效；
   * - UI 只展示 key type + SHA256 指纹，不展示任何密钥内容；
   * - 不自动信任：只有用户点击「信任 / 替换」才调用 `ssh.hosts.trustKey` /
   *   `ssh.hosts.replaceKey`（core 会重新探测后落库），失败不改主机行；
   * - 测试 / 信任进行中禁止重复点击。
   */

  let { embedded = false, pluginId }: { embedded?: boolean; pluginId: string } = $props();

  let instances = $state<PluginInstanceSummary[]>([]);
  let hosts = $state<SshHostSummary[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  /** 加载失败的错误码（区分「权限不足」与一般失败；权限不足不给重试误导）。 */
  let loadErrorCode = $state<string | null>(null);

  /**
   * `ssh.host_status` 实时事件（设计 65 §7.4）：只合并 Bot 会话状态，用于当前
   * 列表展示；不为每条事件全量重拉（与 Bot 卡共用同一合并口径）。
   * `botId:null` 是设置页测试连接（probe），由测试面板自己展示、不进库存状态。
   */
  let statusSessions = $state<SshHostStatusSessions>({});

  let view = $state<'list' | 'add' | 'edit'>('list');
  let editTarget = $state<PluginInstanceSummary | null>(null);
  let values = $state<Record<string, unknown>>({});
  let clearSecrets = $state<string[]>([]);
  let busy = $state(false);
  let formError = $state('');
  let deleteTarget = $state<PluginInstanceSummary | null>(null);
  let deleteBusy = $state(false);

  // 测试连接状态（只对 `testHostId` 有效；切换 host / 保存 / 删除时清空）。
  let testHostId = $state<string | null>(null);
  let testResult = $state<SshHostTestOutput | null>(null);
  let testError = $state<string | null>(null);
  let keyActionError = $state<string | null>(null);
  let testing = $state(false);
  let trusting = $state(false);
  let replacing = $state(false);

  // 编辑页已信任密钥（`ssh.hosts.listKeys`，只有 key type / 指纹 / 来源）。
  let pinnedKeys = $state<SshHostKeySummary[]>([]);
  let pinnedLoading = $state(false);
  let pinnedError = $state<string | null>(null);

  // 编辑页持续授权（`ssh.grants.list`，只有脱敏 actionPreview / 时间 / verb）。
  let grants = $state<SshGrantSummary[]>([]);
  let grantsLoading = $state(false);
  let grantsError = $state<string | null>(null);
  let revokingGrantId = $state<string | null>(null);

  // 跳板链（Phase 5A）：`ssh.hosts.listJumps` 回读 + 编辑页多选。链按连接顺序
  // 保存；列表行展示 label / user@host:port。未验证主机不能选（fail closed）。
  let jumpChains = $state<Record<string, string[]>>({});
  let jumpHostIds = $state<string[]>([]);
  let jumpsLoading = $state(false);
  let jumpsError = $state<string | null>(null);
  let jumpFormError = $state('');
  let jumpsSeq = 0;

  // ssh_config 导入（D152 Phase 5C）：只在「添加主机」视图里出现。只读解析用户显式
  // 选择的文件；IdentityFile 只作为提示展示，不读取文件内容、不预填密钥。
  let importBusy = $state(false);
  let importError = $state<string | null>(null);
  let importCandidates = $state<SshConfigCandidate[]>([]);
  let importPath = $state<string | null>(null);
  let importedAlias = $state<string | null>(null);
  let identityHint = $state<string | null>(null);
  let importSeq = 0;

  // 序号用于丢弃过期响应：切换 host / 重新测试时旧请求的结果不再落地。
  let stateEpoch = 0;
  let reloadSeq = 0;
  let testSeq = 0;
  let pinnedSeq = 0;
  let grantsSeq = 0;

  const plugin = $derived(plugins.plugins.find((candidate) => candidate.id === pluginId) ?? null);
  const fields = $derived(plugin?.instanceFields ?? []);
  const sensitiveKeys = $derived(
    fields.filter((field) => field.sensitive === true).map((field) => field.key),
  );
  const storedKeys = $derived(editTarget?.storedSensitiveKeys ?? []);
  /** 只认 `kind: 'ssh-host'` 的实例（同插件将来可能还有其他实例 kind）。 */
  const sshInstances = $derived(instances.filter((instance) => instance.kind === 'ssh-host'));
  const testView = $derived(testResult === null ? null : sshTestView(testResult));
  const testBusy = $derived(testing || trusting || replacing);
  const editHost = $derived(view === 'edit' && editTarget !== null ? hostOf(editTarget.id) : null);
  /** 已选中但不在当前库存里的跳板 id（已删除 / 别的插件）：必须仍能移除。 */
  const unknownJumpIds = $derived(
    jumpHostIds.filter((hostId) => !hosts.some((host) => host.id === hostId)),
  );

  /** core 内置字段的标题 / 说明是核心派生中文；表单按 key 映射成当前语言。 */
  const localizedFields = $derived.by(() =>
    fields.map((field) => {
      const text = sshHostFormFieldTextKeys(field.key);
      if (text === null) return field;
      return { ...field, title: t(text.title), description: t(text.description) };
    }),
  );

  function explain(error: unknown): string {
    if (error instanceof AppError) {
      // SSH 稳定错误码优先走 `ssh.error.*`（RPC 抛错与测试结果用同一套文案）。
      const sshKey = sshTestErrorTextKey(error.code);
      if (sshKey !== null) return t(sshKey);
      return errorText(error.code, error.message);
    }
    return error instanceof Error && error.message.length > 0 ? error.message : String(error);
  }

  async function reload(): Promise<void> {
    // onMount / plugins.changed / 保存 / 信任后可能并发触发；只有最新一次响应能落地。
    const seq = ++reloadSeq;
    loading = true;
    try {
      const [hostResult, instanceResult] = await Promise.all([
        core.call('ssh.hosts.list', undefined) as Promise<{ hosts: SshHostSummary[] }>,
        core.call('plugins.instances.list', { pluginId }) as Promise<{
          instances: PluginInstanceSummary[];
        }>,
      ]);
      if (seq !== reloadSeq) return;
      const sshHostInstances = instanceResult.instances.filter(
        (instance) => instance.kind === 'ssh-host',
      );
      instances = sshHostInstances;
      hosts = sshHostsForPlugin(
        hostResult.hosts,
        sshHostInstances.map((instance) => instance.id),
      );
      loadError = null;
      loadErrorCode = null;
      await loadJumpChains(hosts, seq);
    } catch (error) {
      if (seq !== reloadSeq) return;
      loadError = explain(error);
      loadErrorCode = error instanceof AppError ? error.code : null;
    } finally {
      if (seq === reloadSeq) loading = false;
    }
  }

  /**
   * 回读每台主机的跳板链（Phase 5A）。逐主机兜底（allSettled）：一台读取失败
   * 不清空其它主机，也不遮蔽主机列表；失败主机保留旧值 / 空链，编辑页仍会显示
   * 错误并由 core 在保存时再校验。
   */
  async function loadJumpChains(targets: SshHostSummary[], seq: number): Promise<void> {
    jumpsError = null;
    const results = await Promise.allSettled(
      targets.map(async (host) => {
        const result = (await core.call('ssh.hosts.listJumps', {
          hostId: host.id,
        })) as { hostIds: string[] };
        return [host.id, result.hostIds] as const;
      }),
    );
    if (seq !== reloadSeq) return;
    const next: Record<string, string[]> = { ...jumpChains };
    let failed = 0;
    for (const [index, result] of results.entries()) {
      const host = targets[index]!;
      if (result.status === 'fulfilled') next[host.id] = result.value[1];
      else failed += 1;
    }
    jumpChains = next;
    if (failed > 0) jumpsError = t('ssh.jumps.partialLoadFailed', { count: failed });
  }

  onMount(() => {
    // 失败由 plugins store 记录在 `plugins.loadError`（组件显示错误 + 重试），不吞掉。
    void plugins.load();
    void reload();
    const offChanged = core.onEvent('plugins.changed', () => {
      void reload();
    });
    const offStatus = core.onEvent('ssh.host_status', (payload) => {
      statusSessions = mergeSshHostStatusEvent(statusSessions, payload as SshHostStatusPayload);
    });
    // 切换页 / 卸载：两个订阅都取消，避免事件继续写已销毁的组件状态。
    return () => {
      offChanged();
      offStatus();
    };
  });

  /** 主机展示状态：实时事件优先，没有事件时用 `ssh.hosts.list` 快照。 */
  function displayStatus(host: SshHostSummary): SshHostStatus {
    return sshHostDisplayStatus(host.status, statusSessions[host.id]);
  }

  // --- 测试连接 / 信任 -------------------------------------------------------------

  /** 清空测试状态（切换 host / 保存 / 删除）：同时让在途请求的结果失效。 */
  function resetTestState(): void {
    stateEpoch += 1;
    testSeq += 1;
    testHostId = null;
    testResult = null;
    testError = null;
    keyActionError = null;
    testing = false;
  }

  function resetPinnedKeys(): void {
    pinnedSeq += 1;
    pinnedKeys = [];
    pinnedError = null;
    pinnedLoading = false;
  }

  // --- 跳板链（Phase 5A，`ssh.hosts.listJumps` / `setJumps`） ---------------------

  function resetJumps(): void {
    jumpsSeq += 1;
    jumpHostIds = [];
    jumpFormError = '';
    jumpsLoading = false;
  }

  async function loadJumpsFor(hostId: string): Promise<void> {
    const seq = ++jumpsSeq;
    jumpsLoading = true;
    jumpsError = null;
    try {
      const result = (await core.call('ssh.hosts.listJumps', {
        hostId,
      })) as { hostIds: string[] };
      if (seq !== jumpsSeq) return;
      jumpHostIds = result.hostIds;
      jumpChains = { ...jumpChains, [hostId]: result.hostIds };
    } catch (error) {
      if (seq !== jumpsSeq) return;
      jumpsError = explain(error);
    } finally {
      if (seq === jumpsSeq) jumpsLoading = false;
    }
  }

  /** 勾选 / 取消一个跳板；链按勾选顺序保存（position 0 = 最近的一跳）。 */
  function toggleJump(hostId: string, selected: boolean): void {
    jumpFormError = '';
    jumpHostIds = toggleSshJumpHost(jumpHostIds, hostId, selected);
  }

  /**
   * 保存跳板链（编辑页，随主机表单一起提交）。未改动则不发请求；失败只提示、
   * 不回滚主机字段（两段写入，setJumps 出错时主机编辑已生效）。
   */
  async function saveJumpsIfChanged(host: SshHostSummary): Promise<void> {
    const current = jumpChains[host.id] ?? [];
    const next = jumpHostIds;
    if (
      current.length === next.length &&
      current.every((hostId, index) => hostId === next[index])
    ) {
      return;
    }
    const errorKey = validateSshJumpSelection(next, hosts, host.id);
    if (errorKey !== null) {
      throw new Error(t(errorKey, { max: SSH_MAX_JUMP_DEPTH }));
    }
    await core.call('ssh.hosts.setJumps', { hostId: host.id, jumpHostIds: next });
    jumpChains = { ...jumpChains, [host.id]: [...next] };
  }

  // --- 持续授权（Phase 3C，`ssh.grants.list` / `revoke`） -------------------------

  function resetGrants(): void {
    grantsSeq += 1;
    grants = [];
    grantsError = null;
    grantsLoading = false;
    revokingGrantId = null;
  }

  async function loadGrants(hostId: string): Promise<void> {
    const seq = ++grantsSeq;
    grants = [];
    grantsError = null;
    grantsLoading = true;
    try {
      const result = (await core.call('ssh.grants.list', { hostId })) as {
        grants: SshGrantSummary[];
      };
      if (seq !== grantsSeq) return;
      grants = result.grants;
    } catch (error) {
      if (seq !== grantsSeq) return;
      grantsError = explain(error);
    } finally {
      if (seq === grantsSeq) grantsLoading = false;
    }
  }

  /** 撤销一条 command-scoped grant：core 同时断开该 (Bot, 主机) 会话。 */
  async function revokeGrant(grant: SshGrantSummary): Promise<void> {
    if (revokingGrantId !== null) return;
    revokingGrantId = grant.id;
    try {
      await core.call('ssh.grants.revoke', { grantId: grant.id });
      toast.success(t('ssh.grants.revoked'));
      // revoke 期间用户可能切到别的主机 / 退出编辑页：只有仍停在被撤销授权的主机
      // 时才重拉，避免用 grant.hostId 覆盖当前主页面的列表。
      if (shouldRefreshGrantsAfterRevoke(editHost?.id, grant.hostId)) {
        await loadGrants(grant.hostId);
      }
    } catch (error) {
      toast.error(explain(error));
    } finally {
      revokingGrantId = null;
    }
  }

  /** 授权行的时间格式化（`new Date(at).toLocaleString()`；空值由 helper 显示 `—`）。 */
  function formatGrantTime(at: number): string {
    return new Date(at).toLocaleString();
  }

  function testButtonLabel(hostId: string): string {
    if (testing && testHostId === hostId) return t('ssh.test.testing');
    if (testHostId === hostId && (testResult !== null || testError !== null)) {
      return t('ssh.test.retest');
    }
    return t('ssh.test.button');
  }

  function describeTestError(result: SshTestView): string {
    const key = sshTestErrorTextKey(result.errorCode);
    if (key !== null) return t(key);
    if (result.errorCode !== undefined && result.errorCode !== '') {
      return errorText(result.errorCode, t('ssh.test.errorWithCode', { code: result.errorCode }));
    }
    return t('ssh.test.error');
  }

  function keySourceText(source: string): string {
    const key = sshKeySourceLabelKey(source);
    return key === null ? source : t(key);
  }

  async function runTest(hostId: string): Promise<void> {
    // 进行中 / 表单保存中不发起（按钮也 disabled）；信任 / 替换流程内部的「重新测试」不受此限。
    if (testing || busy) return;
    const epoch = stateEpoch;
    const seq = ++testSeq;
    testHostId = hostId;
    testResult = null;
    testError = null;
    keyActionError = null;
    testing = true;
    try {
      const result = (await core.call('ssh.hosts.test', {
        hostId,
      })) as SshHostTestOutput;
      if (seq !== testSeq || epoch !== stateEpoch) return;
      testResult = result;
    } catch (error) {
      if (seq !== testSeq || epoch !== stateEpoch) return;
      testError = explain(error);
    } finally {
      if (seq === testSeq) testing = false;
    }
  }

  async function loadPinnedKeys(hostId: string): Promise<void> {
    const seq = ++pinnedSeq;
    pinnedKeys = [];
    pinnedError = null;
    pinnedLoading = true;
    try {
      const result = (await core.call('ssh.hosts.listKeys', {
        hostId,
      })) as { keys: SshHostKeySummary[] };
      if (seq !== pinnedSeq) return;
      pinnedKeys = result.keys;
    } catch (error) {
      if (seq !== pinnedSeq) return;
      pinnedError = explain(error);
    } finally {
      if (seq === pinnedSeq) pinnedLoading = false;
    }
  }

  /** 信任 / 替换成功后刷新当前编辑页的已信任密钥（不在编辑该 host 时跳过）。 */
  async function refreshPinnedKeysFor(hostId: string): Promise<void> {
    if (view !== 'edit' || editHost === null || editHost.id !== hostId) return;
    await loadPinnedKeys(hostId);
  }

  async function trustKey(host: SshHostSummary, key: SshHostProbeKey): Promise<void> {
    if (testBusy || busy) return;
    const epoch = stateEpoch;
    trusting = true;
    keyActionError = null;
    try {
      await core.call('ssh.hosts.trustKey', sshHostKeyConfirmPayload(host.id, key));
      // 信任已落库：全局快照无条件刷新（epoch 只门控当前 host 的 UI 写入）。
      await reload();
      toast.success(t('ssh.test.trusted'));
      if (epoch !== stateEpoch) return;
      await refreshPinnedKeysFor(host.id);
      if (epoch !== stateEpoch) return;
      // 信任后重新测试：验证认证是否也通过（设计 §6.3 状态机）。
      await runTest(host.id);
    } catch (error) {
      if (epoch !== stateEpoch) return;
      const message = explain(error);
      keyActionError = message;
      toast.error(message);
    } finally {
      trusting = false;
    }
  }

  async function replaceKey(host: SshHostSummary, key: SshHostProbeKey): Promise<void> {
    if (testBusy || busy) return;
    const epoch = stateEpoch;
    replacing = true;
    keyActionError = null;
    try {
      await core.call('ssh.hosts.replaceKey', sshHostKeyConfirmPayload(host.id, key));
      // 替换已落库：全局快照无条件刷新（epoch 只门控当前 host 的 UI 写入）。
      await reload();
      toast.success(t('ssh.test.replaced'));
      if (epoch !== stateEpoch) return;
      await refreshPinnedKeysFor(host.id);
      if (epoch !== stateEpoch) return;
      await runTest(host.id);
    } catch (error) {
      if (epoch !== stateEpoch) return;
      const message = explain(error);
      keyActionError = message;
      toast.error(message);
    } finally {
      replacing = false;
    }
  }

  // --- ssh_config 导入（Phase 5C，`ssh.hosts.parseConfig`） ----------------------

  function resetImport(): void {
    importSeq += 1;
    importBusy = false;
    importError = null;
    importCandidates = [];
    importPath = null;
    importedAlias = null;
    identityHint = null;
  }

  /**
   * 只读解析用户显式选择的 `ssh_config`（桌面文件选择器 → RPC）。返回的是候选
   * 列表，不写库存；用户选中后才预填表单。取消选择 / 无选择器时什么都不做。
   */
  async function importFromConfig(): Promise<void> {
    if (importBusy || testBusy || busy) return;
    let picked: string | null | undefined;
    try {
      picked = await window.kepcup?.platform?.selectFile?.([]);
    } catch (error) {
      importError = explain(error);
      return;
    }
    if (picked === null || picked === undefined || picked === '') return;
    const seq = ++importSeq;
    importBusy = true;
    importError = null;
    importCandidates = [];
    importPath = picked;
    importedAlias = null;
    identityHint = null;
    try {
      const result = (await core.call('ssh.hosts.parseConfig', {
        path: picked,
      })) as { candidates: SshConfigCandidate[] };
      if (seq !== importSeq) return;
      importCandidates = result.candidates;
    } catch (error) {
      if (seq !== importSeq) return;
      importError = explain(error);
    } finally {
      if (seq === importSeq) importBusy = false;
    }
  }

  /**
   * 预填表单：只写 label / host / port / username，认证方式固定 private_key；
   * `identityFileHint` 只作为提示展示（不读取、不展开、不写进表单值）。
   */
  function selectImportCandidate(candidate: SshConfigCandidate): void {
    const display = sshConfigCandidateDisplay(candidate);
    values = applySshConfigCandidate(values, candidate);
    importedAlias = display.label;
    identityHint = display.identityFileHint;
    formError = '';
  }

  // --- 主机列表 / 表单 -------------------------------------------------------------

  /**
   * SSH 下拉选项本地化：`auth_method` 的 `private_key` / `password` 显示为「私钥」/
   * 「密码」；其它字段（未来新增的 options 字段）回退原值。
   */
  function optionText(field: PluginFieldSummary, option: string): string {
    return field.key === 'auth_method' ? t(sshHostAuthLabelKey(option)) : option;
  }

  function hostOf(instanceId: string): SshHostSummary | null {
    return hosts.find((host) => host.instanceId === instanceId) ?? null;
  }

  function openAdd(): void {
    if (testBusy) return;
    editTarget = null;
    values = initialSshHostValues(null);
    clearSecrets = [];
    formError = '';
    resetTestState();
    resetPinnedKeys();
    resetGrants();
    resetJumps();
    resetImport();
    view = 'add';
  }

  function openEdit(instance: PluginInstanceSummary): void {
    if (testBusy) return;
    const host = hostOf(instance.id);
    editTarget = instance;
    values = initialSshHostValues(host);
    clearSecrets = [];
    formError = '';
    // 切换 host：旧测试结果 / 已信任密钥 / 授权列表 / 跳板链不再展示，重新拉取。
    resetTestState();
    resetPinnedKeys();
    resetGrants();
    resetJumps();
    resetImport();
    if (host !== null) {
      const chain = jumpChains[host.id];
      if (chain !== undefined) jumpHostIds = [...chain];
      else void loadJumpsFor(host.id);
      void loadPinnedKeys(host.id);
      void loadGrants(host.id);
    }
    view = 'edit';
  }

  function backToList(): void {
    if (testBusy) return;
    view = 'list';
    editTarget = null;
    resetTestState();
    resetPinnedKeys();
    resetGrants();
    resetJumps();
    resetImport();
  }

  /** 清除 / 撤销：加入或移出 `clearSecrets`；标记清除时同时清空输入框。 */
  function toggleClear(key: string): void {
    const clearing = clearSecrets.includes(key);
    clearSecrets = toggleClearSensitiveKey(clearSecrets, key, !clearing);
    if (!clearing) values = { ...values, [key]: '' };
  }

  // 用户在已标记清除的输入框里重新输入 = 改主意：自动移出 clearSecrets（保留新值）。
  $effect(() => {
    if (clearSecrets.length === 0) return;
    const remaining = clearSecrets.filter((key) => {
      const raw = values[key];
      if (typeof raw === 'string') return raw.trim() === '';
      return raw === undefined || raw === null;
    });
    if (remaining.length !== clearSecrets.length) clearSecrets = remaining;
  });

  async function save(): Promise<void> {
    // 与按钮 disabled 双保险：程序化 / 隐式提交也不能在插件未装载、停用或测试 / 信任中写入。
    if (plugin === null || !plugin.enabled || testBusy) return;
    formError = '';
    jumpFormError = '';
    const errorKey = validateSshHostForm(values, storedKeys, clearSecrets);
    if (errorKey !== null) {
      formError = t(errorKey);
      return;
    }
    const targetHost = editTarget === null ? null : hostOf(editTarget.id);
    // 链有改动时先做客户端校验（深度 / 未验证 / 当前主机），避免主机字段已写入
    // 才发现跳板链不合法。core 仍做权威校验（live / DFS 环检测）。
    if (targetHost !== null) {
      const current = jumpChains[targetHost.id] ?? [];
      const chainChanged =
        current.length !== jumpHostIds.length ||
        current.some((hostId, index) => hostId !== jumpHostIds[index]);
      if (chainChanged) {
        const jumpKey = validateSshJumpSelection(jumpHostIds, hosts, targetHost.id);
        if (jumpKey !== null) {
          jumpFormError = t(jumpKey, { max: SSH_MAX_JUMP_DEPTH });
          return;
        }
      }
    }
    busy = true;
    try {
      if (editTarget === null) {
        await core.call(
          'plugins.instances.create',
          sshHostCreatePayload(pluginId, values, sensitiveKeys),
        );
        toast.success(t('ssh.list.added'));
      } else {
        await core.call(
          'plugins.instances.update',
          sshHostUpdatePayload(editTarget.id, values, sensitiveKeys, clearSecrets),
        );
        // 跳板链是独立表（§5.3）：主机字段保存成功后单独写；失败只提示，不回滚
        // 已保存的主机字段（重试会再次尝试 setJumps）。
        if (targetHost !== null) await saveJumpsIfChanged(targetHost);
        toast.success(t('ssh.list.updated'));
      }
      await reload();
      // 主机身份 / 凭据 / 跳板链可能已变化：之前的测试结果与密钥展示不能继续复用。
      resetTestState();
      resetPinnedKeys();
      resetGrants();
      resetJumps();
      resetImport();
      view = 'list';
      editTarget = null;
    } catch (error) {
      formError = explain(error);
      toast.error(formError);
    } finally {
      busy = false;
    }
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteTarget;
    if (target === null || deleteBusy || testBusy) return;
    deleteBusy = true;
    try {
      await core.call('plugins.instances.delete', { id: target.id });
      deleteTarget = null;
      if (editTarget?.id === target.id) {
        editTarget = null;
        view = 'list';
      }
      resetTestState();
      resetPinnedKeys();
      resetGrants();
      await reload();
    } catch (error) {
      toast.error(explain(error));
    } finally {
      deleteBusy = false;
    }
  }
</script>

{#snippet testPanel(host: SshHostSummary)}
  {#if testHostId === host.id && (testing || testView !== null || testError !== null || keyActionError !== null)}
    <div
      class="mt-2 space-y-2 rounded-xl border bg-muted/20 p-2.5"
      data-testid={`ssh-test-panel-${host.id}`}
    >
      <p class="text-xs font-medium">{t('ssh.test.title')}</p>
      {#if testing}
        <p class="text-xs text-muted-foreground" data-testid="ssh-test-testing">
          {t('ssh.test.testing')}
        </p>
      {:else if testError !== null}
        <p class="text-xs text-destructive" role="alert" data-testid="ssh-test-error">
          {t('ssh.test.error')}: {testError}
        </p>
      {:else if testView !== null}
        {#if testView.state === 'ready'}
          <p class="text-xs text-emerald-600 dark:text-emerald-400" data-testid="ssh-test-ready">
            {t('ssh.test.ready')}
          </p>
        {:else if testView.state === 'unverified'}
          <div class="space-y-1.5">
            <p class="text-xs font-medium text-amber-600 dark:text-amber-400">
              {t('ssh.test.unverifiedTitle')}
            </p>
            <p class="text-xs text-muted-foreground">{t('ssh.test.unverifiedHint')}</p>
            {#if testView.presentedKeys.length === 0}
              <p class="text-xs text-destructive">{t('ssh.test.error')}</p>
            {:else}
              <p class="text-xs text-muted-foreground">{t('ssh.test.presented')}</p>
              <ul class="space-y-1.5">
                {#each testView.presentedKeys as key, index (`${key.keyType}:${key.fingerprintSha256}:${index}`)}
                  <li
                    class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-background px-2.5 py-1.5"
                  >
                    <span class="min-w-0">
                      <span class="block text-xs font-medium">
                        {t('ssh.test.keyType')}: {key.keyType}
                      </span>
                      <span class="block font-mono text-[11px] break-all text-muted-foreground">
                        {t('ssh.test.fingerprint')}: {key.fingerprintSha256}
                      </span>
                    </span>
                    <Button
                      size="sm"
                      disabled={testBusy || busy}
                      onclick={() => void trustKey(host, key)}
                      data-testid={`ssh-test-trust-${host.id}-${index}`}
                    >
                      {trusting ? t('ssh.test.trusting') : t('ssh.test.trust')}
                    </Button>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {:else if testView.state === 'mismatch'}
          <div class="space-y-2">
            <div
              class="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5"
              role="alert"
            >
              <p class="flex items-center gap-1.5 text-xs font-medium text-destructive">
                <ShieldAlert class="size-3.5 shrink-0" aria-hidden="true" />
                {t('ssh.test.mismatchTitle')}
              </p>
              <p class="mt-1 text-xs">{t('ssh.test.mismatchHint')}</p>
            </div>
            <div class="space-y-1">
              <p class="text-xs text-muted-foreground">{t('ssh.test.expected')}</p>
              {#if testView.expectedKeys.length === 0}
                <p class="text-xs text-muted-foreground">—</p>
              {:else}
                <ul class="space-y-1">
                  {#each testView.expectedKeys as key, index (`expected-${key.keyType}:${key.fingerprintSha256}:${index}`)}
                    <li class="rounded-lg border bg-background px-2.5 py-1.5">
                      <span class="block text-xs font-medium">
                        {t('ssh.test.keyType')}: {key.keyType}
                      </span>
                      <span class="block font-mono text-[11px] break-all text-muted-foreground">
                        {t('ssh.test.fingerprint')}: {key.fingerprintSha256}
                      </span>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
            <div class="space-y-1">
              <p class="text-xs text-muted-foreground">{t('ssh.test.presented')}</p>
              {#if testView.presentedKeys.length === 0}
                <p class="text-xs text-muted-foreground">—</p>
              {:else}
                <ul class="space-y-1">
                  {#each testView.presentedKeys as key, index (`presented-${key.keyType}:${key.fingerprintSha256}:${index}`)}
                    <li
                      class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-background px-2.5 py-1.5"
                    >
                      <span class="min-w-0">
                        <span class="block text-xs font-medium">
                          {t('ssh.test.keyType')}: {key.keyType}
                        </span>
                        <span class="block font-mono text-[11px] break-all text-muted-foreground">
                          {t('ssh.test.fingerprint')}: {key.fingerprintSha256}
                        </span>
                      </span>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={testBusy || busy}
                        onclick={() => void replaceKey(host, key)}
                        data-testid={`ssh-test-replace-${host.id}-${index}`}
                      >
                        {replacing ? t('ssh.test.replacing') : t('ssh.test.replace')}
                      </Button>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          </div>
        {:else if testView.state === 'auth_failed'}
          <p class="text-xs text-destructive" data-testid="ssh-test-auth-failed">
            {t(sshAuthFailedTextKey(testView.presentedKeys.length))}
          </p>
        {:else}
          {#if testView.failedHop !== undefined}
            <p class="text-xs text-destructive" role="alert" data-testid="ssh-test-failed-hop">
              {t('ssh.test.failedHop', { label: testView.failedHop.label })}
            </p>
          {/if}
          <p class="text-xs text-destructive" role="alert" data-testid="ssh-test-error-code">
            {describeTestError(testView)}
          </p>
        {/if}
      {/if}
      {#if keyActionError !== null}
        <p class="text-xs text-destructive" role="alert" data-testid="ssh-test-action-error">
          {keyActionError}
        </p>
      {/if}
    </div>
  {/if}
{/snippet}

<div
  class={embedded ? 'min-w-0 pt-3' : 'min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 pr-0.5'}
  data-testid="extension-ssh-hosts"
>
  {#if view === 'list'}
    <div class="mb-3 flex items-start justify-between gap-2">
      <div class="min-w-0">
        <h2 class="text-sm font-medium">{t('ssh.list.title')}</h2>
        <p class="text-xs text-muted-foreground">{t('ssh.list.intro')}</p>
      </div>
      <Button
        size="sm"
        disabled={plugin === null || !plugin.enabled || testBusy}
        onclick={openAdd}
        data-testid="ssh-hosts-add"
      >
        {t('ssh.list.add')}
      </Button>
    </div>

    {#if !plugins.loaded && plugins.loading}
      <p class="px-0.5 text-xs text-muted-foreground" data-testid="ssh-hosts-plugin-loading">
        {t('apps.catalog.loading')}
      </p>
    {:else if plugins.loadError !== null}
      <div
        class="rounded-xl border border-dashed px-4 py-6 text-center text-sm"
        data-testid="ssh-hosts-plugin-error"
      >
        <p class="text-destructive">
          {t('plugins.loadFailed', { reason: plugins.loadError })}
        </p>
        <Button
          size="sm"
          variant="outline"
          class="mt-2"
          disabled={plugins.loading}
          onclick={() => void plugins.load(true)}
          data-testid="ssh-hosts-plugin-retry"
        >
          {t('ssh.list.retry')}
        </Button>
      </div>
    {:else if plugin === null && plugins.loaded}
      <div
        class="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground"
        data-testid="ssh-hosts-no-plugin"
      >
        <p>{t('ssh.list.noPlugin')}</p>
      </div>
    {:else if plugin === null}
      <p class="px-0.5 text-xs text-muted-foreground">{t('apps.catalog.loading')}</p>
    {:else}
      {#if !plugin.enabled}
        <div
          class="mb-3 rounded-xl border border-dashed px-4 py-3 text-center text-sm text-muted-foreground"
          data-testid="ssh-hosts-plugin-disabled"
        >
          <p>{t('ssh.list.pluginDisabled', { plugin: plugin.name })}</p>
        </div>
      {/if}
      {#if loadError !== null}
        <div
          class="rounded-xl border border-dashed px-4 py-6 text-center text-sm"
          data-testid="ssh-hosts-error"
        >
          {#if loadErrorCode === 'SSH_HOST_FORBIDDEN' || loadErrorCode === 'FORBIDDEN'}
            <!-- 权限不足是部署 / 账号状态，不是暂时故障：单独文案，重试不会变。 -->
            <p class="text-destructive" data-testid="ssh-hosts-forbidden">
              {t('ssh.list.forbidden')}
            </p>
          {:else}
            <p class="text-destructive">{t('ssh.list.loadFailed', { reason: loadError })}</p>
            <Button
              size="sm"
              variant="outline"
              class="mt-2"
              disabled={loading}
              onclick={() => void reload()}
              data-testid="ssh-hosts-retry"
            >
              {t('ssh.list.retry')}
            </Button>
          {/if}
        </div>
      {:else if sshInstances.length === 0 && loading}
        <p class="px-0.5 text-xs text-muted-foreground" data-testid="ssh-hosts-loading">
          {t('apps.catalog.loading')}
        </p>
      {:else if sshInstances.length === 0}
        <div
          class="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground"
          data-testid="ssh-hosts-empty"
        >
          <Server class="mx-auto mb-2 size-5" aria-hidden="true" />
          <p>{t('ssh.list.empty')}</p>
        </div>
      {:else}
        <ul class="space-y-2">
          {#each sshInstances as instance (instance.id)}
            {@const host = hostOf(instance.id)}
            {@const facts = host === null ? null : sshHostListFacts(host)}
            {@const jumpText =
              host === null ? '' : sshJumpChainText(jumpChains[host.id] ?? [], hosts)}
            {@const status = host === null ? null : displayStatus(host)}
            {@const badge = status === null ? null : sshHostStatusBadge(status)}
            <li
              class="rounded-xl border px-3 py-2 text-sm"
              data-testid={`ssh-host-row-${instance.id}`}
            >
              <div class="flex items-start justify-between gap-3">
                <button
                  type="button"
                  class="min-w-0 flex-1 text-left hover:opacity-80 disabled:pointer-events-none disabled:opacity-50"
                  disabled={testBusy}
                  onclick={() => openEdit(instance)}
                  data-testid={`ssh-host-${instance.id}`}
                >
                  <span class="block truncate font-medium">{facts?.label ?? instance.title}</span>
                  <span class="block truncate text-xs text-muted-foreground">
                    {facts?.endpoint ?? '—'}
                  </span>
                  {#if jumpText !== ''}
                    <span
                      class="block truncate text-[11px] text-muted-foreground"
                      data-testid={`ssh-host-jumps-${instance.id}`}
                    >
                      {t('ssh.list.via', { chain: jumpText })}
                    </span>
                  {/if}
                </button>
                <div class="flex shrink-0 flex-wrap items-center justify-end gap-1.5 text-xs">
                  {#if facts !== null}
                    <span class="text-muted-foreground">{t(facts.authLabelKey)}</span>
                    <Badge
                      variant={facts.verifiedLabelKey === 'ssh.status.verified'
                        ? 'secondary'
                        : 'outline'}
                      data-testid={`ssh-host-verified-${instance.id}`}
                    >
                      {t(facts.verifiedLabelKey)}
                    </Badge>
                  {/if}
                  {#if badge !== null}
                    <!-- 10 个状态各有颜色 / 文案；进行中带脉冲，失败态另有行内提示。 -->
                    <span
                      class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] {badge.textClass}"
                      data-testid={`ssh-host-status-${instance.id}`}
                      data-status={badge.status}
                    >
                      <span
                        class="size-1.5 rounded-full {badge.dotClass} {badge.pulse
                          ? 'animate-pulse'
                          : ''}"
                      ></span>
                      {t(badge.labelKey)}
                    </span>
                  {/if}
                  {#if host !== null}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={testBusy || busy}
                      onclick={() => void runTest(host.id)}
                      data-testid={`ssh-host-test-${instance.id}`}
                    >
                      {testButtonLabel(host.id)}
                    </Button>
                  {/if}
                </div>
              </div>
              {#if badge !== null && badge.hintKey !== null}
                <p
                  class="mt-1 text-[11px] {badge.tone === 'danger'
                    ? 'text-destructive'
                    : 'text-muted-foreground'}"
                  data-testid={`ssh-host-status-hint-${instance.id}`}
                >
                  {t(badge.hintKey)}
                </p>
              {/if}
              {#if host !== null}
                {@render testPanel(host)}
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  {:else}
    <div class="space-y-3" data-testid={`ssh-host-${view}-view`}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="-ml-2 gap-1"
        disabled={testBusy}
        onclick={backToList}
        data-testid="ssh-host-back"
      >
        {t('ssh.list.back')}
      </Button>
      <div>
        <h2 class="text-sm font-medium">
          {view === 'add' ? t('ssh.list.add') : t('ssh.list.edit')}
        </h2>
        <p class="text-xs text-muted-foreground">{t('ssh.list.intro')}</p>
        {#if view === 'edit'}
          <p class="mt-1 text-xs text-muted-foreground">{t('ssh.form.storedPlaceholder')}</p>
        {/if}
      </div>

      {#if view === 'add' && window.kepcup?.platform?.selectFile !== undefined}
        <!-- D152 Phase 5C / §15：只读解析用户显式选择的 ssh_config，预填表单。
             只导入 host / port / username 与 IdentityFile 提示；不导入密钥、ProxyCommand、
             ProxyJump、StrictHostKeyChecking、UserKnownHostsFile。用户仍要自己粘贴私钥。 -->
        <div class="space-y-2 rounded-xl border p-3" data-testid="ssh-import-section">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="min-w-0">
              <h3 class="text-sm font-medium">{t('ssh.import.pickTitle')}</h3>
              <p class="text-xs text-muted-foreground">{t('ssh.import.intro')}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={importBusy || testBusy || busy || plugin === null || !plugin.enabled}
              onclick={() => void importFromConfig()}
              data-testid="ssh-import-button"
            >
              {importBusy ? t('ssh.import.reading') : t('ssh.import.button')}
            </Button>
          </div>
          {#if importPath !== null}
            <p
              class="font-mono text-[11px] break-all text-muted-foreground"
              data-testid="ssh-import-path"
            >
              {importPath}
            </p>
          {/if}
          {#if importError !== null}
            <p class="text-xs text-destructive" role="alert" data-testid="ssh-import-error">
              {t('ssh.import.loadFailed', { reason: importError })}
            </p>
          {:else if importBusy}
            <p class="text-xs text-muted-foreground" data-testid="ssh-import-loading">
              {t('apps.catalog.loading')}
            </p>
          {:else if importPath !== null && importCandidates.length === 0}
            <p class="text-xs text-muted-foreground" data-testid="ssh-import-empty">
              {t('ssh.import.empty')}
            </p>
          {:else if importCandidates.length > 0}
            <ul class="space-y-1.5" data-testid="ssh-import-list">
              {#each importCandidates as candidate, index (`${candidate.alias}-${index}`)}
                {@const display = sshConfigCandidateDisplay(candidate)}
                <li>
                  <button
                    type="button"
                    class="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border bg-background px-2.5 py-1.5 text-left text-xs hover:opacity-80 disabled:pointer-events-none disabled:opacity-50"
                    disabled={busy || testBusy}
                    onclick={() => selectImportCandidate(candidate)}
                    data-testid={`ssh-import-candidate-${index}`}
                  >
                    <span class="min-w-0">
                      <span class="block font-medium"
                        >{display.label.length > 0 ? display.label : '—'}</span
                      >
                      <span class="block font-mono text-[11px] text-muted-foreground"
                        >{display.endpoint}</span
                      >
                      {#if display.identityFileHint !== null}
                        <span
                          class="block font-mono text-[11px] break-all text-muted-foreground"
                          data-testid={`ssh-import-hint-${index}`}>{display.identityFileHint}</span
                        >
                      {/if}
                    </span>
                    <span class="shrink-0 text-muted-foreground">{t('ssh.import.select')}</span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
          {#if importedAlias !== null}
            <p
              class="text-xs text-emerald-600 dark:text-emerald-400"
              data-testid="ssh-import-applied"
            >
              {t('ssh.import.applied', { alias: importedAlias })}
            </p>
            {#if identityHint !== null}
              <p class="text-xs text-muted-foreground" data-testid="ssh-import-identity-hint">
                {t('ssh.import.identityHint', { path: identityHint })}
              </p>
            {/if}
          {/if}
        </div>
      {/if}

      {#if plugin === null}
        <p class="text-sm text-muted-foreground">{t('ssh.list.noPlugin')}</p>
      {:else if localizedFields.length === 0}
        <p class="text-xs text-muted-foreground">{t('apps.catalog.loading')}</p>
      {:else}
        {#if !plugin.enabled}
          <p class="text-sm text-muted-foreground" data-testid="ssh-host-plugin-disabled">
            {t('ssh.list.pluginDisabled', { plugin: plugin.name })}
          </p>
        {/if}
        <form
          class="space-y-3"
          onsubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          data-testid={`ssh-host-${view}-form`}
        >
          <PluginFieldForm
            fields={localizedFields}
            bind:values
            idScope={`ssh-host-${view}`}
            testid={`ssh-host-${view}-fields`}
            storedSensitiveKeys={storedKeys}
            onClearSensitive={toggleClear}
            clearedSensitiveKeys={clearSecrets}
            {optionText}
          />
          {#if formError !== ''}
            <p class="text-sm text-destructive" data-testid="ssh-host-form-error">{formError}</p>
          {/if}
          <div class="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              disabled={busy || testBusy || !plugin.enabled}
              data-testid="ssh-host-save"
            >
              {busy ? t('ssh.list.saving') : t('ssh.list.save')}
            </Button>
            {#if view === 'edit' && editTarget !== null}
              <Button
                type="button"
                variant="outline"
                disabled={busy || deleteBusy || testBusy}
                onclick={() => {
                  if (busy || deleteBusy || testBusy) return;
                  deleteTarget = editTarget;
                }}
                data-testid="ssh-host-delete"
              >
                {t('ssh.list.delete')}
              </Button>
            {/if}
          </div>
        </form>
      {/if}

      {#if view === 'edit' && editHost !== null}
        <!-- D152 Phase 5A / §4.2 / §7.3：ProxyJump 链。按连接顺序选择跳板；
             未选中且未验证的候选禁用（先去测试连接并信任指纹），已选中的未验证项
             仍可取消。core 仍做权威校验：live / 深度 ≤4 / 环检测 / 嵌套链 / 删除拦截。 -->
        <div class="space-y-2 rounded-xl border p-3" data-testid="ssh-jumps-section">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 class="text-sm font-medium">{t('ssh.jumps.title')}</h3>
              <p class="text-xs text-muted-foreground">
                {t('ssh.jumps.intro', { max: SSH_MAX_JUMP_DEPTH })}
              </p>
            </div>
            {#if jumpHostIds.length > 0}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                class="h-7 px-2 text-xs"
                disabled={busy || testBusy}
                onclick={() => {
                  jumpHostIds = [];
                  jumpFormError = '';
                }}
                data-testid="ssh-jumps-clear"
              >
                {t('ssh.jumps.clear')}
              </Button>
            {/if}
          </div>
          {#if jumpsError !== null}
            <p class="text-xs text-destructive" role="alert" data-testid="ssh-jumps-error">
              {jumpsError}
            </p>
          {/if}
          {#if jumpsLoading}
            <p class="text-xs text-muted-foreground" data-testid="ssh-jumps-loading">
              {t('apps.catalog.loading')}
            </p>
          {:else if sshJumpCandidates(hosts, editHost.id, jumpHostIds).length === 0 && unknownJumpIds.length === 0}
            <p class="text-xs text-muted-foreground" data-testid="ssh-jumps-empty">
              {t('ssh.jumps.empty')}
            </p>
          {:else}
            <ul class="space-y-1.5">
              {#each sshJumpCandidates(hosts, editHost.id, jumpHostIds) as candidate (candidate.hostId)}
                <li>
                  <label
                    class="flex flex-wrap items-center gap-2 rounded-lg border bg-background px-2.5 py-1.5 text-xs {candidate.disabled
                      ? 'opacity-60'
                      : ''}"
                  >
                    <input
                      type="checkbox"
                      class="size-3.5"
                      checked={candidate.selected}
                      disabled={candidate.disabled || busy || testBusy}
                      onchange={(event) =>
                        toggleJump(candidate.hostId, event.currentTarget.checked)}
                      data-testid={`ssh-jump-${candidate.hostId}`}
                    />
                    <span class="font-medium">{candidate.label}</span>
                    <span class="font-mono text-[11px] text-muted-foreground"
                      >{candidate.endpoint}</span
                    >
                    {#if !candidate.verified}
                      <Badge variant="outline">{t('ssh.jumps.unverified')}</Badge>
                    {/if}
                  </label>
                </li>
              {/each}
              <!-- 链里引用了当前库存不存在的主机（已删除 / 其它插件）：显示占位，
                   但必须能移除，否则保存永远被 core 的 live 校验拒绝。 -->
              {#each unknownJumpIds as hostId (hostId)}
                <li
                  class="flex flex-wrap items-center gap-2 rounded-lg border border-dashed bg-background px-2.5 py-1.5 text-xs"
                  data-testid={`ssh-jump-unknown-${hostId}`}
                >
                  <span class="font-mono text-[11px] break-all">{hostId}</span>
                  <Badge variant="outline">{t('ssh.jumps.unknownHost')}</Badge>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    class="h-7 px-2 text-xs"
                    disabled={busy || testBusy}
                    onclick={() => toggleJump(hostId, false)}
                  >
                    {t('ssh.jumps.remove')}
                  </Button>
                </li>
              {/each}
            </ul>
            {#if sshJumpCandidates(hosts, editHost.id, jumpHostIds).some((c) => !c.verified)}
              <p
                class="text-xs text-amber-600 dark:text-amber-400"
                data-testid="ssh-jumps-unverified-hint"
              >
                {t('ssh.jumps.unverifiedHint')}
              </p>
            {/if}
            {#if jumpHostIds.length > 0}
              <p class="text-[11px] text-muted-foreground" data-testid="ssh-jumps-preview">
                {t('ssh.list.via', { chain: sshJumpChainText(jumpHostIds, hosts) })}
              </p>
            {/if}
            {#if jumpFormError !== ''}
              <p class="text-xs text-destructive" role="alert" data-testid="ssh-jumps-form-error">
                {jumpFormError}
              </p>
            {/if}
          {/if}
        </div>

        <div class="space-y-2 rounded-xl border p-3" data-testid="ssh-test-section">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 class="text-sm font-medium">{t('ssh.test.title')}</h3>
              <p class="text-xs text-muted-foreground">{t('ssh.test.usesSaved')}</p>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={testBusy || busy}
              onclick={() => void runTest(editHost.id)}
              data-testid="ssh-test-run"
            >
              {testButtonLabel(editHost.id)}
            </Button>
          </div>
          {@render testPanel(editHost)}
          <div class="space-y-1.5 border-t pt-2">
            <p class="text-xs font-medium">{t('ssh.test.pinnedTitle')}</p>
            {#if pinnedLoading}
              <p class="text-xs text-muted-foreground" data-testid="ssh-pinned-loading">
                {t('apps.catalog.loading')}
              </p>
            {:else if pinnedError !== null}
              <p class="text-xs text-destructive" role="alert" data-testid="ssh-pinned-error">
                {t('ssh.test.pinnedLoadFailed', { reason: pinnedError })}
              </p>
            {:else if pinnedKeys.length === 0}
              <p class="text-xs text-muted-foreground" data-testid="ssh-pinned-empty">
                {t('ssh.test.pinnedEmpty')}
              </p>
            {:else}
              <ul class="space-y-1.5">
                {#each pinnedKeys as key, index (`${key.keyType}:${key.fingerprintSha256}:${index}`)}
                  <li
                    class="rounded-lg border bg-background px-2.5 py-1.5"
                    data-testid={`ssh-pinned-key-${index}`}
                  >
                    <span class="block text-xs font-medium">
                      {t('ssh.test.keyType')}: {key.keyType}
                    </span>
                    <span class="block font-mono text-[11px] break-all text-muted-foreground">
                      {t('ssh.test.fingerprint')}: {key.fingerprintSha256}
                    </span>
                    <Badge variant="secondary" class="mt-1">{keySourceText(key.source)}</Badge>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        </div>

        <!-- D152 §9.2：命令级持续授权（创建 / 到期 / 最近使用 / verb；逐条撤销）。
             只展示脱敏后的 actionPreview，不展示 action hash 或命令原文。 -->
        <div class="space-y-2 rounded-xl border p-3" data-testid="ssh-grants-section">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <h3 class="text-sm font-medium">{t('ssh.grants.title')}</h3>
            <Button
              size="sm"
              variant="ghost"
              class="h-7 px-2 text-xs"
              disabled={grantsLoading || revokingGrantId !== null}
              onclick={() => void loadGrants(editHost.id)}
              data-testid="ssh-grants-refresh"
            >
              {t('common.refresh')}
            </Button>
          </div>
          {#if grantsLoading}
            <p class="text-xs text-muted-foreground" data-testid="ssh-grants-loading">
              {t('apps.catalog.loading')}
            </p>
          {:else if grantsError !== null}
            <p class="text-xs text-destructive" role="alert" data-testid="ssh-grants-error">
              {t('ssh.grants.loadFailed', { reason: grantsError })}
            </p>
          {:else if grants.length === 0}
            <p class="text-xs text-muted-foreground" data-testid="ssh-grants-empty">
              {t('ssh.grants.empty')}
            </p>
          {:else}
            <ul class="space-y-1.5" data-testid="ssh-grants-list">
              {#each grants as grant (grant.id)}
                {@const times = sshGrantTimeTexts(grant, formatGrantTime)}
                <li
                  class="rounded-lg border bg-background px-2.5 py-1.5"
                  data-testid={`ssh-grant-${grant.id}`}
                >
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <p class="text-xs font-medium">
                        {t(sshGrantVerbLabelKey(grant.verb))}
                        <span class="text-muted-foreground"
                          >· {t(sshGrantScopeLabelKey(grant))}</span
                        >
                      </p>
                      <code
                        class="mt-0.5 block font-mono text-[11px] break-all text-muted-foreground"
                        data-testid={`ssh-grant-preview-${grant.id}`}>{grant.actionPreview}</code
                      >
                      <p class="mt-0.5 text-[11px] text-muted-foreground">
                        {t('ssh.grants.created')}: {times.createdAt} ·
                        {t('ssh.grants.expires')}: {times.expiresAt} ·
                        {t('ssh.grants.lastUsed')}: {times.lastUsedAt}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      class="h-7 shrink-0 px-2 text-xs text-destructive"
                      disabled={revokingGrantId !== null}
                      onclick={() => void revokeGrant(grant)}
                      data-testid={`ssh-grant-revoke-${grant.id}`}
                    >
                      {t('ssh.grants.revoke')}
                    </Button>
                  </div>
                </li>
              {/each}
            </ul>
          {/if}
        </div>

        <!-- D152 §11：桌面没有独立审计页；主机相关的授权可在上面逐条撤销，
             执行 / 指纹 / 绑定 / 授权变更都写本机 audit_log（前缀 ssh_）。 -->
        <div class="space-y-1 rounded-xl border p-3" data-testid="ssh-audit-section">
          <h3 class="text-sm font-medium">{t('ssh.audit.title')}</h3>
          <p class="text-xs text-muted-foreground" data-testid="ssh-audit-hint">
            {t('ssh.audit.hint', { prefix: SSH_AUDIT_ACTION_PREFIX })}
          </p>
        </div>
      {/if}
    </div>
  {/if}
</div>

<Dialog
  open={deleteTarget !== null}
  onOpenChange={(next) => {
    if (!next && !deleteBusy) deleteTarget = null;
  }}
>
  <DialogContent class="sm:max-w-md" data-testid="ssh-host-delete-dialog">
    <DialogHeader>
      <DialogTitle>{t('ssh.list.deleteConfirmTitle')}</DialogTitle>
      <DialogDescription>
        {deleteTarget === null
          ? ''
          : t('ssh.list.deleteConfirmBody', {
              name: hostOf(deleteTarget.id)?.label ?? deleteTarget.title,
            })}
      </DialogDescription>
    </DialogHeader>
    <div class="flex items-center gap-2">
      <Button
        size="sm"
        variant="destructive"
        disabled={deleteBusy || testBusy}
        onclick={() => void confirmDelete()}
        data-testid="ssh-host-delete-confirm"
      >
        {t('ssh.list.deleteConfirmYes')}
      </Button>
      <Button size="sm" variant="ghost" disabled={deleteBusy} onclick={() => (deleteTarget = null)}>
        {t('plugins.cancel')}
      </Button>
    </div>
  </DialogContent>
</Dialog>
