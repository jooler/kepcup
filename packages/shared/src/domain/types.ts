import { z } from 'zod';
import {
  BOT_HOME_ENTRY_LIST_MAX,
  MCP_TOOLS_PER_SERVER_OVERRIDE_MAX,
  SSH_COMMAND_MAX_CHARS,
  SSH_EXEC_MAX_TIMEOUT_MS,
  SSH_MAX_JUMP_DEPTH,
  TASK_CONCURRENCY_GLOBAL,
  TASK_CONCURRENCY_MAX,
  TASK_CONCURRENCY_MIN,
  TASK_CONCURRENCY_PER_CONVERSATION,
} from '../constants.js';
import { botKindSchema } from './bot-kind.js';
import {
  dashscopeRegionSchema,
  dashscopeWorkspaceIdSchema,
  getProviderTemplate,
  isVendorId,
  providerApiSchema,
  templatePresetInputs,
  vendorIdSchema,
  VENDOR_DESCRIPTORS,
  type ModelCapability,
  type ProviderTemplate,
  type VendorId,
} from './vendors.js';
import {
  isChatModel,
  migrateLegacyModel,
  modelIoIssues,
  MODEL_INPUT_VALUES,
  MODEL_OUTPUT_VALUES,
  type DecisionApi,
  type ModelInput,
  type ModelOutput,
} from './model-io.js';
import { AppError } from '../errors.js';
import { agentPermissionTierSchema, agentVersionSchema } from './agent-catalog.js';
import { agentSetupReasonSchema } from './agent-status.js';
import { appUiCardSchema } from './apps-ui.js';
import { widgetCardSchema } from './widgets-ui.js';
import { presentCardSchema } from './present.js';
import { SHARE_INTAKE_ID_PATTERN } from './share.js';
import { DEFAULT_RELAY_URL, relayEndpointSchema } from './remote.js';
import { collabClientRefSchema } from './collab.js';
import { askUserFieldSchema, askUserModeSchema } from './ask-user.js';
import {
  settingCardContentSchema,
  settingCardResolvedSchema,
  settingValuesSchema,
} from '../settings-catalog/cards.js';

/**
 * Domain types for P01 (docs/design/03-bot.md Profile, docs/design/01-conversation.md
 * message model). Schemas validate RPC boundaries and on-disk JSON columns.
 */

// ---------------------------------------------------------------------------
// Bot profile
// ---------------------------------------------------------------------------

export const botIdentitySchema = z.object({
  // min(1) is enforced at create/update time; deleted placeholder rows keep
  // an empty name with a valid (empty) profile.
  name: z.string().max(50),
  avatar: z.string().optional(),
  bio: z.string().max(500).default(''),
});

export const botPersonaSchema = z.object({
  personality: z.string().max(2000).default(''),
  tone: z.string().max(1000).default(''),
  style: z.string().max(1000).default(''),
  values: z.string().max(1000).default(''),
  sample_dialogues: z.string().max(4000).default(''),
});

export const botRoleSchema = z.object({
  expertise: z.string().max(1000).default(''),
  responsibilities: z.string().max(1000).default(''),
});

/** Sandbox network mode for sandboxed commands (docs/design/10-sandbox.md "网络"). */
export const networkPolicySchema = z.enum(['none', 'allowlist', 'open']);
export type NetworkPolicyMode = z.infer<typeof networkPolicySchema>;

/**
 * D124 能力模型插件（docs/design/60-capability-model-plugins.md §3）：Bot 运行时启用的
 * 模型条目引用——软引用（`plugin` = 插件 id，`entry` = 清单条目 id），无外键、无迁移。
 * 插件卸载后残留引用由解析侧静默跳过（与 `plugin_ids` 现状一致）。
 */
export const capabilityEntryRefSchema = z.strictObject({
  plugin: z.string().min(1),
  entry: z.string().min(1),
});
export type CapabilityEntryRef = z.infer<typeof capabilityEntryRefSchema>;

export const botRuntimeSchema = z.object({
  /** Main model ref; empty means "use the settings default". */
  model: z.string().default(''),
  /** Light model ref; empty means "use the settings default". */
  light_model: z.string().default(''),
  /** Network mode of sandboxed commands; intranet/metadata/loopback are always denied. */
  network_policy: networkPolicySchema.default('open'),
  /** Domains reachable in `allowlist` mode (ignored by the other modes). */
  network_allowlist: z.array(z.string().max(255)).default([]),
  /**
   * 该 Bot 启用的 MCP server 子集（docs/design/23-mcp-and-subagent.md，D65）：
   * 「应用级 enabled ∩ Bot 选中」才暴露给该 Bot，默认空 = 不启用任何 server。
   */
  mcp_server_ids: z.array(z.string()).default([]),
  /**
   * 该 Bot 授权使用的连接应用（D73，docs/design/29-connected-apps.md §6）：目录连接的
   * `connectionId` 列表。**同一 Connector 至多一个连接**（工具名不含账号）；默认空 = 不授权
   * 任何连接。校验在 core 的 bots 领域层（连接存在且属于目录应用），Profile JSON，无迁移。
   */
  app_connection_ids: z.array(z.string()).default([]),
  /**
   * 浏览器资料（W8，docs/design/14-models-and-browser.md）：'' = 私有（默认，
   * partition `persist:bot-{botId}`）；否则为共享资料 id（settings.browserProfiles，
   * partition `persist:shared-{id}`）。Profile JSON，无迁移；指向已删除资料时按私有处理。
   */
  browser_profile: z.string().default('').catch(''),
  /**
   * Legacy（契约 v0.4 起废弃）：曾用 `inkcop-local` 把整轮用户消息 divert 到本机桥。
   * 现恒应为空；关联智能体只走 `inkcop_agent_keys` + `call_inkcop_agent` 工具移交。
   * 读出/写入时 core 会清空残留的 `inkcop-local`。未知值按 ''。
   */
  message_transport: z.enum(['', 'inkcop-local']).default('').catch(''),
  /**
   * InkCop 同机协作：本 Bot 可调用的 InkCop 智能体 key 列表（多选）。
   * 空 = 未关联；非空且扩展中心已启协作时注册 `call_inkcop_agent`（非整轮 divert）。
   */
  inkcop_agent_keys: z.array(z.string().min(1)).default([]).catch([]),
  /**
   * D105 注入模型：该 Bot 启用的插件 id 集合（沿 mcp_server_ids 的 Profile-JSON 先例）。
   * 缺失 / 空 = 未启用任何插件（显式添加制）；项目会话内再并上 project_plugins 的授权。
   */
  plugin_ids: z.array(z.string().min(1).max(200)).max(200).optional(),
  /**
   * D124 能力模型插件：该 Bot 勾选启用的模型条目（{plugin, entry} 软引用，≤16）。
   * 缺失 / 空 = 未启用条目（媒体工具回退全局槽位，现状不变）；`.default([])` 保证
   * 旧 profile_json 读出即合法（Profile JSON，无迁移）。有效集 = 插件已装启用 ∩
   * effectivePluginIds ∩ 本字段（解析在 core MediaService，P2）。
   */
  capability_entries: z.array(capabilityEntryRefSchema).max(16).default([]),
  /**
   * 任务执行引擎（D72 / D75，docs/design/28-external-agents-acp.md §3；2026-11
   * 修订）：任务在该引擎上执行（每任务一个会话），对话轮固定内置引擎，后台
   * 任务恒内置。
   *
   * `id` 三态：`''` = 跟随应用默认（settings `defaultTaskAgentId`，默认内置
   * 智能体）；`'builtin'` = 显式内置引擎（`model` 可选内置任务模型，'' =
   * 跟随主模型）；目录 agent id = 外部智能体（`model` / `effort` 为空 =
   * Agent 默认；`capabilities` 为 null = 跟随能力包默认值
   * host-capabilities.ts `defaultCapabilities`）。Profile JSON，无迁移。
   */
  // Stored profiles must never fail to parse over this block (rowToBot would
  // fall back to an empty profile): every field tolerates unknown values.
  agent: z
    .object({
      id: z.string().default('').catch(''),
      model: z.string().default('').catch(''),
      effort: z.string().default('').catch(''),
      permission: agentPermissionTierSchema.default('workspace').catch('workspace'),
      capabilities: z.array(z.string()).nullable().default(null).catch(null),
    })
    .prefault({})
    .catch({ id: '', model: '', effort: '', permission: 'workspace', capabilities: null })
    // InkCop ACP was removed; stale profiles must fall back to the built-in engine.
    .transform((agent) =>
      agent.id === 'inkcop'
        ? {
            id: 'builtin',
            model: '',
            effort: '',
            permission: 'workspace' as const,
            capabilities: null,
          }
        : agent,
    ),
  /**
   * 该 Bot 后台整理任务（摘要 / 反思 / 记忆整理 / 画像整理 / Wiki 维护 / 技能
   * 生成）用的内置模型；'' = 跟随全局「后台任务模型」（settings
   * `backgroundModel`，再空 = 轻量模型 → 主模型）。分诊 / 上下文压缩 / 微应用
   * 不走本字段（仍走轻量模型链）。Profile JSON，无迁移。
   */
  background_model: z.string().default('').catch(''),
  /**
   * D145 M2（Phase B）：codemode（pi 官方扩展，脚本化批量 / 链式调用本 run
   * 工具）是否对任务面开放。缺省 true = 开（O2：对话轮不注册，本字段只影响
   * 任务面）；关 = 引擎不注册 codemode 工具。嵌套调用仍走同一套工具管线
   * （审批 / 写域 / 台账照旧），开关不改变权限面。Profile JSON，无迁移。
   */
  codemode_enabled: z.boolean().default(true).catch(true),
});
export type BotAgentRuntime = z.infer<typeof botRuntimeSchema>['agent'];

/** `runtime.agent` 的默认值（'' = 跟随应用默认任务引擎），供构造完整 Profile 的调用方复用。 */
export const BUILTIN_AGENT_RUNTIME: BotAgentRuntime = {
  id: '',
  model: '',
  effort: '',
  permission: 'workspace',
  capabilities: null,
};

/**
 * Proactive-messaging guardrails (P10, docs/design/03-bot.md "Profile").
 * `quiet_hours` is a [start, end] pair of "HH:MM" wall times in the USER's
 * local time zone; a start later than end crosses midnight, and start == end
 * (the conventional "00:00–00:00") means the whole day is quiet. `null` = off.
 * `max_proactive_per_day` null = the MAX_PROACTIVE_PER_DAY default.
 */
export const botBehaviorSchema = z.object({
  proactive: z.boolean().default(true),
  quiet_hours: z.tuple([z.string(), z.string()]).nullable().default(null),
  max_proactive_per_day: z.number().int().min(0).nullable().default(null),
});
export type BotBehavior = z.infer<typeof botBehaviorSchema>;

export const botProfileSchema = z.object({
  identity: botIdentitySchema.default({
    name: '',
    bio: '',
  }),
  persona: botPersonaSchema.prefault({}),
  role: botRoleSchema.prefault({}),
  boundaries: z.array(z.string().max(500)).default([]),
  runtime: botRuntimeSchema.prefault({}),
  behavior: botBehaviorSchema.prefault({}),
});
export type BotProfile = z.infer<typeof botProfileSchema>;

/**
 * 画像还是空壳：除了名字（和头像）之外，简介、性格、职责、边界都没写。
 * 项目组里随手建的 Bot 会是这种状态，单聊里要主动问定位，项目组里则按指令慢慢补。
 */
export function isSparseBotProfile(profile: BotProfile): boolean {
  const texts = [
    profile.identity.bio,
    profile.persona.personality,
    profile.persona.tone,
    profile.persona.style,
    profile.persona.values,
    profile.persona.sample_dialogues,
    profile.role.expertise,
    profile.role.responsibilities,
    ...profile.boundaries,
  ];
  return texts.every((text) => text.trim().length === 0);
}

export const botStatusSchema = z.enum(['active', 'deleted']);
export type BotStatus = z.infer<typeof botStatusSchema>;

/**
 * 系统角色（D70，docs/design/27-butler-and-delegation.md）：目前只有管家
 * 'butler'。DB 列 bots.system_role；与 Profile 内 role.{expertise,
 * responsibilities} 人设字段无关，禁止混用。
 */
export const botSystemRoleSchema = z.enum(['butler']);
export type BotSystemRole = z.infer<typeof botSystemRoleSchema>;

/**
 * 上传头像的遮罩形状（`bots.avatar_mask` 列）：'circle' 圆形（默认）、'rounded'
 * 圆角正方形。只影响 `upload:` 头像——预置头像自带轮廓，首字母占位保持圆形。
 * 列值 NULL = 'circle'（旧数据与默认行为不变）。
 */
export const botAvatarMaskSchema = z.enum(['circle', 'rounded']);
export type BotAvatarMask = z.infer<typeof botAvatarMaskSchema>;

/** 列值 → 契约值：NULL / 未知一律按 'circle'（读侧容忍的写侧对偶）。 */
export function normalizeBotAvatarMask(value: string | null | undefined): BotAvatarMask {
  return value === 'rounded' ? 'rounded' : 'circle';
}

/**
 * 上传头像内边距的上限（像素）：足够在 96px 详情头像上做明显收缩，又不至于把
 * 32px 侧栏头像缩没。
 */
export const MAX_BOT_AVATAR_PADDING = 16;

/**
 * 上传头像的内边距（`bots.avatar_padding` 列，像素整数）：容器尺寸不变，图片
 * 内缩 padding 后填充剩余空间——不同图片自带留白不一、显示尺寸相同视觉大小
 * 却不同，用它把视觉大小调齐。只影响 `upload:` 头像。0 = 不内缩（旧行为）。
 */
export const botAvatarPaddingSchema = z.number().int().min(0).max(MAX_BOT_AVATAR_PADDING);
export type BotAvatarPadding = z.infer<typeof botAvatarPaddingSchema>;

/**
 * Bot 强调色的色板 id（`bots.accent_color` 列）。语义是「这个 Bot 在应用里的腔调色」：
 * 预置头像填充、Bot 名字 / @ 提及、输入框发送键、看板脸、工作台执行者色、用户气泡
 * 着色全部跟随它，与头像形状、是否上传头像无关。具体色值（hex / 对比前景）在渲染端
 * 色板定义（apps/desktop/src/renderer/src/lib/avatars/presets.ts 的 ACCENT_COLORS），
 * 这里只固化取值集合——core 侧需要校验与归一化。
 */
export const BOT_ACCENT_COLOR_IDS = [
  'mono',
  'brown',
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'purple',
  'pink',
  'gray',
] as const;
export const botAccentColorSchema = z.enum(BOT_ACCENT_COLOR_IDS);
export type BotAccentColor = z.infer<typeof botAccentColorSchema>;

/** 默认强调色（「黑白」，随主题取反）；也是旧数据的兜底值。 */
export const DEFAULT_BOT_ACCENT_COLOR: BotAccentColor = 'mono';

/**
 * 列值 → 契约值：NULL / 未知一律 null（不猜默认值）。读侧回退链见渲染端
 * `resolveAccentColor`：显式强调色 → `preset:{shape}:{color}` 的内嵌色 → mono。
 * 返回 null 而非默认值，是为了让旧的「只有预置头像色」的 Bot 仍按原色渲染。
 */
export function normalizeBotAccentColor(value: string | null | undefined): BotAccentColor | null {
  const parsed = botAccentColorSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * 旧数据的强调色来源：`preset:{shapeId}:{colorId}` 里的颜色段。非预置值（上传
 * 头像 / 首字母占位 / 空）返回 null——这些 Bot 没有可继承的强调色。
 *
 * core 只在两个地方用它：新建 Bot 时把内嵌色落成显式列（之后上传头像不再改色）、
 * 设置强调色时同步改写预置串的颜色段（让旧版本客户端也跟着变）。
 */
export function presetAvatarColorId(value: string | null | undefined): BotAccentColor | null {
  if (!value?.startsWith('preset:')) return null;
  const [, , colorId] = value.split(':');
  return normalizeBotAccentColor(colorId);
}

/** 列值 → 契约值：NULL / 缺列 / 越界一律按 0（读侧容忍的写侧对偶）。 */
export function normalizeBotAvatarPadding(value: number | null | undefined): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_BOT_AVATAR_PADDING
  ) {
    return 0;
  }
  return value;
}

export const botSchema = z.object({
  id: z.string(),
  name: z.string(),
  avatar: z.string().nullable(),
  /**
   * 上传头像的遮罩形状；缺省 / 缺失 = 'circle'（旧行、未设置过遮罩的行）。
   * 可选而非默认值，是为了不改变已有 schema 生产方的严格性（模板导入、测试夹具）。
   */
  avatarMask: botAvatarMaskSchema.optional(),
  /**
   * 上传头像的内边距（像素，0-16）；缺省 / 缺失 = 0（旧行、未设置过的行）。
   * 可选而非默认值，同 avatarMask：不改变已有 schema 生产方的严格性。
   */
  avatarPadding: botAvatarPaddingSchema.optional(),
  /**
   * Bot 的强调色（应用腔调色）：与头像形状 / 上传无关，独立设置。缺省 / 缺失 = 未显式
   * 设置，读侧回退到预置头像内嵌色、再回退 mono（旧行保持原外观，不回填）。
   */
  accentColor: botAccentColorSchema.optional(),
  bio: z.string(),
  profile: botProfileSchema,
  status: botStatusSchema,
  /**
   * Bot 分类（domain/bot-kind.ts）：初始化访谈中由 LLM 根据对话设置，内置
   * 分类 id（coding / writing / …）或自拟短分类；NULL / 缺省 = 未分类（旧数据
   * 与管家提议、模板导入等非访谈路径）。消费方应回退到画像关键词判断。
   */
  kind: botKindSchema.nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /**
   * 对话式新建的初始化状态（UI 改版）：'interviewing' 表示该 Bot 正在通过
   * 问答完善自己的 profile（系统提示注入访谈指引、专属 setup 工具可用）；
   * null/缺省 = 正常运行。旧数据行无此列，反序列化为 undefined。
   */
  setupState: z.literal('interviewing').nullable().optional(),
  /** 系统角色（D70）：'butler' = 管家（唯一、置顶、不可删）；null/缺省 = 普通 Bot。 */
  systemRole: botSystemRoleSchema.nullable().optional(),
});
export type Bot = z.infer<typeof botSchema>;

// ---------------------------------------------------------------------------
// Bot Home (D154, docs/design/67-bot-home.md)
// ---------------------------------------------------------------------------

/**
 * One top-level entry of a Bot Home folder, as reported by `bots.home.info`.
 * Symbolic links are never followed: `kind` stays `'link'` and `bytes` is the
 * link's own lstat size, not the target's.
 */
export const botHomeEntrySchema = z.object({
  name: z.string().min(1).max(255),
  kind: z.enum(['file', 'dir', 'link', 'other']),
  bytes: z.number().int().nonnegative(),
  /** Last modification time in UTC milliseconds. */
  modifiedAt: z.number().int().nonnegative(),
});
export type BotHomeEntry = z.infer<typeof botHomeEntrySchema>;

/**
 * Scanned summary of a Bot's home folder (`bots.home.info`). `exists: false`
 * means the folder was never created; reading it does not create it (D154 §4).
 * `truncated` is true when the scan stopped at `BOT_HOME_SCAN_MAX_FILES` /
 * `BOT_HOME_SCAN_MAX_MS`, or when the top-level entry list was capped.
 */
export const botHomeInfoSchema = z.object({
  path: z.string().min(1),
  exists: z.boolean(),
  bytes: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  truncated: z.boolean(),
  entries: z.array(botHomeEntrySchema).max(BOT_HOME_ENTRY_LIST_MAX),
  /** Last modification time of the folder in UTC milliseconds (0 when absent). */
  updatedAt: z.number().int().nonnegative(),
});
export type BotHomeInfo = z.infer<typeof botHomeInfoSchema>;

/** Public shape other bots may see (design/03-bot.md "名片"). */
export interface BotCard {
  id: string;
  name: string;
  bio: string;
  role: string;
  /** 左栏分组名（`sidebar_sections.name`）；null / 缺省 = 未指定（没有命名分组）。 */
  group?: string | null;
  /** D92 T1a: true on the project lead's card inside a project conversation. */
  isLead?: boolean;
}

// ---------------------------------------------------------------------------
// Model configuration (docs/design/14-models-and-browser.md)
// ---------------------------------------------------------------------------

/** "provider/modelId" reference; custom providers encode the provider id. */
export const modelRefSchema = z.string().min(1);
export type ModelRef = z.infer<typeof modelRefSchema>;

// ---------------------------------------------------------------------------
// 模型供应商实例（v0.5.6 起统一承载对话与专有能力模型；legacy
// customProviders / vendorProviders 已删除，存量库由读路径迁移）
// ---------------------------------------------------------------------------

/** 自定义实例 id 的前缀（与 core 运行时 `customProviderId` 对应）。 */
export const CUSTOM_INSTANCE_PREFIX = 'custom:';
/** 自定义实例裸 id（去 `custom:` 前缀）的字符集，与 legacy customProviderSchema 一致。 */
export const customInstanceIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** 供应商实例 id：自定义带 `custom:` 前缀，其余为厂商实例（`dashscope`、`dashscope-2`…）。 */
export const providerInstanceIdSchema = z.string().regex(/^(custom:)?[a-z0-9][a-z0-9_-]{0,63}$/);

/** 模型输入 / 输出类型枚举（两区模型，docs/design/16-capability-models.md）。 */
export const modelInputSchema = z.enum(MODEL_INPUT_VALUES);
export const modelOutputSchema = z.enum(MODEL_OUTPUT_VALUES);
/** 决策模型协议（已知值见 KNOWN_DECISION_PROTOCOLS；允许扩展协议 id）。 */
export const decisionApiSchema = z.string().min(1).max(64);

/**
 * 供应商实例上单个模型的登记：输入支持 / 输出支持两区声明。
 * 旧数据（只带 `capabilities`）由 migrateLegacyModel 迁移为两区声明（幂等）。
 */
export const providerModelSchema = z.preprocess(
  (raw) => {
    // 旧形状（带 capabilities、没有 output）迁移；新形状缺 output 时交由 schema 报错。
    if (
      typeof raw === 'object' &&
      raw !== null &&
      !Array.isArray(raw) &&
      !Array.isArray((raw as { output?: unknown }).output) &&
      Array.isArray((raw as { capabilities?: unknown }).capabilities)
    ) {
      return migrateLegacyModel(raw);
    }
    return raw;
  },
  z
    .object({
      id: z.string().min(1).max(200),
      /** 展示名；缺省用 id。 */
      name: z.string().min(1).max(200).optional(),
      /** 上下文窗口。 */
      contextWindow: z.number().int().positive().max(10_000_000).default(128_000),
      /** 输入支持（text / image / video / audio）；缺省 = 纯文本。 */
      input: z.array(modelInputSchema).min(1).default(['text']),
      /** 输出支持（text / image / video / audio / realtime / vector / rerank / decision）。 */
      output: z.array(modelOutputSchema).min(1),
      /** 决策协议（仅 output 含 decision 时有意义；缺省 auto）。 */
      decisionApi: decisionApiSchema.optional(),
    })
    .superRefine((model, ctx) => {
      if (new Set(model.input).size !== model.input.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['input'],
          message: '输入类型不能重复',
        });
      }
      if (new Set(model.output).size !== model.output.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['output'],
          message: '输出类型不能重复',
        });
      }
      for (const issue of modelIoIssues(model.input, model.output)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: issue.includes('输入') ? ['input'] : ['output'],
          message: issue,
        });
      }
    }),
);
export type ProviderModel = z.infer<typeof providerModelSchema>;

/**
 * 从供应商拉取的可用模型条目（providers.fetchModels）：远端清单只保证有 id，
 * 展示名与上下文提示各家口径不一。contextWindow 口径：远端提示字段优先，
 * 缺失时 core 按 pi-ai 内置目录精确回填，仍未命中的由 UI 落默认值（128k）。
 */
export const fetchedProviderModelSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200).optional(),
  contextWindow: z.number().int().positive().max(10_000_000).optional(),
});
export type FetchedProviderModel = z.infer<typeof fetchedProviderModelSchema>;

/**
 * 供应商实例：内置厂商模板（`vendor` 指向厂商描述符）、ZCode 式模板
 * （`api` 决定对话线协议：openai-completions / anthropic-messages /
 * openai-responses）、pi 内置目录实例（`builtinCatalog`，模型清单直接用
 * pi 的同名 provider）或自定义 OpenAI 兼容端点（`vendor` = null）。同一
 * 模板可重复添加（各自 baseUrl / Key），以便为不同能力的模型接不同的端点；
 * 运行时注册表 id 与密钥名都取实例 `id` —— 内置厂商首个实例沿用厂商 id
 * （存量 ref `dashscope/qwen-plus` 与密钥 `provider:dashscope` 不变），重复
 * 添加追加 `-2` / `-3`；自定义实例带 `custom:` 前缀。
 */
export const providerInstanceSchema = z
  .object({
    id: providerInstanceIdSchema,
    vendor: vendorIdSchema.nullable().default(null),
    name: z.string().min(1).max(100),
    baseUrl: z.string().url().optional(),
    /**
     * 阿里云百炼业务空间 ID（仅 vendor='dashscope' 实例可填）：填了之后该实例的
     * API 根地址自动推导为业务空间专属域名
     * `https://{workspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1`
     * （实时语音 qwen-audio-4-live 等百炼通道只在专属域名上提供）。仅当 baseUrl
     * 缺省或仍是百炼公共根时生效，手填的其它 baseUrl 优先（见
     * `resolveProviderBaseUrl`）。
     */
    workspaceId: dashscopeWorkspaceIdSchema.optional(),
    /** 百炼业务空间地域（仅 vendor='dashscope' 且填了 workspaceId 时有意义；缺省 cn-beijing）。 */
    region: dashscopeRegionSchema.optional(),
    enabled: z.boolean().default(true),
    /** 预留分组（未来自有供应商的左栏分组展示）；当前 UI 不开放编辑。 */
    group: z.string().max(50).optional(),
    /** 对话线协议（缺省 openai-completions）。 */
    api: providerApiSchema.default('openai-completions'),
    /** 决策模型协议缺省（模型级 decisionApi 优先；auto / 缺省 = 按实例与内置目录推断）。 */
    decisionApi: decisionApiSchema.optional(),
    /** pi 内置目录实例：模型清单来自 pi 注册表，注册表不覆盖同名 provider。 */
    builtinCatalog: z.boolean().default(false),
    /** 供应商图标资产文件名（assets/provider-icons/ 下；模板携带）。 */
    logo: z.string().max(100).optional(),
    models: z.array(providerModelSchema).default([]),
  })
  .superRefine((instance, ctx) => {
    const seen = new Set<string>();
    instance.models.forEach((model, index) => {
      if (seen.has(model.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['models', index, 'id'],
          message: `模型 id「${model.id}」在实例内重复`,
        });
      }
      seen.add(model.id);
    });
    // 业务空间字段是百炼专属（厂商级特殊配置直接落在实例上，与 decisionApi 同一位）：
    // 其它厂商 / 自定义实例带上它们会被拒绝，避免存了不生效的配置。
    if (instance.vendor !== 'dashscope') {
      if (instance.workspaceId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workspaceId'],
          message: 'workspaceId 仅适用于阿里云百炼（dashscope）实例',
        });
      }
      if (instance.region !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['region'],
          message: 'region 仅适用于阿里云百炼（dashscope）实例',
        });
      }
    }
  });
export type ProviderInstance = z.infer<typeof providerInstanceSchema>;

export function isCustomInstanceId(id: string): boolean {
  return id.startsWith(CUSTOM_INSTANCE_PREFIX);
}

/** 生成一个未占用的供应商实例 id：base 已占用时追加 `-2` / `-3`…。 */
export function nextProviderInstanceId(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

/**
 * 从「添加供应商」模板创建实例（providers.ts 的 `PROVIDER_TEMPLATES`）：
 * id 自动避让（`dashscope`、`dashscope-2`…），同模板第 N 个实例的名字带
 * 序号（阿里云百炼 2），预填模板的预置对话模型与线协议 / 图标；
 * dashscope / volcengine 模板带 `vendor`（媒体走原生适配器）；
 * builtinCatalog 模板创建 pi 目录实例（模型清单来自 pi，不落 models）。
 */
/**
 * 模板预置模型清单：实例内模型 id 唯一（同 id 同时出现在 presets 与
 * decisionPresets 时以决策为准），视觉预置模型的 `input` 一并落上 `image`
 * （见 vendors.ts `templatePresetInputs`）。
 */
export function templatePresetModels(template: ProviderTemplate): ProviderModel[] {
  const decisionIds = new Set(template.decisionPresets ?? []);
  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const id of template.presets) {
    if (decisionIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      contextWindow: 128_000,
      input: templatePresetInputs(id),
      output: ['text'],
    });
  }
  for (const id of template.decisionPresets ?? []) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      contextWindow: 128_000,
      input: templatePresetInputs(id),
      output: ['decision'],
      ...(template.decisionApi !== undefined ? { decisionApi: template.decisionApi } : {}),
    });
  }
  return models;
}

/**
 * 从「添加供应商」模板创建实例（providers.ts 的 `PROVIDER_TEMPLATES`）：
 * id 自动避让（`dashscope`、`dashscope-2`…），同模板第 N 个实例的名字带
 * 序号（阿里云百炼 2），预填模板的预置对话模型与线协议 / 图标；
 * dashscope / volcengine 模板带 `vendor`（媒体走原生适配器）；
 * builtinCatalog 模板创建 pi 目录实例（模型清单来自 pi，不落 models）。
 * builtinCatalog 模板的模型清单直接来自 pi 目录的固定 provider id，重复添加
 * 会得到一个取不到目录的实例，因此只允许添加一次。
 *
 * `locale` 只用于把重复添加错误里的模板展示名换成当前语言（缺省 zh-CN）。
 */
