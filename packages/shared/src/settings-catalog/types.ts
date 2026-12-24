import { z } from 'zod';

/**
 * 设置目录的条目形态（todo/conversational-app-setup.md §4.1）。纯数据：core 的适配器、
 * 三个 Bot 工具、渲染层的 `SettingCard` 与覆盖率测试都读这一份，不做第二份清单。
 */

/** 分组：`settings_search` 无 query 时按组给就绪概况（§5.2）。 */
export const settingGroupSchema = z.enum([
  'models',
  'search',
  'connections',
  'mcp',
  'mail',
  'agents',
  'bot',
  'skills',
  'schedules',
  'profile',
  'browser',
  'computer',
  'power',
  'project',
  'workdir',
  'hardware',
  'general',
  'background',
  'unattended',
  'environment',
  'developer',
  'diagnostics',
  'remote',
  'plugins',
]);
export type SettingGroup = z.infer<typeof settingGroupSchema>;

/** 作用范围：全局 / 某个 Bot / 某个项目组 / 某个工作目录。 */
export const settingScopeSchema = z.enum(['global', 'bot', 'project', 'workdir']);
export type SettingScope = z.infer<typeof settingScopeSchema>;

/**
 * 值存在哪一侧：`core` = core 能读写；`renderer` = 只在渲染层 localStorage（主题、语言、
 * 麦克风……），core 读不到也写不了——`settings_read` 报「状态未知（只在本机界面可见）」，
 * 只能出卡，档位最多 confirm（§5.3 第 6 条）。
 */
export const settingOwnerSchema = z.enum(['core', 'renderer']);
export type SettingOwner = z.infer<typeof settingOwnerSchema>;

/**
 * 修改档位（§三）：
 * - `direct`：宿主立即执行 → 回执卡（可撤销）；只允许 `DIRECT_ITEM_IDS` 里的条目；
 * - `confirm`：预填卡，「应用 / 不用了」；
 * - `form`：待填卡，敏感字段由用户自己填，Bot 只能预填非敏感字段；
 * - `user-only`：安全开关卡，Bot 可以出卡但宿主不采用 `values`；
 * - `link`：跳转卡，「在设置中打开」深链到对应锚点。
 *
 * 严格程度按此顺序递增（`SETTING_WRITE_MODE_ORDER`）；宿主裁定只会往后收紧。
 */
export const settingWriteModeSchema = z.enum(['direct', 'confirm', 'form', 'user-only', 'link']);
export type SettingWriteMode = z.infer<typeof settingWriteModeSchema>;
export const SETTING_WRITE_MODE_ORDER: readonly SettingWriteMode[] = settingWriteModeSchema.options;

/** 字段类型。`secret` / `oauth` / `account` 是敏感类型：只能由用户在卡片里填，永不经模型。 */
export const settingFieldTypeSchema = z.enum([
  'text',
  'number',
  'select',
  'toggle',
  'model',
  'secret',
  'oauth',
  'account',
]);
export type SettingFieldType = z.infer<typeof settingFieldTypeSchema>;

/** 敏感字段类型（§七）：`settings_change` 的 `values` 带上即拒绝，`settings_read` 只回「已配置 / 未配置」。 */
export const SENSITIVE_FIELD_TYPES: ReadonlySet<SettingFieldType> = new Set([
  'secret',
  'oauth',
  'account',
]);

/**
 * 可选值来源：`static` 直接写在目录里；其余由 core 适配器在 `settings_read` 时现取
 * （≤30 个，§5.2），例如「已配置 Key 的厂商下的对话模型」。
 */
export const settingOptionSourceSchema = z.enum([
  'static',
  'chat-models',
  'capability-models',
  'providers',
  'websearch-providers',
  'app-catalog',
  'connections',
  'mcp-servers',
  'mcp-instance-plugins',
  'mcp-instances',
  'mail-plugins',
  'mail-accounts',
  'agents',
  'agent-models',
  'skills',
  'browser-profiles',
  'bots',
  'microphones',
  'cameras',
  'languages',
]);
export type SettingOptionSource = z.infer<typeof settingOptionSourceSchema>;

export const settingOptionSchema = z.object({ value: z.string(), label: z.string() });
export type SettingOption = z.infer<typeof settingOptionSchema>;

