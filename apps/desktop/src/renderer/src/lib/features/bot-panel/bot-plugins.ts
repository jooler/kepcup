import type {
  CapabilityEntryRef,
  McpServer,
  PluginCapabilityEntryGroup,
  PluginContributionKind,
  PluginSummary,
  SshHostStatus,
  SshHostStatusPayload,
} from '@kepcup/shared';
import type { MessageKey } from '$lib/i18n';

/**
 * Bot 详情「插件」区块（P2 注入模型）的纯逻辑：插件启用集（`runtime.plugin_ids`）
 * 的整集写入计算、插件类别徽标推导（协议不可见：mcp 显示「工具」）、展开细选里
 * 手动工具服务的筛选。组件只负责渲染。
 */

/**
 * 勾选 / 取消一个插件后的启用集：保持其余 id 顺序、去重（`plugins.setBotPlugins`
 * 整体替换，写入端以此为准）。缺失（= 未启用任何插件）视作空集。
 */
export function togglePluginId(
  current: readonly string[] | undefined,
  pluginId: string,
  enabled: boolean,
): string[] {
  const kept = dedupePluginIds(current ?? []).filter((id) => id !== pluginId);
  return enabled ? [...kept, pluginId] : kept;
}

/** 去重（保序）：整集写入前的统一出口。 */
export function dedupePluginIds(ids: readonly string[]): string[] {
  return ids.filter((id, index) => ids.indexOf(id) === index);
}

/** 与已安装清单求交后的启用数（卸载残留的 id 不计入摘要）。 */
export function enabledPluginCount(
  current: readonly string[] | undefined,
  installed: readonly { id: string }[],
): number {
  const ids = new Set(installed.map((plugin) => plugin.id));
  return dedupePluginIds(current ?? []).filter((id) => ids.has(id)).length;
}