export function createInstanceFromTemplate(
  taken: readonly string[],
  templateId: string,
  locale?: string,
): ProviderInstance {
  const template = getProviderTemplate(templateId);
  if (template === undefined) {
    throw new AppError('INVALID_INPUT', `未知的供应商模板「${templateId}」`);
  }
  if (template.builtinCatalog === true && taken.includes(template.id)) {
    const english = locale?.toLowerCase().startsWith('en') === true;
    const displayName = english ? (template.nameEn ?? template.name) : template.name;
    throw new AppError(
      'INVALID_INPUT',
      english
        ? `"${displayName}" is a pi built-in catalog template and can only be added once`
        : `「${displayName}」是 pi 内置目录模板，只能添加一次`,
    );
  }
  const sameTemplate = taken.filter((id) => id.startsWith(template.id)).length;
  return {
    id: nextProviderInstanceId(template.id, taken),
    ...(template.vendor !== undefined ? { vendor: template.vendor } : { vendor: null }),
    name: sameTemplate === 0 ? template.name : `${template.name} ${sameTemplate + 1}`,
    ...(template.baseUrl !== undefined ? { baseUrl: template.baseUrl } : {}),
    enabled: true,
    api: template.api,
    ...(template.decisionApi !== undefined ? { decisionApi: template.decisionApi } : {}),
    builtinCatalog: template.builtinCatalog === true,
    ...(template.logo !== undefined ? { logo: template.logo } : {}),
    models: template.builtinCatalog === true ? [] : templatePresetModels(template),
  };
}

/** 已存 Key 的单条预览（设置页渲染 + 标注）：掩码与元数据，明文永不出 core。 */
export interface ProviderKeyPreview {
  /** 掩码（maskApiKey：前缀 + ....... + 后四位）。 */
  mask: string;
  /** 用户标注的别名；未设置时缺省。 */
  alias?: string;
  /** 停用的 Key 在调用时跳过。 */
  enabled: boolean;
}

export interface ProviderInfo {
  id: string;
  name: string;
  /** Built-in pi provider, custom OpenAI-compatible endpoint, or 国内厂商实例. */
  kind: 'builtin' | 'custom' | 'vendor';
  /** Vendor instances: which built-in domestic vendor this instance derives from. */
  vendor?: VendorId | undefined;
  baseUrl?: string | undefined;
  /** 实例上的模型能力声明形态（决定弹框允许的输入 / 输出集）。 */
  api?: string | undefined;
  builtinCatalog?: boolean | undefined;
  /** 停用的实例不进运行时注册表；UI 据此显示状态。 */
  enabled: boolean;
  models: Array<{
    id: string;
    name: string;
    contextWindow: number;
    /** 两区声明：输入支持 / 输出支持（唯一事实源）。 */
    input: ModelInput[];
    output: ModelOutput[];
    /** 由两区声明派生的只读能力视图（兼容旧消费方）。 */
    capabilities: ModelCapability[];
    /** 决策模型协议（仅 output 含 decision 时给出；内置目录来自 pi classifier）。 */
    decisionApi?: DecisionApi;
    /**
     * 图片识别能力（能力模型槽位 `multimodal` 候选）：输入含 `image` 且输出含 `text`
     * 的派生只读标记（唯一事实源是模型自身的 input / output）。决策模型（输出 decision）不标 vision。
     */
    vision?: true;
  }>;
  /** 存在启用中的 Key（全部停用视为无可用 Key）。明文永不出 core。 */
  hasKey: boolean;
  /** 已存 Key 的掩码与标注（与存储顺序一致，含停用条目）。 */
  keyPreviews: ProviderKeyPreview[];
}

/** One choice of the bot model dropdown: `{provider}/{model}` ref + display label. */
export interface ChatModelOption {
  ref: string;
  label: string;
}

/**
 * 对话模型的可选项（仅已配置 key 的供应商实例；无 key 的模型永远不会应答）：
 * Bot 详情的模型下拉与 D88 移交的可用模型列表同源，都从 `providers.list`
 * 的结果按此推出。只有声明了 `chat` 能力的模型会出现在这里——专有模型
 * （向量/重排/…）走能力槽位配置，不产生对话选项。
 */
export function chatModelOptions(providers: readonly ProviderInfo[]): ChatModelOption[] {
  const options: ChatModelOption[] = [];
  for (const provider of providers) {
    if (!provider.hasKey) continue;
    for (const model of provider.models) {
      if (!isChatModel(model.input, model.output)) continue;
      options.push({
        ref: `${provider.id}/${model.id}`,
        label: `${provider.name} · ${model.name}`,
      });
    }
  }
  return options;
}

/** Concurrency limits without a container default (reused by the update patch). */
export const providerConcurrencySchema = z
  .object({ default: z.number().int().min(1).default(4) })
  .catchall(z.number().int().min(1));

/**
 * Embedding source configuration (P07, docs/design/14-models-and-browser.md
 * "向量模型"): the built-in local model or the vendor config from
 * `capabilityModels.embedding`（设置页「向量模型」section）.
 * `source` '' = not configured yet (retrieval degrades to full-text search).
 */
export const embeddingConfigSchema = z.object({
  source: z.enum(['', 'local', 'provider']).default(''),
  /** Embedding dimension; null until the first successful embed call. */
  dim: z.number().int().positive().nullable().default(null),
});
export type EmbeddingConfig = z.infer<typeof embeddingConfigSchema>;

/**
 * 按能力配置的专有模型（docs/design/16-capability-models.md）：从
 * `settings.modelProviders` 实例中选一个已声明该能力的模型作为默认；
 * 每种能力至多一条生效配置（null = 未配置）。API key 按实例共享
 * （`provider:{实例id}`）；端点差异由实例 baseUrl + core 适配层承担。
 */
export const capabilityModelSchema = z.object({
  /** 供应商实例 id（settings.modelProviders）。 */
  provider: z.string().min(1).max(80),
  model: z.string().min(1).max(200),
});
export type CapabilityModel = z.infer<typeof capabilityModelSchema>;

/**
 * `settings.capabilityModels`：仍由应用内全局槽位承载的模型能力，各 section 一条。
 * DEV-133：图像 / 视频生成的槽位已删除——这两类能力统一由能力模型插件条目提供
 * （Bot 绑定域），不再有全局配置；存量设置 JSON 里残留的 image / video 键在
 * parse 时按 zod object 默认行为静默剥离。
 */
export const capabilityModelsSchema = z.object({
  embedding: capabilityModelSchema.nullable().default(null),
  rerank: capabilityModelSchema.nullable().default(null),
  multimodal: capabilityModelSchema.nullable().default(null),
  asr: capabilityModelSchema.nullable().default(null),
  tts: capabilityModelSchema.nullable().default(null),
  realtime: capabilityModelSchema.nullable().default(null),
  decision: capabilityModelSchema.nullable().default(null),
});
export type CapabilityModels = z.infer<typeof capabilityModelsSchema>;
/** 能力模型配置的 key（不含 chat）。 */
export type CapabilityModelKey = keyof CapabilityModels;

/**
 * 存量设置一次性迁移（core 读路径调用）：把 legacy `customProviders` /
 * `vendorProviders` / `capabilityModels.{vendor,…}` 搬进统一的
 * `modelProviders` 实例列表，能力引用改写为 `{provider, model}`。
 *
 * 兼容不变式：
 * - 厂商首个实例沿用厂商 id、自定义实例沿用 `custom:{id}` —— 存量模型 ref
 *   （`defaultMainModel` 等）与密钥名（`provider:{id}`）全部原样有效；
 * - 能力配置引用的厂商若无条目，补建一个空模型实例（对齐旧行为：能力模型
 *   可以只用厂商默认端点 + Key，不登记对话模型）；
 * - 能力模型补进实例的模型列表（同 id 合并能力），引用改写后语义不变；
 * - 幂等：已迁移（`modelProviders` 非空）或没有 legacy 数据时原样返回。
 *
 * 迁移产物里 legacy 字段被删除，由调用方决定是否写回。
 */
export interface LegacyModelProviderMigrationOptions {
  /**
   * 旧模型未显式声明 `input` 时，按模型 id 判断是否支持图片输入（core 传入
   * pi 内置目录查询）：是则落 `['text', 'image']`。未传时只落 `['text']`。
   */
  supportsImage?: (modelId: string) => boolean;
}

/**
 * 旧模型迁移后的视觉输入回填（仅限未显式声明 `input` 的旧记录）：
 * 输出含 text 且不含 decision、输入尚无 image、目录判定支持图片时补 image。
 */
function enrichLegacyModelVisionInput(
  rawModel: unknown,
  migrated: unknown,
  supportsImage: ((modelId: string) => boolean) | undefined,
): unknown {
  if (supportsImage === undefined || migrated === rawModel) return migrated;
  if (typeof rawModel !== 'object' || rawModel === null || Array.isArray(rawModel)) {
    return migrated;
  }
  // 显式声明过 input 的模型尊重原值，不按目录回填。
  if (Array.isArray((rawModel as { input?: unknown }).input)) return migrated;
  if (typeof migrated !== 'object' || migrated === null || Array.isArray(migrated)) {
    return migrated;
  }
  const row = migrated as { id?: unknown; input?: unknown; output?: unknown };
  if (typeof row.id !== 'string' || !Array.isArray(row.input) || !Array.isArray(row.output)) {
    return migrated;
  }
  const output = row.output as unknown[];
  if (!output.includes('text') || output.includes('decision')) return migrated;
  if ((row.input as unknown[]).includes('image')) return migrated;
  if (!supportsImage(row.id)) return migrated;
  return { ...row, input: [...(row.input as unknown[]), 'image'] };
}

export function migrateLegacyModelProviders(
  raw: Record<string, unknown>,
  options?: LegacyModelProviderMigrationOptions,
): {
  data: Record<string, unknown>;
  changed: boolean;
} {
  const existing = raw.modelProviders;
  if (Array.isArray(existing) && existing.length > 0) {
    return { data: raw, changed: false };
  }
  const legacyCustom = Array.isArray(raw.customProviders)
    ? (raw.customProviders as Array<Record<string, unknown>>)
    : [];
  const legacyVendor = Array.isArray(raw.vendorProviders)
    ? (raw.vendorProviders as Array<Record<string, unknown>>)
    : [];
  const legacyCapability =
    typeof raw.capabilityModels === 'object' && raw.capabilityModels !== null
      ? (raw.capabilityModels as Record<string, unknown>)
      : {};
  const hasLegacyCapability = Object.values(legacyCapability).some(
    (entry) => entry !== null && entry !== undefined,
  );
  if (legacyCustom.length === 0 && legacyVendor.length === 0 && !hasLegacyCapability) {
    return { data: raw, changed: false };
  }

  const instances: Record<string, unknown>[] = [];
  const instanceByVendor = new Map<string, Record<string, unknown>>();

  // 1. 厂商条目 → 实例（对话模型原样搬入，标 `chat`）。
  for (const entry of legacyVendor) {
    const vendor = entry.id;
    if (typeof vendor !== 'string' || !isVendorId(vendor)) continue;
    const baseUrl =
      typeof entry.baseUrl === 'string' && entry.baseUrl.length > 0
        ? entry.baseUrl
        : VENDOR_DESCRIPTORS[vendor].baseUrl;
    const models = Array.isArray(entry.models)
      ? (entry.models as Array<Record<string, unknown>>).map((m) => ({
          id: m.id,
          ...(typeof m.name === 'string' ? { name: m.name } : {}),
          ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
          ...(Array.isArray(m.input) ? { input: m.input } : {}),
          capabilities: ['chat'],
        }))
      : [];
    const instance: Record<string, unknown> = {
      id: vendor,
      vendor,
      name: VENDOR_DESCRIPTORS[vendor].name,
      baseUrl,
      enabled: true,
      models,
    };
    instanceByVendor.set(vendor, instance);
    instances.push(instance);
  }

  // 2. 能力配置 → 引用改写为实例 id；厂商缺实例则补建，模型补登记（同 id 合并能力）。
  const capabilityModels: Record<string, unknown> = { ...legacyCapability };
  for (const [capability, entry] of Object.entries(legacyCapability)) {
    const vendor = (entry as { vendor?: unknown } | null)?.vendor;
    const model = (entry as { model?: unknown } | null)?.model;
    capabilityModels[capability] = null;
    if (typeof vendor !== 'string' || !isVendorId(vendor)) continue;
    if (typeof model !== 'string' || model.length === 0) continue;
    let instance = instanceByVendor.get(vendor);
    if (instance === undefined) {
      instance = {
        id: vendor,
        vendor,
        name: VENDOR_DESCRIPTORS[vendor].name,
        baseUrl: VENDOR_DESCRIPTORS[vendor].baseUrl,
        enabled: true,
        models: [],
      };
      instanceByVendor.set(vendor, instance);
      instances.push(instance);
    }
    const models = instance.models as Array<Record<string, unknown>>;
    const existingModel = models.find((m) => m.id === model);
    if (existingModel === undefined) {
      models.push({ id: model, capabilities: [capability] });
    } else {
      const capabilities = new Set([
        ...(Array.isArray(existingModel.capabilities) ? existingModel.capabilities : []),
        capability,
      ]);
      existingModel.capabilities = [...capabilities];
    }
    capabilityModels[capability] = { provider: vendor, model };
  }

  // 3. 自定义条目 → 实例（沿用 `custom:{id}`，ref / 密钥名不变）。
  for (const entry of legacyCustom) {
    const id = entry.id;
    const name = entry.name;
    const baseUrl = entry.baseUrl;
    if (typeof id !== 'string' || !customInstanceIdPattern.test(id)) continue;
    if (typeof name !== 'string' || name.length === 0) continue;
    if (typeof baseUrl !== 'string' || baseUrl.length === 0) continue;
    const models = Array.isArray(entry.models)
      ? (entry.models as Array<Record<string, unknown>>).map((m) => ({
          id: m.id,
          ...(typeof m.name === 'string' ? { name: m.name } : {}),
          ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
          ...(Array.isArray(m.input) ? { input: m.input } : {}),
          capabilities: ['chat'],
        }))
      : [];
    instances.push({
      id: `${CUSTOM_INSTANCE_PREFIX}${id}`,
      vendor: null,
      name,
      baseUrl,
      enabled: true,
      models,
    });
  }

  // 迁移产物统一为新两区形状（input / output，不再写 capabilities）；旧模型
  // 未显式声明 input 时按目录回填视觉输入（与 core 读路径 enrichLegacyVisionInput
  // 同口径，避免这里提前写 input:['text'] 让回填被当成用户显式声明）。
  for (const instance of instances) {
    if (Array.isArray(instance.models)) {
      instance.models = (instance.models as unknown[]).map((model) =>
        enrichLegacyModelVisionInput(model, migrateLegacyModel(model), options?.supportsImage),
      );
    }
  }
  const data: Record<string, unknown> = { ...raw, modelProviders: instances, capabilityModels };
  delete data.customProviders;
  delete data.vendorProviders;
  return { data, changed: true };
}

/**
 * 联网检索供应商（docs/design/21-web-search.md，D62）：key 不进 Settings，
 * 按供应商存密钥表（多 Key 池，槽位 `websearch:{provider}` + `websearch:{provider}:key:{NNNN}`）；
 * null = 未配置。
 */
export const webSearchProviderSchema = z.enum(['tavily', 'brave', 'bocha']);
export type WebSearchProviderId = z.infer<typeof webSearchProviderSchema>;
export const webSearchConfigSchema = z.object({
  provider: webSearchProviderSchema.nullable().default(null),
});
export type WebSearchConfig = z.infer<typeof webSearchConfigSchema>;

/**
 * 单个检索供应商的已存 Key 状态（`websearch.keys`）：与 LLM 供应商的
 * ProviderInfo 同形态——只有掩码预览与标注，明文永不出 core。
 */
export interface WebSearchKeyState {
  provider: WebSearchProviderId;
  /** 存在启用中的 Key（全部停用视为无可用 Key）。 */
  hasKey: boolean;
  /** 已存 Key 的掩码与标注（与存储顺序一致，含停用条目）。 */
  keyPreviews: ProviderKeyPreview[];
}

/**
 * MCP server 配置（docs/design/23-mcp-and-subagent.md，D65）：存 settings 单行
 * JSON（对齐 webSearch 先例，无需迁移）。敏感值（stdio env、http headers 中的
 * key/token）只存 secrets 表（键 `mcp:{serverId}:env|header:{name}`），本结构
 * 中 env/headers 的值字段写占位符 `secret:<name>`。
 */
/**
 * http = Streamable HTTP（现行规范，端点一般为 /mcp）；sse = 旧版
 * 「HTTP with SSE」握手（GET /sse 开流 + POST messages），大量本地服务仍只支持它。
 */
export const mcpServerTransportSchema = z.enum(['stdio', 'http', 'sse']);
export type McpServerTransport = z.infer<typeof mcpServerTransportSchema>;

export const MCP_SECRET_ENV_PREFIX = 'secret:env:';
export const MCP_SECRET_HEADER_PREFIX = 'secret:header:';

/**
 * MCP 工具风险档（W5，D65 修订；D73 连接应用复用同一分级器，见
 * packages/core/src/mcp/risk.ts）。
 */
export const mcpToolRiskSchema = z.enum(['read', 'write', 'destructive']);
export type McpToolRisk = z.infer<typeof mcpToolRiskSchema>;
/** 风险判定来源：server 注解 / 按工具名推断（含名字一票否决）/ 缺省取严。 */
export const mcpToolRiskSourceSchema = z.enum(['annotation', 'name', 'default']);
export type McpToolRiskSource = z.infer<typeof mcpToolRiskSourceSchema>;
/** 逐工具审批策略：auto = 免审批，ask = 每次确认。 */
export const mcpToolApprovalModeSchema = z.enum(['auto', 'ask']);
export type McpToolApprovalMode = z.infer<typeof mcpToolApprovalModeSchema>;
export const mcpToolPolicySchema = z.object({
  approval: mcpToolApprovalModeSchema.optional(),
  /** 默认 true；false = 不暴露给模型（任务与对话轮都不注册）。 */
  enabled: z.boolean().optional(),
});
export type McpToolPolicy = z.infer<typeof mcpToolPolicySchema>;

/**
 * MCP server 认证方式（D73，design 29 §12）：`none` 无认证；`headers` 静态 header
 * （含 `secret:header:` 占位）；`oauth` 走 MCP Authorization（仅 `transport:'http'`）。
 * 缺省值由同级 `headers` 推断，见 `mcpServerSchema` 的对象级 preprocess。
 */
export const mcpServerAuthSchema = z.enum(['none', 'headers', 'oauth']);
export type McpServerAuth = z.infer<typeof mcpServerAuthSchema>;

// Same patterns as the MCPB manifest: these become a directory name under toolchains/mcpb
// (and get `rm -r`-ed on uninstall), so no separators / dot-dot can ever get in.
const mcpbPackageRefSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
/**
 * 来源（D73 P2 §6.5 / D104 插件系统）：独立 `.mcpb` 安装记 `kind:'mcpb'`（包名 / 版本 /
 * 包文件 sha256）；插件登记的 server 记 `kind:'plugin'`（`key` 是清单里该 mcp 贡献的
 * `id`，内嵌 MCPB 另带 `mcpb` 包引用）。本文件不 import `plugin-manifest.ts`
 * （会与 connector-catalog.ts 成环），id 形状用本地约束。
 */
export const mcpServerSourceSchema = z.discriminatedUnion('kind', [
  mcpbPackageRefSchema.extend({ kind: z.literal('mcpb') }),
  z.object({
    kind: z.literal('plugin'),
    pluginId: z.string().min(3).max(200),
    version: z.string().min(1).max(64),
    key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
    mcpb: mcpbPackageRefSchema.optional(),
  }),
  // P4-M2：一个插件实例（`plugin_instances` 行）落地的 server，生命周期跟实例走
  // （`plugins.instances.update/delete`），宿主按插件启用集注入（同 `plugin` 口径）。
  // `mcpb` 存在时 = 该实例由内嵌 MCPB 模版落地（本地 stdio server），包引用供卸载 /
  // 引用计数 / 完整性复核使用。
  z.object({
    kind: z.literal('instance'),
    pluginId: z.string().min(3).max(200),
    instanceId: z.string().min(1).max(64),
    mcpb: mcpbPackageRefSchema.optional(),
  }),
]);
export type McpServerSource = z.infer<typeof mcpServerSourceSchema>;

/**
 * MCP server id 的字符集（D91 后续）：字母 / 数字开头，其后字母、数字、`.` `_` `-`，共 1–64 个字符。
 * id 会拼进工具名（`mcp_{id}_{tool}`）、能力 id（`mcp:{id}`）、系统提示的 `<capabilities>` 目录行、
 * `custom:{id}` 连接 id 与 secrets 键，所以在参数校验层就拒绝带 `<` `>`、空白、引号等的值。
 * 生成的 id（`mcp_{时间}` / `mcpb_{hex}` / 预置清单的 `[a-z0-9-]` id）都满足。
 */
export const MCP_SERVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MCP_SERVER_ID_MESSAGE =
  'MCP 服务器 ID 只能包含字母、数字、点、下划线和连字符，以字母或数字开头，最长 64 个字符';

const mcpServerObjectSchema = z.object({
  id: z.string().regex(MCP_SERVER_ID_PATTERN, MCP_SERVER_ID_MESSAGE),
  name: z.string().min(1).max(100),
  /**
   * 用途说明（D91，design 40 §2.3）：用户在扩展中心填的一句话，进系统提示的 `<capabilities>` 目录行
   * （经 oneLine 清洗）。只进提示词，不参与任何权限判断；缺省时目录行写固定的缺省文案。
   */
  description: z.string().max(200).optional(),
  transport: mcpServerTransportSchema,
  /** stdio：可执行命令（如 npx / node / python）。 */
  command: z.string().max(2000).optional(),
  /** stdio：命令参数；值可为 `secret:env:<name>` 占位，实际值从 secrets 取。 */
  args: z.array(z.string().max(2000)).optional(),
  /** stdio：环境变量；值可为 `secret:env:<name>` 占位，实际值从 secrets 取。 */
  env: z.record(z.string(), z.string()).optional(),
  /** http / sse：端点 URL（Streamable HTTP 一般 /mcp；SSE 一般 /sse）。 */
  url: z.string().url().optional(),
  /** http：随请求发送的 header；值可为 `secret:header:<name>` 占位。 */
  headers: z.record(z.string(), z.string()).optional(),
  /** 应用级启用开关；关 = 所有 Bot 均不可见（连接与工具注册都跳过）。 */
  enabled: z.boolean().default(false),
  /**
   * 免审批开关（默认关）：开启后该 server 的工具调用不再弹审批卡（W5：等价于
   * 所有工具 approval:'auto'，逐工具 toolPolicies 的 'ask' 可再收回）。
   */
  autoApprove: z.boolean().default(false),
  /**
   * 逐工具策略（W5，D65 修订）：键为 MCP 原始工具名。approval 覆盖默认
   * （默认：只读→auto，写入 / 破坏性→ask；server autoApprove→auto）；
   * enabled:false 则不暴露给模型。按名字存：刷新工具列表后保留，工具消失时
   * 配置保留（设置页标灰）。
   */
  toolPolicies: z.record(z.string(), mcpToolPolicySchema).optional(),
  /**
   * 每服务器工具数上限覆盖（2026-12）：缺省 `MCP_TOOLS_PER_SERVER_MAX`(64)。插件来源的
   * server 由清单 `contributions.mcp[].maxTools` 写入（`PLUGIN_SERVER_PROTECTED_FIELDS`）；
   * 用户手建 server 没有 UI 入口，但 RPC 写入同一 schema。硬顶
   * `MCP_TOOLS_PER_SERVER_OVERRIDE_MAX`。只影响列表截断，不影响权限 / 审批。
   */
  maxTools: z.number().int().min(1).max(MCP_TOOLS_PER_SERVER_OVERRIDE_MAX).optional(),
  /**
   * 认证方式（D73）。缺省 / 非法值按同级 `headers` 推断（有 headers → `headers`，
   * 否则 `none`），所以存量数据无需迁移；`oauth` 仅允许 `transport === 'http'`。
   */
  auth: mcpServerAuthSchema,
  /**
   * 信任分级（设计 29 §11.3）：`developer` = 本机手动添加的未审核来源（如 MCPB 包安装），
   * 所有工具默认每次确认（`destructive` 之外可逐工具放宽）。缺省 = 沿用 W5 默认。
   */
  tier: z.literal('developer').optional(),
  /**
   * 来源（D73 P2 §6.5）：由 MCPB 本地包安装生成的 stdio server 记录包名 / 版本 / 包文件 sha256，
   * 供设置页标注、卸载（清理 `toolchains/mcpb/{name}@{version}/`）与完整性复核使用。
   */
  // A malformed (hand-edited) source is dropped rather than failing the whole settings parse.
  source: mcpServerSourceSchema.optional().catch(undefined),
});

/**
 * 字段级 `.catch()` 看不到兄弟字段，所以 `auth` 的缺省推断放在对象级 preprocess：
 * 输入里没有合法的 `auth` 时，按 `headers` 是否非空推断。
 */
export const mcpServerSchema = z
  .preprocess((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
    const value = raw as Record<string, unknown>;
    if (mcpServerAuthSchema.safeParse(value.auth).success) return raw;
    const headers = value.headers;
    const hasHeaders =
      typeof headers === 'object' &&
      headers !== null &&
      !Array.isArray(headers) &&
      Object.keys(headers).length > 0;
    return { ...value, auth: hasHeaders ? 'headers' : 'none' };
  }, mcpServerObjectSchema)
  .superRefine((server, ctx) => {
    if (server.auth === 'oauth' && server.transport !== 'http') {
      ctx.addIssue({
        code: 'custom',
        path: ['auth'],
        message: 'OAuth is only supported for the http (Streamable HTTP) transport',
      });
    }
  });
export type McpServer = z.infer<typeof mcpServerSchema>;

// --- 连接应用（D73，docs/design/29-connected-apps.md） -------------------------

/** 连接状态机（design 29 §6）。 */
export const appConnectionStatusSchema = z.enum([
  'not_connected',
  'connecting',
  'connected',
  'expired',
  'needs_scope',
  'tools_changed',
  'error',
  'disabled',
]);
export type AppConnectionStatus = z.infer<typeof appConnectionStatusSchema>;

/**
 * 一个应用连接（`app_connections` 一行的对外视图）。**不含任何令牌字段**：令牌
 * 只在 Token Vault / secrets 里，永不出现在 RPC 返回中。
 * 自定义 MCP server 的连接 `id` 与 `connectorId` 同为 `custom:{serverId}`。
 */
export const appConnectionSchema = z.object({
  id: z.string(),
  connectorId: z.string(),
  connectorVer: z.string().nullable(),
  /** 账号显示名（可改）。 */
  label: z.string(),
  /** 账号稳定标识（id_token sub 等），用于去重。 */
  accountSub: z.string().nullable(),
  /** stdio 自定义 server 为 null。 */
  serverUrl: z.string().nullable(),
  /** 授权服务器 issuer。 */
  issuer: z.string().nullable(),
  /** 已授予的 scope（库内以空格分隔存储）。 */
  scopes: z.array(z.string()),
  /** access token 到期时间（epoch ms；非机密元数据）。 */
  tokenExpiresAt: z.number().nullable(),
  status: appConnectionStatusSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  lastUsedAt: z.number().nullable(),
});
export type AppConnection = z.infer<typeof appConnectionSchema>;

/** 连接目标：自定义 MCP server，或目录里的 Connector（P1 起）。 */
export const appConnectTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('custom'), serverId: z.string().min(1) }),
  z.object({ kind: z.literal('catalog'), connectorId: z.string().min(1) }),
]);
export type AppConnectTarget = z.infer<typeof appConnectTargetSchema>;

/** 需要（重新）连接的原因（`setup` 需求与 `AppAuthRequiredError` 共用）。 */
export const appAuthReasonSchema = z.enum(['not_connected', 'expired', 'scope']);
export type AppAuthReason = z.infer<typeof appAuthReasonSchema>;

/**
 * 对话级权限级别（docs/design/13-permissions.md「权限级别」）：
 * - `manual`：默认档，越界写入、沙箱外执行等按授权处理；
 * - `auto`：自动授权档，自动批准文件访问与常规安装 / 技能导入；
 * - `bypass`：完全控制档，跳过审批并在网络策略允许时脱离沙箱，只保留灾难命令与
 *   应用数据目录的硬底线。
 */
export const permissionModeSchema = z.enum(['manual', 'auto', 'bypass']);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

/** 生效来源：目前只有对话自己的设置（全局无人值守模式已移除）。 */
export const permissionModeSourceSchema = z.enum(['conversation']);
export type PermissionModeSource = z.infer<typeof permissionModeSourceSchema>;

export const permissionModeStateSchema = z.object({
  /** 请求时传入的对话（可能是继承方，如委派交换会话）。 */
  conversationId: z.string(),
  mode: permissionModeSchema.default('manual'),
  /** 生效来源（对话自己的设置）。 */
  source: permissionModeSourceSchema.default('conversation'),
  /** 真正持有设置的对话；没有继承时为 null。 */
  inheritedFrom: z.string().nullable().default(null),
  /** 开启时刻；manual 时为 null。 */
  enabledAt: z.number().nullable().default(null),
  /**
   * 自动关闭时刻（epoch ms）；null = 该档未设到期时间，或状态已回落 `manual`
   * （行已删）。档位按对话落库（manual 不留行），未到期的选择重启后继续生效；
   * 到期在读路径或启动载入时回落 `manual` 并删行，手动降档 / 超上限丢弃同样
   * 回落（见 docs/design/13-permissions.md）。
   */
  until: z.number().nullable().default(null),
});
export type PermissionModeState = z.infer<typeof permissionModeStateSchema>;