export const settingFieldSpecSchema = z
  .object({
    /** 字段名：`values` / `proposed` / `before` 的键。 */
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
    label: z.string().min(1),
    type: settingFieldTypeSchema,
    /** 敏感：敏感类型恒为 true；非敏感类型也可显式标记（如 Bot 预填也不采用的字段）。 */
    sensitive: z.boolean(),
    options: settingOptionSourceSchema.optional(),
    /** `options = 'static'` 时的可选值。 */
    staticOptions: z.array(settingOptionSchema).optional(),
    /** 多选（数组值）。 */
    multiple: z.boolean().optional(),
    /** number 字段的取值范围 / 步长（设置页与卡片共用，不做静默夹取）。 */
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().positive().optional(),
    /** 数字 / 开关控件的缺省值（没有存值时使用；缺省按 min / false）。 */
    defaultValue: z.number().optional(),
    hint: z.string().optional(),
    /**
     * 这个字段写到设置存储的哪个点路径（`store.kind = 'settings'` 时）；缺省 = 字段名。
     * 通用渲染（FieldEditorCard）与通用标量适配器按它读写，如 `workbenchEnabled`、
     * `taskLoop.idleWarnAfter`。
     */
    path: z.string().min(1).optional(),
    /**
     * 静态下拉的呈现方式：`select`（缺省）= 下拉菜单；`pill` = 药丸形分段切换。
     * 只影响渲染，不影响读写与选项校验；只能用于 `type: 'select'` + `options: 'static'`。
     */
    presentation: z.enum(['select', 'pill']).optional(),
  })
  .superRefine((field, ctx) => {
    if (field.presentation !== 'pill') return;
    if (field.type === 'select' && field.options === 'static') return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['presentation'],
      message: 'presentation: pill 只能用于静态下拉字段（type: select + options: static）',
    });
  });
export type SettingFieldSpec = z.infer<typeof settingFieldSpecSchema>;

/**
 * 已有专门工具的项（§4.1 / §5.2）：`settings_read` 告诉 Bot 改用哪个工具，`settings_change`
 * 只回「请改用某工具」，不代为调用——各工具自己的门控与审批不被绕过。
 */
export const settingWriteViaSchema = z.union([
  z.literal('catalog'),
  z.object({ tool: z.string().min(1) }),
]);
export type SettingWriteVia = z.infer<typeof settingWriteViaSchema>;

export const settingWriteSpecSchema = z.object({
  /** 这一项最宽松能到哪一档；宿主还会按上下文再收紧（§5.3，`effectiveMode`）。 */
  maxMode: settingWriteModeSchema,
  via: settingWriteViaSchema,
  /**
   * 这一项能放宽权限或安全边界（新增授权、MCP、网络放开……）：永不 direct（§5.3 第 5 条）。
   */
  widensPermission: z.boolean(),
  /**
   * 具体某次修改是放宽方向时的档位（如 Bot 网络策略放开 → `user-only`）。放宽与否由 core
   * 适配器按旧值 → 新值判定后经 `SettingModeContext.valuesWiden` 传入；未知按放宽处理。
   */
  wideningMode: z.literal('user-only').optional(),
});
export type SettingWriteSpec = z.infer<typeof settingWriteSpecSchema>;

/**
 * 卡片组件键（渲染层 `CardKey → Svelte 组件` 映射，§4.1）。只登记已有嵌入组件的键；
 * P1 组件化一个，就在这里加一个键并把条目的 `card` 从 null 改过来。
 */
export const CARD_KEYS = [
  /** 新建 `DefaultModelsCard`（包住 `ModelSelectField` 并自带保存）。 */
  'default-models',
  /** `ProviderSetupForm`。 */
  'provider-setup',
  /** `CapabilityModelSection`（按条目的能力分发）。 */
  'capability-model',
  /** `WebSearchSection`。 */
  'web-search',
  /** `ConnectAppPanel`。 */
  'connect-app',
  /** `MailAccountAddForm`。 */
  'mail-account',
  /** `MailPluginCard`（选邮件插件 / 插件配置 / 交给这个 Bot）。 */
  'mail-plugin',
  /** `MailMailboxCard`（已配置邮箱的绑定 / 暂停）。 */
  'mail-mailbox',
  /** `AgentCard`。 */
  'agent',
  /** Bot 模型片段卡（自带 `bots.update`）。 */
  'bot-model',
  /** Bot 配置其余片段（浏览器资料 / 网络 / MCP / 连接 / 任务引擎）。 */
  'bot-config',
  /** 这个 Bot 的技能启停。 */
  'bot-skills',
  /** 本机技能（`~/.agents/skills` 等）：启停 + 可见 Bot + 更新（`LocalSkillsCard`）。 */
  'local-skills',
  /** `SensorCard{kind}`。 */
  'sensor',
  /** 目录字段编辑（审查模型、并发、默认智能体、开机启动）。 */
  'field-editor',
  /** `EmbeddingSection`。 */
  'embedding',
  /** `AppearanceSection`（主题 / 语言，渲染层拥有）。 */
  'appearance',
  /** `UnattendedSection` 的开启 / 关闭。 */
  'unattended',
  /** 污点防护开关（`UnattendedSection` 的对应行）。 */
  'taint-guard',
  /** 项目名称（项目详情页概览的标题输入，设置卡走 `ProjectTitleCard` 内嵌）。 */
  'project-title',
  /** 项目成员（详情页成员分区；卡片组件自己调 projects RPC）。 */
  'project-members',
  /** 项目目标（详情页概览的目标输入，设置卡走 `ProjectGoalCard` 内嵌）。 */
  'project-goal',
  /** 项目负责人（详情页成员分区，设置卡走 `ProjectLeadCard` 内嵌）。 */
  'project-lead',
  /** 工作目录保护规则 / 放行端口（`WorkdirSettingsDialog`，user-only，组件自己保存）。 */
  'workdir-settings',
  /** 一条连接工具的策略（`AppConnectionDetail` 片段；组件自己 `setToolPolicy`）。 */
  'tool-policy',
  /** 一个已安装 MCP 服务的启用开关（`McpSection` 片段；组件自己 `settings.update`）。 */
  'mcp-servers',
  /** 插件工具服务实例（`McpInstanceCard`：新建 / 编辑 + 授权给本 Bot；组件自己 `plugins.instances.*`）。 */
  'mcp-instance',
  /** 新建共享浏览器资料（`BrowserProfilesSection` 的名称和「新建」；重命名 / 清除 / 删除留在设置页）。 */
  'browser-profiles',
  /** 真实浏览器可选驱动（`BrowserRealSection`：开关 / 允许域名 / 配对 / 风险提示）。 */
  'browser-real',
  /** 工具链（`EnvironmentSection`：已安装列表、重新检测、失败项重装；卸载留在设置页）。 */
  'environment-toolchains',
  /** 沙箱（`SandboxSection`：状态、重新检测、准备向导；向导页本身不嵌进卡片）。 */
  'environment-sandbox',
  /** 命令白名单（`AllowlistSection`：添加、启停、风险提示；恢复默认留在设置页）。 */
  'environment-allowlist',
  /** 远程遥控设备管理（`RemoteDevicesCard`：开关、中转状态、配对设备列表与撤销）。 */
  'remote-devices',
] as const;
export const cardKeySchema = z.enum(CARD_KEYS);
export type CardKey = z.infer<typeof cardKeySchema>;

