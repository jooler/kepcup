import type {
  AppAuthReason,
  AppFlowLogEntry,
  CapabilityModelKey,
  FetchedProviderModel,
  OAuthClientView,
  McpToolRisksOutput,
  ModelCapability,
  OnboardingStatePatch,
  ProviderApi,
  ProviderInfo,
  SandboxStatusOutput,
  Settings,
  SettingsChangedPayload,
  WebSearchKeyState,
} from '@kepcup/shared';
import { chatModelOptions } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import { teamContext } from '$lib/features/team/team-context.svelte';
import { t } from '$lib/i18n';

export interface ModelOption {
  ref: string;
  label: string;
}

/** `mcp.test` 的结果（shared `mcpTestOutputSchema`）。 */
export interface McpTestResult {
  tools: string[];
  missingSecrets: string[];
  /** D73：OAuth server 未连接 / 授权失效时 tools 为空并带原因。 */
  needsAuth?: AppAuthReason;
  message?: string;
  /** D73 P1：测试时看到的工具定义哈希，保存后交给 `apps.tools.approveAfterTest`。 */
  toolHashes?: Record<string, string>;
}

class SettingsState {
  settings = $state<Settings | null>(null);
  providers = $state<ProviderInfo[]>([]);
  /** 三个检索供应商的 Key 池状态（`websearch.keys`：掩码 + 标注，明文永不出 core）。 */
  searchKeys = $state<WebSearchKeyState[]>([]);
  sandboxStatus = $state<SandboxStatusOutput | null>(null);
  /**
   * 最近一次 `settings.changed` 的条目（todo/conversational-app-setup.md §4.1「广播」）与序号：
   * 对话内的 link 设置卡据此把自己标成 applied（同一批变化只认一次，见 `changeSeq`）。
   */
  lastChangedItemIds = $state<readonly string[]>([]);
  changeSeq = $state(0);
  #started = false;

  /**
   * 对话模型的选项（仅已配置 key 的厂商；无 key 的模型永远不会应答）。
   * 厂商 / 自定义条目只登记对话模型——其余能力在 capabilityModels 按能力
   * 各自配置，不产生这里的选择项。
   */
  get availableModelOptions(): ModelOption[] {
    // 与 core 的 D88 移交可用模型列表同源（shared chatModelOptions）。
    return chatModelOptions(this.providers);
  }