/**
 * P13 任务 4: per-step completion flags of the first-run wizard. Steps stay
 * navigable in both directions; only these facts persist.
 */
export const onboardingStateSchema = z.object({
  /** The wizard finished (completed or stepped through) — never shown again. */
  completed: z.boolean().default(false),
  /** The model step ended with a saved key (persisted as a user decision). */
  modelConfigured: z.boolean().default(false),
});
export type OnboardingState = z.infer<typeof onboardingStateSchema>;

/** Partial patch for `settings.update`; missing keys keep their stored value. */
export const onboardingStatePatchSchema = z.object({
  completed: z.boolean().optional(),
  modelConfigured: z.boolean().optional(),
});
export type OnboardingStatePatch = z.infer<typeof onboardingStatePatchSchema>;

/**
 * 本机已启用的外部智能体（D72，§2.2）：键为目录 id。安装与登录态在 P4 落地；
 * P1 只用 `enabled` 判定可用。
 *
 * 存储形态对未知 / 损坏的值一律容错（`.catch`）：settings 单行解析失败会让
 * 整个核心服务起不来（domain/settings.ts），而这些字段会随版本演进。RPC 入参
 * 另用严格的 `agentSettingInputSchema`。
 */
export const agentSettingSchema = z
  .object({
    enabled: z.boolean().default(false).catch(false),
    /**
     * 已安装的目录版本（应用升级后目录版本变化 → update_available）。只由
     * core（AgentsService）写入；非 semver 的值视为未安装。
     */
    installedVersion: agentVersionSchema.optional().catch(undefined),
    /** managed = 应用私有安装；system = 使用用户已装的官方 CLI。 */
    source: z.enum(['managed', 'system']).default('managed').catch('managed'),
    /** 「加载我的个人配置」（默认关，§5）。 */
    loadUserConfig: z.boolean().default(false).catch(false),
    /**
     * 「复用本机登录」（默认关，2026-11-26 凭据策略修订）：开启后 Provider
     * 不再把该 Agent 的全局配置 / 登录根改到 KepCup 私有目录（如 Antigravity
     * 的 `GEMINI_HOME`），Agent 直接沿用本机官方登录与个人配置——凭据解析
     * 优先级「本地直读 → OAuth → API key」的第一级。多数 Agent 的凭据本就
     * 不隔离，此开关只对做了整目录隔离的 Provider 生效。
     */
    reuseLocalAuth: z.boolean().default(false).catch(false),
    /**
     * 该智能体的默认模型（设置页「智能体」）。Bot 选择它时自动带上；Bot 自己的
     * `runtime.agent.model` 为空时也回退到这里。'' = 用智能体自己的默认。
     */
    model: z.string().default('').catch(''),
  })
  .catch({
    enabled: false,
    source: 'managed',
    loadUserConfig: false,
    reuseLocalAuth: false,
    model: '',
  });
export type AgentSetting = z.infer<typeof agentSettingSchema>;

/**
 * `settings.update` 的 agents 值：按 id 与已存值**合并**（不整表覆盖），
 * 只接受用户可直接改的开关；`installedVersion` / `source` 只由 core 的
 * `agents.*`（安装、探测系统 CLI）写入。
 */
export const agentSettingInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    loadUserConfig: z.boolean().optional(),
    reuseLocalAuth: z.boolean().optional(),
    /** 默认模型（'' = 智能体自己的默认）。 */
    model: z.string().max(500).optional(),
  })
  .strict();

/**
 * 任务 Loop（D93，design 43 §5.3）：内置 pi 长任务的空转保护与软预算。
 * schema 只做粗边界；`idleStopAfter > idleWarnAfter` 与
 * `idleWindowCalls >= idleStopAfter` 由 core 适配器的 normalize 校验。
 */
export const TASK_LOOP_DEFAULTS = {
  idleGuardEnabled: true,
  idleWarnAfter: 3,
  idleStopAfter: 6,
  idleWindowCalls: 12,
  tokenSoftBudget: 0,
  /** 任务长时间没有任何执行活动时的强制结束阈值；0 = 关闭。 */
  stallTimeoutMinutes: 20,
  /** 任务总墙钟上限；0 = 关闭（仍受无活动超时与外部引擎自身时限约束）。 */
  maxWallMinutes: 240,
} as const;

const taskLoopSettingsShape = z.object({
  idleGuardEnabled: z.boolean().default(TASK_LOOP_DEFAULTS.idleGuardEnabled),
  idleWarnAfter: z.number().int().min(2).max(10).default(TASK_LOOP_DEFAULTS.idleWarnAfter),
  idleStopAfter: z.number().int().min(3).max(20).default(TASK_LOOP_DEFAULTS.idleStopAfter),
  idleWindowCalls: z.number().int().min(3).max(50).default(TASK_LOOP_DEFAULTS.idleWindowCalls),
  /** 累计计费 token 软预算；0 = 不限制。 */
  tokenSoftBudget: z
    .number()
    .int()
    .min(0)
    .max(10_000_000)
    .default(TASK_LOOP_DEFAULTS.tokenSoftBudget),
  /** 无活动超时（分钟）；0 = 关闭，开启时至少 10 分钟（高于单次工具上限）。 */
  stallTimeoutMinutes: z
    .union([z.literal(0), z.number().int().min(10).max(120)])
    .default(TASK_LOOP_DEFAULTS.stallTimeoutMinutes),
  /** 任务总墙钟上限（分钟）；0 = 不限制。 */
  maxWallMinutes: z.number().int().min(0).max(1_440).default(TASK_LOOP_DEFAULTS.maxWallMinutes),
});
/** 读取用：旧数据缺字段 / 损坏时整份设置仍可读，回落默认值。 */
export const taskLoopSettingsSchema = taskLoopSettingsShape.catch({ ...TASK_LOOP_DEFAULTS });
/**
 * `settings.update` 的部分 patch：字段全部 optional、不带 default，避免只改一个
 * 字段时把其余字段重置成默认值。交叉约束由 core 适配器 / handler 合并后校验。
 */
export const taskLoopSettingsInputSchema = z.object({
  idleGuardEnabled: z.boolean().optional(),
  idleWarnAfter: z.number().int().min(2).max(10).optional(),
  idleStopAfter: z.number().int().min(3).max(20).optional(),
  idleWindowCalls: z.number().int().min(3).max(50).optional(),
  tokenSoftBudget: z.number().int().min(0).max(10_000_000).optional(),
  stallTimeoutMinutes: z.union([z.literal(0), z.number().int().min(10).max(120)]).optional(),
  maxWallMinutes: z.number().int().min(0).max(1_440).optional(),
});
export type TaskLoopSettings = z.infer<typeof taskLoopSettingsSchema>;

/**
 * 任务并发上限（设置 → 通用 → 任务并发上限）：同时运行的任务数上限，超出后新任务
 * 排队（`等并发额度`），调大后已排队任务自动启动。
 */
export const TASK_CONCURRENCY_DEFAULTS = {
  global: TASK_CONCURRENCY_GLOBAL,
  perConversation: TASK_CONCURRENCY_PER_CONVERSATION,
} as const;

const taskConcurrencySettingsShape = z.object({
  global: z
    .number()
    .int()
    .min(TASK_CONCURRENCY_MIN)
    .max(TASK_CONCURRENCY_MAX)
    .default(TASK_CONCURRENCY_DEFAULTS.global)
    .catch(TASK_CONCURRENCY_DEFAULTS.global),
  perConversation: z
    .number()
    .int()
    .min(TASK_CONCURRENCY_MIN)
    .max(TASK_CONCURRENCY_MAX)
    .default(TASK_CONCURRENCY_DEFAULTS.perConversation)
    .catch(TASK_CONCURRENCY_DEFAULTS.perConversation),
});
/**
 * 读取用：损坏 / 越界的存量数据逐字段回落默认值（兄弟字段保留），非对象才整份回落，
 * 不让整份设置解析失败。
 */
export const taskConcurrencySettingsSchema = taskConcurrencySettingsShape.catch({
  ...TASK_CONCURRENCY_DEFAULTS,
});
export const taskConcurrencySettingsInputSchema = z.object({
  global: z.number().int().min(TASK_CONCURRENCY_MIN).max(TASK_CONCURRENCY_MAX).optional(),
  perConversation: z.number().int().min(TASK_CONCURRENCY_MIN).max(TASK_CONCURRENCY_MAX).optional(),
});
export type TaskConcurrencySettings = z.infer<typeof taskConcurrencySettingsSchema>;

/**
 * 任务详情页「执行过程」的视图模式（设置 → 通用 → 任务视图模式）：
 * - `default`：只展示第一条 LLM 消息的文字、工具调用、最后一条无工具调用的
 *   最终回复；中间轮次的文字与思考都隐藏；
 * - `verbose`（啰嗦模式）：完整时间线，保留每轮文字与可折叠的思考。
 */
export const taskViewModeSchema = z.enum(['default', 'verbose']);
export type TaskViewMode = z.infer<typeof taskViewModeSchema>;

/**
 * 连接应用（D73）的 core 自有设置（不在 `settings.update` 入参里，渲染端改不了）：
 * `toolLockBaselineDone` = 存量 MCP server 的工具锁定基线已建立（只作用一次，见
 * `core/apps/tool-lock.ts`）。读取容错：损坏的值按未完成处理。
 */
export const appsSettingsSchema = z
  .object({
    toolLockBaselineDone: z.boolean().default(false).catch(false),
    /** 开发者模式（遗留字段）：自定义 MCP / 本机连接已不再门禁；保留写接口以免旧客户端报错。 */
    developerMode: z.boolean().default(false).catch(false),
    /**
     * 污点外发控制（D73 P2，design 29 §8.3）：Bot 读取过连接应用数据后，24 小时内所有外发
     * 通道降级为逐次确认（`egress`）。默认开；设置「高级」里可关。只经 `settings.update` 的
     * `apps.taintGuard` 写。
     */
    taintGuard: z.boolean().default(true).catch(true),
    /**
     * 本机连接（todo/local-connector-authoring.md）：slug → `LocalConnectorRecord`（core 自有，
     * 只经 `apps.localConnectors.*` 写；`settings.update` 不接受）。值读取时由 core 逐条校验
     * （`domain/local-connectors.ts`），所以这里不收紧类型：一条坏记录只丢弃它自己。
     */
    localConnectors: z.record(z.string(), z.unknown()).default({}).catch({}),
  })
  .catch({
    toolLockBaselineDone: false,
    developerMode: false,
    taintGuard: true,
    localConnectors: {},
  });
export type AppsSettings = z.infer<typeof appsSettingsSchema>;

/**
 * 共享浏览器资料（W8）：用户显式建立、多个 Bot 挂同一份 Electron partition
 * （cookie / localStorage / IndexedDB），共用登录状态。只经 `browserProfiles.*` 写入。
 */
export const browserProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
});
export type BrowserProfile = z.infer<typeof browserProfileSchema>;

/**
 * InkCop 同机协作（契约 v0.3）：扩展中心「本机应用协作」启停 + API 密钥 + 可选服务地址。
 * 开启后任意 Bot 详情可关联 InkCop 智能体；不预置系统 Bot。
 * `systemBotId` 仅兼容旧配置，读写忽略。
 */
export const inkcopLocalCollabSettingsSchema = z
  .object({
    enabled: z.boolean().default(false).catch(false),
    /** v0.3：Bearer API 密钥；空则同机探测时回落 endpoint.token。 */
    apiKey: z.string().default('').catch(''),
    /** v0.3：可选服务 baseUrl（局域网/跨机）；空则用 endpoint / 127.0.0.1。 */
    baseUrl: z.string().default('').catch(''),
  })
  .catch({ enabled: false, apiKey: '', baseUrl: '' });
export type InkcopLocalCollabSettings = z.infer<typeof inkcopLocalCollabSettingsSchema>;

/** UI language selected in the renderer; core mirrors it for prompts and deterministic copy. */
export const appLanguageSchema = z.enum(['zh-CN', 'en-US']);
export type AppLanguage = z.infer<typeof appLanguageSchema>;

/**
 * D104 P1-1 插件市场的两个设置键 schema（条目 `plugins.marketplace`）。故意定义在本文件而
 * 不是 `plugin-index.ts`：settingsSchema 在这里，而 plugin-index 一带（plugins →
 * plugin-manifest → connector-catalog → types）会把 dist 的 import 图连成环，plain node
 * 直接引 `@kepcup/shared` 会踩 TDZ。
 */
const RAW_PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** 自建市场地址：只 https、无用户信息；'' = 官方市场。 */
export function isHttpsMarketplaceUrl(value: string): boolean {
  if (value === '') return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.username === '' && url.password === '';
}

export const pluginMarketplaceUrlSchema = z.union([
  z.literal(''),
  z.string().max(500).refine(isHttpsMarketplaceUrl),
]);

/** 自建市场的 Ed25519 公钥：Ed25519 原始 32 字节的 base64（44 字符）；'' = 用官方公钥。 */
export const pluginMarketplacePublicKeySchema = z.union([
  z.literal(''),
  z.string().length(44).regex(RAW_PUBLIC_KEY_PATTERN),
]);

export const settingsSchema = z.object({
  /** Renderer UI language; core reads it for prompts and onboarding copy. */
  appLanguage: appLanguageSchema.default('zh-CN'),
  /**
   * 供应商实例统一列表（对话 + 专有能力模型）。legacy `customProviders` /
   * `vendorProviders` 不在 schema 里：core 读路径先经
   * `migrateLegacyModelProviders` 把存量搬进来再解析（v0.5.6）。
   */
  modelProviders: z.array(providerInstanceSchema).default([]),
  /** "provider/modelId" or empty (= not configured yet). */
  defaultMainModel: z.string().default(''),
  defaultLightModel: z.string().default(''),
  /**
   * D87 P3c「组件审查模型」：组件制作 loop 的独立审查（REVIEW）用哪个内置模型（"provider/modelId"）；
   * '' = 跟随 Bot 主模型。评估者与生成者用不同模型能减少同源盲区。
   */
  widgetReviewModel: z.string().default(''),
  /**
   * D112「微应用模型」：微应用 `ai.chat` / `ai.session` 的宿主策略锚点（"provider/modelId"）；
   * '' = 跟随 Bot 轻量模型（再退 Bot 主模型）。微应用不能指定厂商 / 模型 id（55 §8.2）。
   */
  microAppModel: z.string().default(''),
  /**
   * 专有模型按能力各配一条（供应商实例 + 模型），见 16-capability-models.md。
   * 向量来源 source='provider' 时使用 capabilityModels.embedding。
   */
  capabilityModels: capabilityModelsSchema.prefault({}),
  /** Per-provider concurrent model-call limit; `default` covers the rest. */
  providerConcurrency: providerConcurrencySchema.prefault({}),
  /** Embedding (vector) source (P07, settings key `embedding` in 03-data-model). */
  embedding: embeddingConfigSchema.prefault({}),
  /**
   * 联网检索供应商（docs/design/21-web-search.md）：web_search 工具按此路由；
   * key 存密钥表 `websearch:{provider}`，null = 未配置（工具返回结构化
   * setup 需求，见 18-inline-setup）。
   */
  webSearch: webSearchConfigSchema.prefault({}),
  /**
   * MCP server 列表（docs/design/23-mcp-and-subagent.md D65）：整体覆盖 patch；
   * 密钥在 secrets 表，设置 UI 写占位符。默认空 = 未配置任何 server。
   */
  mcpServers: z.array(mcpServerSchema).default([]),
  /** 共享浏览器资料（W8）：只经 `browserProfiles.*` 写入，settings.update 不接受。 */
  browserProfiles: z.array(browserProfileSchema).default([]).catch([]),
  /**
   * Launch at login (P13 任务 3): default ON per docs/dev/phases/P13-release.md.
   * The value lives in core's settings row; the main process applies it to the
   * OS (setLoginItemSettings / XDG autostart) whenever it changes and at
   * platform-port bind (`platform.autostart` event).
   */
  launchAtLogin: z.boolean().default(true),
  /**
   * 侧栏「工作台」入口（D90）：默认关闭；设置 → 通用 或定时任务增多时的引导可打开。
   * 关闭时不显示入口与其分隔线。
   */
  workbenchEnabled: z.boolean().default(false),
  /**
   * 侧栏「显示“管家”」（设置 → 通用）：默认开启；仅当用户存在非管家 Bot 时设置页才显示
   * 该开关。关闭时左栏不显示管家会话条目（数据与分组 / 折叠状态保留，重新开启即恢复），
   * 不影响已打开的管家对话、工作台、审批与配置。旧配置无该字段时按默认开启处理。
   */
  showButler: z.boolean().default(true),
  /**
   * 侧栏「显示数字员工之间的对话」（设置 → 通用）：默认关闭；打开后左栏恢复显示
   * Bot↔Bot 配对会话分组（bot_direct，数据源 conversations.listPairs）。
   * 关闭时左栏不挂载该分组、不预热，配对会话本身与委派药丸入口不受影响。
   * 旧配置无该字段时按默认关闭处理。
   */
  showBotPairs: z.boolean().default(false),
  /**
   * 用户在「定时任务增多 → 启用工作台？」引导里点了「暂不启用」并确认「知道了」后为 true，
   * 之后不再弹出任一层引导。
   */
  workbenchNudgeDismissed: z.boolean().default(false),
  /**
   * 事项排序方式（D90 §5.2）：false = 按开始时间（默认；越早要执行的在前，无时间的排最后，
   * 此时禁止拖拽），true = 自定义排序（手动拖拽顺序 `position`，可自由拖拽）。
   * 只决定列表怎么排，**不改写 `position`**：切回自定义排序要回到原来的手动顺序。
   */
  workbenchTodoCustomOrder: z.boolean().default(false),
  /**
   * InkCop 同机协作（v0.3）：扩展中心启停 + apiKey + 可选 baseUrl。
   */
  inkcopLocalCollab: inkcopLocalCollabSettingsSchema.prefault({}),
  /**
   * First-run onboarding state (P13 任务 4), stored in the existing settings
   * row — no new migration. 没有可用模型时主窗口的持续提示按「无厂商 Key」
   * 判定（不再有 modelSkipped 标记：模型步必配，2026-11 修订）.
   */
  onboarding: onboardingStateSchema.prefault({}),
  /**
   * 计算机操控（D105，docs/design/52 §6）：全局安全开关，默认关闭。
   * 平铺顶层布尔（generic 标量条目纪律：不嵌套，settings-catalog.test 的
   *「plain top-level scalars」pin）；开启后任务 loop 里才可能注册 `computer_*`
   * 工具（还需平台支持 + helper 可用）；权限引导在设置页 browser 分区
   * 的 computer-use 锚点区块。
   */
  computerUseEnabled: z.boolean().default(false),
  /**
   * 电源控制（docs/design/70-macos-power-helper.md）：Mac 电源特权 helper
   * （LaunchDaemon）的全局安全开关，默认关闭。只能由用户在设置页打开
   * （条目 `power.control`，`user-only`）。开启即为用户一次性预授权：
   * 任务 loop 才注册 `power` 工具，运行期执行关机 / 重启 / 休眠不再弹应用内
   * 审批卡、也不触发任何系统授权框（无人值守场景要求）；helper 安装本身在
   * 设置页由用户手动触发一次管理员授权。
   */
  powerEnabled: z.boolean().default(false),
  /**
   * D154 补充 2「Bot Home 信任模式」：Bot 可以在**自己的**文件夹内自由读写
   * （默认开启）。开启时该 Bot 的所有 run——对话轮、只读任务、workdir /
   * workspace 任务、子代理——都能直接读写自己的 home，文件工具不弹授权卡，
   * home 内的敏感文件名（`.env*` / `*.pem` / `*.key` 等）与 `.git` 控制文件
   * 也放行；shell 仍走沙箱（策略把 home 对所有 run 设为读写）。关闭后回到
   * D154 §5 的严格语义（只有 `cwd:'home'` 写任务可写、敏感名全拒）。
   * 平铺顶层布尔（generic 标量条目纪律）；只影响本 Bot 自己的 home，其他
   * Bot 的 home、应用数据目录红线与硬链接 / 符号链接逃逸规则不变。
   * 全局安全开关，只能由用户在设置卡里改（`write('user-only')`）。
   */
  botHomeTrusted: z.boolean().default(true),
  /**
   * 真实浏览器（可选驱动，docs/design/69-real-browser-driver.md）：默认关闭。
   * 开启后 Bot 浏览器工具改走「Chrome MV3 扩展 + 桌面本地 relay + 扩展内
   * chrome.debugger」驱动真实 Chromium，复用用户真实登录态；关闭时走内置
   * Electron BrowserHost（默认）。全局安全开关，只能由用户在设置卡里改
   * （`write('user-only')`）；真实模式限制（无每 Bot Cookie 隔离等）见文档。
   */
  browserRealEnabled: z.boolean().default(false),
  /**
   * 外部智能体（D72）：目录 id → 本机启用状态。并发不另设字段，沿用
   * `providerConcurrency['agent:{id}']`（catchall）。
   */
  agents: z.record(z.string(), agentSettingSchema).default({}).catch({}),
  /** 用户自定义 Agent 条目（预留，本期 UI 不开放、运行时不读取）。 */
  // 预留字段的存储形态宽松（条目 schema 由读取方按 agentCatalogEntrySchema
  // 逐条 safeParse），避免未来格式变化让 settings 整体解析失败。
  customAgents: z.array(z.unknown()).default([]).catch([]),
  /**
   * 默认任务执行引擎（2026-11 修订，design 28 §8）：Bot 的 `runtime.agent.id`
   * 为空（跟随应用默认）时，任务由它驱动。'' = 内置 pi 引擎；目录 agent id =
   * 外部智能体（模型用 `agents[id].model`，再空 = Agent 默认）。对话轮固定
   * 内置引擎，不受本字段影响。
   */
  defaultTaskAgentId: z.string().default('').catch(''),
  /**
   * 后台任务模型（2026-11 修订）：摘要 / 反思 / 记忆整理 / 画像整理 / Wiki
   * 维护 / 技能生成等整理类后台 loop 用的内置模型；'' = 轻量模型 → 主模型。
   * Bot 可用 `runtime.background_model` 覆盖。分诊 / 上下文压缩 / 微应用不走
   * 本字段（仍走轻量模型链）。
   */
  backgroundModel: z.string().default('').catch(''),
  /**
   * D151 P0.5「系统提示词易变段下沉」的**内部回滚开关**（默认开，不登记设置目录
   * 条目、本阶段不做 UI）：开启时 `<my_state>` / `<relevant_memories>` /
   * `<conversation_info>` 的当前时间 / `<workdir>` 移出 system prompt，放进同一条
   * user message 里 `<conversation_context>` 之后的 `<run_context>` 块；关闭即
   * **逐字节**回到旧拼法。与压缩触发开关（`conversation-compaction.enabled`，P4）
   * 分离——本开关只决定易变段的位置，不决定是否压缩。
   */
  promptCacheStability: z.boolean().default(true),
  /**
   * D151 对话上下文自动压缩（P1 使用，P4 才登记设置目录条目
   * `general.conversation-compaction` 与 UI）：是否触发压缩。`false` = 停触发，
   * 已有标记位 / 摘要继续生效（P2 起为全量尾部 + 安全硬顶，**不**回落
   * 30 条 / 4000 token）。顶层标量：generic 适配器只支持顶层键。
   */
  conversationCompactionEnabled: z.boolean().default(true),
  /** D151：压缩阈值之一——未被压缩覆盖的用户轮数达到该值即触发。 */
  conversationCompactionMaxRounds: z.number().int().min(1).max(1000).default(50).catch(50),
  /** D151：压缩阈值之二——最近 turn run 的 prompt tokens / 模型窗口占比。 */
  conversationCompactionContextRatio: z.number().min(0.3).max(0.9).default(0.5).catch(0.5),
  /**
   * D151：压缩保守度——`end_seq` 从尾部至少留 N 个闭环轮不压（默认 0 = 尽量压）。
   * 只影响压缩终点，不截装配尾部。
   */
  conversationCompactionKeepRecentRounds: z.number().int().min(0).max(100).default(0).catch(0),
  /** D93：内置任务 Loop 的空转检测与软预算（设置 → 通用 → 任务 Loop）。 */
  taskLoop: taskLoopSettingsSchema.prefault({}),
  /** 任务并发上限（设置 → 通用 → 任务并发上限）。 */
  taskConcurrency: taskConcurrencySettingsSchema.prefault({}),
  /**
   * 任务详情页「执行过程」的视图模式（设置 → 通用 → 任务视图模式）：默认只留
   * 首尾文字与工具调用，啰嗦模式保留完整时间线；缺省 = 默认。
   */
  taskViewMode: taskViewModeSchema.default('default').catch('default'),
  /** 连接应用（D73）的 core 自有状态，如工具锁定基线标记。 */
  apps: appsSettingsSchema.prefault({}),
  /**
   * D96 远程遥控：总开关（默认关）。开启后桌面主动外连中转（anchor）；
   * 配对设备 ≡ 本机用户全权（设置目录条目 `remote.enabled`）。
   */
  remoteEnabled: z.boolean().default(false),
  /** D96 远程遥控：中转地址，默认公共服务，自建用户可改（条目 `remote.relay`）。 */
  remoteRelayUrl: relayEndpointSchema.default(DEFAULT_RELAY_URL),
  /**
   * D104 P1-1 插件市场：是否随市场索引定时检查更新（只控制定时拉取；手动 refresh /
   * 打开市场页仍联网）。条目 `plugins.updates`。
   */
  pluginAutoCheckUpdates: z.boolean().default(true),
  /**
   * D104 P1-1 插件市场：市场地址；'' = 官方市场（`PLUGIN_INDEX_BASE_URL`），自建须 https 且
   * 同时登记自己的签名公钥（`pluginMarketplacePublicKey`）。条目 `plugins.marketplace`。
   */
  pluginMarketplaceUrl: pluginMarketplaceUrlSchema.default(''),
  /**
   * D104 P1-1 插件市场：自建市场的 Ed25519 公钥（原始 32 字节的 base64）；'' = 用内置
   * 官方公钥。这是供应链信任根，只能由用户在卡片里改（条目 `plugins.marketplace`）。
   */
  pluginMarketplacePublicKey: pluginMarketplacePublicKeySchema.default(''),
  /**
   * 自定义 Node.js 可执行文件路径；'' = 自动检测（条目 `environment.node`）。
   * 必须是绝对路径且可执行；无效时回退自动检测（不阻断，状态 detail 标明）。
   */
  customNodePath: z.string().max(4096).default(''),
  /**
   * 用户个人资料（Profile）显示名；'' = 未设置（界面显示默认称呼）。条目
   * `profile.user-name`，设置页「个人资料」编辑。
   */
  userProfileName: z.string().default(''),
  /**
   * 用户头像引用：'' = 未设置；`upload:{fileName}` 指向 core `user/avatar/` 下
   * 的当前上传文件（只保留最新一张）。条目 `profile.user-avatar`。
   */
  userProfileAvatar: z.string().default(''),
});
export type Settings = z.infer<typeof settingsSchema>;

// ---------------------------------------------------------------------------
// Conversation / message / attachment
// ---------------------------------------------------------------------------

export const conversationTypeSchema = z.enum([
  'direct',
  'project',
  'card',
  'bot_direct',
  'dm',
  'remote_delegation',
]);
export type ConversationType = z.infer<typeof conversationTypeSchema>;

/**
 * 列表视图里每个项目组最多带几个成员头像预览（`Conversation.memberPreviews`，按入群
 * 顺序取前 N 个）。头像堆叠（ProjectAvatarStack）在 40px 内画不下更多，渲染端
 * 自行拼预览时也应按这个上限截断。
 */
export const PROJECT_MEMBER_PREVIEW_MAX = 9;

/**
 * 项目组插件连接授权（D105 P2 扩展，project_plugin_connections 表）：多连接插件
 * （邮箱 / 连接器账号 / IM 账号 / MCP 实例）在项目组的精确授权单位；`kind` 决定
 * `refId` 指哪一类连接，选中项只在项目会话与项目任务内生效。
 */
export const projectPluginConnectionKindSchema = z.enum(['mail', 'connector', 'im', 'mcp']);
export type ProjectPluginConnectionKind = z.infer<typeof projectPluginConnectionKindSchema>;

export const projectPluginConnectionSchema = z.object({
  pluginId: z.string(),
  kind: projectPluginConnectionKindSchema,
  refId: z.string(),
});
export type ProjectPluginConnection = z.infer<typeof projectPluginConnectionSchema>;