/**
 * 深链落点：
 * - `settings`：`shell.openSettings(section, anchor)`，section 是设置弹框分区 id；
 * - `extension-center`：`openExtensionCenter(section)`，section 是扩展中心页签；
 * - `bot-panel`：右栏 Bot 详情，section 是页签 value；
 * - `project-detail`：项目详情页（内容区页面，不是对话框；section ∈ `PROJECT_DETAIL_SECTIONS`）；
 * - `workdir-dialog`：工作目录设置对话框（section 固定为对话框名）。
 * anchor 是 `data-settings-anchor` 的值；缺省 = 只到分区。
 */
export const settingSurfaceSchema = z.enum([
  'settings',
  'extension-center',
  'bot-panel',
  'project-detail',
  'workdir-dialog',
]);
export type SettingSurface = z.infer<typeof settingSurfaceSchema>;

export const settingDeepLinkSchema = z.object({
  surface: settingSurfaceSchema,
  section: z.string().min(1),
  anchor: z.string().min(1).optional(),
});
export type SettingDeepLink = z.infer<typeof settingDeepLinkSchema>;

/**
 * 值存在哪里（core 适配器读写、`settings.changed` 映射用）：
 * - `settings`：`settingsSchema` 里的点路径（`capabilityModels.tts`）；
 * - `bot`：`BotProfile` 里的点路径（`runtime.model`）；
 * - `service`：只经专用 RPC 写（`unattended.enable`、`projects.update`……）；
 * - `renderer`：渲染层 localStorage；`none`：只读 / 只经专门工具。
 */
export const settingStoreSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('settings'),
    paths: z.array(z.string().min(1)).min(1),
    /**
     * 显式声明这一条走 core 的通用标量适配器（`genericSettingsAdapter`）：只支持
     * 非敏感、单值的顶层标量字段（boolean / string / number / 静态下拉），字段用
     * `fields[].path` 指到 settings 顶层键。复杂对象、写后副作用、放宽类条目必须写
     * 自定义适配器（contributions 覆盖测试强制闭合）。
     */
    generic: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('bot'), paths: z.array(z.string().min(1)).min(1) }),
  z.object({ kind: z.literal('service'), methods: z.array(z.string().min(1)).min(1) }),
  z.object({ kind: z.literal('renderer') }),
  z.object({ kind: z.literal('none') }),
]);
export type SettingStore = z.infer<typeof settingStoreSchema>;

/** 稳定 id：`组.名字`，小写短横线（如 `models.default-main`、`capability.tts`）。 */
export const SETTING_ITEM_ID_PATTERN = /^[a-z]+(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;

export const settingItemSchema = z.object({
  id: z.string().regex(SETTING_ITEM_ID_PATTERN),
  group: settingGroupSchema,
  title: z.string().min(1),
  /** 一句人话：它决定什么。 */
  summary: z.string().min(1),
  /** 它让 Bot 能做什么（供搜索与「检查能力」）。 */
  enables: z.array(z.string().min(1)),
  keywords: z.array(z.string().min(1)),
  scope: settingScopeSchema,
  owner: settingOwnerSchema,
  fields: z.array(settingFieldSpecSchema),
  write: settingWriteSpecSchema,
  /** 渲染层组件键；null = 暂无内嵌组件，只能出 link（`effectiveMode` 兜底）。 */
  card: cardKeySchema.nullable(),
  deepLink: settingDeepLinkSchema,
  store: settingStoreSchema,
  /** 只读项（诊断 / 用量）：只给概要与跳转卡，不可写。 */
  readOnly: z.boolean(),
});
export type SettingItem = z.infer<typeof settingItemSchema>;