/** 添加弹框的搜索口径：名称 / id / 描述 / 作者的任一字段包含全部关键词（空查询恒命中）。 */
export function matchesPluginQuery(
  plugin: Pick<PluginSummary, 'id' | 'name' | 'description' | 'author'>,
  query: string,
): boolean {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return true;
  const haystack = [plugin.name, plugin.id, plugin.description, plugin.author ?? '']
    .join('\n')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** 该 Bot 已添加、且仍在已安装清单里的插件（保持已安装清单的顺序）。 */
export function addedPlugins(
  installed: readonly PluginSummary[],
  current: readonly string[] | undefined,
): PluginSummary[] {
  const ids = new Set(dedupePluginIds(current ?? []));
  return installed.filter((plugin) => ids.has(plugin.id));
}

/**
 * 清单快照自愈的判定：Bot 已添加、但当前清单快照里没有、且本轮尚未自愈过的 id。
 * `plugins.changed` 事件偶发丢失（75e1569a 的「+ 弹框打开即刷新清单」同源问题），
 * 或插件在别处被写入（安装引导弹框 / 团队台 / 其他窗口）时，本端 `plugins.list`
 * 快照可能停在安装前——这些 id 的插件卡片缺失或不全，用户只能刷新窗口找回。区块
 * 检测到它们就强拉一次清单；返回过的 id 由调用方记入 `healed` 不再重试（卸载残留
 * 的 id 永远拉不进来，防循环重拉）。
 */
export function staleEnabledPluginIds(
  enabledIds: Iterable<string>,
  installed: ReadonlyArray<{ id: string }>,
  healed: ReadonlySet<string>,
): string[] {
  const known = new Set(installed.map((plugin) => plugin.id));
  const missing: string[] = [];
  for (const id of dedupePluginIds([...enabledIds])) {
    if (healed.has(id) || known.has(id)) continue;
    missing.push(id);
  }
  return missing;
}

/** 类别徽标的文案键（`mcp` 的显示名即 i18n `plugins.kind.mcp` =「工具」）。 */
export const PLUGIN_KIND_LABEL_KEYS: Readonly<Record<PluginContributionKind, MessageKey>> = {
  skill: 'plugins.kind.skill',
  connector: 'plugins.kind.connector',
  mcp: 'plugins.kind.mcp',
  mail: 'plugins.kind.mail',
  im: 'plugins.kind.im',
  'capability-model': 'plugins.kind.capabilityModel',
};

/**
 * 插件类别徽标（技能 / 连接 / 工具 / 邮件 / 即时通讯 / 模型，顺序固定）：按贡献
 * 计数与实例声明推导。`mcp` 一律显示「工具」类说法（显示名在 i18n
 * `plugins.kind.mcp`，协议词不出现在界面）；纯实例插件（`providesInstances`）
 * 没有贡献计数也能被标出类别。D124：能力模型条目显示「模型」（counts 无该键，
 * 条目数走 capability-entries store，这里只按 `providesInstances` 判定出徽标）。
 */
export function pluginKindBadges(
  plugin: Pick<PluginSummary, 'counts' | 'providesInstances'>,
): PluginContributionKind[] {
  const kinds: PluginContributionKind[] = [];
  if (plugin.counts.skills > 0) kinds.push('skill');
  if (plugin.counts.connectors > 0) kinds.push('connector');
  if (plugin.counts.mcp > 0 || plugin.providesInstances.includes('mcp')) kinds.push('mcp');
  if (plugin.counts.mail > 0 || plugin.providesInstances.includes('mail')) kinds.push('mail');
  if (plugin.counts.im > 0 || plugin.providesInstances.includes('im')) kinds.push('im');
  if (plugin.providesInstances.includes('capability-model')) kinds.push('capability-model');
  return kinds;
}

/**
 * 插件是否提供某类能力（徽标 + 展开细选都按它判定）：贡献计数或实例声明任一命中。
 */
export function pluginProvides(
  plugin: Pick<PluginSummary, 'counts' | 'providesInstances'>,
  kind: 'connector' | 'mcp' | 'mail' | 'im',
): boolean {
  return kind === 'connector'
    ? plugin.counts.connectors > 0
    : plugin.counts[kind] > 0 || plugin.providesInstances.includes(kind);
}

/**
 * 展开细选里可勾选的工具服务（现 bot-mcp 控件）：应用级已启用，且**不是**插件承载的
 * server——固定投影（`plugin` 来源）随插件启用集自动可用（P2 §3.3，历史勾选读时忽略）；
 * 实例来源（`instance`，P4-M2）移到插件卡展开区逐个勾选授权，同样不在这里；只剩手动 /
 * mcpb 独立安装的 server 维持 `mcp_server_ids` 勾选。
 */
export function manualToolServers(servers: readonly McpServer[]): McpServer[] {
  return servers.filter(
    (server) =>
      server.enabled &&
      (server.source?.kind ?? 'manual') !== 'plugin' &&
      server.source?.kind !== 'instance',
  );
}

// --- D124：模型条目勾选（`runtime.capability_entries` 整集替换） -----------------

/** 条目分组的展示顺序（schema 七能力；embedding / rerank 本期不消费，声明了也照常展示）。 */
export const ENTRY_GROUP_ORDER = [
  'image',
  'video',
  'tts',
  'asr',
  'realtime',
  'multimodal',
  'embedding',
  'rerank',
] as const;

/** 能力 → 分组标题文案键（图片生成 / 视频生成 / 语音合成 / 语音识别 / 图文理解…）。 */
export const ENTRY_GROUP_LABEL_KEYS: Readonly<
  Record<(typeof ENTRY_GROUP_ORDER)[number], MessageKey>
> = {
  image: 'botPanel.plugins.entryGroup.image',
  video: 'botPanel.plugins.entryGroup.video',
  tts: 'botPanel.plugins.entryGroup.tts',
  asr: 'botPanel.plugins.entryGroup.asr',
  realtime: 'botPanel.plugins.entryGroup.realtime',
  multimodal: 'botPanel.plugins.entryGroup.multimodal',
  embedding: 'botPanel.plugins.entryGroup.embedding',
  rerank: 'botPanel.plugins.entryGroup.rerank',
};

/** 去重（保序）：`capability_entries` 与 `plugin_ids` 同一套整集写入前的出口。 */
export function dedupeEntryRefs(refs: readonly CapabilityEntryRef[]): CapabilityEntryRef[] {
  return refs.filter(
    (ref, index) =>
      refs.findIndex(
        (candidate) => candidate.plugin === ref.plugin && candidate.entry === ref.entry,
      ) === index,
  );
}

/** 条目引用的稳定键（plugin + entry；`\0` 不会出现在任一字段里）。 */
export function entryRefKey(ref: CapabilityEntryRef): string {
  return `${ref.plugin}\u0000${ref.entry}`;
}

/** 已装插件的当前条目集合（`plugins.listCapabilityEntries` 投影）→ 可引用的键集合。 */
export function knownEntryRefKeys(groups: readonly PluginCapabilityEntryGroup[]): Set<string> {
  const keys = new Set<string>();
  for (const group of groups) {
    for (const entry of group.entries) keys.add(`${group.pluginId}\u0000${entry.entryId}`);
  }
  return keys;
}

/**
 * 只保留条目仍存在的引用（插件更新删掉条目后，Bot profile 里的残留引用会让
 * `setBotCapabilityEntries` 整批拒绝，而卡上已没有可取消的勾选框——保存 / 上限计数
 * 前剪掉）。调用方只在条目清单已成功加载时使用；未加载时不能把未知当不存在。
 */
export function entryRefsStillKnown(
  refs: readonly CapabilityEntryRef[],
  knownKeys: ReadonlySet<string>,
): CapabilityEntryRef[] {
  return refs.filter((ref) => knownKeys.has(entryRefKey(ref)));
}

/**
 * 勾选 / 取消一个条目后的引用集：保持其余引用顺序、去重（`plugins.setBotCapabilityEntries`
 * 整体替换，写入端以此为准）。缺失视作空集。
 */
export function toggleEntryRef(
  current: readonly CapabilityEntryRef[] | undefined,
  pluginId: string,
  entryId: string,
  enabled: boolean,
): CapabilityEntryRef[] {
  const kept = dedupeEntryRefs(current ?? []).filter(
    (ref) => !(ref.plugin === pluginId && ref.entry === entryId),
  );
  return enabled ? [...kept, { plugin: pluginId, entry: entryId }] : kept;
}

/**
 * 该插件在清单里的条目按能力分组（能力标题用固定顺序；空能力不出组）。Bot 展开
 * 区的「模型条目」区按组渲染复选。
 */
export function groupEntriesByCapability(
  entries: readonly PluginCapabilityEntryGroup['entries'][number][],
): Array<{ capability: (typeof ENTRY_GROUP_ORDER)[number]; entries: typeof entries }> {
  const groups: Array<{
    capability: (typeof ENTRY_GROUP_ORDER)[number];
    entries: typeof entries;
  }> = [];
  for (const capability of ENTRY_GROUP_ORDER) {
    const matched = entries.filter((entry) => entry.capability === capability);
    if (matched.length > 0) groups.push({ capability, entries: matched });
  }
  return groups;
}

/**
 * 只保留来源插件仍在「该 Bot 的启用集」里的引用（去重、保序）。`capability_entries`
 * 的有效集 = 本字段 ∩ `plugin_ids`（core `entriesFor`）：插件被移出 Bot / 已卸载的
 * 引用永不生效，但会占满 shared 契约的 16 条上限且卡上没有可取消的勾选框（死路）。
 * 因此上限计数与保存都以启用集为准——移出 Bot 的插件条目在下次条目保存时清理。
 */
export function entryRefsOfEnabledPlugins(
  refs: readonly CapabilityEntryRef[] | undefined,
  pluginIds: readonly string[],
): CapabilityEntryRef[] {
  const enabled = new Set(pluginIds);
  return dedupeEntryRefs(refs ?? []).filter((ref) => enabled.has(ref.plugin));
}

/**
 * 保存（整集替换）前剔除不生效的残留引用：插件已卸载 / 已移出本 Bot。core 的
 * `setBotCapabilityEntries` 对未知 ref 整批拒绝（INVALID_INPUT），渲染端不发送；
 * 传入 Bot 的 `plugin_ids`（启用集）而不是全部已装插件——已装但不在本 Bot 的插件
 * 条目同属不可达，留在字段里只会占上限（见 {@link entryRefsOfEnabledPlugins}）。
 */
export function saveableEntryRefs(
  current: readonly CapabilityEntryRef[] | undefined,
  activePluginIds: readonly string[],
): CapabilityEntryRef[] {
  return entryRefsOfEnabledPlugins(current, activePluginIds);
}

/**
 * 条目行的次级文案（`model · engine`）。执行型条目（不填 engine，`source:'plugin'`）
 * 没有第一方引擎——不能把 `null` 拼进文案；只显示 model（所属插件卡已表明执行型）。
 */
export function entryDetailText(
  entry: Pick<PluginCapabilityEntryGroup['entries'][number], 'model' | 'engine'>,
): string {
  return entry.engine === null || entry.engine === ''
    ? entry.model
    : `${entry.model} · ${entry.engine}`;
}

/** `capability_entries` 上限（shared 契约 ≤16）：超出时勾选不再追加。 */
export const CAPABILITY_ENTRIES_MAX = 16;

// --- D152：SSH 运维（Bot ↔ 主机绑定勾选） --------------------------------------
//
// 数据面：`ssh.hosts.list`（主机库存展示行）+ `ssh.botHosts.list/set`（`ssh_host_bots`
// 整集写入）。这里只做纯计算——勾选态、整集写入的载荷、展示投影；不缓存任何凭据 /
// 主机密钥（`SshHostSummary` 本身只有 key type + 指纹，`sshHostBindingRow` 连指纹也
// 不往外带）。

/** 绑定集去重（保序）：`ssh.botHosts.set` 整集写入前的出口。 */
export function dedupeHostIds(ids: readonly string[]): string[] {
  return ids.filter((id, index) => ids.indexOf(id) === index);
}

/**
 * 勾选 / 取消一台主机后的绑定集：保持其余 id 顺序、去重（`ssh.botHosts.set`
 * 整体替换）。缺失（= 未绑定任何主机）视作空集。
 */
export function toggleHostId(
  current: readonly string[] | undefined,
  hostId: string,
  checked: boolean,
): string[] {
  const kept = dedupeHostIds(current ?? []).filter((id) => id !== hostId);
  return checked ? [...kept, hostId] : kept;
}

export interface SshHostBindingState {
  /** 勾选态：绑定且主机仍 live 的 id（按绑定顺序）。 */
  selected: string[];
  /** 绑定指向、但当前主机清单里已不存在的 id（已删除主机；下次整集写入清掉）。 */
  stale: string[];
}

/**
 * 勾选态的权威口径：只有「绑定 ∩ 当前 live 主机」可显示为勾选；绑定里的残留 id
 * 单独列出（回显「已删除」而不是静默消失）。绑定行与主机清单都可能来自不同快照，
 * 所以两边都要收口。`liveHostIds` 必须是**全部** live 主机（不只本插件），否则其它
 * 插件的主机会被误判成已删除。
 */
export function sshHostBindingState(
  boundHostIds: readonly string[],
  liveHostIds: readonly string[],
): SshHostBindingState {
  const live = new Set(liveHostIds);
  const selected: string[] = [];
  const stale: string[] = [];
  for (const id of dedupeHostIds(boundHostIds)) {
    if (live.has(id)) selected.push(id);
    else stale.push(id);
  }
  return { selected, stale };
}

/**
 * 保存前的合并：以**刚拉到的**完整绑定集为准，只替换本插件的主机，其余插件 /
 * 其他卡片的绑定原样保留。多张插件卡各自持有旧快照时，不能把打开时的
 * `boundHostIds` 当成权威整集写回（会把别的卡刚勾上的主机悄悄解绑）。
 *
 * `pluginSelected` 是本卡此刻要保留 / 新勾的本插件 host id（已 toggle 过），会被
 * 限制在 `pluginHostIds` 内；结果顺序 = 其它绑定在前、本插件勾选在后，去重。
 */
export function mergePluginHostBindings(
  latestBoundHostIds: readonly string[],
  pluginHostIds: readonly string[],
  pluginSelected: readonly string[],
): string[] {
  const pluginIds = new Set(pluginHostIds);
  const selected = dedupeHostIds(pluginSelected).filter((id) => pluginIds.has(id));
  return dedupeHostIds([
    ...dedupeHostIds(latestBoundHostIds).filter((id) => !pluginIds.has(id)),
    ...selected,
  ]);
}

/**
 * `username@host:port`（主机字段本身不含 `user@`）。IPv6 字面量加方括号——`::1` 与
 * 端口拼起来会有歧义；入口校验已剥掉成对方括号，这里只负责展示。
 */
export function sshHostAddress(host: { username: string; host: string; port: number }): string {
  const value = host.host;
  const bracketHost =
    value.startsWith('[') && value.endsWith(']')
      ? value
      : value.includes(':')
        ? `[${value}]`
        : null;
  return `${host.username}@${bracketHost ?? value}:${host.port}`;
}

// --- D152：SSH 主机状态（`ssh.host_status` 事件 + 列表徽标） ---------------------
//
// 设计 65 §7.4 的 10 个状态全部有独立文案与视觉档（颜色区分，不只换字）。事件按
// (hostId, botId) 合并：`botId:null` 是设置页的一次性测试连接，Bot 会话按 botId
// 分开保存——某个 Bot 断开不能把另一个 Bot 的 `ready` 覆盖掉（core 的
// `SshBroker.statusOf` 同样是「任一 ready 会话即 ready」）。

/** 状态 → 文案 key（10 个枚举值一一对应；未知值由 badge / label helper 回退）。 */
export const SSH_HOST_STATUS_LABEL_KEYS: Readonly<Record<SshHostStatus, MessageKey>> = {
  disconnected: 'ssh.status.disconnected',
  connecting: 'ssh.status.connecting',
  verifying_host_key: 'ssh.status.verifyingHostKey',
  authenticating: 'ssh.status.authenticating',
  ready: 'ssh.status.ready',
  unverified: 'ssh.status.unverified',
  host_key_mismatch: 'ssh.status.hostKeyMismatch',
  auth_failed: 'ssh.status.authFailed',
  forbidden: 'ssh.status.forbidden',
  error: 'ssh.status.error',
};

/** 视觉档：success 绿 / active 蓝（脉冲）/ warning 琥珀 / danger 红 / muted 灰。 */
export type SshHostStatusTone = 'success' | 'active' | 'warning' | 'danger' | 'muted';

export interface SshHostStatusBadgeView {
  status: SshHostStatus;
  labelKey: MessageKey;
  tone: SshHostStatusTone;
  dotClass: string;
  textClass: string;
  /** 连接中的状态脉冲；稳定态不闪。 */
  pulse: boolean;
  /**
   * 行内可操作提示（回设置页 / 检查凭据）。只给真正需要用户处理的失败态；
   * `disconnected` / 进行中 / `ready` 为 null。
   */
  hintKey: MessageKey | null;
}

const SSH_HOST_STATUS_STYLES: Readonly<
  Record<
    SshHostStatus,
    {
      tone: SshHostStatusTone;
      dotClass: string;
      textClass: string;
      pulse: boolean;
      hintKey: MessageKey | null;
    }
  >
> = {
  disconnected: {
    tone: 'muted',
    dotClass: 'bg-muted-foreground/60',
    textClass: 'text-muted-foreground',
    pulse: false,
    hintKey: null,
  },
  connecting: {
    tone: 'active',
    dotClass: 'bg-sky-500',
    textClass: 'text-sky-700 dark:text-sky-400',
    pulse: true,
    hintKey: null,
  },
  verifying_host_key: {
    tone: 'active',
    dotClass: 'bg-sky-500',
    textClass: 'text-sky-700 dark:text-sky-400',
    pulse: true,
    hintKey: null,
  },
  authenticating: {
    tone: 'active',
    dotClass: 'bg-sky-500',
    textClass: 'text-sky-700 dark:text-sky-400',
    pulse: true,
    hintKey: null,
  },
  ready: {
    tone: 'success',
    dotClass: 'bg-emerald-500',
    textClass: 'text-emerald-700 dark:text-emerald-400',
    pulse: false,
    hintKey: null,
  },
  unverified: {
    tone: 'warning',
    dotClass: 'bg-amber-500',
    textClass: 'text-amber-700 dark:text-amber-400',
    pulse: false,
    hintKey: null,
  },
  host_key_mismatch: {
    tone: 'danger',
    dotClass: 'bg-destructive',
    textClass: 'text-destructive',
    pulse: false,
    hintKey: 'ssh.status.hint.hostKeyMismatch',
  },
  auth_failed: {
    tone: 'danger',
    dotClass: 'bg-destructive',
    textClass: 'text-destructive',
    pulse: false,
    hintKey: 'ssh.status.hint.authFailed',
  },
  forbidden: {
    tone: 'danger',
    dotClass: 'bg-destructive',
    textClass: 'text-destructive',
    pulse: false,
    hintKey: 'ssh.status.hint.forbidden',
  },
  error: {
    tone: 'danger',
    dotClass: 'bg-destructive',
    textClass: 'text-destructive',
    pulse: false,
    hintKey: null,
  },
};

function isSshHostStatus(status: string): status is SshHostStatus {
  return Object.hasOwn(SSH_HOST_STATUS_LABEL_KEYS, status);
}

/** 状态文案 key；未知 / 空值按「未连接」兜底（契约外的值不编造新语义）。 */
export function sshHostStatusLabelKey(status: string): MessageKey {
  return isSshHostStatus(status)
    ? SSH_HOST_STATUS_LABEL_KEYS[status]
    : SSH_HOST_STATUS_LABEL_KEYS.disconnected;
}

/** 状态徽标视图（含提示 key）；未知值按 `disconnected` 兜底。 */
export function sshHostStatusBadge(status: string): SshHostStatusBadgeView {
  const normalized = isSshHostStatus(status) ? status : 'disconnected';
  const style = SSH_HOST_STATUS_STYLES[normalized];
  return {
    status: normalized,
    labelKey: SSH_HOST_STATUS_LABEL_KEYS[normalized],
    tone: style.tone,
    dotClass: style.dotClass,
    textClass: style.textClass,
    pulse: style.pulse,
    hintKey: style.hintKey,
  };
}

/**
 * 按主机聚合的会话状态：`hostId → botId → status`。只收 Bot 会话事件；
 * 设置页测试连接（`botId:null`）是探针，不进库存状态（见
 * {@link mergeSshHostStatusEvent}）。
 */
export type SshHostStatusSessions = Readonly<
  Record<string, Readonly<Record<string, SshHostStatus>>>
>;

/**
 * 合并一条 `ssh.host_status` 事件（只替换该主机该 Bot 会话的状态，不改其它主机 /
 * Bot）。`botId:null` 是设置页的一次性测试连接（probe）：**忽略**，否则测试成功
 * 留下一条永久的 `ready`，徽标会一直显示「已连接」而实际没有任何 Bot 会话——core
 * 的 `SshBroker.statusOf` 同样不让 probe 污染库存状态。测试结果由测试面板自己展示。
 */
export function mergeSshHostStatusEvent(
  previous: SshHostStatusSessions,
  event: Pick<SshHostStatusPayload, 'botId' | 'hostId' | 'status'>,
): SshHostStatusSessions {
  if (event.botId === null) return previous;
  const sessions = previous[event.hostId] ?? {};
  return {
    ...previous,
    [event.hostId]: { ...sessions, [event.botId]: event.status },
  };
}

/**
 * 状态优先级：ready 最高（与 core `statusOf` 一致），其次进行中的最靠后阶段，
 * 再次失败态（最需要用户注意的在前），全部 disconnected 才算未连接。
 */
const SSH_HOST_STATUS_PRIORITY: readonly SshHostStatus[] = [
  'ready',
  'authenticating',
  'verifying_host_key',
  'connecting',
  'host_key_mismatch',
  'auth_failed',
  'forbidden',
  'unverified',
  'error',
];

/** 一个主机所有已知会话状态的聚合；没有会话状态时返回 null（调用方回退快照）。 */
export function aggregateSshHostStatus(statuses: readonly SshHostStatus[]): SshHostStatus | null {
  if (statuses.length === 0) return null;
  const present = new Set(statuses);
  for (const status of SSH_HOST_STATUS_PRIORITY) {
    if (present.has(status)) return status;
  }
  return 'disconnected';
}

/**
 * 展示状态：有实时事件时按会话聚合，否则用 `ssh.hosts.list` 快照（快照只区分
 * ready / disconnected）。`sessions` 为空对象 / undefined 都回退快照。
 */
export function sshHostDisplayStatus(
  snapshot: SshHostStatus,
  sessions: Readonly<Record<string, SshHostStatus>> | undefined,
): SshHostStatus {
  return aggregateSshHostStatus(Object.values(sessions ?? {})) ?? snapshot;
}

// --- D152：审计入口 ------------------------------------------------------------
//
// 桌面当前没有独立的审计查看页（audit_log 只由 core 持久化）；SSH 主机的授权
// 列表在编辑页逐条展示 / 撤销，审计说明给出筛选前缀，便于用户 / 诊断时定位。
// 这里只提供纯判定，不新造审计列表页面。

/** SSH 审计 action 前缀（`ssh_host_*` / `ssh_exec` / `ssh_grant_*` / `ssh_fence_denied` …）。 */
export const SSH_AUDIT_ACTION_PREFIX = 'ssh_';

/** 该审计 action 是否属于 SSH 运维（设计 65 §11.1）。 */
export function isSshAuditAction(action: string): boolean {
  return action.startsWith(SSH_AUDIT_ACTION_PREFIX);
}