export const conversationSchema = z.object({
  id: z.string(),
  type: conversationTypeSchema,
  title: z.string().nullable(),
  /** 项目目标（该项目主要处理什么事务）；单聊恒为空。 */
  goal: z.string().nullable().optional(),
  directBotId: z.string().nullable(),
  /** 项目负责人；project 恒非空，direct 与 card 恒为空。 */
  leadBotId: z.string().nullable().optional(),
  /**
   * Owning project of a `card` conversation. Null for `direct` and `project`.
   * Foreign-key safety net only; the service deletes card conversations
   * (runs, FTS, attachments) and is not wired in this slice.
   */
  parentProjectId: z.string().nullable().default(null),
  /**
   * Board card (todo id) of a `card` conversation. Null for `direct` and
   * `project`. No foreign key: card deletion is service-driven.
   */
  cardTodoId: z.string().nullable().default(null),
  /**
   * D113 (D71 v2): the delegating bot (A) of a `bot_direct` exchange
   * conversation. Null for every other type.
   */
  fromBotId: z.string().nullable().default(null),
  /**
   * D113 (D71 v2): the executing bot (B) of a `bot_direct` exchange
   * conversation. Null for every other type.
   */
  toBotId: z.string().nullable().default(null),
  /**
   * 配对会话键（D157）：`owner:<principalId>|<字典序 botA>:<botB>`，仅
   * `bot_direct` 持久配对会话带；存量单轮交换会话缺省。
   */
  pairKey: z.string().nullable().optional(),
  /** Currently bound workdir (P04); null = none. */
  workdirId: z.string().nullable(),
  readOnly: z.boolean(),
  /**
   * 归档时间：从对话列表「移除」= 置归档标记（数据、消息、wiki 全留）。
   * 非空 = 该会话不在对话列表里，但仍在通讯录里，可恢复。
   */
  archivedAt: z.number().nullable().optional(),
  summary: z.string().nullable(),
  summaryUptoSeq: z.number(),
  lastSeq: z.number(),
  lastReadSeq: z.number(),
  lastMessageAt: z.number().nullable(),
  createdAt: z.number(),
  /** Present in list output: the direct bot (single chat). */
  bot: botSchema.nullable().optional(),
  /**
   * D105：项目详情输出——该项目会话内叠加授权的插件 id（project_plugins 表）；
   * 非项目会话缺省。
   */
  plugins: z.array(z.string()).optional(),
  /**
   * 项目详情输出——该项目会话内的**精确连接授权**（project_plugin_connections 表）：
   * 选中项在项目会话与项目任务里对全体成员 Bot 可用，不写成员 Bot 自己的绑定；
   * 非项目会话缺省。
   */
  pluginConnections: z.array(projectPluginConnectionSchema).optional(),
  /**
   * 项目成员的头像预览（侧栏与顶部药丸堆叠用）。单聊缺省；
   * 只在列表/详情视图上补，不入库；至多 {@link PROJECT_MEMBER_PREVIEW_MAX} 个。
   */
  memberPreviews: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        avatar: z.string().nullable(),
        /** 上传头像的遮罩形状；缺省 = 'circle'。 */
        avatarMask: botAvatarMaskSchema.optional(),
        /** 上传头像的内边距（像素，0-16）；缺省 = 0。 */
        avatarPadding: botAvatarPaddingSchema.optional(),
        /** 成员 Bot 的强调色；缺省 = 未显式设置（堆叠里回退预置头像色）。 */
        accentColor: botAccentColorSchema.optional(),
      }),
    )
    .optional(),
  unreadCount: z.number().optional(),
  runningBotIds: z.array(z.string()).optional(),
  /**
   * Present in list output: 该会话最后一条可预览消息的单行文本——文本消息取
   * 原文，卡片消息整理成「icon + 标题 + 摘要」（左栏预览的数据源）；渲染端
   * 按会话打开/消息事件继续维护同一字段。
   */
  lastMessageText: z.string().optional(),
  /** Sequence of the exact row that produced `lastMessageText`, when known. */
  lastPreviewSeq: z.number().optional(),
  /**
   * Owning principal of a `direct` conversation (62.11 C3): the conversation is
   * scoped to that human principal. Null / absent on single-user installs and
   * on `dm` / `project` rows (their participants live in
   * `peerPrincipalIds` / the host's directory, not an owner).
   */
  ownerPrincipalId: z.string().nullable().optional(),
  /**
   * Principals taking part in a `dm` conversation (62.11 C3), from the
   * conversation's principal roster (left rows excluded); renderers use it to
   * show member cards. Absent on every other conversation type.
   */
  peerPrincipalIds: z.array(z.string()).optional(),
});
export type Conversation = z.infer<typeof conversationSchema>;

/**
 * 对话上下文自动压缩记录（D151，main.db conversation_compactions）。
 * 每行是本次重新汇总后的**完整滚动摘要**（覆盖 `[1, endSeq]`）；历史行只作审计 /
 * 反查索引，装配只读最新一行。`seq` 是对话内压缩序号，从 1 递增。
 */
export const conversationCompactionSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  seq: z.number().int().positive(),
  summary: z.string(),
  startSeq: z.number().int().nonnegative(),
  endSeq: z.number().int().nonnegative(),
  startMessageId: z.string().nullable(),
  endMessageId: z.string().nullable(),
  /** 本次区间内的用户轮次数（遥测 / 展示）。 */
  rounds: z.number().int().nonnegative(),
  /** 摘要自身的 token 估算（装配预算用）。 */
  tokenEstimate: z.number().int().nonnegative(),
  /** 压缩所用模型（后台模型链解析结果）；未记录时为 null。 */
  provider: z.string().nullable(),
  model: z.string().nullable(),
  /** 执行压缩的 run（runs.db，跨库无外键）。 */
  runId: z.string().nullable(),
  /** `partial` = 区间被截断或含放弃轮次；失败不落库。 */
  status: z.enum(['ok', 'partial']),
  createdAt: z.number(),
});
export type ConversationCompaction = z.infer<typeof conversationCompactionSchema>;

// Defined ahead of the Runs section: taskEventContentSchema (below) uses it.
export const runStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'waiting_lease',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

/**
 * `task_event`（D75，docs/design/30-supervisor-and-tasks.md §2.4）：Bot 与其
 * 任务之间的私有往返条目（交代 / 追加 / 取消 / 提问 / 结果 / 失败），
 * `owner_bot_id` 归属该 Bot，用户不可见。
 */
export const messageKindSchema = z.enum(['text', 'system_event', 'card', 'task_event']);
export type MessageKind = z.infer<typeof messageKindSchema>;

/**
 * A local file the bot created, modified or deleted in one run. Paths are
 * absolute and stay on disk; the conversation only carries the list for the
 * UI file cards.
 */
export const messageArtifactSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  change: z.enum(['created', 'modified', 'deleted']),
  /** Bytes on disk when the file was recorded (absent when unknown). */
  size: z.number().int().nonnegative().optional(),
  /**
   * 持久副本路径（D95）：`send_message` 发出的文件在附件库有一份副本。源路径
   * 可能随任务 workdir 回退 / `.generated` 清理而消失；预览读取失败时渲染层
   * 回退到这份副本。缺省 = 没有副本（普通写文件卡）。
   */
  durablePath: z.string().min(1).optional(),
  /**
   * 任务产物来源（D95）：从该任务的终态条目合并到本轮回答时标记。渲染层据此
   * 只隐藏**同一个任务**已进入文件卡的进度附件（同名文件分属不同任务 / 轮次
   * 时不误伤）；历史条目没有该字段 = 不参与去重。
   */
  sourceTaskId: z.string().min(1).optional(),
});
export type MessageArtifact = z.infer<typeof messageArtifactSchema>;

export const textContentSchema = z.object({
  text: z.string(),
  /**
   * 初始化问询（bot_setup_question）的用户回答：是一条真实用户消息（照常进
   * 上下文、触发响应 run），但 UI 不渲染它的气泡——回答由问题卡片自己的
   * 已答行展示（参考 Grok）。
   */
  setupAnswer: z.boolean().optional(),
  /**
   * 对话提问卡（`conversation_question`）的用户回答：与 setupAnswer 同口径——
   * 是一条真实用户消息（照常进上下文、触发下一轮），但 UI 不渲染气泡，回答
   * 由提问卡片的已答行展示。
   */
  questionAnswer: z.boolean().optional(),
  /**
   * 跨 Bot 委派。v2（D113）：A 的任务消息落在 `bot_direct` 交换会话里，
   * 是一条 A 的 bot 消息（进上下文、触发 B 的响应 run），发送者按 A 渲染；
   * v1 存量：B 私聊里的「用户代发」消息（UI 打「由 A 代你发出」标签），
   * 记忆反思不把它当作用户本人的话。
   */
  /**
   * `task`（D75 §2.4.2）：任务发出的可见中间说明（进度），渲染为「你（任务
   * t_x）」；`taskId` 指向任务 run。
   */
  /**
   * `voice`（53 号修订 v2 V2-1）：语音对话模式的用户消息——正文即语音转写文本，
   * 随附音频附件仅为原始录音存档；Bot 回复由客户端自动转语音播报。
   */
  origin: z
    .enum(['delegation', 'task', 'widget', 'workbench', 'voice', 'avatar', 'relay'])
    .optional(),
  /**
   * origin = 'workbench'（D90）时：工作台代用户派发事项的可见消息，对应的事项与
   * 执行记录。界面渲染成派发卡；记忆反思不把 source='butler' 的派发当用户原话。
   */
  todoId: z.string().optional(),
  todoRunId: z.string().optional(),
  /**
   * origin = 'workbench' 且为 true：这不是派发，而是对「已派发、仍在途」事项的文字更新通知（标题 / 说明变了）。
   * `todoRunId` 是那次在途派发；界面渲染成「事项更新」卡。它不开启新的交付追踪，也不会让执行记录因这一轮失败 / 静默而被结算。
   */
  todoUpdate: z.boolean().optional(),
  /**
   * origin = 'workbench' 且触发这次派发的操作是管家做的（actor = 'butler'）时为 true：派发卡可标「管家代你安排」，
   * 记忆反思不把这条文字当作用户原话（D90 §4.4）。
   */
  viaButler: z.boolean().optional(),
  /**
   * origin = 'workbench' 且事项内容由管家起草或改写过（source = 'butler'）时为 true：说明里可能混入管家读到的
   * 外部内容，执行者上下文按不可信数据包裹（与 viaButler 取并集）；不代表这次派发是管家操作的。
   */
  butlerDrafted: z.boolean().optional(),
  /** origin = 'widget'（D87 P4 L3）时发出它的组件与版本：用户经组件回传、确认后发出的消息。 */
  widgetId: z.string().optional(),
  widgetVersion: z.number().int().optional(),
  /**
   * origin = 'relay'（D149，docs/design/27 §3.9）：另一个 Bot 代用户发到本对话的消息——
   * 外观与用户消息一致，底部标「由 A 代发」；B 按用户指令处理，结果留在本对话、不回传。
   * `fromRunId` 是发起方那一轮的 run id，宿主据此做单轮限流与同文去重。
   */
  relay: z
    .object({
      fromBotId: z.string(),
      fromBotName: z.string(),
      fromRunId: z.string().optional(),
    })
    .optional(),
  /** origin = 'delegation' 时对应的委派行。 */
  delegationId: z.string().optional(),
  /** origin = 'delegation' 时代为转交的 Bot（A）的 id：UI 标签与上下文渲染用。 */
  delegatedBy: z.string().optional(),
  /**
   * origin = 'delegation' 且为 true（D114）：发起方对进行中委托的追加消息
   * （交换会话里 A 的后续 bot 消息；委派宿主据此把 pending 补充投给 B）。
   */
  delegationUpdate: z.boolean().optional(),
  /**
   * D157: a free-form message between two bots in their persistent pair
   * conversation (sent by `message_bot`). Distinguishes a chat wake from a
   * delegated task message (which carries `origin: 'delegation'`).
   */
  botChat: z.boolean().optional(),
  /**
   * D157 回传：发这条自由对话消息时所在的对话（origin）与触发那一轮的消息 id。
   * 对方回复时宿主把回复回传到 origin 对话并唤醒发送方（bot_reply 事件）。
   */
  botChatOrigin: z
    .object({
      conversationId: z.string(),
      messageId: z.string().nullable().optional(),
    })
    .optional(),
  /** origin = 'task' 时发出该消息的任务（run id）。 */
  taskId: z.string().optional(),
  /**
   * origin = 'task' 且为任务自动投送的中间说明（D54 / D75 §6.1）：界面可见，
   * 不进 Bot / 任务的模型上下文（滚动摘要、最近窗口、消息工具、`<tasks>`）。
   * 任务主动 `send_message` 不带此标记。
   */
  interim: z.boolean().optional(),
  /**
   * 定时触发的对话轮发出的消息（D80）：来源定时任务与其标题快照，气泡下方
   * 显示「⏰ 标题」，点开定时任务列表。
   */
  scheduleId: z.string().optional(),
  scheduleTitle: z.string().optional(),
  /**
   * 工作台事项派发引出的对话轮回复（D90 §4.5）：不带 `origin`，但带
   * `todoId` / `todoRunId` 与标题快照，气泡下方显示「📋 标题」，点开工作台该事项。
   */
  todoTitle: z.string().optional(),
  /**
   * 分享批次 id（D94，docs/design/44-macos-share-extension.md）：这条用户消息
   * 来自系统 Share Extension。带这个字段的消息，其附件在上下文里额外带
   * workspace 副本路径（按查看 Bot 物化）；UI 据此显示「通过系统分享导入」。
   */
  shareIntakeId: z.string().regex(SHARE_INTAKE_ID_PATTERN).optional(),
  /**
   * 多客户端协作（D121）：发这条用户消息的客户端（设备）。纯展示元数据，
   * 不进模型上下文；多端在线时 UI 显示「来自 X」。
   */
  client: collabClientRefSchema.optional(),
  /**
   * origin = 'avatar' (62.06 / 62.04 §3): the message was sent on behalf of the
   * principal by their local avatar bot over the principal's own connection
   * (`senderType` stays 'user'). `botName` is the avatar bot's display name for
   * the bubble badge — bot ids are device-local, so only the name travels.
   */
  avatar: z.object({ botName: z.string() }).optional(),
  /**
   * Bot 在本轮回答中创建 / 修改的本地文件（消息下方的文件卡列表）。路径是
   * 工具实际写入的绝对路径；渲染层按扩展名选择预览方式，用户点击后在覆盖层
   * 里查看，不进模型上下文。
   */
  artifacts: z.array(messageArtifactSchema).optional(),
});
export const systemEventContentSchema = z.object({
  event: z.string(),
  text: z.string(),
  /**
   * 协作暂停卡（event = episode_paused，D92 T1a）：指向被熔断暂停的回合，
   * 界面上的「继续 / 停止」据此调用 episodes.resume / episodes.stop。
   */
  episodeId: z.string().optional(),
  /** Bot candidates rendered as clickable actions (e.g. group no-claim prompt). */
  botIds: z.array(z.string()).optional(),
  /** The user batch this event refers to (e.g. re-dispatch after a click). */
  batchId: z.string().nullable().optional(),
  /**
   * Setup-interview question candidates (event = bot_setup_question): rendered
   * as clickable answer rows under the question, plus a free-text custom
   * answer input that the UI always provides.
   */
  options: z.array(z.string()).optional(),
  /**
   * 任务提问卡（D75 §2.4.6，event = task_question）：用户的回答（点选的选项，
   * 或对话轮经 inject_task 转交的自由文本）；未答时缺省。
   */
  answer: z.string().optional(),
  /** 任务提问卡的模式（D87 P4 L2）：缺省 = single（存量卡）。 */
  questionMode: askUserModeSchema.optional(),
  /** 表单模式的字段（D87 P4 L2）。 */
  questionFields: z.array(askUserFieldSchema).optional(),
  /**
   * 任务提问卡（event = task_question）：提问任务所属的 Bot。上下文渲染据此把
   * 问题标成「某 Bot 的任务提问」而不是系统消息（问题文字来自任务的模型输出，
   * 不可信，D75 审查 H1）。
   */
  taskBotId: z.string().optional(),
  /**
   * 对话提问卡（event = conversation_question）：发问的 Bot。上下文渲染据此
   * 把问题标成「某 Bot 向用户提问」并包 `<untrusted>`（其他 Bot 视角尤其重要）。
   */
  questionBotId: z.string().optional(),
  /**
   * Bot 内部事务事件（wiki 入库、环境安装、技能导入、调度触发等，见
   * INTERNAL_SYSTEM_EVENTS）：消息照常落库并进入 Bot 的上下文/触发，但不算
   * 对话内容——用户可见读路径（messages.list、message.created 推送）把它
   * 过滤掉。Bot 怎么执行任务、怎么整理自己的知识库是对话外的事务。
   */
  internal: z.boolean().optional(),
  /**
   * 管家路由卡（D70，event = route_suggestion）：建议去哪——直聊某个 Bot、
   * 去某个已有项目组，或由管家转交（delegate，需用户点「交给它处理」确认）。
   */
  route: z
    .object({
      kind: z.enum(['bot', 'project', 'delegate']),
      botId: z.string().optional(),
      conversationId: z.string().optional(),
      /** delegate 时要转交的事（用户确认后管家据此委派）。 */
      task: z.string().optional(),
    })
    .optional(),
  /**
   * 定时任务回执卡（D80，event = schedule_created）：创建时的快照；`status`
   * 随取消 / 完成回写。
   */
  schedule: z
    .object({
      id: z.string(),
      /** Null for a workbench todo assigned to a project (its dispatch @-mentions the lead). */
      botId: z.string().nullable(),
      title: z.string(),
      note: z.string(),
      kind: z.enum(['once', 'cron']),
      runAt: z.number().nullable(),
      cron: z.string().nullable(),
      timezone: z.string(),
      origin: z.enum(['tool', 'offer', 'proposal', 'commitment', 'workbench']),
      /** origin = 'workbench' (D90): the todo the receipt card belongs to. */
      todoId: z.string().optional(),
      status: z.enum(['active', 'done', 'cancelled']),
      /**
       * D88：这条定时任务已移交给另一个 Bot（在对方那边重建，这里随之取消）。卡片显示
       * 「已移交给 {name}」。
       */
      handedOverTo: z.object({ botId: z.string(), name: z.string() }).optional(),
    })
    .optional(),
  /**
   * Bot 资产移交（D88，event = bot_handover 写在接手方 B 的私聊、bot_handed_over 写在
   * 移交方 A 的私聊）：本次移交 / 共享 / 复制的条目（一行一项，宿主生成）与发起方写的交接要点
   * （仅 B 侧；模型输出，上下文里包 `<untrusted>`）。
   */
  handover: z
    .object({
      handoverId: z.string(),
      fromBotId: z.string(),
      fromBotName: z.string(),
      toBotId: z.string(),
      toBotName: z.string(),
      /** 移交（move）与职责改写的条目：此后归接手方。 */
      items: z.array(z.string()),
      /** 共享 / 复制的条目：接手方也有了，移交方仍保留。 */
      kept: z.array(z.string()).default([]),
      note: z.string().default(''),
    })
    .optional(),
  /**
   * 定时提议卡（D80，event = schedule_offer）：Bot 用 offer_schedule 提出的
   * 具体时间；用户点「设置」后宿主确定性创建（scheduleId），点「不用了」记为
   * declined；同一 Bot 的新提议把旧的待定提议标为 superseded。
   */
  offer: z
    .object({
      botId: z.string(),
      title: z.string(),
      note: z.string(),
      when: z.string(),
      timezone: z.string().nullable(),
      question: z.string(),
      status: z.enum(['pending', 'accepted', 'declined', 'superseded', 'expired']),
      scheduleId: z.string().optional(),
      decidedAt: z.number().optional(),
    })
    .optional(),
  /**
   * 对话内设置卡（event = setting_card，todo/conversational-app-setup.md §6.1）：Bot 用
   * settings_change 出的卡（含 direct 档的回执卡）；`state` 随用户操作 / 过期 / 被新卡顶替回写，
   * 写回方式同 schedule_offer。
   */
  setting: settingCardContentSchema.optional(),
  /**
   * 设置卡落定后唤醒 Bot 的一次性内部事件（event = setting_card_resolved，§6.2）的结构化部分；
   * 消息本身带 `internal: true`。
   */
  settingResolved: settingCardResolvedSchema.optional(),
});
export type SystemEventContent = z.infer<typeof systemEventContentSchema>;
export type ScheduleReceiptSnapshot = NonNullable<SystemEventContent['schedule']>;
export type ScheduleOfferContent = NonNullable<SystemEventContent['offer']>;
export type HandoverEventContent = NonNullable<SystemEventContent['handover']>;
/**
 * Card message (P03): the payload itself lives in the approvals table; the
 * message row only links to it so collapsed/updated rendering follows the
 * approval state. P04 adds the run-changes card, which links a run instead.
 */
export const cardContentSchema = z.object({
  cardType: z.string(),
  /**
   * 卡片发起方 Bot 的写入时快照（bot_direct 配对会话「谁拉起的就靠哪边」用）：
   * 任务 / 监看 / 触发器 / 委派 / 审批卡写入时固化发起方 id，渲染端优先读它，
   * 缺省再回退各自 store 查询（旧卡没有该字段，行为不变）。
   */
  ownerBotId: z.string().optional(),
  approvalId: z.string().default(''),
  /**
   * Mid-turn permission cards only: an in-session folded record hint (the
   * message itself is in-memory only — see `isApprovalRecordCard`).
   */
  record: z.boolean().optional(),
  /** Run-changes cards only: the run the changes belong to. */
  runId: z.string().optional(),
  /** Delegation cards only (D71, cardType delegation_sent / delegation_result). */
  delegationId: z.string().optional(),
  /**
   * Watch cards only (W7, cardType `watch`): the watch, which moment the card
   * marks (created / alert), the alert sequence, the idempotency key
   * (`watch:{id}:{seq}:{hash}`) and the alert's page-diff summary (web content:
   * untrusted when shown to a bot). Pauses are not cards: see `app.notice`.
   */
  watchId: z.string().optional(),
  watchEvent: z.enum(['created', 'alert']).optional(),
  watchSeq: z.number().int().optional(),
  watchKey: z.string().optional(),
  watchSummary: z.string().optional(),
  /**
   * Trigger cards only (D146, cardType "trigger"): the trigger and which
   * moment the card marks (created / fired / status change).
   */
  triggerId: z.string().optional(),
  triggerEvent: z.enum(['created', 'fired', 'status']).optional(),
  /**
   * Mail cards only (D84, cardType `mail`): which account, the IMAP UID and a
   * short summary of the arrived mail. The body stays out of the card; the bot
   * reads it with mail_read. Connection / pause states are not cards: see
   * `app.notice`.
   */
  mailAccountId: z.string().optional(),
  mailEvent: z.enum(['arrived']).optional(),
  mailUid: z.number().int().optional(),
  mailKey: z.string().optional(),
  mailFrom: z.string().optional(),
  mailSubject: z.string().optional(),
  mailDate: z.string().optional(),
  mailSummary: z.string().optional(),
  /** IM cards only (D109, cardType `im`, 54 号文档 §5). */
  imAccountId: z.string().optional(),
  imEvent: z.enum(['arrived']).optional(),
  imKey: z.string().optional(),
  imChannel: z.string().optional(),
  imSummary: z.string().optional(),
  /** MCP Apps cards only (D73 P3, cardType `mcp_app`): the descriptor; no HTML, no tokens. */
  appUi: appUiCardSchema.optional(),
  /** Bot 自制交互组件卡片（D81，cardType `bot_widget`）：描述符；不含 HTML。 */
  widget: widgetCardSchema.optional(),
  /**
   * 声明式展示卡（D87 P4 L1，cardType `present`）：kind + 标题 + 数据（Bot 自己给的结构化数据，
   * 不是代码；渲染端再按 kind 校验一次）。
   */
  present: presentCardSchema.optional(),
  /**
   * 62.11 C15 宿主卡片（principalOps.appendCard / updateCard）：宿主自定义的
   * 卡片载荷（如 T9 的决议卡）。宿主渲染端按 cardType 自行解释；缺省 = 不是
   * 宿主卡片（updateCard 只认带这个字段的行）。
   *
   * cardType `'resolution'`（62.09 决议卡，T9）时 `data` 的结构由
   * `resolutionCardSchema`（domain/resolution.ts）冻结：决议 id / 标题 / 正文 /
   * 版本 / 状态 / 快照逐人签署版本。唯一事实来源是团队层 team.db
   * `project_resolutions`，卡片是它的投影（状态变化经 updateCard 就地刷新）。
   */
  hostCard: z
    .object({
      text: z.string().optional(),
      data: z.record(z.string(), z.unknown()),
    })
    .optional(),
});
export type CardContent = z.infer<typeof cardContentSchema>;

/** task_event 条目的阶段（D75 §2.4.1）；result / failure 是终态条目，每任务至多一条。 */
export const taskEventPhaseSchema = z.enum([
  'brief',
  'inject',
  'cancel',
  'question',
  'result',
  'failure',
  /** D123：来自兄弟任务的消息（`send_to_task`），`fromTaskId` / `fromTitle` 标识来源。 */
  'peer_message',
]);
export type TaskEventPhase = z.infer<typeof taskEventPhaseSchema>;
/** 终态 phase：受 messages_task_terminal 唯一索引约束（§3.2 幂等写入）。 */
export const TERMINAL_TASK_EVENT_PHASES: ReadonlySet<TaskEventPhase> = new Set([
  'result',
  'failure',
]);

/**
 * task_event 内容（D75 §2.4.1）。`sourceMessageIds` 指向用户原消息（简报 /
 * 追加带原文兜底）；`status` / `error` 用于 failure；`delivery` 用于 inject；
 * `questionMessageId` 用于 question（对应的可见问题卡）；`title` / `writes` /
 * `continuesTaskId` / `capabilities`（D91）用于 brief。
 */
export const taskEventContentSchema = z.object({
  taskId: z.string(),
  phase: taskEventPhaseSchema,
  text: z.string(),
  sourceMessageIds: z.array(z.string()).optional(),
  status: runStatusSchema.optional(),
  error: z.string().optional(),
  /** failure 条目：机器可读原因（W3 `permission_revoked`），恢复时随状态补回 runs。 */
  errorReason: z.string().optional(),
  delivery: z.enum(['delivered', 'queued']).optional(),
  questionMessageId: z.string().optional(),
  title: z.string().optional(),
  writes: z.boolean().optional(),
  continuesTaskId: z.string().optional(),
  /** brief 条目：D91 任务声明的外部能力 id（任务卡 / 简报可见；落库在 runs.task_capabilities）。 */
  capabilities: z.array(z.string()).optional(),
  /** peer_message 条目：发送方任务 id / 标题（D123，内容与标题渲染时包 `<untrusted>`）。 */
  fromTaskId: z.string().optional(),
  fromTitle: z.string().optional(),
  /**
   * 终态条目（result / failure）：这次任务用文件工具创建 / 修改的文件。对话轮
   * 把任务结果转述给用户时，文件卡挂在那条回答消息上。
   */
  artifacts: z.array(messageArtifactSchema).optional(),
  /**
   * 终态条目（result / failure）：任务在执行中**已作为消息附件发进对话**的
   * 文件名（生成媒体的确定性投递、send_message 带附件）。这些消息是任务自己
   * 的行，从不进模型上下文（isTaskInterimProgress）——消费结果的对话轮只看到
   * 报告文本，无从知道文件已经展示过，容易拿报告里的路径用 send_message 再发
   * 一遍，用户就会看到同一张图出现两条消息。模型侧渲染据此在结果行追加宿主
   * 备注（见 renderMessageLine）；用户读的执行报告不受影响。
   */
  shownAttachments: z.array(z.string()).optional(),
  /**
   * Terminal entries (result / failure): how many times the host handed the
   * entry to the bot (D75 审查 M4, capped by TASK_REDELIVER_MAX_ATTEMPTS).
   */
  deliveries: z.number().int().optional(),
  /**
   * 终态条目（result / failure）：任务来源元数据（P0-A `<task_origin>`）。
   * 结果唤醒轮只有结果正文时模型看不到「谁派的任务、原话是什么」，宿主在结算时
   * 确定性写入这些字段，渲染为有预算的 `<task_origin>` 块。
   */
  chainRootId: z.string().optional(),
  originRunId: z.string().optional(),
  /** 链根用户原话（已按预算截断）；没有用户原话时为链根任务交代文本。 */
  originSourceText: z.string().optional(),
  /** 拉起本任务的来源轮摘要（思考 / 说明 + 派单工具调用参数，已按预算截断）。 */
  originRunDigest: z.string().optional(),
});
export type TaskEventContent = z.infer<typeof taskEventContentSchema>;

export const messageContentSchema = z.union([
  // system_event first: its shape requires `event`, while a system event's
  // {event, text} would also satisfy textContentSchema (which strips `event`).
  systemEventContentSchema,
  // task_event before text for the same reason: {taskId, phase, text} would
  // satisfy textContentSchema and lose taskId/phase. A text message with
  // origin 'task' carries taskId but never phase, so it does not match here.
  taskEventContentSchema,
  textContentSchema,
  cardContentSchema,
]);
export type MessageContent = z.infer<typeof messageContentSchema>;

export const messageStatusSchema = z.enum(['normal', 'recalled', 'edited']);
export type MessageStatus = z.infer<typeof messageStatusSchema>;

export const attachmentSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  messageId: z.string().nullable(),
  fileName: z.string(),
  mime: z.string(),
  size: z.number(),
  sha256: z.string(),
  relPath: z.string(),
  createdAt: z.number(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

export const messageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  seq: z.number(),
  senderType: z.enum(['user', 'bot', 'system']),
  senderBotId: z.string().nullable(),
  kind: messageKindSchema,
  content: messageContentSchema,
  replyTo: z.string().nullable(),
  mentions: z.array(z.string()).default([]),
  batchId: z.string().nullable(),
  runId: z.string().nullable(),
  status: messageStatusSchema,
  editedAt: z.number().nullable(),
  createdAt: z.number(),
  attachments: z.array(attachmentSchema).default([]),
  /**
   * 私有条目的归属 Bot（D75 §2.4.2）：null = 对话共享（全部既有行）；非空 =
   * 仅该 Bot 可见（目前只用于 task_event）。
   */
  ownerBotId: z.string().nullable().default(null),
  /** task_event 所属任务（run id）；其余为 null。 */
  taskId: z.string().nullable().default(null),
  /**
   * Sending principal of a user message (62.11 C4): the human principal id from
   * the caller context, snapshotted at send time. Null / absent on single-user
   * installs and on bot / system messages.
   */
  senderPrincipalId: z.string().nullable().optional(),
  /**
   * Display-name snapshot of the sending principal (D18 / D19: names stay
   * readable after the principal is disabled or removed). Present when the
   * message has a sending principal, regardless of their later state.
   */
  senderName: z.string().nullable().optional(),
  /**
   * Last content-change time (UTC ms, 62.11 C6): maintained by the
   * `messages_touch_updated_at` trigger; null on rows never rewritten after the
   * migration. Incremental pulls compare coalesce(updatedAt, createdAt).
   */
  updatedAt: z.number().nullable().optional(),
});
export type Message = z.infer<typeof messageSchema>;