  /**
   * 订阅 `settings.changed`：条目被写入（设置卡应用、Bot 直改、撤销、设置页保存）后重新拉取
   * 快照——设置页各分区直接读 `settings` / `providers`，打开着的设置弹框随之刷新。
   */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('settings.changed', (payload) => {
      void this.handleChanged(payload as SettingsChangedPayload);
    });
  }

  /** `settings.changed` 的处理（单测直接调用）：记下变化条目，再刷新快照。 */
  async handleChanged(payload: SettingsChangedPayload): Promise<void> {
    this.lastChangedItemIds = [...payload.itemIds];
    this.changeSeq += 1;
    // 未加载过快照（启动早期）不抢先拉：App 启动流程会整体 refresh。
    if (this.settings === null) return;
    await this.refresh().catch(() => undefined);
  }

  /**
   * 能力是否已配置（供应商实例 + 模型 + Key），输入组件语音按钮等入口的预检
   * （docs/design/26-voice-input.md）。settings 快照未加载时放行——core 侧
   * 的 CAPABILITY_NOT_CONFIGURED 错误兜底出设置卡。
   */
  isCapabilityReady(capability: CapabilityModelKey): boolean {
    const settings = this.settings;
    if (!settings) return true;
    const config = settings.capabilityModels[capability];
    if (!config) return false;
    return this.providers.find((provider) => provider.id === config.provider)?.hasKey ?? false;
  }

  /**
   * 用户显示名（个人资料里设置的名称；未设置时回退本地用户占位）。字段取值按
   * 缺失处理：core 侧尚未重启（旧快照没有这个键）时也不能抛错。
   * 团队上下文（web 团队端点）优先服务端成员显示名——web 的个人资料称呼就是
   * 服务端身份字段（team.member.updateSelf），本机 settings 快照来自服务器
   * 投影、没有成员概念。桌面端点行为不变（本机设置为事实源）。
   */
  get userDisplayName(): string {
    if (teamContext.active) {
      const teamName = teamContext.member?.displayName;
      if (typeof teamName === 'string' && teamName.trim().length > 0) return teamName.trim();
    }
    const name = this.settings?.userProfileName;
    return typeof name === 'string' && name.trim().length > 0 ? name.trim() : t('sidebar.userName');
  }

  async refresh(): Promise<void> {
    const settingsPromise = core.call('settings.get') as Promise<Settings>;
    // 团队端点（member 视图）：providers.list 是 admin plane——T4 方法策略拒绝，
    // 不发起调用（旧实现无脑并发调用，boot 期 403 成 unhandled rejection）。
    // 用 endpointIsTeam 而非 active：active 要等 team.bootstrap 成功才翻转，与
    // 本方法在 App 首屏并行竞速，boot 期读到 false 会漏判。成员的 hasKey 无从
    // 判断，按无 key 处理；settings.get 投影仍带 modelProviders 的名称与模型
    // 清单（baseUrl 已剥离），模型选择器不受影响。
    const providersPromise: Promise<ProviderInfo[]> = teamContext.endpointIsTeam
      ? Promise.resolve([])
      : (core.call('providers.list') as Promise<{ providers: ProviderInfo[] }>).then(
          (result) => result.providers,
        );
    // websearch.* 在团队端也是 admin plane（METHOD_POLICY deny），成员端同 providers.list 不发起。
    const searchKeysPromise: Promise<WebSearchKeyState[]> = teamContext.endpointIsTeam
      ? Promise.resolve([])
      : (core.call('websearch.keys') as Promise<{ providers?: WebSearchKeyState[] }>).then(
          (result) => result.providers ?? [],
        );
    const [settings, providers, searchKeys] = await Promise.all([
      settingsPromise,
      providersPromise,
      searchKeysPromise,
    ]);
    this.settings = settings;
    this.providers = providers;
    this.searchKeys = searchKeys;
  }

  /** 只刷新检索 Key 池预览（增 / 删 / 标注 / 启停后）。 */
  async refreshSearchKeys(): Promise<void> {
    if (teamContext.endpointIsTeam) return;
    const result = (await core.call('websearch.keys')) as { providers?: WebSearchKeyState[] };
    this.searchKeys = result.providers ?? [];
  }

  async refreshSandbox(probe = false): Promise<void> {
    this.sandboxStatus = (await core.call('sandbox.status', { probe })) as SandboxStatusOutput;
  }

  /**
   * 保存一份设置补丁。`base` 是补丁出发时的快照（缺省 = 调用这一刻的本地快照）：core 按补丁里的
   * 顶层键与最新设置三方合并——补丁没改的字段保留最新值，所以本地快照过期（Bot 刚直改了默认模型、
   * 设置卡刚写过、别处刚加了 MCP 服务）时，这次保存不会把它们覆盖回去（D89 审查修复）。表单若
   * 持有更早的草稿，应传入它自己出发时的快照。
   */
  async update(patch: Partial<Settings>, base: Settings | null = this.settings): Promise<Settings> {
    // 调用方常直接引用 settings $state 里的嵌套对象（如 modelProviders），
    // Svelte 代理无法过 MessagePort 的结构化克隆——统一在此快照成纯对象。
    const plain = $state.snapshot(patch) as Record<string, unknown>;
    const from = base === null ? null : ($state.snapshot(base) as Record<string, unknown>);
    const baseKeys =
      from === null
        ? []
        : Object.keys(plain).filter((key) => Object.hasOwn(from, key) && key !== 'base');
    const next = (await core.call('settings.update', {
      ...plain,
      ...(from !== null && baseKeys.length > 0
        ? { base: Object.fromEntries(baseKeys.map((key) => [key, from[key]])) }
        : {}),
    })) as Settings;
    this.settings = next;
    return next;
  }

  /**
   * P13 任务 4: partial onboarding patch — merged with the current state on
   * the renderer side so the RPC (which takes a partial patch too) never
   * carries a half-erased wizard state.
   */
  async updateOnboarding(patch: OnboardingStatePatch): Promise<Settings> {
    const base = this.settings?.onboarding ?? {
      completed: false,
      modelConfigured: false,
    };
    return this.update({ onboarding: { ...base, ...patch } });
  }

  async setKey(provider: string, key: string): Promise<void> {
    await core.call('providers.setKey', { provider, key });
    await this.refresh();
  }

  /** 追加一个 Key（多 Key 轮询）；刷新后 providers.list 带上新的掩码预览。 */
  async addKey(provider: string, key: string): Promise<void> {
    await core.call('providers.addKey', { provider, key });
    await this.refresh();
  }

  async removeKeyAt(provider: string, index: number): Promise<void> {
    await core.call('providers.removeKeyAt', { provider, index });
    await this.refresh();
  }

  /** 更新单个 Key 的标注：别名（空串清除）与启停；刷新后 providers.list 带上新值。 */
  async setKeyMeta(
    provider: string,
    index: number,
    patch: { alias?: string; enabled?: boolean },
  ): Promise<void> {
    await core.call('providers.setKeyMeta', {
      provider,
      index,
      ...(patch.alias !== undefined ? { alias: patch.alias } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    });
    await this.refresh();
  }

  async removeKey(provider: string): Promise<void> {
    await core.call('providers.removeKey', { provider });
    await this.refresh();
  }

  /**
   * Resolves through AppError.code on failure (PROVIDER_AUTH_FAILED etc.).
   * capability 缺省 = 对话探测；传入后路由到该能力的接口探测
   * （语音一次最小生成/转写，向量一次 embed）。
   * key 非空时未保存先测（服务端只用入参探测、不落库）；缺省用已存 key。
   */
  async test(
    provider: string,
    model?: string,
    capability?: ModelCapability,
    key?: string,
  ): Promise<void> {
    await core.call('providers.test', {
      provider,
      ...(model !== undefined ? { model } : {}),
      ...(capability !== undefined ? { capability } : {}),
      ...(key !== undefined && key.length > 0 ? { keyOverride: key } : {}),
    });
  }

  /**
   * 只测某一条已存 Key（`providers.list` 的 `keyPreviews` 下标）：core 从密钥
   * 表解析该条明文作为本次探测的覆盖值，不轮换、不落库；停用的 Key 也可显式
   * 测试。探测路由与 `test` 相同（对话或按能力配置）。
   */
  async testKey(provider: string, index: number): Promise<void> {
    await core.call('providers.test', { provider, keyIndex: index });
  }

  /**
   * 拉取供应商可用模型列表（设置页「获取模型」）：详情页传 provider（core 从
   * secrets 解析已存 Key），新增表单传 keyOverride（未保存的 Key 直接探测，
   * 与 test 同一取向）；keyOverride 为空串时省略（本地服务匿名拉取）。
   */
  async fetchModels(input: {
    provider?: string;
    baseUrl: string;
    api: ProviderApi;
    keyOverride?: string;
  }): Promise<FetchedProviderModel[]> {
    const { keyOverride, ...rest } = input;
    const out = (await core.call('providers.fetchModels', {
      ...rest,
      ...(keyOverride !== undefined && keyOverride.length > 0 ? { keyOverride } : {}),
    })) as { models: FetchedProviderModel[] };
    return out.models;
  }

  // --- 联网检索（docs/design/21-web-search.md） ------------------------------

  /** 整体替换为单个 Key（标注重置）；追加用 addSearchKey。 */
  async setSearchKey(provider: string, key: string): Promise<void> {
    await core.call('websearch.setKey', { provider, key });
    await this.refreshSearchKeys();
  }

  /** 追加一个 Key（多 Key 轮询）；刷新后 websearch.keys 带上新的掩码预览。 */
  async addSearchKey(provider: string, key: string): Promise<void> {
    await core.call('websearch.addKey', { provider, key });
    await this.refreshSearchKeys();
  }

  async removeSearchKeyAt(provider: string, index: number): Promise<void> {
    await core.call('websearch.removeKeyAt', { provider, index });
    await this.refreshSearchKeys();
  }

  /** 更新单个检索 Key 的标注：别名（空串清除）与启停。 */
  async setSearchKeyMeta(
    provider: string,
    index: number,
    patch: { alias?: string; enabled?: boolean },
  ): Promise<void> {
    await core.call('websearch.setKeyMeta', {
      provider,
      index,
      ...(patch.alias !== undefined ? { alias: patch.alias } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    });
    await this.refreshSearchKeys();
  }

  async removeSearchKey(provider: string): Promise<void> {
    await core.call('websearch.removeKey', { provider });
    await this.refreshSearchKeys();
  }

  // --- MCP（D65）------------------------------------------------------------

  /** MCP 密钥只写不读：值落 secrets 表，settings 里只留占位符。 */
  async setMcpSecret(
    serverId: string,
    kind: 'env' | 'header',
    name: string,
    value: string,
  ): Promise<void> {
    await core.call('mcp.setSecret', { serverId, kind, name, value });
  }

  async removeMcpSecret(serverId: string, kind: 'env' | 'header', name: string): Promise<void> {
    await core.call('mcp.removeSecret', { serverId, kind, name });
  }

  /**
   * D73：显式删除自定义 MCP server——core 一并删除 settings 条目并清理其
   * `mcp:{id}:*` 密钥、令牌与连接行（不再靠 `settings.update` 的整体差集，陈旧
   * 快照会误删，也不会泄漏密钥）。完成后刷新本地快照。
   */
  async removeMcpServer(serverId: string): Promise<void> {
    await core.call('mcp.removeServer', { serverId });
    await this.refresh();
  }

  /**
   * MCP server 连接测试（设置页「测试连接」）：连接并列出工具名。
   * secretValues 为表单草稿里新输入、尚未落 secrets 表的密钥值（仅本次测试生效）。
   */
  async testMcp(
    server: {
      id: string;
      name: string;
      transport: 'stdio' | 'http' | 'sse';
      command?: string | undefined;
      args?: string[] | undefined;
      env?: Record<string, string> | undefined;
      url?: string | undefined;
      headers?: Record<string, string> | undefined;
      enabled: boolean;
      autoApprove: boolean;
    },
    secretValues?: { env?: Record<string, string>; header?: Record<string, string> },
  ): Promise<McpTestResult> {
    return core.call('mcp.test', {
      server,
      ...(secretValues !== undefined ? { secretValues } : {}),
    }) as Promise<McpTestResult>;
  }

  /**
   * W5：已保存 server 的工具风险档（设置页逐工具策略）。连接失败时 error 有值，
   * tools 里仍有已配置但当前未列出的工具（missing）。
   */
  async mcpToolRisks(serverId: string): Promise<McpToolRisksOutput> {
    return (await core.call('mcp.toolRisks', { serverId })) as McpToolRisksOutput;
  }

  // --- 连接应用 P2：MCP 调试 / BYO OAuth 客户端（D73 §6.4 / §6.6）-----------------
  // `settings.apps.developerMode` 是 core 保留的遗留字段，界面不再读写。

  /** 原始工具定义（含 annotations / inputSchema）。 */
  async rawMcpTools(serverId: string): Promise<Array<Record<string, unknown>>> {
    const out = (await core.call('mcp.rawTools', { serverId })) as {
      tools: Array<Record<string, unknown>>;
    };
    return out.tools;
  }

  /** 手动刷新工具：丢弃缓存并重新列出（工具锁定照常生效，新增 / 变化的工具待复核）。 */
  async refreshMcpTools(serverId: string): Promise<Array<Record<string, unknown>>> {
    const out = (await core.call('mcp.refreshTools', { serverId })) as {
      tools: Array<Record<string, unknown>>;
    };
    return out.tools;
  }

  /** 授权流程事件日志（脱敏，进程内）。 */
  async flowLog(serverId: string): Promise<AppFlowLogEntry[]> {
    const out = (await core.call('apps.flowLog', { serverId })) as { entries: AppFlowLogEntry[] };
    return out.entries;
  }

  async listOauthClients(): Promise<OAuthClientView[]> {
    const out = (await core.call('apps.oauthClients.list')) as { clients: OAuthClientView[] };
    return out.clients;
  }

  /** secret 只写不读；调用后调用方应立刻清空输入。 */
  async setOauthClient(input: {
    issuer: string;
    clientId: string;
    clientSecret?: string;
  }): Promise<void> {
    await core.call('apps.oauthClients.set', input);
  }

  async removeOauthClient(issuer: string): Promise<void> {
    await core.call('apps.oauthClients.remove', { issuer });
  }

  /** 检索供应商连通性测试：入参 key 优先（未保存前先测），keyIndex 只测该条已存 Key。 */
  async testSearch(
    provider: string,
    key?: string,
    keyIndex?: number,
  ): Promise<{ ok: boolean; resultCount?: number; elapsedMs?: number; error: string | null }> {
    return (await core.call('websearch.test', {
      provider,
      ...(key !== undefined && key.length > 0 ? { key } : {}),
      ...(keyIndex !== undefined ? { keyIndex } : {}),
    })) as { ok: boolean; resultCount?: number; elapsedMs?: number; error: string | null };
  }
}

export const settingsStore = new SettingsState();