/**
 * 消息 `mentions` 数组里的 token 约定：Bot 提及用裸 bot id，项目组提及带前缀
 * （项目组不是响应者，只作引用展示——`members.has` 查不到该 token，调度层天然
 * 忽略；AI 文本渲染时经它补「（项目组）」图例）。本地文件/文件夹提及也用前缀
 * token 携带绝对路径：消息正文里是路径，`mentions` 里是结构化引用，不上传文件
 * 字节（AI 需要时用自己的文件工具按路径读取）。
 */
export const PROJECT_MENTION_PREFIX = 'project:';
export const FILE_MENTION_PREFIX = 'file:';
export const FOLDER_MENTION_PREFIX = 'folder:';

export type LocalPathMentionKind = 'file' | 'folder';
export type MentionTokenKind = 'bot' | 'project' | LocalPathMentionKind;

export function projectMentionToken(conversationId: string): string {
  return `${PROJECT_MENTION_PREFIX}${conversationId}`;
}

export function fileMentionToken(path: string): string {
  return `${FILE_MENTION_PREFIX}${path}`;
}

export function folderMentionToken(path: string): string {
  return `${FOLDER_MENTION_PREFIX}${path}`;
}

/** 本地路径提及的反解；不是文件/文件夹 token 时返回 null。 */
export function parseLocalPathMentionToken(
  token: string,
): { kind: LocalPathMentionKind; path: string } | null {
  if (token.startsWith(FILE_MENTION_PREFIX)) {
    return { kind: 'file', path: token.slice(FILE_MENTION_PREFIX.length) };
  }
  if (token.startsWith(FOLDER_MENTION_PREFIX)) {
    return { kind: 'folder', path: token.slice(FOLDER_MENTION_PREFIX.length) };
  }
  return null;
}

export function parseMentionToken(token: string): { kind: MentionTokenKind; id: string } {
  if (token.startsWith(PROJECT_MENTION_PREFIX)) {
    return { kind: 'project', id: token.slice(PROJECT_MENTION_PREFIX.length) };
  }
  const local = parseLocalPathMentionToken(token);
  if (local !== null) return { kind: local.kind, id: local.path };
  return { kind: 'bot', id: token };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export const triggerReasonSchema = z.enum([
  'direct',
  'mention',
  'reply',
  /** 项目组里另一个 Bot @ 了你（Bot 可见 @ 的触发，D92 T1a 协作回合）。 */
  'bot_mention',
  /** 上一位回话者 P 续接（D92 T1a 路由）：宿主判断消息在延续 P 的对话 / 工作。 */
  'continuation',
  /** 负责人网关那次轻量调用对应的 triage 类 run 的 trigger_reason（不是投递原因）。 */
  'routing_gate',
  /** 静默路由的首个目标（负责人网关转给成员），必答。 */
  'routed',
  /** 同一次路由的其余目标，可 skip_reply。 */
  'routed_also',
  /** 负责人兜底（网关 self，或路由产生的整轮无回复），必答。 */
  'lead_fallback',
  'scheduled',
  'event',
  'background',
  /** 跨 Bot 委派（D71）：A 代用户转交给 B 的任务。 */
  'delegation',
  /** 跨 Bot 代发（D149）：A 代用户发到 B 私聊的一条消息，按用户指令处理。 */
  'relay',
  /** D157：Bot 间自由对话（message_bot）——配对会话里的一条 bot 消息唤醒了对方。 */
  'bot_chat',
  /** 任务结算唤醒对话轮（D75 §3.2）：触发批是任务的终态条目。 */
  'task',
  /** 确定性监看（W7，D79）：监看条件边沿触发，触发批是内部事件 watch_alert。 */
  'watch',
  /** 条件触发器（D146，todo/bot-triggers.md）：Bot 自己设的触发器到了条件（MVP 只有 app_start）。 */
  'trigger',
  /** 邮件通道（D84）：新信唤醒，触发批是内部事件 mail_alert。 */
  'mail',
  /** 即时通讯通道（D109，54 号文档）：微信入站唤醒，触发批是内部事件 im_alert。 */
  'im',
]);
export type TriggerReason = z.infer<typeof triggerReasonSchema>;

export const loopTypeSchema = z.enum([
  'triage',
  'reflection',
  'memory_consolidation',
  'profile_curation',
  'wiki_maintenance',
  'skill_authoring',
  'conversation_summary',
  /**
   * D151 对话上下文自动压缩（docs/design/02-execution.md「对话上下文自动压缩」）：
   * 独立的后台 loop，把上一条摘要与标记位之后的新消息重新汇总成一条滚动摘要，
   * 不产生对话消息。
   */
  'conversation_compaction',
  /** 宿主 SubAgent（D66）：delegate_task 委派的嵌套子 run，不产生对话消息。 */
  'subagent',
  /**
   * D87 组件制作 loop（docs/design/32-bot-widgets.md §11）：widget_craft 的每个阶段一条
   * 嵌套子 run（parent_run_id = 发起的任务 run），不产生对话消息。
   */
  'widget_authoring',
  /**
   * D75（docs/design/30-supervisor-and-tasks.md）：对话轮（沟通与调度，只读，
   * 秒级，替代原 'response'）与任务（执行，可并行）。
   */
  'turn',
  'task',
  /** 记忆向量化 / 重排的媒体调用（无 run 上下文时的归属，每次调用一行、token 常为 0）。 */
  'memory',
  /** 语音输入转写（用户前台行为）。 */
  'voice_input',
  /** 语音对话模式播报（53），渲染层前台行为。 */
  'voice_reply',
  /** 微应用（D112）的模型 / ASR / TTS 调用：归属 = 编写该微应用的 Bot（widgets.bot_id）。 */
  'micro_app',
  /**
   * D156 后台消息路由（通道入站 → 选哪个 Bot 处理）：无 botId / conversationId
   * 的后台 run，不进任何对话、不出现在通讯录。
   */
  'message_routing',
  /**
   * D74 Bot 工作流（docs/design/74-bot-workflows.md）：`workflow_run` 工具或任务触发的
   * 嵌套执行 run（parent_run_id = 调用它的任务 run），按 workflow.md 的步骤顺序执行，
   * 不是 LLM 循环；不产生对话消息。
   */
  'workflow',
]);
export type LoopType = z.infer<typeof loopTypeSchema>;

export const runStepTypeSchema = z.enum([
  'request',
  'assistant',
  'tool_call',
  'tool_result',
  'steer',
  'progress',
  'system',
]);
export type RunStepType = z.infer<typeof runStepTypeSchema>;

/**
 * 本机连接确认卡（`confirm-local-connector` 设置需求的载荷）：全部字段由 core 的探测结果生成，
 * 展示名 / 描述 / 分类 / 文档链接是 Bot 提供但经清洗的文本。`mcpHost` 是卡片上要醒目显示的域名。
 */
export const localConnectorCardSchema = z.object({
  proposalId: z.string(),
  title: z.string(),
  description: z.string(),
  category: z.string(),
  /** 完整 MCP 地址（探测的就是这个地址）。 */
  mcpUrl: z.string(),
  /** MCP 域名（含端口）：卡片上大字显示。 */
  mcpHost: z.string(),
  /** 文档链接：仅展示，从不自动打开 / 抓取。 */
  docUrl: z.string().optional(),
  authKind: z.literal('oauth'),
  /** 客户端注册方式：`cimd`（KepCup 的 CIMD 文档）或 `dcr`（动态注册）。 */
  registration: z.enum(['cimd', 'dcr']),
  /** 授权服务器域名（含端口）：与 MCP 域名不同站时授权前还会再核对一次完整 URL。 */
  issuerHost: z.string(),
  /**
   * 授权服务器与 MCP 服务**不同站点**（评审 A1）：可能是别家真实的授权服务器被借来给这个地址签发令牌。
   * 界面必须醒目警告并要求勾选确认；`apps.localConnectors.confirm` 须带 `acknowledgeCrossSiteIssuer: true`。
   */
  issuerCrossSite: z.boolean().default(false),
  /** 探测到的将请求的范围（空 = 按服务端提示）。 */
  scopes: z.array(z.string()),
  tier: z.literal('developer'),
  /** core 生成的风险说明（未审核、每次确认、数据只在本机……）。 */
  warnings: z.array(z.string()),
  /** 提案过期时间（毫秒时间戳）；过期后 `confirm` 被拒。 */
  expiresAt: z.number(),
});
export type LocalConnectorCard = z.infer<typeof localConnectorCardSchema>;

/**
 * 一个 run（或即将发生的调用）所缺失的用户配置（docs/design/18-inline-setup.md）。
 * `main-model`：Bot 未指定模型且全局没有默认主模型；`capability-model`：
 * settings.capabilityModels 中对应能力的配置缺失（或厂商缺 Key）。
 */
export const setupRequirementSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('main-model') }),
  z.object({
    kind: z.literal('capability-model'),
    capability: z.enum([
      'embedding',
      'rerank',
      'multimodal',
      'asr',
      'tts',
      'realtime',
      'decision',
      'image',
      'video',
    ]),
    // D124：插件条目路径缺凭据时携带定位（全局槽位路径不带这三个字段，渲染端据此
    // 出插件实例凭据卡而不是全局设置卡）。凭据永不经模型，payload 由宿主生成。
    pluginId: z.string().optional(),
    instanceId: z.string().optional(),
    entryId: z.string().optional(),
  }),
  /**
   * 联网检索供应商未配置（docs/design/21-web-search.md）：web_search 工具的
   * SETUP_REQUIRED 携带；设置卡内选供应商 + 填 key + 测试后自动续跑。
   */
  z.object({ kind: z.literal('web-search') }),
  /**
   * 外部智能体不可用（D72，design 28 §9.1）：未开实验开关 / 未启用 / 未安装 /
   * 未登录 / 版本不兼容 / 宿主工具桥未启动。设置卡复用设置页 Agent 卡片，
   * 完成后自动重试原 run。
   */
  z.object({
    kind: z.literal('agent'),
    agentId: z.string(),
    reason: agentSetupReasonSchema,
    /** 原因的具体说明（`config_unsafe`：要改的文件与键）。 */
    detail: z.string().optional(),
  }),
  /**
   * 需要（重新）连接某个应用（D73，design 29 §5.6）：MCP 工具调用遇到
   * `AppAuthRequiredError` / 模型调用 `app_request_connection` 时携带；设置卡引导
   * 用户走 `apps.connect`，完成后经 `runs.retry` 续跑。P0 只产生 `custom` 目标。
   */
  z.object({
    kind: z.literal('connect-app'),
    target: appConnectTargetSchema,
    connectionId: z.string().optional(),
    /** 需追加的 scope（`reason: 'scope'`）。 */
    scopes: z.array(z.string()).optional(),
    reason: appAuthReasonSchema,
  }),
  /**
   * Bot 提议添加一个本机连接（todo/local-connector-authoring.md）：`app_propose_local_connector`
   * 经 core 探测通过后携带。`card` 的全部字段由 core 的探测结果生成（不是 Bot 原文）；用户在
   * 卡片上点「添加」→ `apps.localConnectors.confirm({ proposalId })`，「取消」→ `…reject`。
   */
  z.object({
    kind: z.literal('confirm-local-connector'),
    proposalId: z.string(),
    card: localConnectorCardSchema,
  }),
  /**
   * 需要添加邮箱并交给当前 Bot（D84 + design 18）：模型调用 `mail_request_setup`
   * 时携带；设置卡内嵌与扩展中心同构的添加表单，测连保存后绑定当前 Bot，再经
   * `runs.retry` 续跑。与「把已有邮箱从另一个 Bot 移交过来」（propose_handover）不同。
   */
  z.object({
    kind: z.literal('mail-account'),
    // P3：厂商预填已随 MAIL_PROVIDER_PRESETS 删除——添加入口是邮件插件卡，
    // 卡上列已安装的邮件插件（无则引导安装）。
    /** 给用户看的简短原因。 */
    reason: z.string().optional(),
  }),
  /**
   * 通用设置项（todo/conversational-app-setup.md §6.2）：任务里 `settings_change` 带
   * `required: true` 且需要用户处理时携带；`SetupRequiredCard` 复用 `SettingCard` 按目录条目
   * 分发，完成后经 `runs.retry` 续跑。以后加设置项不再改这个契约（原有 7 个 kind 到 P2 再收拢）。
   */
  z.object({
    kind: z.literal('setting'),
    /** 设置目录条目 id（`SETTING_ITEMS`）。 */
    itemId: z.string(),
    /** Bot 给的非敏感预填值（宿主按 `effectiveMode.acceptValues` 过滤后才写入）。 */
    prefill: settingValuesSchema.optional(),
    /**
     * 出卡时条目的当前值（脱敏快照，与消息流卡片的 `before` 同义）：失败续跑卡的组件靠它定位目标
     * （哪条连接工具、哪个 MCP 服务），并作为条目级 CAS 的 `expected`。user-only 不带 prefill 时也有。
     */
    before: settingValuesSchema.optional(),
    /** 给用户看的一句话原因。 */
    reason: z.string(),
  }),
  /**
   * Bot 提议安装一个插件（D104 P1-3，设计 51 §6.3）：`plugin_request_install` 只允许官方市场
   * `verified` 级插件；确认卡内嵌同意面板，用户点「确认安装」→ `plugins.install`
   * （`source: { kind: 'marketplace', id, version }`）后经 `runs.retry` 续跑。
   * 字段用本地 `z.string()` 约束，不引 `plugin-manifest.ts`（避免循环引用）。
   */
  // strict：需求由宿主生成、跨进程传递，多余字段是缺陷而不是需要兼容的输入。
  z.strictObject({
    kind: z.literal('confirm-plugin-install'),
    pluginId: z.string().min(3).max(200),
    version: z.string().min(1).max(64),
    /** 插件名（索引 summary 经清洗的展示文本，不是 Bot 原文）。 */
    name: z.string().min(1).max(100),
    /** Bot 给用户看的理由（已清洗，纯文本渲染）。 */
    reason: z.string().max(300),
  }),
]);
export type SetupRequirement = z.infer<typeof setupRequirementSchema>;

/**
 * D140-4 任务隔离方式。首期只有 `worktree`（内置引擎、opt-in）；
 * 扩展枚举需同步 runs 迁移的 `task_isolation` 语义（NULL = 未隔离）。
 */
export const runIsolationSchema = z.enum(['worktree']);
export type RunIsolation = z.infer<typeof runIsolationSchema>;

export const runSchema = z.object({
  id: z.string(),
  botId: z.string().nullable(),
  conversationId: z.string().nullable(),
  loopType: loopTypeSchema,
  status: runStatusSchema,
  triggerReason: triggerReasonSchema.nullable(),
  /**
   * D153: a run the host / the bot marked as a background transaction. Its
   * process and output stay out of the user-facing conversation; only explicit
   * escalation (`send_message` / `ask_user` / approvals) reaches the user.
   * Input may omit it (old payloads); parsed output is always a boolean.
   */
  background: z.boolean().default(false),
  triggerMessageIds: z.array(z.string()),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  outputMessageIds: z.array(z.string()),
  summary: z.string().nullable(),
  /**
   * 任务最近一条过程状态（单一状态通知，覆盖写）。成功交付后清空；
   * 取消 / 失败 / 中断保留。非任务 run 为 null。
   */
  lastProgress: z.string().nullable().optional(),
  /** Runs whose process records were replayed into this run's context (Loop 续接); [] when none. */
  continuedFromRunIds: z.array(z.string()),
  error: z.string().nullable(),
  /**
   * 结构化的「设置前置需求」（docs/design/18-inline-setup.md）：run 因缺少
   * 用户配置而失败时携带，界面据此在消息列表内嵌对应的设置卡片；正常
   * 失败为 null。
   */
  setup: setupRequirementSchema.nullable().default(null),
  /**
   * 机器可读的失败 / 中断原因（error_json.reason）：W3 的 `permission_revoked`
   * （用户撤销授权 → 运行中的任务被中断）、W8 的 `browser_profile_changed`（Bot
   * 的浏览器资料被切换 → 用过浏览器的运行中任务被中断）；其余为 null / 缺省。
   */
  errorReason: z.string().nullable().optional(),
  /**
   * 用户关掉了这条失败的横幅或设置卡（error_json.dismissed）。执行记录保留，
   * 刷新后不再恢复提示；缺省表示未关闭。
   */
  failureDismissed: z.boolean().optional(),
  /**
   * 协作回合（episode）绑定（D92 T1a）：本 run 属于哪个回合、在该回合的
   * 第几跳（发起 @ 的根 run 为 0，每次 Bot 发起的触发 +1）；回合外的 run 为 null。
   */
  episodeId: z.string().nullable(),
  episodeHop: z.number().nullable(),
  /**
   * Delegating parent run of a SubAgent sub run（D66/D67 ownership，
   * docs/design/24-durable-execution.md journal「subagent: child_run_id +
   * ownership」）；非子 run 为 null。后台子 run 据此在父 run 结束后仍可追溯归属。
   */
  parentRunId: z.string().nullable(),
  /** 执行引擎（D72）：`builtin` | `agent:{id}`。 */
  engine: z.string().default('builtin'),
  /** 外部 Agent 侧的会话 id（ACP `sessionId`）；内置引擎为 null。 */
  agentSessionId: z.string().nullable().default(null),
  /** 任务字段（D75 §3.4，loop_type = 'task'）；非任务 run 为 null。 */
  taskTitle: z.string().nullable().default(null),
  /** 写任务（租约与网关裁决）；非任务为 null。 */
  taskWrites: z.boolean().nullable().default(null),
  /** 解析后的任务工作目录。 */
  taskCwd: z.string().nullable().default(null),
  /**
   * D123: declared write-domain globs relative to `taskCwd` (`start_task.writes`
   * array). Null = undeclared — interpret through `taskWrites` (`true` = `['**']`).
   */
  taskWriteDomains: z.array(z.string()).nullable().default(null),
  /**
   * D123: the stored declaration exists but cannot be parsed. Enforcement is
   * fail-closed (deny writes); a NULL declaration stays "undeclared".
   */
  taskWriteDomainsCorrupt: z.boolean().optional(),
  /**
   * D91：任务声明要挂的外部能力 id（`start_task.capabilities`，如 `app:github` / `mcp:{serverId}`）；
   * 非任务 run 与宿主自己派的任务（未声明）为 null。
   */
  taskCapabilities: z.array(z.string()).nullable().default(null),
  /**
   * D140-4 worktree 隔离：`isolation: 'worktree'` = 任务在 workdir 同级
   * `.worktree/` 下的 git worktree 里执行（detached HEAD）。非 worktree 任务为
   * null。读路径把列里的坏值归一为 null（只认 'worktree'）。
   */
  isolation: runIsolationSchema.nullable().default(null),
  /** worktree 根（`<workdir 父目录>/.worktree/<basename>-<runId 后 8 位>`）；非 worktree 任务为 null。 */
  worktreePath: z.string().nullable().default(null),
  /** 创建起点（`git stash create` 的 oid，无改动时为 HEAD）；应用到工作目录时作为三方合并 base。 */
  worktreeBase: z.string().nullable().default(null),
  /**
   * 任务失败自动重试（TASK_AUTO_RETRY_DELAYS_MS）：已执行的自动重试次数；
   * 非任务 run 与从未自动重试过的任务为缺省 0。等待重试的任务仍为 `queued`。
   */
  taskRetryAttempts: z.number().int().nonnegative().optional(),
  /** 下次自动重试的时刻（epoch ms）；不在退避等待期为 null / 缺省。 */
  taskRetryAt: z.number().nullable().optional(),
  /** 派出该任务的对话轮。 */
  originRunId: z.string().nullable().default(null),
  /** 任务结果被对话轮消费的时间（§3.2）；未消费为 null。 */
  resultConsumedAt: z.number().nullable().default(null),
  /** 任务在 running 下等待用户输入（§2.4.6）。 */
  awaitingInput: z.boolean().default(false),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
});
export type Run = z.infer<typeof runSchema>;

// ---------------------------------------------------------------------------
// Episodes (D92 T1a collaboration rounds)
// ---------------------------------------------------------------------------

export const episodeStatusSchema = z.enum(['active', 'paused', 'stopped']);
export type EpisodeStatus = z.infer<typeof episodeStatusSchema>;

/**
 * 协作回合（episode，D92 T1a）：一条用户消息批引出的全部 run 的因果树。
 * `hops` 是本回合已放行的 Bot 发起触发数；熔断（总数 / 同对往还超限）后
 * 回合进入 `paused`，未投递的触发记在 `pending_json`，等用户继续或停止。
 */
export const episodeSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  status: episodeStatusSchema,
  /** Bot 发起的触发总数（放行计数，熔断清零后重新累计）。 */
  hops: z.number(),
  pausedAt: z.number().nullable(),
  /** 熔断时未投递的触发条数（resume 时按序投递）。 */
  pendingCount: z.number(),
  createdAt: z.number(),
});
export type Episode = z.infer<typeof episodeSchema>;

export const runStepSchema = z.object({
  id: z.string(),
  runId: z.string(),
  seq: z.number(),
  type: runStepTypeSchema,
  payload: z.unknown(),
  createdAt: z.number(),
});
export type RunStep = z.infer<typeof runStepSchema>;

/**
 * 外部副作用台账（W2 / D78，D67 durable journal 的第一步；runs.db
 * `tool_effects`）。状态：`intended`（预留：W4 审批前登记）→ `executing`（执行前
 * 写入）→ `completed` / `failed` / `uncertain`（派发后出错、抛异常、执行中崩溃
 * 被恢复改写）/ `denied`（审批被拒）。只记 effect class 为 external 的调用。
 */
export const effectStatusSchema = z.enum([
  'intended',
  'executing',
  'completed',
  'failed',
  'uncertain',
  'denied',
]);
export type EffectStatus = z.infer<typeof effectStatusSchema>;

/** 工具可选回执（工具结果的 `effect.receipt`；已脱敏）。 */
export const effectReceiptSchema = z.object({
  url: z.string().optional(),
  externalId: z.string().optional(),
  note: z.string().optional(),
});
export type EffectReceipt = z.infer<typeof effectReceiptSchema>;

export const toolEffectSchema = z.object({
  id: z.string(),
  runId: z.string(),
  toolCallId: z.string(),
  toolName: z.string(),
  /** `runId:tool:sha256(stableJson(args))[:16]:occurrence`（键序无关）。 */
  effectKey: z.string(),
  /** sha256(已脱敏的 stableJson(args))，hex。 */
  argsHash: z.string(),
  /** 给人看的「做了什么」：已脱敏、≤200 字。 */
  summary: z.string(),
  /** 本次调用期间最近一次审批（main.approvals.id，跨库无外键）。 */
  approvalId: z.string().nullable(),
  status: effectStatusSchema,
  receipt: effectReceiptSchema.nullable(),
  createdAt: z.number(),
  settledAt: z.number().nullable(),
});
export type ToolEffect = z.infer<typeof toolEffectSchema>;

// ---------------------------------------------------------------------------
// Jobs / usage
// ---------------------------------------------------------------------------

export const jobTypeSchema = z.enum([
  'conversation_summary',
  // D151：对话上下文自动压缩（去重键 conversation_compaction:{conversationId}）。
  'conversation_compaction',
  'reflection',
  'memory_consolidation',
  'profile_curation',
  'wiki_ingest',
  'wiki_lint',
  'skill_authoring',
  'schedule_fire',
  // P10 (BR-P10-006): an event response trigger parked until quiet hours end.
  // Persistent so a restart never loses the parked delivery.
  'event_delivery',
  // P07: reflection outputs stored for P09 / P08 to consume (never executed here).
  'wiki_suggestion',
  'skill_suggestion',
  // P07: recompute memory_vec for all bots after the embedding source changed.
  'memory_vec_rebuild',
  // D71: a cross-bot delegation parked until the target bot's quiet hours end.
  'delegation_delivery',
  // 委派结果 follow-up outbox 的重试重放（去重键 delegation_followup:{followupId}）。
  // 结算时同事务写入 outbox，投递失败（会话缺失 / 只读、Bot 非 active）按退避重试。
  'delegation_followup',
  // W7 (D79): a watch alert (dedupe key watch:{id}:{seq}:{hash}) — the card +
  // the bot's wake are posted by the job, so a crash after the edge was
  // committed never loses the alert.
  'watch_alert',
  // D84：新信唤醒（去重键 mail:{accountId}:{uid}:{botId}）。卡片和对话轮由作业投递。
  'mail_alert',
  // D109（54 号文档）：IM 入站唤醒（去重键 im:{accountId}:{msgId}:{botId}）。
  // 卡片和对话轮由作业投递；崩溃后按 dedupeKey 恢复，不丢不重。
  'im_alert',
  // D110（54 号文档）：Bot 最终回复向开启了同步的 IM 账号转发
  // （去重键 im_forward:{messageId}:{accountId}）。持久作业：崩溃可恢复、幂等。
  'im_forward',
  // D156：多绑定 IM 账号的入站路由（去重键 im_route:{accountId}:{messageId}）。
  // 后台路由 Agent 决定交给哪个 Bot；正文从 im_history 按 ref_id 取。
  'channel_route',
  // D88 P2：Bot 资产移交的后台阶段（Wiki 页、组件复制；去重键 handover_copy:{handoverId}）。
  'handover_copy',
  // D92 T1b WP10：删除项目 wiki 来源（异步托管动作；去重键
  // wiki_remove_source:{ownerKey}:{sourceId}）。不调用任何模型。
  'wiki_remove_source',
  // D146：条件触发的持久作业（去重键 trigger_fire:{triggerId}:boot:{bootId}）。
  // 与 schedule_fire 同构：入队即持久、崩溃可恢复、幂等。
  'trigger_fire',
  // D74 P1：`workflow_run` 工具（background: true / 对话轮）或定时任务 / 触发器
  // 提交的后台工作流运行：作业只负责用任务体系建一条工作流任务（startWorkflowTask），
  // 执行本身由任务 run 承担，因此作业完成后不重复副作用。
  'workflow_run',
]);
export type JobType = z.infer<typeof jobTypeSchema>;

export const usageEntrySchema = z.object({
  id: z.string(),
  runId: z.string(),
  botId: z.string().nullable(),
  conversationId: z.string().nullable(),
  loopType: loopTypeSchema,
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  costUsd: z.number().nullable(),
  createdAt: z.number(),
});
export type UsageEntry = z.infer<typeof usageEntrySchema>;

// ---------------------------------------------------------------------------
// Audit log (P02, docs/dev/03-data-model.md "audit_log")
// ---------------------------------------------------------------------------

export const auditEntrySchema = z.object({
  id: z.string(),
  runId: z.string().nullable(),
  botId: z.string().nullable(),
  conversationId: z.string().nullable(),
  action: z.string(),
  detail: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

// ---------------------------------------------------------------------------
// Permissions (P03, docs/design/13-permissions.md)
// ---------------------------------------------------------------------------

/** Grant / access-approval scope: write implies read. */
export const grantAccessSchema = z.enum(['read', 'write']);
export type GrantAccess = z.infer<typeof grantAccessSchema>;

/**
 * Grant durations. `task` (D140 §1.2) scopes a grant to the remainder of one
 * run: effective across that run's tool calls, expires when the `runs` row
 * reaches a terminal status, and never covers a sub run (a sub run is a new
 * run that needs its own grant). Extending this enum rebuilds the `grants`
 * table (closed CHECK) and touches `grants.listEffective` / `expireForRun` /
 * `revokeByUser` — extend with care.
 */
export const grantDurationSchema = z.enum(['once', 'task', 'conversation']);
export type GrantDuration = z.infer<typeof grantDurationSchema>;

/**
 * 审批时长（D73 P1，design 29 §8.1）：`bot` = 对该 Bot 总是允许。用于
 * `ApprovalDecision.duration` 与 `mcp_tool` / `egress` 的 `payload.durations`；`grants` 表与
 * `agent_tool` 用 `grantDurationSchema`。`task`（D140 §1.2）= 本任务内允许：有效期到
 * 该 run 结束（`runs` 行终态），跨该 run 的多次工具调用有效，不跨任务 / 接续 /
 * 子 run（子 run 是新 run，需要自己的授权）。`command` 仅 `egress` 出现（污点外发，
 * D73 P2）：本对话内**完全相同的命令**（bash 通道）不再逐次确认。
 */
export const approvalDurationSchema = z.enum(['once', 'task', 'conversation', 'bot', 'command']);
export type ApprovalDuration = z.infer<typeof approvalDurationSchema>;

/**
 * Approval kinds. P03 implements `access` / `unsandboxed` / `command`; the
 * later ones arrive with their phases and reuse the same card flow.
 */
export const approvalKindSchema = z.enum([
  'access',
  'unsandboxed',
  'command',
  'git_remote',
  'environment',
  'skill_import',
  'skill_preset',
  'profile_change',
  /** MCP 工具调用审批（D65）：server 名 + 工具名 + 参数摘要。 */
  'mcp_tool',
  /** 管家提议（D70）：组队 / 建 Bot / 建项目组，用户确认后确定性创建。 */
  'butler_proposal',
  /**
   * 外部智能体的工具权限请求（D72 P3，design 28 §6）：ACP
   * `session/request_permission` 经权限桥分级后需要用户确认的部分；子类型
   * `config` 是 workdir 内 Agent 侧配置文件的首次运行确认。
   */
  'agent_tool',
  /**
   * 污点期间的外发确认（D73 P2，design 29 §8.3）：Bot 读取过连接应用数据后，web_fetch /
   * web_search / 浏览器 / 应用与自定义 MCP 写工具 / 沙箱 bash / git 远程 / ACP 网络请求
   * 的逐次确认。时长缺省只有 `once`；`payload.durations` 可再提供 `conversation`
   * （本对话污点窗口内不再确认）与 `command`（仅 bash，相同命令不再确认）。
   */
  'egress',
  /** 邮件发送（D84）：完整收件人与正文，用户确认后才 SMTP 发出。 */
  'mail_send',
  /**
   * Bot 资产移交（D88，docs/design/37）：A 的邮箱 / 应用 / MCP / 模型 / 定时任务与职责交给
   * B（已有或新建），用户逐项勾选后确认，core 确定性执行。
   */
  'bot_handover',
  /**
   * 计算机操控（D105，docs/design/52 §5）：本机桌面应用的读取与键鼠操控。
   * 审批时长复用 once / conversation / bot 分档（默认 conversation），无「永不问」档；
   * **无人值守永不自动批准**（core `NEVER_AUTO_DECIDED`）；敏感文本参数
   * （type / paste / set_value）不进审批卡明文。
   */
  'computer_control',
  /**
   * worktree 任务结束后的「应用到工作目录」卡（D140 §3.6）：非阻塞、留对话，
   * 任务结算后仍可决定。批准 = 宿主以三方合并把 worktree 改动写回用户工作目录；
   * 冲突 / 拒绝则保留 worktree。**无人值守永不自动批准**（写用户主工作区）。
   */
  'worktree_apply',
  /**
   * SSH 远程执行 / 传文件（D152，docs/design/65-ssh-ops.md §9）：经宿主 broker 在用户
   * 已授权主机上执行 command。`ssh_exec` 在 P0 产生卡，`ssh_sftp` 在 P0 只预留
   * （P1 SFTP 才产生卡）——kind 先入枚举，避免 P1 再重建 `approvals.kind` CHECK。
   * **无人值守永不自动批准**（core `NEVER_AUTO_DECIDED`）；payload 不含任何密钥材料。
   */
  'ssh_exec',
  'ssh_sftp',
  /**
   * 分组负责人跨 Bot 写操作的确认卡（分组大管家）：建 / 删本组成员、改成员工作目录 /
   * 插件。无人值守永不自动批准；Bot 侧没有设置或更换负责人的能力。
   */
  'group_leader_action',
]);
export type ApprovalKind = z.infer<typeof approvalKindSchema>;

/**
 * Mid-turn permission popups. The dock above the composer is their only
 * user-facing surface while a decision waits; afterwards (an automatic
 * decision, or an egress / taint-flagged card) the user keeps a one-line
 * folded record **in the current session only**: the message is delivered
 * in memory and never persisted, so it does not reappear after the user
 * switches conversations or restarts the app, and the bot's context never
 * contains it.
 * Skill import, environment install, presets, mail, proposals, profile
 * changes, and handover stay in the transcript — their folded record is the
 * failure / progress surface.
 */
export const EPHEMERAL_APPROVAL_CARD_TYPES = [
  'access',
  'unsandboxed',
  'command',
  'git_remote',
  'mcp_tool',
  'agent_tool',
  'egress',
] as const satisfies readonly ApprovalKind[];

export function isEphemeralApprovalCardType(cardType: string): boolean {
  return (EPHEMERAL_APPROVAL_CARD_TYPES as readonly string[]).includes(cardType);
}

/**
 * Whether a mid-turn permission card stays as a one-line folded record (card
 * content `record: true`, set by the approvals service when the card is
 * created): cards decided automatically (unattended mode — they never reach
 * the dock) and egress / taint-flagged cards (the D73 trail). The record is
 * an in-session hint only: while its approval is pending the popup lives in
 * the dock; after the decision the renderer shows the folded line from the
 * in-memory message. Nothing is persisted and the bot's context excludes it.
 */
export function isApprovalRecordCard(content: { cardType?: unknown; record?: unknown }): boolean {
  return (
    typeof content.cardType === 'string' &&
    isEphemeralApprovalCardType(content.cardType) &&
    content.record === true
  );
}

/** Ephemeral permission card that is not kept as a record: hidden from the transcript. */
export function isHiddenApprovalCard(content: { cardType?: unknown; record?: unknown }): boolean {
  return (
    typeof content.cardType === 'string' &&
    isEphemeralApprovalCardType(content.cardType) &&
    content.record !== true
  );
}

export const approvalStatusSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'cancelled',
  'failed',
]);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

/**
 * Payload of an `access` approval (path authorization request). D140 §1.2:
 * a sandboxed command blocked on several paths raises **one** card —
 * `paths` lists every `{path, access}` pair and the decision grants each
 * path separately. `path` / `access` (single pair) stay for historical rows
 * and single-path requests; new multi-path cards carry `paths` and
 * `durations: ['once', 'task', 'conversation']`.
 */
export const accessApprovalPayloadSchema = z.object({
  /** Historical rows / single-path requests. */
  path: z.string().optional(),
  access: grantAccessSchema.optional(),
  paths: z.array(z.object({ path: z.string(), access: grantAccessSchema })).optional(),
  /** Why the bot needs it (file tools fill a default wording). */
  reason: z.string().default(''),
  /** Sensitive location — the card shows a prominent warning. */
  sensitive: z.boolean().default(false),
  /** Card-offered durations; absent = the `once`-only default. */
  durations: z.array(approvalDurationSchema).optional(),
});
export type AccessApprovalPayload = z.infer<typeof accessApprovalPayloadSchema>;

/** Payload of `unsandboxed` and `command` approvals. */
export const commandApprovalPayloadSchema = z.object({
  command: z.string(),
  cwd: z.string().default(''),
  reason: z.string().default(''),
  /** Confirm-mode reason (kind = command only). */
  confirmModeReason: z.string().default(''),
  /** D73 P2: raised while the (bot, conversation) is tainted by connected-app data (design 29 §8.3). */
  tainted: z.boolean().optional(),
});
export type CommandApprovalPayload = z.infer<typeof commandApprovalPayloadSchema>;

/** Payload of a `git_remote` approval (P04, docs/design/10-sandbox.md "git"). */
export const gitRemoteApprovalPayloadSchema = z.object({
  operation: z.enum(['push', 'pull', 'fetch', 'clone', 'remote_add', 'init']),
  /** Extra CLI arguments, one entry per argument (no shell quoting involved). */
  args: z.array(z.string()).default([]),
  /** Working directory for the command (the workdir path). */
  cwd: z.string().default(''),
  reason: z.string().default(''),
  /** D73 P2: raised while the (bot, conversation) is tainted by connected-app data (design 29 §8.3). */
  tainted: z.boolean().optional(),
  taintedSince: z.number().optional(),
});
export type GitRemoteApprovalPayload = z.infer<typeof gitRemoteApprovalPayloadSchema>;

/**
 * Payload of a `worktree_apply` approval（D140-4 §3.6）：任务结算后把隔离目录的
 * 改动应用到主工作目录。`files` 只带前若干项（`fileCount` 是总数）。
 */
export const worktreeApplyApprovalPayloadSchema = z.object({
  runId: z.string(),
  worktreePath: z.string(),
  workdirPath: z.string(),
  /** The commit the tree started from (`git stash create` oid, else HEAD). */
  baseOid: z.string().default(''),
  files: z.array(z.string()).default([]),
  fileCount: z.number().default(0),
  insertions: z.number().default(0),
  deletions: z.number().default(0),
  taskTitle: z.string().default(''),
});
export type WorktreeApplyApprovalPayload = z.infer<typeof worktreeApplyApprovalPayloadSchema>;

/**
 * Payload of a `computer_control` approval（D105，docs/design/52 §5）：同一 run 内
 * 首个 computer 动作前出卡一次；`summary` 只含动作名与目标，不含敏感文本
 * （type / paste / set_value 的文本走 sensitiveParams，不进卡面与日志）。
 */
export const computerControlApprovalPayloadSchema = z.object({
  /** 目标应用（名称或 bundle id，如 "Notes" / "com.apple.Notes"）。 */
  app: z.string().default(''),
  /** 首个动作的摘要（如「读取应用界面」/「点击元素 12」）。 */
  summary: z.string().default(''),
  /** 卡片可选的授权时长（缺省 = 只有「仅这一次」）：`['once','conversation','bot']`，默认勾选 conversation。 */
  durations: z.array(approvalDurationSchema).optional(),
});
export type ComputerControlApprovalPayload = z.infer<typeof computerControlApprovalPayloadSchema>;

/**
 * `ssh_exec` 审批 payload（D152，docs/design/65-ssh-ops.md §9.1）。
 *
 * 安全约束：
 * - **不含任何密钥材料**（私钥 / 密码 / passphrase）——命令与主机元信息之外没有凭据字段；
 * - `command` 在建卡前已过 secret 扫描（命中即 `SSH_SECRET_IN_COMMAND`，不建卡）；
 * - `commandSha256` 是精确命令字符串的 SHA-256，`approvals.decide` 与执行前复检都用它；
 * - `hostUpdatedAt` 用于决策后检测主机身份变更（与 live 行 `updated_at` 比对）；
 * - `durations` 只允许 once / conversation / bot（没有「该主机任意 exec」档）；
 * - `chain` 是 P1 跳板链（P0 恒空数组），展示完整链路而不进任何凭据。
 */
export const sshExecApprovalChainEntrySchema = z.strictObject({
  hostId: z.string().min(1),
  label: z.string().min(1).max(100),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(64),
});
export type SshExecApprovalChainEntry = z.infer<typeof sshExecApprovalChainEntrySchema>;

export const sshExecApprovalPayloadSchema = z.strictObject({
  hostId: z.string().min(1),
  hostLabel: z.string().min(1).max(100),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(64),
  /** 主机行 `updated_at`：决策后与 live 行比对，身份变了即不执行。 */
  hostUpdatedAt: z.number(),
  /** P1 跳板链（按 position 顺序）；**必填**，P0 core 显式传 []（不允许默认值掩盖链路）。 */
  chain: z.array(sshExecApprovalChainEntrySchema).max(SSH_MAX_JUMP_DEPTH),
  /** 原样执行的命令（已过 secret 扫描）；上限 = `SSH_COMMAND_MAX_CHARS`（16 KiB）。 */
  command: z.string().min(1).max(SSH_COMMAND_MAX_CHARS),
  /** 精确命令字符串的 SHA-256（小写 hex）；grant 匹配与执行前复检用。 */
  commandSha256: z.string().regex(/^[0-9a-f]{64}$/),
  reason: z.string().min(1).max(500),
  /** 绝对 POSIX 路径（以 `/` 开头、无控制字符）；缺省 = 远程用户默认目录。 */
  cwd: z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => value.startsWith('/'), {
      message: 'cwd must be an absolute POSIX path',
    })
    // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
      message: 'cwd must not contain control characters',
    })
    .optional(),
  timeoutMs: z.number().int().min(1_000).max(SSH_EXEC_MAX_TIMEOUT_MS).optional(),
  /** 卡片可选的授权时长；**必填**，未过例行门时 core 显式传 ['once']。 */
  durations: z.array(z.enum(['once', 'conversation', 'bot'])).min(1),
  /** D140-3 污点期：强制逐次卡（无视已有 grant），卡上展示标记。 */
  tainted: z.literal(true).optional(),
  taintedSince: z.number().optional(),
});
export type SshExecApprovalPayload = z.infer<typeof sshExecApprovalPayloadSchema>;

/**
 * 绝对 POSIX 远端路径（SFTP 读 / 写 / 列目录共用）：`/` 开头、无控制字符。
 * 服务层还会拒绝 `..` 段与空文件路径（这里只守契约形状）。
 */
const sshSftpRemotePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith('/'), {
    message: 'remotePath must be an absolute POSIX path',
  })
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
    message: 'remotePath must not contain control characters',
  });

/**
 * `ssh_sftp` 审批 payload（D152 Phase 5B，docs/design/65-ssh-ops.md §9.1 / §15 P1 SFTP）。
 *
 * 与 `ssh_exec` 同一安全边界：**没有任何密钥材料**；`remotePath` / `localPath` 是
 * 纯文本展示事实，`sizeBytes` 来自传输前的 `stat`（可能因远端 / 本地变化而过期，
 * 服务层在传输时仍按 `SSH_SFTP_MAX_FILE_BYTES` 流式钳制）。
 *
 * - `operation: 'read'` = 主机 → 工作区（下载到 `<workspace>/.ssh-transfers`）；
 * - `operation: 'write'` = 工作区 → 主机（只接受当前任务 workspace 内的普通文件）；
 * - `durations` 与 exec 同一档位（未过例行门 / 污点期只有 `once`）；root 用户永不给 grant；
 * - `chain` 是 P1 跳板链（P0 为 []），展示完整链路而不进任何凭据。
 */
export const sshSftpApprovalPayloadSchema = z.strictObject({
  hostId: z.string().min(1),
  hostLabel: z.string().min(1).max(100),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(64),
  /** 主机行 `updated_at`：决策后与 live 行比对，身份变了即不执行。 */
  hostUpdatedAt: z.number(),
  /** P1 跳板链（按 position 顺序）；**必填**，core 显式传 []。 */
  chain: z.array(sshExecApprovalChainEntrySchema).max(SSH_MAX_JUMP_DEPTH),
  operation: z.enum(['read', 'write']),
  /** 远端目标（已过 secret 扫描；展示原文）。 */
  remotePath: sshSftpRemotePathSchema,
  /**
   * 上传是否允许覆盖远端已有文件（`operation: 'write'`）。**必填**：覆盖已有文件与
   * 仅新建是不同授权（grant action hash 也绑定该标志），卡片必须让用户看见。
   * 下载恒为 `false`。
   */
  overwrite: z.boolean(),
  /** 本地目标（下载路径 / 上传来源）；工作区内绝对路径。 */
  localPath: z.string().min(1).max(4096).optional(),
  /** 传输前 `stat` 的大小（字节；远端或本地不确定时省略）。 */
  sizeBytes: z.number().int().min(0).optional(),
  reason: z.string().min(1).max(500),
  /** 卡片可选的授权时长；**必填**，未过例行门 / 污点期 core 显式传 ['once']。 */
  durations: z.array(z.enum(['once', 'conversation', 'bot'])).min(1),
  /** D140-3 污点期：强制逐次卡（无视已有 grant），卡上展示标记。 */
  tainted: z.literal(true).optional(),
  taintedSince: z.number().optional(),
});
export type SshSftpApprovalPayload = z.infer<typeof sshSftpApprovalPayloadSchema>;

/** Payload of an `environment` approval (P06, docs/dev/phases/P06-environment.md). */
export const environmentApprovalPayloadSchema = z.object({
  item: z.string(),
  version: z.string().default(''),
  /** Why the bot needs it (from request_environment). */
  reason: z.string().default(''),
  /** Display name from the catalog, e.g. "Python". */
  displayName: z.string().default(''),
  /** Download size in bytes shown on the card (0 = determined at install time). */
  sizeBytes: z.number().int().min(0).default(0),
  /** Official source description, e.g. the release page URL. */
  source: z.string().default(''),
  /**
   * How the item is obtained: download / via uv / system package / npm
   * package (外部智能体 `agent:{id}` 条目的 npx 分发，D72).
   */
  obtain: z.enum(['archive', 'uv-python', 'system', 'npm']).default('archive'),
  /** kind='system' on Linux: the package-manager command the user runs. */
  systemCommand: z.string().default(''),
  /** 外部智能体条目（D72）：许可证（目录 `license`）。 */
  license: z.string().default(''),
  /** 外部智能体条目（D72）：条款提示文案 key（目录 `terms.noticeKey`）。 */
  termsNoticeKey: z.string().default(''),
});
export type EnvironmentApprovalPayload = z.infer<typeof environmentApprovalPayloadSchema>;

/**
 * Payload of a `profile_change` approval (P07, docs/design/03-bot.md "Bot 可以
 * 提出 Profile 修改建议，以消息形式请用户确认"). Each change is a whitelisted
 * dot-path into the bot profile with its new value.
 */
export const profileChangeApprovalPayloadSchema = z.object({
  changes: z.array(z.object({ field: z.string().min(1), value: z.string() })).min(1),
  reason: z.string().default(''),
  /**
   * 目标 Bot（分组负责人 / 管家代成员提议修改 Profile）；缺省 = 提议者自己。
   * 审批通过后写入的是这个 Bot 的 Profile。
   */
  botId: z.string().min(1).optional(),
  /** 目标 Bot 的展示名（跨成员提议时写入，审批文案 / 卡片显示目标成员；旧载荷缺省回退 botId）。 */
  botName: z.string().min(1).optional(),
});
export type ProfileChangeApprovalPayload = z.infer<typeof profileChangeApprovalPayloadSchema>;

/** 分组负责人跨 Bot 写操作的种类（`group_leader_action` 审批载荷）。 */
export const groupLeaderActionKindSchema = z.enum([
  'create_member',
  'delete_member',
  'set_workdir',
  'set_plugins',
  'enable_plugin',
]);
export type GroupLeaderActionKind = z.infer<typeof groupLeaderActionKindSchema>;

/**
 * 分组负责人跨 Bot 写操作的确认卡载荷：至少在确认后由宿主确定性执行,
 * 载荷只含展示与执行所需的字段（不含密钥材料）。
 */
export const groupLeaderActionApprovalPayloadSchema = z.object({
  action: groupLeaderActionKindSchema,
  /** 发起操作的分组负责人 id（与审批行 bot_id 一致）。 */
  actorBotId: z.string(),
  /** 目标成员 id（create_member 时缺省）。 */
  targetBotId: z.string().optional(),
  targetBotName: z.string().default(''),
  /** 给用户看的一句话摘要（展示在审批卡标题下方）。 */
  summary: z.string(),
  /** 展示用详情行（路径 / 插件 id / 字段摘要等）。 */
  details: z.array(z.string()).default([]),
  /** create_member：待创建成员资料（确认后以负责人所在分组创建）。 */
  newMember: z
    .object({
      name: z.string(),
      bio: z.string().default(''),
      expertise: z.string().default(''),
      responsibilities: z.string().default(''),
    })
    .optional(),
  /** set_workdir：目标目录路径。 */
  path: z.string().optional(),
  /** set_plugins / enable_plugin：插件 id 列表。 */
  pluginIds: z.array(z.string()).optional(),
});
export type GroupLeaderActionApprovalPayload = z.infer<
  typeof groupLeaderActionApprovalPayloadSchema
>;

/**
 * Payload of an `mcp_tool` approval（D65）：参数摘要做截断 + 脱敏，完整参数
 * 只进 run_steps 的 tool_call 记录（同样脱敏）。
 */
export const mcpToolApprovalPayloadSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  toolName: z.string(),
  /** 参数摘要（JSON 文本，截断后）。 */
  argsSummary: z.string().default(''),
  /** 调用时解析出的风险档（W5；旧行没有）。卡片据此显示徽标。 */
  risk: mcpToolRiskSchema.optional(),
  /**
   * 连接应用上下文（D73，design 29 §8.1）：目录连接的工具调用才有。卡片显示
   * 「以 {accountLabel} 身份在 {serverName} 执行 {toolName}」。
   */
  connectionId: z.string().optional(),
  connectorSlug: z.string().optional(),
  accountLabel: z.string().optional(),
  /**
   * 卡片可选的授权时长（缺省 = 只有「仅这一次」）：写入档 `['once','conversation','bot']`，
   * 破坏性档 `['once']`。`decide()` 据此限定 `ApprovalDecision.duration`（`bot` 只有这里
   * 列出才被接受）。
   */
  durations: z.array(approvalDurationSchema).optional(),
  /** 完整参数（脱敏后的 JSON 文本；破坏性档的应用工具与污点期间的外发卡片展示，不截断到摘要长度）。 */
  argsFull: z.string().optional(),
  /** D73 P2：污点期间（读取过应用数据）的外发调用——卡片附加提示、展示完整参数。 */
  tainted: z.boolean().optional(),
  taintedSince: z.number().optional(),
  /**
   * W4 精确卡片：写入 / 破坏性工具参数里的收件人类字段（to / cc / bcc /
   * recipient(s) / channel / email / phone / user / chat_id …，可在嵌套对象里），
   * 值**完整**列出、不参与 argsSummary 的 400 字截断（已脱敏）。`key` 是参数路径。
   */
  recipients: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
});
export type McpToolApprovalPayload = z.infer<typeof mcpToolApprovalPayloadSchema>;

/**
 * Payload of an `egress` approval（D73 P2，design 29 §8.3）：污点期间的外发通道确认。
 * `target` 是外发内容全文（URL / 查询词 / 命令 / 工具参数），卡片完整展示，不做摘要截断
 * （只在 `EGRESS_TARGET_MAX_CHARS` 的硬上限处截断）。`summary` 是一行说明（通道 + 工具名等）。
 */
export const egressChannelSchema = z.enum([
  'web_fetch',
  'web_search',
  'browser',
  'app_tool',
  'mcp_tool',
  'bash',
  'git_remote',
  /** 网页监看（`watch_create`）：创建时立即、之后每个间隔都用 Bot 的浏览器资料访问该 URL。 */
  'watch',
  /** D140-3：`request_network` 工具的网络授权卡（污点期外网被切断后申请放开）。 */
  'network',
]);
export type EgressChannel = z.infer<typeof egressChannelSchema>;

export const egressApprovalPayloadSchema = z.object({
  channel: egressChannelSchema,
  target: z.string(),
  summary: z.string(),
  /** 污点开始时间（毫秒时间戳；卡片显示「自 … 起」）。 */
  taintedSince: z.number().optional(),
  /**
   * 卡片提供的时长选项（缺省 = 只有「仅这一次」）：`conversation` = 本对话的污点窗口内
   * 所有外发不再确认；`command` = 仅 bash 通道，本对话内完全相同的命令不再确认。
   * 有效期都不超过批准时刻的污点窗口（应用数据再次读取后需重新确认）。
   */
  durations: z.array(approvalDurationSchema).optional(),
});
export type EgressApprovalPayload = z.infer<typeof egressApprovalPayloadSchema>;

/**
 * Payload of an `agent_tool` approval（D72，design 28 §6）：外部智能体原生工具
 * 的权限请求（读 / 写 / 执行 / 其他），或子类型 `config`（workdir 内 Agent
 * 侧配置文件的首次运行确认）。`locations` 是已解析的绝对路径；`command` 是
 * 命令原文；`options` 是 Agent 提供的选项（只做展示与审计，宿主只按 Provider
 * 白名单选 allow_once / reject_once）。`durations` 为空或只含 `once` 时卡片
 * 只有「仅这一次」（命令类），路径类可选「本对话内」（记为 access 授权）。
 */
export const agentToolKindSchema = z.enum(['read', 'write', 'execute', 'other', 'config']);
export type AgentToolKind = z.infer<typeof agentToolKindSchema>;

export const agentToolApprovalPayloadSchema = z.object({
  agentId: z.string(),
  /** 目录中的显示名（如「Claude Agent」）。 */
  agentName: z.string().default(''),
  /** Agent 给出的工具标题（自由文本，只展示）。 */
  title: z.string().default(''),
  kind: agentToolKindSchema,
  /** ACP 原始 `toolCall.kind`（read / edit / execute / fetch …）。 */
  toolKind: z.string().default(''),
  /** 读写类：访问方式（授权按它记录）。 */
  access: z.enum(['read', 'write']).optional(),
  locations: z.array(z.string()).default([]),
  command: z.string().optional(),
  cwd: z.string().default(''),
  options: z
    .array(z.object({ optionId: z.string(), name: z.string(), kind: z.string() }))
    .default([]),
  durations: z.array(grantDurationSchema).default(['once']),
  /** 为什么需要确认（越界、每次确认档、无 OS 沙箱……）。 */
  reason: z.string().default(''),
  /** 涉及敏感位置（卡片醒目警示）。 */
  sensitive: z.boolean().default(false),
  /**
   * 数据目录中允许触及的目录（当前 workspace、技能目录、本 Bot 的 Bot Home——
   * home 仅在任务 cwd = home 时豁免）：无人值守底线据此排除，其余数据目录路径 /
   * 命令一律拒绝。
   */
  exemptDirs: z.array(z.string()).default([]),
  /** 子类型 config：workdir 路径（记住到对话时按它匹配）。 */
  workdirPath: z.string().optional(),
  /** 子类型 config：配置文件内容哈希（内容变化即重新确认）。 */
  configHash: z.string().optional(),
  /**
   * 写入的真实目标可能与显示的路径不同（Codex 只为越出其沙箱的写入发请求，
   * move 目标等可能未出现在请求里）：卡片醒目警示，无人值守一律拒绝。
   */
  targetUncertain: z.boolean().optional(),
});
export type AgentToolApprovalPayload = z.infer<typeof agentToolApprovalPayloadSchema>;

/** One routine of a proposed bot (D80, todo/schedule-nudges.md §3.7). */
export const butlerProposedRoutineSchema = z.object({
  title: z.string(),
  when: z.string(),
  timezone: z.string().nullable().default(null),
  note: z.string(),
});
export type ButlerProposedRoutine = z.infer<typeof butlerProposedRoutineSchema>;

/** One bot a butler proposal suggests (D70); maps onto Profile fields on creation. */
export const butlerProposedBotSchema = z.object({
  name: z.string(),
  bio: z.string().default(''),
  expertise: z.string().default(''),
  responsibilities: z.string().default(''),
  /** Why the user needs it (shown on the card). */
  reason: z.string().default(''),
  /**
   * 例行事项（D80）：确认后建到新 Bot 私聊里的定时任务。`when` 同 schedule
   * 工具（ISO 8601 一次性 / cron 周期）。
   */
  routines: z.array(butlerProposedRoutineSchema).default([]),
  /**
   * D88：新 Bot 的对话模型（`runtime.model`）。'' = 跟随设置默认；否则是可用模型列表
   * （与 Bot 详情模型下拉同源，`chatModelOptions`）里的 ref。
   */
  model: z.string().default(''),
});
export type ButlerProposedBot = z.infer<typeof butlerProposedBotSchema>;

/**
 * Payload of a `butler_proposal` approval (D70, docs/design/27): one kind for
 * the three proposal shapes — `bots` (PROPOSE_BOTS_MIN..MAX bots), `bot`
 * (exactly one) and `project` (title / goal / lead bot / existing member bots;
 * D92 T1a WP4: the card carries the lead and the user may change it via
 * `approvals.decide` with `leadBotId`).
 */
export const butlerProposalPayloadSchema = z.discriminatedUnion('proposalType', [
  z.object({
    proposalType: z.literal('bots'),
    bots: z.array(butlerProposedBotSchema),
    note: z.string().default(''),
  }),
  z.object({
    proposalType: z.literal('bot'),
    bots: z.array(butlerProposedBotSchema),
    note: z.string().default(''),
  }),
  z.object({
    proposalType: z.literal('project'),
    title: z.string(),
    goal: z.string().default(''),
    /** The proposed lead; the user's decision may override it (must stay a member). */
    leadBotId: z.string(),
    memberBotIds: z.array(z.string()),
    reason: z.string().default(''),
  }),
]);
export type ButlerProposalPayload = z.infer<typeof butlerProposalPayloadSchema>;

/**
 * W4（D78）审批回执：审批所属外部调用的台账行（runs.db `tool_effects`，按
 * approval_id 跨库查）的状态 / 回执 / 落定时间。
 */
export const approvalEffectSchema = z.object({
  status: effectStatusSchema,
  receipt: effectReceiptSchema.optional(),
  settledAt: z.number().optional(),
});
export type ApprovalEffect = z.infer<typeof approvalEffectSchema>;

/**
 * W4 去重门：同一任务链里同样的操作上次结果未知（`uncertain`），或非 MCP 的
 * 操作（git_remote、沙箱外命令…）已经执行过（`completed`）时，新卡的 payload
 * 带 `priorEffect`；渲染端在卡片顶部提示「上次同样的操作结果未知，请先确认是否
 * 已生效」/「本任务中已执行过相同操作（回执…），请确认是否需要再次执行」。
 */
export const approvalPriorEffectSchema = z.object({
  status: effectStatusSchema,
  summary: z.string(),
  createdAt: z.number(),
  receipt: effectReceiptSchema.optional(),
});
export type ApprovalPriorEffect = z.infer<typeof approvalPriorEffectSchema>;

export const approvalDecisionSchema = z.object({
  /**
   * Only meaningful for `access` approvals, path-type `agent_tool` ones (D72),
   * `mcp_tool` ones that offered `payload.durations` (D73；`bot` = 对该 Bot 总是允许，
   * 仅 `mcp_tool` 可能出现) and `egress` ones that offered `payload.durations`
   * (`conversation` / `command`，见 `egressApprovalPayloadSchema`)。
   */
  duration: approvalDurationSchema.optional(),
  /**
   * `butler_proposal` only (D70): indexes into payload.bots the user kept
   * (unchecked items are dropped before creation). Absent = all items.
   */
  selection: z.array(z.number().int().nonnegative()).optional(),
  /**
   * `butler_proposal` only (D80): routines the user kept, as
   * `"{botIndex}:{routineIndex}"`. Absent = every routine of the kept bots.
   */
  routineSelection: z.array(z.string().regex(/^\d+:\d+$/)).optional(),
  /**
   * `bot_handover` only (D88): item keys the user kept (`payload.items[].key`, plus the
   * reserved `resp:to` / `resp:from` for the responsibilities rewrite). Absent = everything
   * selectable on the card.
   */
  handoverSelection: z.array(z.string()).optional(),
  /**
   * `butler_proposal` with `proposalType: 'project'` only (D92 T1a WP4): the lead the user
   * picked on the card, overriding `payload.leadBotId` (always a payload member).
   */
  leadBotId: z.string().optional(),
  /**
   * 自动决定由哪种模式做出（`auto` 自动授权 / `bypass` 完全控制 /
   * `decision` 决策模型判定无需弹卡）。`unattended` 仅保留用于读取已移除的
   * 无人值守模式留下的历史行，不再写入。用户亲手决定时缺失。
   */
  via: z.enum(['unattended', 'auto', 'bypass', 'decision']).optional(),
  /** Set when status = 'failed': why the post-approval action errored (P08). */
  error: z.string().optional(),
  /** 多客户端协作（D121）：谁做的决定（用户亲手决定时才有）。 */
  decidedBy: collabClientRefSchema.optional(),
});
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

/** 审批来源对话里的参与者（Bot 间对话：双方 Bot；name 读取时解析，缺失时渲染端回退）。 */
export const approvalSourceParticipantSchema = z.object({
  botId: z.string(),
  name: z.string().optional(),
});
export type ApprovalSourceParticipant = z.infer<typeof approvalSourceParticipantSchema>;

/**
 * 审批来源对话（Bot 间配对会话 / 委派交换会话）：读取时计算、不落库。
 * 仅当审批来自 Bot 间对话（受众按配对会话 / 委派关系扩到双方）时出现；
 * 普通审批 / 旧 core 缺失。渲染端据此在卡片上标注「来自 A 和 B 的对话」。
 */
export const approvalSourceConversationSchema = z.object({
  conversationId: z.string(),
  participants: z.array(approvalSourceParticipantSchema).min(2),
});
export type ApprovalSourceConversation = z.infer<typeof approvalSourceConversationSchema>;

export const approvalSchema = z.object({
  id: z.string(),
  kind: approvalKindSchema,
  botId: z.string().nullable(),
  conversationId: z.string().nullable(),
  runId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  status: approvalStatusSchema,
  decision: approvalDecisionSchema.nullable(),
  /** Approved automatically (permission level / decision model / legacy unattended). */
  autoApproved: z.boolean(),
  /** Card message in the conversation. */
  messageId: z.string().nullable(),
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
  /**
   * W4：sha256(stableJson(payload))，读取时计算、不落库。渲染端决定时回传它
   * 渲染的值（`approvals.decide.payloadHash`），不符 → APPROVAL_STALE。
   */
  payloadHash: z.string().optional(),
  /** W4：本审批所属工具调用的台账结局（回执）；旧审批 / 非外部调用没有。 */
  effect: approvalEffectSchema.optional(),
  /**
   * 读取时计算、不落库：委派执行的同一条审批还应在哪些会话里出现（发起方 A
   * 的私聊、执行方 B 的私聊、A↔B 交换会话）。不含 `conversationId` 本身；
   * 普通审批为空 / 缺失。渲染端据此让三个界面显示同一张卡、同一次决定。
   */
  visibleConversationIds: z.array(z.string()).optional(),
  /**
   * 读取时计算、不落库：Bot 间对话（配对会话 / 委派交换会话）里执行的审批
   * 所来自的对话与参与者；普通审批 / 旧数据缺失，渲染端不展示来源标注。
   */
  sourceConversation: approvalSourceConversationSchema.optional(),
});
export type Approval = z.infer<typeof approvalSchema>;

// ---------------------------------------------------------------------------
// Cross-bot delegation (D71, docs/design/27-butler-and-delegation.md)
// ---------------------------------------------------------------------------

/**
 * A2A-style lifecycle: `submitted` (row written, not yet delivered to B —
 * parked for B's quiet hours) → `working` (A's task message landed in the
 * `bot_direct` exchange conversation — appended in the same main.db
 * transaction that flips the status; the run id is backfilled right after
 * delivery, so a `working` row without one means "crashed mid-delivery:
 * recovery re-delivers the existing message") → terminal.
 */
export const delegationStatusSchema = z.enum([
  'submitted',
  'working',
  /**
   * W6 (DEV-012 方案二): B's delegated turn ended having started tasks
   * (`origin_run_id`); the delegation waits for them (`taskIds`, followed
   * along their continuation chain) and its result is their results.
   */
  'awaiting_tasks',
  'completed',
  'failed',
  'cancelled',
]);
export type DelegationStatus = z.infer<typeof delegationStatusSchema>;

/**
 * What A expects back (W6): `request` — a result (B's turn reply, or the
 * results of the tasks that turn started); `question` — B's turn reply;
 * `fyi` — nothing (settled on delivery, no result card / follow-up).
 */
export const delegationIntentSchema = z.enum(['request', 'question', 'fyi']);
export type DelegationIntent = z.infer<typeof delegationIntentSchema>;

/**
 * 跨实例委派方向（delegations.remote_direction）：`outbound` = 本地 Bot 发起给
 * 远程（团队服务器）Bot；`inbound` = 远程发起、本地 Bot 执行。本地委派为 null。
 */
export const delegationRemoteDirectionSchema = z.enum(['outbound', 'inbound']);
export type DelegationRemoteDirection = z.infer<typeof delegationRemoteDirectionSchema>;

/**
 * 团队端跨实例委派账本 `remote_delegations.status`（双向共用）：团队端本地
 * `delegations` 行对远程不落 `awaiting_tasks`，该状态只记在账本上。
 */
export const remoteDelegationStatusSchema = z.enum([
  'working',
  'awaiting_tasks',
  'completed',
  'failed',
  'cancelled',
]);
export type RemoteDelegationStatus = z.infer<typeof remoteDelegationStatusSchema>;

/**
 * 团队端跨实例委派账本方向：`inbound` = 外部客户端发起、团队 Bot 执行（正向
 * 本地→团队）；`outbound` = 团队 Bot 发起、外部客户端本机 Bot 执行（反向）。
 */
export const remoteDelegationDirectionSchema = z.enum(['inbound', 'outbound']);
export type RemoteDelegationDirection = z.infer<typeof remoteDelegationDirectionSchema>;

/** 团队端 `remote_delegations` 行（双向共用；桌面端库中空置）。 */
export const remoteDelegationSchema = z.object({
  id: z.string(),
  direction: remoteDelegationDirectionSchema,
  principalId: z.string(),
  fromBotId: z.string(),
  fromBotName: z.string(),
  fromConversationId: z.string().nullable(),
  toBotId: z.string(),
  toBotName: z.string(),
  taskText: z.string(),
  intent: delegationIntentSchema,
  status: remoteDelegationStatusSchema,
  conversationId: z.string().nullable(),
  runId: z.string().nullable(),
  taskIds: z.array(z.string()),
  resultExcerpt: z.string().nullable(),
  errorText: z.string().nullable(),
  cancelRequested: z.boolean(),
  localTerminalAck: z.boolean(),
  localDelegationId: z.string().nullable(),
  targetConnectionId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type RemoteDelegation = z.infer<typeof remoteDelegationSchema>;

export const delegationSchema = z.object({
  id: z.string(),
  fromBotId: z.string(),
  toBotId: z.string(),
  fromConversationId: z.string(),
  /**
   * B's user-facing direct conversation — the home of B's tasks and approval
   * cards while the delegation runs (resolved at delivery time).
   */
  toConversationId: z.string().nullable(),
  /**
   * D113 (D71 v2): the per-delegation `bot_direct` exchange conversation where
   * A's task message and B's replies live (created at delegate time; single
   * turn, never reused). The pill detail view opens this conversation.
   */
  exchangeConversationId: z.string().nullable(),
  taskText: z.string(),
  status: delegationStatusSchema,
  depth: z.number(),
  /** A's run that called delegate_to_bot. */
  fromRunId: z.string().nullable(),
  /** A-side "已委托" pill card message. */
  sentMessageId: z.string().nullable(),
  /** The exchange-conversation trigger message (v1 rows: the proxied user message in B's chat). */
  toMessageId: z.string().nullable(),
  /** B's response run (set at delivery). */
  runId: z.string().nullable(),
  /** B's final reply / task results, stored in full (no truncation). */
  resultExcerpt: z.string().nullable(),
  /** B's final reply message (legacy "查看原文" link target; lives in the exchange conversation since v2). */
  resultMessageId: z.string().nullable(),
  /** A-side result card message (v1 only; v2 posts no result card). */
  resultCardId: z.string().nullable(),
  errorText: z.string().nullable(),
  /** W6: what A expects back (rows before 0021: 'request'). */
  intent: delegationIntentSchema,
  /** W6: the tasks the delegation follows (`awaiting_tasks`; latest link of each chain). */
  taskIds: z.array(z.string()),
  /** Copied attachments bound to the delivered task message (main 0103; legacy rows: []). */
  attachmentIds: z.array(z.string()).default([]),
  /** 跨实例委派方向（main 0097）；本地委派为 null / 缺省。 */
  remoteDirection: delegationRemoteDirectionSchema.nullable().optional(),
  /** 远程对端团队服务器 hash（端口 B 寻址；main 0097）。 */
  remoteServerId: z.string().nullable().optional(),
  /** 远程对端团队服务器显示名（卡片 / 药丸展示）。 */
  remoteServerName: z.string().nullable().optional(),
  /** 远程对端 Bot 显示名。 */
  remotePeerName: z.string().nullable().optional(),
  /** 远程对端的委派 / request id（幂等键；inbound 行存团队端账本 id）。 */
  remoteDelegationId: z.string().nullable().optional(),
  /**
   * 入站远程执行的归属主体（成员 id，main 0098；团队端入站委派传 caller）：
   * 决定该子 run 的 principalId、home 私聊 owner 与记忆归属；本地行 / outbound 为 NULL。
   */
  remotePrincipalId: z.string().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Delegation = z.infer<typeof delegationSchema>;

export const grantSchema = z.object({
  id: z.string(),
  botId: z.string(),
  conversationId: z.string(),
  /** realpath of the granted file or directory. */
  path: z.string(),
  access: grantAccessSchema,
  duration: grantDurationSchema,
  /** duration = once binds the grant to this run. */
  runId: z.string().nullable(),
  approvalId: z.string().nullable(),
  createdAt: z.number(),
  revokedAt: z.number().nullable(),
});
export type Grant = z.infer<typeof grantSchema>;

export const allowlistPlatformSchema = z.enum(['posix', 'windows']);
export type AllowlistPlatform = z.infer<typeof allowlistPlatformSchema>;

export const allowlistEntrySchema = z.object({
  id: z.string(),
  platform: allowlistPlatformSchema,
  /** Command prefix, e.g. "cat" or "git status". */
  pattern: z.string(),
  builtin: z.boolean(),
  enabled: z.boolean(),
  createdAt: z.number(),
});
export type AllowlistEntry = z.infer<typeof allowlistEntrySchema>;

// ---------------------------------------------------------------------------
// Workdirs (P04, docs/design/08-workdir.md)
// ---------------------------------------------------------------------------

/**
 * Per-workdir file protection rules (globs relative to the workdir root).
 * A pattern without `/` matches any depth by file name (`*.pem`); a pattern
 * with `/` is anchored to the workdir root (`.git/config`).
 */
export const workdirProtectRulesSchema = z.object({
  denyRead: z.array(z.string().max(200)).max(100),
  denyWrite: z.array(z.string().max(200)).max(100),
});
export type WorkdirProtectRules = z.infer<typeof workdirProtectRulesSchema>;

export const workdirStatusSchema = z.enum(['available', 'missing']);
export type WorkdirStatus = z.infer<typeof workdirStatusSchema>;

export const workdirSchema = z.object({
  id: z.string(),
  /** realpath of the workdir directory. */
  path: z.string(),
  name: z.string(),
  protectRules: workdirProtectRulesSchema,
  /** Inclusive port ranges the sandbox may reach on localhost; null =不限. */
  allowedPorts: z.array(z.tuple([z.number().int(), z.number().int()])).nullable(),
  status: workdirStatusSchema,
  createdAt: z.number(),
  lastUsedAt: z.number(),
});
export type Workdir = z.infer<typeof workdirSchema>;

/**
 * One workdir bound to a conversation: every conversation may bind several
 * workdirs, exactly one of which is the primary (default cwd / relative-path
 * base / prompt baseline). Other bound workdirs keep their own protect rules,
 * leases and checkpoints.
 */
export const conversationWorkdirBindingSchema = z.object({
  workdir: workdirSchema,
  isPrimary: z.boolean(),
  /** When the binding was created (epoch ms); the promotion order uses it. */
  boundAt: z.number(),
});
export type ConversationWorkdirBinding = z.infer<typeof conversationWorkdirBindingSchema>;

/** One changed file of a checkpointed run (docs/dev/03-data-model.md "run_changes"). */
export const runChangeFileSchema = z.object({
  path: z.string(),
  change: z.enum(['added', 'modified', 'deleted']),
  /**
   * A run with several lease windows (D75 审查批 E: a force revoke closes
   * one): the snapshot before the run first changed this file / after it
   * last did. Absent = the record's own beforeOid / afterOid (one window).
   */
  beforeOid: z.string().optional(),
  afterOid: z.string().optional(),
  /** Someone else changed the file between two of the run's windows (revert = conflict). */
  interleaved: z.boolean().optional(),
});
export type RunChangeFile = z.infer<typeof runChangeFileSchema>;

export const runChangeSchema = z.object({
  runId: z.string(),
  workdirId: z.string(),
  conversationId: z.string().nullable(),
  beforeOid: z.string(),
  afterOid: z.string().nullable(),
  files: z.array(runChangeFileSchema),
  revertedAt: z.number().nullable(),
  createdAt: z.number(),
});
export type RunChange = z.infer<typeof runChangeSchema>;

// ---------------------------------------------------------------------------
// Host environments (P06, docs/dev/03-data-model.md "env_installs")
// ---------------------------------------------------------------------------

export const envInstallStatusSchema = z.enum(['installing', 'installed', 'failed', 'removed']);
export type EnvInstallStatus = z.infer<typeof envInstallStatusSchema>;

/** One row of env_installs plus what the interface needs to render it. */
export const envInstallSchema = z.object({
  id: z.string(),
  item: z.string(),
  version: z.string(),
  /** Path relative to `~/.kepcup/toolchains/`. */
  relPath: z.string(),
  /** Size on disk in bytes; null while installing / unknown. */
  sizeBytes: z.number().nullable(),
  status: envInstallStatusSchema,
  /** Bot that requested it (record only; installs are shared by all bots). */
  requestedBy: z.string().nullable(),
  approvalId: z.string().nullable(),
  installedAt: z.number().nullable(),
  lastUsedAt: z.number().nullable(),
  /** Absolute bin directories injected into PATH while installed. */
  binDirs: z.array(z.string()).default([]),
  /** Doctor verdict for installed rows: null = not yet checked. */
  healthy: z.boolean().nullable().default(null),
});
export type EnvInstall = z.infer<typeof envInstallSchema>;

/** Live detection of a kind='system' item (macOS/Linux git): no install row. */
export const envSystemStatusSchema = z.object({
  item: z.string(),
  /** Detected on this machine (verify command succeeded). */
  available: z.boolean(),
  /** One-line detail, e.g. "git version 2.39.5" or the install hint. */
  detail: z.string(),
});
export type EnvSystemStatus = z.infer<typeof envSystemStatusSchema>;

/** 运行时来源：用户自定义路径 / 受管工具链行 / 系统探测（含登录 shell）。 */
export const envRuntimeSourceSchema = z.enum(['custom', 'managed', 'system']);
export type EnvRuntimeSource = z.infer<typeof envRuntimeSourceSchema>;

/**
 * Live detection of an optional runtime (node / python / uv) on this machine:
 * custom path > managed toolchain row > system scan / login-shell PATH.
 * 未找到时 available=false、path=''、version=null、source=null。
 */
export const envRuntimeStatusSchema = z.object({
  item: z.string(),
  available: z.boolean(),
  /** One-line detail（自定义路径无效回退时以「自定义路径不可用，已回退」开头）。 */
  detail: z.string(),
  /** 解析到的可执行文件绝对路径；未找到时为空字符串。 */
  path: z.string(),
  /** `--version` 首行或受管工具链版本；未知为 null。 */
  version: z.string().nullable(),
  source: envRuntimeSourceSchema.nullable(),
});
export type EnvRuntimeStatus = z.infer<typeof envRuntimeStatusSchema>;

/** Progress of a running download/install (environment.progress events). */
export const environmentProgressPayloadSchema = z.object({
  installId: z.string(),
  item: z.string(),
  version: z.string(),
  stage: z.enum(['queued', 'downloading', 'verifying', 'extracting', 'checking', 'done', 'failed']),
  receivedBytes: z.number().optional(),
  totalBytes: z.number().optional(),
  /** Localized failure reason (stage = failed). */
  error: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Memory & user profile (P07, docs/design/04-memory.md)
// ---------------------------------------------------------------------------

export const memoryKindSchema = z.enum([
  'fact',
  'preference',
  'commitment',
  'feedback',
  'episode',
  'lesson',
  'self_note',
]);
export type MemoryKind = z.infer<typeof memoryKindSchema>;

export const memoryStatusSchema = z.enum(['active', 'superseded', 'retracted', 'void']);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;

export const memorySourceSchema = z.enum(['explicit', 'inferred']);
export const memorySensitivitySchema = z.enum(['normal', 'sensitive']);
export const memoryOriginSchema = z.enum(['private', 'project']);
export type MemorySource = z.infer<typeof memorySourceSchema>;
export type MemorySensitivity = z.infer<typeof memorySensitivitySchema>;
export type MemoryOrigin = z.infer<typeof memoryOriginSchema>;

/**
 * Evidence link: the message(s) / run a memory came from (traceable, retractable).
 * D88 P1 provenance shape: an entry copied from another bot by a handover carries
 * `{handoverId, fromBotId, fromItemId}` (message / conversation / run null) — it is a copy,
 * not something the user said to this bot.
 */
export const memoryEvidenceSchema = z.object({
  messageId: z.string().nullable(),
  conversationId: z.string().nullable(),
  runId: z.string().nullable(),
  handoverId: z.string().optional(),
  fromBotId: z.string().optional(),
  fromItemId: z.string().optional(),
});
export type MemoryEvidence = z.infer<typeof memoryEvidenceSchema>;

/** One entry of a bot's private memory (memory_items in memory.db). */
export const memoryItemSchema = z.object({
  id: z.string(),
  /** The bot this memory.db belongs to (owner `bot:{id}`; absent in RPC output). */
  botId: z.string(),
  kind: memoryKindSchema,
  content: z.string(),
  subject: z.string().nullable(),
  source: memorySourceSchema,
  evidence: z.array(memoryEvidenceSchema),
  origin: memoryOriginSchema,
  originConversationId: z.string().nullable(),
  confidence: z.number(),
  sensitivity: memorySensitivitySchema,
  dueAt: z.number().nullable(),
  validUntil: z.number().nullable(),
  status: memoryStatusSchema,
  supersedes: z.string().nullable(),
  lastUsedAt: z.number().nullable(),
  useCount: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MemoryItem = z.infer<typeof memoryItemSchema>;

export const profileCategorySchema = z.enum([
  'basic',
  'communication',
  'work',
  'interests',
  'boundaries',
  'recent',
]);
export type ProfileCategory = z.infer<typeof profileCategorySchema>;

/** One shared user-profile entry (profile_items in main.db; only `normal`). */
export const profileItemSchema = z.object({
  id: z.string(),
  category: profileCategorySchema,
  content: z.string(),
  source: memorySourceSchema,
  evidence: z.array(
    z.object({ messageId: z.string().nullable(), conversationId: z.string().nullable() }),
  ),
  contributedBy: z.string().nullable(),
  confidence: z.number(),
  validUntil: z.number().nullable(),
  status: z.enum(['active', 'superseded', 'retracted']),
  supersedes: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ProfileItem = z.infer<typeof profileItemSchema>;

/** The compiled ~400-token profile card injected into every prompt. */
export const profileCardSchema = z.object({
  content: z.string().nullable(),
  compiledAt: z.number().nullable(),
});
export type ProfileCard = z.infer<typeof profileCardSchema>;

/** One pending/applied proposal of the profile curation loop. */
export const profileProposalSchema = z.object({
  id: z.string(),
  botId: z.string().nullable(),
  op: z.enum(['add', 'retract']),
  targetItemId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum(['pending', 'applied', 'rejected']),
  result: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.number(),
  processedAt: z.number().nullable(),
});
export type ProfileProposal = z.infer<typeof profileProposalSchema>;

// ---------------------------------------------------------------------------
// Skills (P08, docs/design/05-wiki-and-skills.md "Skills：Bot 的工具")
// ---------------------------------------------------------------------------

/** Origin of one installed skill. */
export const skillKindSchema = z.enum(['builtin', 'imported', 'authored']);
export type SkillKind = z.infer<typeof skillKindSchema>;

/** bot_skills status (docs/dev/03-data-model.md). */
export const botSkillStatusSchema = z.enum(['draft', 'active', 'disabled', 'incompatible']);
export type BotSkillStatus = z.infer<typeof botSkillStatusSchema>;

/** Static-scan compatibility verdict (P08 任务 2). */
export const skillCompatibilitySchema = z.enum(['compatible', 'partial', 'incompatible']);
export type SkillCompatibility = z.infer<typeof skillCompatibilitySchema>;

/** One file of an imported skill, classified by extension / shebang. */
export const skillFileSchema = z.object({
  path: z.string(),
  kind: z.enum([
    'skill-doc',
    'script-python',
    'script-node',
    'script-shell',
    'binary',
    'doc',
    'data',
    'other',
  ]),
  executable: z.boolean(),
});
export type SkillFile = z.infer<typeof skillFileSchema>;

/** Permissions declared in the skill frontmatter (undeclared = none). */
export const skillDeclaredPermissionsSchema = z.object({
  network: z.boolean().default(false),
  credentials: z.boolean().default(false),
  /** Raw declaration entries as written in the frontmatter. */
  notes: z.array(z.string()).default([]),
});
export type SkillDeclaredPermissions = z.infer<typeof skillDeclaredPermissionsSchema>;

/** scan_json of a skill (skill_library.scan_json / authoring validation input). */
export const skillScanSchema = z.object({
  name: z.string(),
  /** Description already truncated to SKILL_DESCRIPTION_MAX_CHARS. */
  description: z.string(),
  files: z.array(skillFileSchema),
  declaredPermissions: skillDeclaredPermissionsSchema,
  /** Inferred runtime dependencies: python / node / bash / git / uv … */
  runtimeDeps: z.array(z.string()),
  compatibility: skillCompatibilitySchema,
  /** Why partial / incompatible (localized, shown on the import card). */
  compatibilityReasons: z.array(z.string()),
  risks: z.array(z.string()),
  /**
   * P12: sandbox requirement from the frontmatter (`sandbox: enhanced`).
   * `enhanced` requires the enhanced sandbox backend (Windows: the private
   * WSL2 distro; macOS: Lima; Linux: rootless Podman). `unsandboxed` is never
   * granted here. Null for skills without the declaration (and pre-P12
   * scan_json rows, via the default).
   */
  sandboxDeclaration: z.enum(['enhanced', 'unsandboxed']).nullable().default(null),
});
export type SkillScan = z.infer<typeof skillScanSchema>;

/**
 * Payload of a `skill_preset` approval (docs/design/22-file-skill-routing.md，
 * D63)：模型请求安装应用内置推荐技能。预置是可信应用内容（发布前经同一静态
 * 扫描），卡片为轻授权——确认即安装为公共技能。
 */
export const skillPresetApprovalPayloadSchema = z.object({
  presetId: z.string(),
  /** 技能注册名（SKILL.md frontmatter name）。 */
  name: z.string(),
  displayName: z.string(),
  summary: z.string(),
  version: z.string(),
  missingDeps: z.array(z.string()).default([]),
});
export type SkillPresetApprovalPayload = z.infer<typeof skillPresetApprovalPayloadSchema>;

/** Payload of a `skill_import` approval (P08). */
export const skillImportApprovalPayloadSchema = z.object({
  sourceUrl: z.string(),
  /** Branch / tag as requested; empty = the remote HEAD. */
  ref: z.string().default(''),
  /** Subdirectory of a multi-skill repository; empty = auto-detected. */
  subdirectory: z.string().default(''),
  commitOid: z.string(),
  name: z.string(),
  /** Description truncated to SKILL_DESCRIPTION_MAX_CHARS. */
  description: z.string(),
  /** Full static-scan result. */
  scan: skillScanSchema,
  /** Runtime deps not installed on this machine (request_environment hints). */
  missingDeps: z.array(z.string()).default([]),
});
export type SkillImportApprovalPayload = z.infer<typeof skillImportApprovalPayloadSchema>;

/** One row of skills.list: bot_skills joined with its resolved metadata. */
export const skillEntrySchema = z.object({
  botId: z.string(),
  name: z.string(),
  kind: skillKindSchema,
  /**
   * 作用域：'public' = 公共技能（技能市场安装，一次安装所有 Bot 可发现调用，
   * 数据在 public_skills）；'private' = 该 Bot 私有（bot_skills 行）。同名时
   * 私有遮蔽公共（该 Bot 的列表与提示词只见私有版本）。
   */
  scope: z.enum(['public', 'private']).default('private'),
  status: botSkillStatusSchema,
  statusReason: z.string().nullable(),
  description: z.string(),
  compatibility: skillCompatibilitySchema.nullable(),
  /** skill_library id (imported only). */
  libraryId: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  commitOid: z.string().nullable(),
  /** Library directory relative to the data home (imported only). */
  relPath: z.string().nullable(),
  /** Runtime deps still missing on this machine (recomputed for the UI). */
  missingDeps: z.array(z.string()).default([]),
  /**
   * P12: the skill's frontmatter requires the enhanced sandbox. The verdict
   * in `compatibility` already reflects the current backend availability;
   * when enhanced is missing this is true and `enhancedInstallHint` tells the
   * user how to provide it (安装增强沙箱的提示, P12-B 界面消费).
   */
  enhancedRequired: z.boolean().default(false),
  enhancedInstallHint: z.string().nullable().default(null),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SkillEntry = z.infer<typeof skillEntrySchema>;

// --- 本机技能（~/.agents/skills、~/.claude/skills、~/.codex/skills 静态扫描） --
//
// 本机技能不新增加载路径：启用时物化成现有技能库的只读副本，并给选中的 Bot 写
// bot_skills 行（kind = imported）。这里只描述扩展中心「本机技能」页与设置卡的视图。

/** 扫描根（按优先级 agents > claude > codex）。 */
export const localSkillSourceRootSchema = z.enum(['agents', 'claude', 'codex']);
export type LocalSkillSourceRoot = z.infer<typeof localSkillSourceRootSchema>;

/**
 * `active` = 已启用（库副本可用）；`disabled` = 本机技能未启用；`missing` = 来源目录
 * 已消失（库副本仍可用）；`skipped` = 扫描时被护栏跳过（超大 / 无法解析）。
 */
export const localSkillStatusSchema = z.enum(['active', 'disabled', 'missing', 'skipped']);
export type LocalSkillStatus = z.infer<typeof localSkillStatusSchema>;

export const localSkillSchema = z.object({
  name: z.string(),
  description: z.string(),
  sourcePath: z.string(),
  sourceRoot: localSkillSourceRootSchema,
  status: localSkillStatusSchema,
  statusReason: z.string().nullable(),
  /** 物化过的库版本与最新扫描内容不一致。 */
  updateAvailable: z.boolean(),
  compatibility: skillCompatibilitySchema.nullable(),
  risks: z.array(z.string()),
  /** 该技能对哪些 Bot 可见（启用时默认当前全部 active Bot）。 */
  botIds: z.array(z.string()),
  lastScannedAt: z.number(),
});
export type LocalSkill = z.infer<typeof localSkillSchema>;

/** 一个扫描根的存在状态（扩展中心顶部展示）。 */
export const localSkillsRootSchema = z.object({
  root: localSkillSourceRootSchema,
  path: z.string(),
  exists: z.boolean(),
});
export type LocalSkillsRoot = z.infer<typeof localSkillsRootSchema>;

export const localSkillsListSchema = z.object({
  skills: z.array(localSkillSchema),
  roots: z.array(localSkillsRootSchema),
  /** 最近一次扫描时间；进程内还没扫过为 null。 */
  scannedAt: z.number().nullable(),
});
export type LocalSkillsList = z.infer<typeof localSkillsListSchema>;

/** A skill directory found inside a cloned repository (multi-skill repos). */
export const skillCandidateSchema = z.object({
  name: z.string(),
  description: z.string(),
  /** Path inside the repository, empty for the repository root itself. */
  subdirectory: z.string(),
});
export type SkillCandidate = z.infer<typeof skillCandidateSchema>;

/** One commit of an authored skill (skills.history). */
export const skillHistoryEntrySchema = z.object({
  oid: z.string(),
  message: z.string(),
  createdAt: z.number(),
});
export type SkillHistoryEntry = z.infer<typeof skillHistoryEntrySchema>;

// --- wiki (P09) --------------------------------------------------------------

/** One wiki page in the right-panel page tree (wiki.tree). */
export const wikiPageSchema = z.object({
  /** Path relative to the wiki root, e.g. `pages/go-generics.md`. */
  path: z.string(),
  title: z.string(),
});
export type WikiPage = z.infer<typeof wikiPageSchema>;

/** One full-text hit (wiki.search; FTS5 snippet). */
export const wikiSearchHitSchema = z.object({
  path: z.string(),
  title: z.string(),
  snippet: z.string(),
});
export type WikiSearchHit = z.infer<typeof wikiSearchHitSchema>;

/** One commit of a bot wiki (wiki.history; the message is the log record). */
export const wikiHistoryEntrySchema = z.object({
  oid: z.string(),
  message: z.string(),
  createdAt: z.number(),
});
export type WikiHistoryEntry = z.infer<typeof wikiHistoryEntrySchema>;

// --- schedules (P10) -----------------------------------------------------------

export const scheduleKindSchema = z.enum(['once', 'cron']);
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;

export const scheduleStatusSchema = z.enum(['active', 'done', 'cancelled']);
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;

/**
 * Where a schedule came from (D80, todo/schedule-nudges.md §3.1): `tool` = the
 * bot called `schedule`; `offer` = the user clicked 设置 on an offer card;
 * `proposal` = a routine of a butler team / bot proposal; `commitment` = the
 * commitment linkage (P10 任务 6).
 */
export const scheduleOriginSchema = z.enum([
  'tool',
  'offer',
  'proposal',
  'commitment',
  /** D90 工作台事项的排期：到点由 TodoService 派发，不走主动消息护栏。 */
  'workbench',
]);
export type ScheduleOrigin = z.infer<typeof scheduleOriginSchema>;

/** One row of the schedules table (docs/dev/03-data-model.md "schedules"). */
export const scheduleSchema = z.object({
  id: z.string(),
  /**
   * Null only for a workbench todo assigned to a project
   * (D90); every other origin keeps it set (service-level check).
   */
  botId: z.string().nullable(),
  conversationId: z.string(),
  kind: scheduleKindSchema,
  /** once: the fire time (UTC ms). */
  runAt: z.number().nullable(),
  /** cron expression (kind = 'cron'). */
  cron: z.string().nullable(),
  /** IANA time zone the cron expression (and quiet hours) evaluate in. */
  timezone: z.string(),
  note: z.string(),
  /** User-facing short name (D80); '' on pre-D80 rows (display falls back to the note). */
  title: z.string(),
  origin: scheduleOriginSchema,
  /** Commitment (memory.db) this task was created for, if any. */
  commitmentId: z.string().nullable(),
  /** Workbench todo (D90) this schedule belongs to; null for every other origin. */
  todoId: z.string().nullable(),
  status: scheduleStatusSchema,
  /** The pending occurrence; null once done/cancelled (or while unschedulable). */
  nextFireAt: z.number().nullable(),
  lastFiredAt: z.number().nullable(),
  createdAt: z.number(),
});
export type Schedule = z.infer<typeof scheduleSchema>;

/** schedules.list row: the schedule plus what the interface renders alongside. */
export const scheduleEntrySchema = scheduleSchema.extend({
  botName: z.string().nullable(),
  /**
   * Live guard verdict when the task cannot fire right now although active:
   * "该 Bot 已关闭主动消息" / "免打扰时段…" / "今日主动消息已达上限"; null otherwise.
   */
  deferredReason: z.string().nullable(),
});
export type ScheduleEntry = z.infer<typeof scheduleEntrySchema>;

// --- workbench (D90, docs/design/39-workbench.md) --------------------------------

/** draft → scheduled → in_progress → delivered → done; any open state → cancelled. */
export const todoStatusSchema = z.enum([
  'draft',
  'scheduled',
  'in_progress',
  'delivered',
  'done',
  'cancelled',
]);
export type TodoStatus = z.infer<typeof todoStatusSchema>;

/**
 * Provenance of a todo / memo: the user, or the butler through its tools. For a todo it means
 * "the content was drafted or rewritten by the butler" — created by it, or its title / notes
 * changed by it later — so the executor treats the text as untrusted (`butlerDrafted`).
 */
export const todoSourceSchema = z.enum(['user', 'butler']);
export type TodoSource = z.infer<typeof todoSourceSchema>;

/**
 * Executor of a todo. `bot` = that bot's direct chat; `project` = that project
 * conversation (`leadBotId` = optional override of the lead bot the dispatch
 * message @-mentions; null = the project's own lead — D92 T1a WP4). No
 * assignee at all = unassigned draft (the todo's `assignee` is null).
 */
export const todoAssigneeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bot'), botId: z.string().min(1) }),
  z.object({
    kind: z.literal('project'),
    projectId: z.string().min(1),
    leadBotId: z.string().min(1).nullable(),
  }),
]);
export type TodoAssignee = z.infer<typeof todoAssigneeSchema>;

/** One row of the todos table (docs/dev/03-data-model.md "todos"). */
export const todoSchema = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string(),
  assignee: todoAssigneeSchema.nullable(),
  status: todoStatusSchema,
  /** Content provenance (see TodoSource): 'butler' = created by the butler, or its title / notes rewritten by it. */
  source: todoSourceSchema,
  /** Memo this todo was converted from (no FK: memo purge does not touch it). */
  memoId: z.string().nullable(),
  /** Why the todo fell back to draft ("项目里无人回应" / "负责 Bot 已删除"…); display only. */
  blockedReason: z.string().nullable(),
  /**
   * Time set before an executor exists (board card): the validated `when`
   * (ISO / cron) kept on the draft todo until an assignee lands, at which
   * point TodoService turns it into a real schedule. null = not set.
   */
  pendingWhen: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** done / cancelled time. */
  closedAt: z.number().nullable(),
  /**
   * Workbench lane sort key (docs/design/39-workbench.md): fractional, ordered
   * ascending within a lane; the board keeps its own `board_cards.position` and
   * never reads this. Backfilled from the status order, so nothing reorders
   * until the first manual drag.
   */
  position: z.number(),
});
export type Todo = z.infer<typeof todoSchema>;

export const todoRunStatusSchema = z.enum(['dispatched', 'delivered', 'unclaimed', 'failed']);
export type TodoRunStatus = z.infer<typeof todoRunStatusSchema>;

/** One dispatch of a todo (one row per fire; a one-off todo normally has one). */
export const todoRunSchema = z.object({
  id: z.string(),
  todoId: z.string(),
  /** The conversation the todo was dispatched into (no FK: readable after it is deleted). */
  conversationId: z.string(),
  /** The visible dispatch message. */
  messageId: z.string().nullable(),
  status: todoRunStatusSchema,
  /** The executor's reply that settled the run as delivered. */
  resultMessageId: z.string().nullable(),
  dispatchedAt: z.number(),
  settledAt: z.number().nullable(),
});
export type TodoRun = z.infer<typeof todoRunSchema>;

/** todos.list / get row: the todo plus what the workbench renders alongside. */
export const todoEntrySchema = todoSchema.extend({
  /** Bot name (bot assignee) or project title (project assignee); null when unassigned / gone. */
  assigneeName: z.string().nullable(),
  /** Name of the lead bot actually in effect (the assignee override, else the project lead). */
  leadBotName: z.string().nullable(),
  /**
   * The active schedule, or a projection of `pendingWhen` when a time was set
   * before an assignee (`id` is then synthetic: `pending_<todoId>`, and no
   * `schedules` row exists yet). null = no time set.
   */
  schedule: z
    .object({
      id: z.string(),
      kind: scheduleKindSchema,
      runAt: z.number().nullable(),
      cron: z.string().nullable(),
      timezone: z.string(),
      nextFireAt: z.number().nullable(),
    })
    .nullable(),
  lastRun: todoRunSchema.nullable(),
  /**
   * Set when this todo is a board card (a `board_cards` row). Read-only: the
   * workbench never writes it. Absent input parses as null.
   */
  board: z
    .object({
      projectId: z.string(),
      columnId: z.string(),
    })
    .nullable()
    .default(null),
});
export type TodoEntry = z.infer<typeof todoEntrySchema>;

/** A flash note (main.db memos). Not bound to any conversation or bot context. */
export const memoSchema = z.object({
  id: z.string(),
  body: z.string(),
  pinned: z.boolean(),
  source: todoSourceSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  /**
   * Legacy sort key: creation time, only refreshed when the pin state changes.
   * Editing the body moves `updatedAt` but not `sortAt`. Superseded by
   * `position` for live ordering; kept in sync on pin changes.
   */
  sortAt: z.number(),
  /** Non-null = in 最近删除 (purged after MEMO_TRASH_RETENTION_MS). */
  deletedAt: z.number().nullable(),
  /** Workbench group this memo belongs to; null = 未分组 (docs/design/39-workbench.md). */
  groupId: z.string().nullable(),
  /**
   * Manual sort key within its group (ascending; pinned still floats to the
   * top via the `pinned desc` order). Backfilled from the old `sort_at` order,
   * so nothing reorders until the first manual drag.
   */
  position: z.number(),
});
export type Memo = z.infer<typeof memoSchema>;

/** A user-created memo group (main.db memo_groups). The 未分组 pseudo-group is not a row. */
export const memoGroupSchema = z.object({
  id: z.string(),
  /** 1..MEMO_GROUP_TITLE_MAX_CHARS code points; bounded at the RPC input and by a SQL CHECK. */
  title: z.string(),
  /** Sort key among groups (ascending); new groups append at the end. */
  position: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MemoGroup = z.infer<typeof memoGroupSchema>;

// --- 工作台待办清单（工作台左侧「待办」tab；独立于事项 todos） ------------------------

/** Who created a checklist item: the user, or a Bot through its tools. */
export const checklistSourceSchema = z.enum(['user', 'bot']);
export type ChecklistSource = z.infer<typeof checklistSourceSchema>;

/**
 * One row of the checklist_items table (main.db): a simple to-do checklist item
 * the user or a Bot can add, edit, tick off and delete. Unlike `todos` (事项 —
 * things assigned to an executor and dispatched), a checklist item is just a
 * reminder / follow-up for the user themselves (docs/design/39-workbench.md).
 */
export const checklistItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string(),
  done: z.boolean(),
  /** Completion time (UTC ms); null while open. */
  doneAt: z.number().nullable(),
  source: checklistSourceSchema,
  /** The Bot that created the item (`source` = 'bot'); null for user-created items. */
  botId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /**
   * Number of feedback entries on this item (checklist_feedback, main 0107).
   * Always returned by core since the feedback feature; optional in the shared
   * shape only so pre-feedback fixtures stay valid.
   */
  feedbackCount: z.number().int().nonnegative().optional(),
});
export type ChecklistItem = z.infer<typeof checklistItemSchema>;

/**
 * One feedback entry on a checklist item (main.db checklist_feedback): anyone
 * (the user or any Bot) may write feedback on an item, author = whoever wrote
 * it. Editing the item itself stays with its creator (docs/design/39-workbench.md).
 */
export const checklistFeedbackSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  content: z.string(),
  /** Who wrote this feedback: the user, or a Bot (`authorBotId`). */
  authorSource: checklistSourceSchema,
  /** The Bot that wrote this feedback (`authorSource` = 'bot'); null for the user. */
  authorBotId: z.string().nullable(),
  createdAt: z.number(),
});
export type ChecklistFeedback = z.infer<typeof checklistFeedbackSchema>;

// --- Bot OKR（右栏 Bot 面板「任务」tab 顶部；docs/design/75-bot-okr.md） ------------

/** Goal state: active until every key result is done (a goal with no key results stays active). */
export const okrGoalStatusSchema = z.enum(['active', 'completed']);
export type OkrGoalStatus = z.infer<typeof okrGoalStatusSchema>;

/** One key result of an OKR goal (main.db okr_key_results). */
export const okrKeyResultSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  title: z.string(),
  done: z.boolean(),
  /** Completion time (UTC ms); null while open. */
  doneAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type OkrKeyResult = z.infer<typeof okrKeyResultSchema>;

/** An OKR goal with its key results inlined (main.db okr_goals). */
export const okrGoalSchema = z.object({
  id: z.string(),
  botId: z.string(),
  title: z.string(),
  status: okrGoalStatusSchema,
  /** Completion time (UTC ms); null while active. */
  completedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  keyResults: z.array(okrKeyResultSchema),
});
export type OkrGoal = z.infer<typeof okrGoalSchema>;

/** Per bot / loop type / local day usage aggregate (usage.summary RPC). */
export const usageSummaryEntrySchema = z.object({
  botId: z.string().nullable(),
  loopType: loopTypeSchema,
  /** Local calendar date (YYYY-MM-DD in the user's timezone). */
  date: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  costUsd: z.number().nullable(),
  /** 账本行数（= 调用次数；媒体调用一行一次，token 可能为 0）。 */
  calls: z.number().int().optional(),
  /**
   * D72 P5「订阅 / 外部 Agent」：外部智能体（`agent:{id}`）的用量单列——
   * 费用为空、token 常缺失，按轮数计（`turns` = 账本行数 = 模型轮数或
   * 带用量的 prompt 数）。内置模型的条目不带这两个字段。
   */
  agentId: z.string().optional(),
  turns: z.number().int().optional(),
});
export type UsageSummaryEntry = z.infer<typeof usageSummaryEntrySchema>;

export const usageSummaryOutputSchema = z.object({
  entries: z.array(usageSummaryEntrySchema),
});
export type UsageSummaryOutput = z.infer<typeof usageSummaryOutputSchema>;

// --- usage dashboard (usage.stats RPC) -------------------------------------

/** One local-day bucket of the usage dashboard (zero days included). */
export const usageDailyPointSchema = z.object({
  date: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  /** 总消耗 Token：input + output + cacheRead + cacheWrite。 */
  tokens: z.number(),
  calls: z.number().int(),
});
export type UsageDailyPoint = z.infer<typeof usageDailyPointSchema>;

/** Per-model totals inside the selected range. */
export const usageModelTotalSchema = z.object({
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  tokens: z.number(),
  calls: z.number().int(),
  costUsd: z.number().nullable(),
});
export type UsageModelTotal = z.infer<typeof usageModelTotalSchema>;

/** Per-model daily series (trend chart). */
export const usageDailyModelPointSchema = z.object({
  date: z.string(),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  tokens: z.number(),
});
export type UsageDailyModelPoint = z.infer<typeof usageDailyModelPointSchema>;

/** Per loop type totals inside the selected range. */
export const usageLoopTotalSchema = z.object({
  loopType: loopTypeSchema,
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  tokens: z.number(),
  calls: z.number().int(),
});
export type UsageLoopTotal = z.infer<typeof usageLoopTotalSchema>;

/** Per bot totals inside the selected range (`botId: null` = global jobs). */
export const usageBotTotalSchema = z.object({
  botId: z.string().nullable(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  tokens: z.number(),
  calls: z.number().int(),
});
export type UsageBotTotal = z.infer<typeof usageBotTotalSchema>;

/**
 * Per tool totals inside the selected range (built-in task loops only).
 * Estimated context contribution, not billing: `resultTokens` is tool output
 * entering the prompt, `callTokens` is the tool-call arguments the model
 * produced.
 */
export const usageToolTotalSchema = z.object({
  toolName: z.string(),
  resultTokens: z.number(),
  callTokens: z.number(),
  tokens: z.number(),
  calls: z.number().int(),
});
export type UsageToolTotal = z.infer<typeof usageToolTotalSchema>;

/** Longest continuous chat session (messages ≤ 30 min apart). */
export const usageChatSessionSchema = z.object({
  conversationId: z.string(),
  botId: z.string().nullable(),
  minutes: z.number().int(),
  startedAt: z.number(),
  endedAt: z.number(),
});
export type UsageChatSession = z.infer<typeof usageChatSessionSchema>;

export const usageStatsInputSchema = z.object({
  /** Trend / model / composition window ending today; default 7. */
  days: z.number().int().min(1).max(90).optional(),
  /** Token-activity window ending today; default 365. */
  heatmapDays: z.number().int().min(28).max(400).optional(),
});

export const usageStatsOutputSchema = z.object({
  /** All-time totals (the KPI strip). */
  totals: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    tokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
    calls: z.number().int(),
    costUsd: z.number().nullable(),
    activeDays: z.number().int(),
    firstDate: z.string().nullable(),
    lastDate: z.string().nullable(),
  }),
  /** Highest-token local day across the whole ledger. */
  peakDay: usageDailyPointSchema.nullable(),
  /** Consecutive active days (today may be empty; then count from yesterday). */
  streak: z.object({
    current: z.number().int(),
    longest: z.number().int(),
  }),
  heatmap: z.object({
    startDate: z.string(),
    endDate: z.string(),
    /** Ascending local dates, zero days included. */
    points: z.array(usageDailyPointSchema),
  }),
  range: z.object({
    days: z.number().int(),
    startDate: z.string(),
    endDate: z.string(),
    daily: z.array(usageDailyPointSchema),
    dailyByModel: z.array(usageDailyModelPointSchema),
    byModel: z.array(usageModelTotalSchema),
    byLoop: z.array(usageLoopTotalSchema),
    byBot: z.array(usageBotTotalSchema),
    byTool: z.array(usageToolTotalSchema),
  }),
  longestChat: usageChatSessionSchema.nullable(),
});
export type UsageStatsOutput = z.infer<typeof usageStatsOutputSchema>;

// --- conversation compaction telemetry (usage.compaction RPC, D151 P4) -----

/**
 * 一次对话上下文压缩的只读遥测行（D151 P4，不新建表）：记录本身来自
 * `conversation_compactions`，token 来自 `usage_ledger.loop_type='conversation_compaction'`。
 * 压缩前后的上下文占用是「该对话最近一轮 turn 主循环 prompt 总量
 * （input + cacheRead + cacheWrite）」的近似值；查不到对应轮次时为 null。
 */
export const usageCompactionEntrySchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  /** 对话内压缩序号（从 1 递增）。 */
  seq: z.number().int(),
  /** 本次压缩区间内的用户轮次数。 */
  rounds: z.number().int(),
  status: z.enum(['ok', 'partial']),
  createdAt: z.number(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  /** 压缩 run 的输入 / 输出 token；没有账行时 null。 */
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  /** 压缩前 / 后最近一轮 turn 的上下文占用（prompt token 近似值）；查不到 null。 */
  contextBefore: z.number().nullable(),
  contextAfter: z.number().nullable(),
});
export type UsageCompactionEntry = z.infer<typeof usageCompactionEntrySchema>;

/**
 * 对话主循环按本地日的缓存命中率（ΣcacheRead / (Σinput + ΣcacheRead +
 * ΣcacheWrite)）；窗口内没有账行时 `cacheHitRate` 为 null、其余计数为 0。
 * 口径只取 `loop_type='turn'`（对话主循环），任务 loop 的独立上下文不混入。
 */
export const usageCompactionDailyPointSchema = z.object({
  date: z.string(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  /** prompt 总量 = input + cacheRead + cacheWrite。 */
  promptTokens: z.number(),
  calls: z.number().int(),
  cacheHitRate: z.number().nullable(),
});
export type UsageCompactionDailyPoint = z.infer<typeof usageCompactionDailyPointSchema>;

export const usageCompactionInputSchema = z.object({
  /** 命中率窗口（本地日，含今天）；默认 7。 */
  days: z.number().int().min(1).max(30).optional(),
});

export const usageCompactionOutputSchema = z.object({
  /** 窗口天数与本地日区间（与 daily 一一对应，缺数据的日期补 0）。 */
  days: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  /** 最近的压缩记录（新 → 旧，最多 20 条，不受窗口限制）。 */
  recent: z.array(usageCompactionEntrySchema),
  /** 窗口内按本地日的对话主循环命中率（含补 0 的日期）。 */
  daily: z.array(usageCompactionDailyPointSchema),
});
export type UsageCompactionOutput = z.infer<typeof usageCompactionOutputSchema>;

/** Embedding status for the settings page (embedding.status RPC). */
export const embeddingStatusSchema = z.object({
  source: z.enum(['', 'local', 'provider']),
  provider: z.string(),
  model: z.string(),
  /** The embedder can produce vectors right now. */
  ready: z.boolean(),
  /** Vector dimension; null until first successful embed. */
  dim: z.number().int().positive().nullable(),
  /** Why not ready (localized hint; absent when ready). */
  reason: z.string().optional(),
});
export type EmbeddingStatus = z.infer<typeof embeddingStatusSchema>;
export type EnvironmentProgressPayload = z.infer<typeof environmentProgressPayloadSchema>;

// --- D75 W3: task card view (docs/design/30-supervisor-and-tasks.md §4.3 / §6.3) ---

/** Task state as the user sees it: `queued` rows are `submitted` (§3.1). */
export const taskStateSchema = z.enum([
  'submitted',
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
export type TaskStateView = z.infer<typeof taskStateSchema>;

/**
 * Changes a write task left behind (cancel card, §4.3 / §5.2): a workdir task
 * has a checkpoint (summary + whole-run revert through `workdirs.revert` with
 * the task id); a workspace task has none — only the files its file tools
 * wrote are listed, and the card says plainly there is no revert.
 */
export const taskChangesSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('workdir'),
    added: z.number().int(),
    modified: z.number().int(),
    deleted: z.number().int(),
    reverted: z.boolean(),
    /**
     * 改动文件行的绝对基准路径：`files[].path` 是相对它的路径（绑定的工作目录
     * 根）。视图用它拼出可点击的绝对路径（任务详情页打开文件预览 / 打开位置）；
     * 旧数据行缺省。
     */
    workdirPath: z.string().optional(),
    /**
     * D140-1: per-file detail from the task's run_changes row (capped;
     * `interleaved` = a parallel task also changed the file — the shadow
     * window detected the overlap). Absent on legacy rows.
     */
    files: z
      .array(
        z.object({
          path: z.string(),
          change: z.enum(['added', 'modified', 'deleted']),
          interleaved: z.boolean().optional(),
        }),
      )
      .optional(),
    /** D140-1: files beyond the cap. */
    more: z.number().int().optional(),
  }),
  z.object({
    kind: z.literal('workspace'),
    /** Workspace-relative paths written by the task's file tools (capped). */
    files: z.array(z.string()),
    /** Files beyond the cap. */
    more: z.number().int(),
  }),
]);
export type TaskChanges = z.infer<typeof taskChangesSchema>;

/**
 * 注入直带附件的元数据（D115 附件直注）：随引擎 steer payload 与 TaskView
 * 注入条目走的最小形状——任务详情页的 steer 行与预览（attachments.get 按 id
 * 取字节）够用；任务卡不展示附件。不携带路径等存储细节。
 */
export const steerAttachmentSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  mime: z.string(),
  size: z.number(),
});
export type SteerAttachment = z.infer<typeof steerAttachmentSchema>;

/** One `inject_task` line of the card (§4.3), incl. later delivered → queued downgrades. */
export const taskInjectViewSchema = z.object({
  messageId: z.string(),
  text: z.string(),
  delivery: z.enum(['delivered', 'queued']),
  at: z.number(),
  /**
   * 注入直带的附件（随注入条目投递给任务；任务卡不展示任何文件 / 附件，
   * 缺省 = 无）。
   */
  attachments: z.array(steerAttachmentSchema).optional(),
});

/**
 * A settled task's execution report (the private terminal entry's text). Shown
 * on the task detail page — the report is read there, never forwarded into the
 * conversation (§6.1 2026-11 修订). `status` is the terminal status of the entry.
 */
export const taskResultViewSchema = z.object({
  text: z.string(),
  status: runStatusSchema,
});
export type TaskResultView = z.infer<typeof taskResultViewSchema>;

/**
 * D140-4 worktree 应用状态：`none`（非 worktree 任务 / 未结算）→ `pending`（任务
 * 结算、`worktree_apply` 卡待决定）→ `applied`（已合并回工作目录，worktree 已删）
 * / `conflict`（三方合并冲突，worktree 保留）/ `kept`（拒绝 / 超时，worktree 保留）。
 */
export const taskApplyStateSchema = z.enum(['none', 'pending', 'applied', 'conflict', 'kept']);
export type TaskApplyState = z.infer<typeof taskApplyStateSchema>;

/** Projection of a task run for its card and the status line (`task.updated`, `tasks.get`). */
export const taskViewSchema = z.object({
  taskId: z.string(),
  botId: z.string().nullable(),
  conversationId: z.string().nullable(),
  /**
   * 任务的用户操作卡（审批卡 / ask_user 提问卡）归属的会话（27 号文档 §3.7
   * 执行归属映射）：普通任务 = conversationId；委派执行的任务 = 发起方 A 与
   * 用户的私聊（卡片经同一 resolver 落在那里，任务详情页据此取待审批条与
   * 提问条）。缺省 / conversationId 为 null 时同为 null。
   */
  userConversationId: z.string().nullable().optional(),
  title: z.string(),
  state: taskStateSchema,
  status: runStatusSchema,
  /**
   * D153: the task is a background transaction — no card, no status line, no
   * settlement report in the conversation; still listed in the task tab.
   * Input may omit it; parsed output is always a boolean.
   */
  background: z.boolean().default(false),
  writes: z.boolean(),
  /** D123: declared write-domain globs (null = whole cwd / not a write task). */
  writeDomains: z.array(z.string()).nullable().default(null),
  /** D123: the task's in-memory runtime claim (empty when none). */
  claims: z
    .array(
      z.object({
        paths: z.array(z.string()),
        reason: z.string(),
        since: z.number(),
      }),
    )
    .default([]),
  /**
   * Where it works: the user's bound workdir, the bot's persistent home
   * (`bots/{id}/home`, D154), the conversation workspace, or a D140 worktree
   * (an isolation form of workdir).
   */
  cwdKind: z.enum(['workdir', 'workspace', 'worktree', 'home']).nullable(),
  /**
   * D140-4：worktree 任务的执行根（Run.worktreePath 的投影）。Optional：填充点在
   * dispatch/tasks.ts 的 view()（W4/W5 接线），缺省 = 非 worktree 任务。
   */
  worktreePath: z.string().nullable().optional(),
  /**
   * D140-4：worktree 改动「应用到工作目录」的生命周期（applyState 卡流转，W5 接线）。
   * `pending` = 任务结算、等用户决定；`applied` = 已合并回工作目录；`conflict` = 三方
   * 合并冲突、worktree 保留；`kept` = 用户拒绝 / 超时保留 worktree。缺省视为 `none`。
   */
  applyState: taskApplyStateSchema.optional(),
  /** Why a submitted task waits (等写入租约 / 等并发额度 / 等智能体并发额度 …). */
  queueReason: z.string().nullable(),
  /**
   * 排队原因的结构化分类（与 `queueReason` 同一判定，只在有分类时给出）：
   * `quota_exhausted` = 上一次执行因模型额度 / 余额耗尽失败，正处于失败自动
   * 重试的退避等待。渲染层据此弹不自动关闭的红色通知；其余排队原因 / 非排队
   * 为 null 或缺省。
   */
  queueCode: z.enum(['quota_exhausted']).nullable().optional(),
  awaitingInput: z.boolean(),
  /** The visible question card the task waits on (§2.4.6), if any. */
  questionMessageId: z.string().nullable(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  error: z.string().nullable(),
  /** The cancel entry's reason (cancel_task / the user), null when not cancelled that way. */
  cancelReason: z.string().nullable(),
  injects: z.array(taskInjectViewSchema),
  /**
   * Latest task status line (single, overwritten). Cleared when the task
   * completes successfully; kept on cancel / fail / interrupt.
   */
  lastProgress: z.string().nullable(),
  /**
   * Full task status text (up to `INTERIM_TEXT_MAX_CHARS`) for the card's
   * hover tooltip; `lastProgress` keeps the 120-char `NARRATION_MAX_CHARS`
   * clipped line. Optional: older cores do not send it (fall back to
   * `lastProgress`).
   */
  lastProgressFull: z.string().nullable().optional(),
  changes: taskChangesSchema.nullable(),
  /** Structured setup a failed task needs (D58 §7.5: complete it, then retry). */
  setup: setupRequirementSchema.nullable(),
  /** The task this one continues (`continues_task_id` / a retry). */
  continuesTaskId: z.string().nullable(),
  /** The task that retried / continued this one, if any. */
  continuedByTaskId: z.string().nullable(),
  /** D91：任务声明挂载的外部能力 id（`start_task.capabilities`）；缺省 = 未声明。 */
  capabilities: z.array(z.string()).optional(),
  /**
   * 执行器模型 ref（`{provider}/{model}`，run 行 model；排队中的任务回退 Bot
   * 当前模型 ref）。外部 Agent 任务的 ref 形如 `agent:{id}/…`——渲染层查不到
   * 已配置厂商即视为外部引擎，跳过图像输入预检；bot 未配模型时为 null。
   * 渲染层据此查 ProviderInfo.models[].input 作附件直注的预检。
   */
  model: z.string().nullable().optional(),
  /** 机器可读的中断原因（Run.errorReason），如 `permission_revoked`（W3）。 */
  errorReason: z.string().nullable().optional(),
  /**
   * W3（D78）：中断的任务沿续接链有外部副作用台账行（已完成 / 结果未知），重试
   * 须先在「检查后重试」面板核实（runs.retry reviewed:true）。与 core 的重试闸门同一判定。
   */
  reviewRequired: z.boolean().optional(),
  /**
   * 终态任务的执行报告（私有终态条目原文）；运行中 / 未结算为 null。任务详情
   * 页据此直接展示报告，对话里不再出现原文（§6.1 2026-11 修订）。
   */
  result: taskResultViewSchema.nullable().optional(),
});
export type TaskView = z.infer<typeof taskViewSchema>;

/**
 * 任务用量（`tasks.usage`，任务详情页「上下文用量」）：来自 usage_ledger 的
 * 该任务（run_id = task.id）聚合。全部数值可空——没有账本行、查不到模型上下文
 * 窗口、没有 prompt token 时分母都可能是未知，前端按字段分别降级。
 */
export const taskRunUsageSchema = z.object({
  /** 账本行数（模型调用次数）。 */
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  /**
   * 当前上下文占用的近似值：最近一次主循环调用的 prompt 总量
   * （input + cacheRead + cacheWrite）。没有账本行时为 null。
   */
  contextTokens: z.number().int().nonnegative().nullable(),
  /** 最近一次主循环所用模型的上下文窗口；查不到时为 null（不猜默认值）。 */
  contextWindow: z.number().int().positive().nullable(),
  /**
   * 加权缓存命中率 = ΣcacheRead / (Σinput + ΣcacheRead + ΣcacheWrite)，取值 0..1。
   * 分母是全部 prompt token（与 contextTokens 同口径）；为 0 时为 null。
   */
  cacheHitRate: z.number().min(0).max(1).nullable(),
});
export type TaskRunUsage = z.infer<typeof taskRunUsageSchema>;
