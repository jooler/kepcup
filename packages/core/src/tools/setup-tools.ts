import type { AppLanguage } from '@kepcup/shared';
import { Type } from 'typebox';
import {
  BOT_KIND_MAX_CHARS,
  BOT_KIND_PRESETS,
  SETUP_MAX_QUESTIONS,
  SETUP_QUESTION_OPTIONS_MAX,
  SETUP_QUESTION_OPTIONS_MIN,
  botKindSchema,
  normalizeBotKind,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition } from '../agent/types.js';
import { PROFILE_CHANGE_FIELDS } from './memory-tools.js';

/**
 * 对话式新建（setup interview）专属工具（UI 改版）：仅在 bots.setup_state =
 * 'interviewing' 时注册。与 propose_profile_change 的「审批卡」路径不同，
 * 访谈期间 Bot 对自己 profile 的写入是这次创建流程的明确目的，直接生效
 * （字段白名单仍然收口，identity.name 仅在此流程可写）。
 *
 * 问题交互（参考 Grok）：首问由 core 在 interview.start 时确定性下发
 * （见 BEGIN_* 常量）；之后每问都必须走 ask_question 工具——它把
 * 「确认语 + 问题 + 候选答案」落成消息卡片（自定义回答输入框由界面
 * 永久提供，不属于候选），并终止本轮 run（finalText 不再发送）。
 */

/** Opening bot bubble, inserted verbatim by bots.interview.start. */
export const SETUP_GREETING =
  '你好，很高兴认识你！我是你的新助手。先花一分钟了解你，我就能知道该怎么帮你了。';
/** Fixed first question (deterministic, no LLM) — shown as a question card. */
export const SETUP_FIRST_QUESTION = '您希望我协助您处理哪些事务？';
/** Candidate answers of the fixed first question; the UI appends a custom input. */
export const SETUP_FIRST_OPTIONS = [
  '写作与文档',
  '编程与开发',
  '数据分析与报告',
  '营销与增长',
] as const;

/**
 * Fixed work-directory question (docs/design/19 D59): inserted by core right
 * after the first interview answer, before any LLM call. The card offers the
 * native directory picker and a skip exit; the answer (or skip note) travels
 * to the model with the buffered first answer.
 */
export const SETUP_PATH_QUESTION =
  '为了让后续的文件处理有个固定的地方，请为这次对话选择一个工作目录。';
/** setupAnswer text recorded when the user skips the directory question. */
export const SETUP_PATH_SKIP_TEXT = '暂不设置工作目录';

const SETUP_GREETING_EN =
  "Hi, nice to meet you! I'm your new assistant. Give me a minute to learn about you, and I'll know how to help.";
const SETUP_FIRST_QUESTION_EN = 'What would you like me to help you with?';
const SETUP_FIRST_OPTIONS_EN = [
  'Writing and documents',
  'Programming and development',
  'Data analysis and reports',
  'Marketing and growth',
] as const;
const SETUP_PATH_QUESTION_EN =
  'So file work has a consistent home, choose a working directory for this conversation.';
const SETUP_PATH_SKIP_TEXT_EN = 'No working directory for now';

export function setupGreeting(language: AppLanguage = 'zh-CN'): string {
  return language === 'en-US' ? SETUP_GREETING_EN : SETUP_GREETING;
}
export function setupFirstQuestion(language: AppLanguage = 'zh-CN'): string {
  return language === 'en-US' ? SETUP_FIRST_QUESTION_EN : SETUP_FIRST_QUESTION;
}
export function setupFirstOptions(language: AppLanguage = 'zh-CN'): readonly string[] {
  return language === 'en-US' ? SETUP_FIRST_OPTIONS_EN : SETUP_FIRST_OPTIONS;
}
export function setupPathQuestion(language: AppLanguage = 'zh-CN'): string {
  return language === 'en-US' ? SETUP_PATH_QUESTION_EN : SETUP_PATH_QUESTION;
}
export function setupPathSkipText(language: AppLanguage = 'zh-CN'): string {
  return language === 'en-US' ? SETUP_PATH_SKIP_TEXT_EN : SETUP_PATH_SKIP_TEXT;
}

/** The slice of BotsService (plus event publishing) the setup tools need. */
export interface SetupToolFacade {
  /** Applies extracted fields to the bot profile directly + publishes bot.updated. */
  saveProfile(
    botId: string,
    changes: Array<{ field: string; value: string }>,
    kind?: string,
  ): Promise<{ ok: boolean; message: string }>;
  /** Clears setup_state ('interviewing' → null) + publishes bot.updated. */
  finishSetup(botId: string): Promise<{ ok: boolean; message: string }>;
  /**
   * Persists one interview question (optional acknowledgement bubble + question
   * card with candidate options) and reports progress against the question cap.
   * `mode: 'multi'` = multi-select (the user may also add custom entries); the
   * answer comes back as one joined line of user text.
   */
  askQuestion(
    botId: string,
    input: {
      acknowledgement?: string;
      question: string;
      options: string[];
      mode?: 'single' | 'multi';
    },
  ): Promise<{ ok: boolean; message: string }>;
}

export const SETUP_PROFILE_FIELDS = ['identity.name', ...PROFILE_CHANGE_FIELDS] as const;

/** 内置分类提示（id + 中文标签），与 shared 的唯一清单同步。 */
const BOT_KIND_CHOICES = BOT_KIND_PRESETS.map((preset) => `${preset.id}（${preset.label}）`).join(
  '、',
);

const SAVE_PROFILE_KIND_HINT =
  `kind（可选）：给这个 Bot 定分类。优先用内置分类 ${BOT_KIND_CHOICES} 之一；` +
  `都不合适时给一个简短的自定义分类（≤ ${BOT_KIND_MAX_CHARS} 个字符，如「法务」「招聘」）。` +
  '在访谈前两问内根据用户回答设置一次即可，之后除非用户明显改变定位不要反复改。';

export function buildSetupTools(input: {
  identity: RunIdentity;
  setup: SetupToolFacade;
  /**
   * 'butler'（D70）：管家访谈是同一机制的变体——只问用户的领域与场景，以
   * propose_bots 收尾；管家 Profile 是固定模板，不注册 save_profile。
   */
  variant?: 'bot' | 'butler';
  /**
   * 项目组里只留 save_profile：空画像按项目组里的指令补全，不在项目组里发
   * 问卷、也不在项目组里结束访谈（单聊才问定位）。
   */
  surface?: 'direct' | 'project';
}): ToolDefinition[] {
  const { identity, setup } = input;
  const butler = input.variant === 'butler';

  const saveProfile: ToolDefinition<{
    changes?: Array<{ field: string; value: string }>;
    kind?: string;
  }> = {
    name: 'save_profile',
    description:
      '把你从用户回答中提炼的信息写入你自己的 Profile（初始化访谈期间可直接生效，无需审批）。field 只能是：identity.name、identity.bio、persona.personality、persona.tone、persona.style、persona.values、persona.sample_dialogues、role.expertise、role.responsibilities。只提交用户实际说过的内容。' +
      SAVE_PROFILE_KIND_HINT,
    parameters: Type.Object({
      changes: Type.Optional(
        Type.Array(Type.Object({ field: Type.String(), value: Type.String() }), {
          description: '要写入的字段与内容；只设置分类时可省略或传空数组',
        }),
      ),
      kind: Type.Optional(Type.String({ description: SAVE_PROFILE_KIND_HINT })),
    }),
    execute: async (params) => {
      if (identity.botId === null) {
        return {
          ok: false,
          content: '当前执行没有 Bot 上下文，无法保存 profile',
          errorCode: 'INVALID_INPUT',
        };
      }
      const changes = params.changes ?? [];
      const rawKind = params.kind?.trim() ?? '';
      const kind = rawKind.length > 0 ? normalizeBotKind(rawKind) : undefined;
      if (kind !== undefined) {
        const parsed = botKindSchema.safeParse(kind);
        if (!parsed.success) {
          return {
            ok: false,
            content: parsed.error.issues[0]?.message ?? '分类不合法',
            errorCode: 'INVALID_INPUT',
          };
        }
      }
      if (changes.length === 0 && kind === undefined) {
        return {
          ok: false,
          content: 'changes 与 kind 至少提供一个',
          errorCode: 'INVALID_INPUT',
        };
      }
      const invalid = changes.filter(
        (change) => !(SETUP_PROFILE_FIELDS as readonly string[]).includes(change.field),
      );
      if (invalid.length > 0) {
        return {
          ok: false,
          content: `field 只能是：${SETUP_PROFILE_FIELDS.join('、')}`,
          errorCode: 'INVALID_INPUT',
        };
      }
      const result = await setup.saveProfile(identity.botId, changes, kind);
      return result.ok
        ? { ok: true, content: result.message }
        : { ok: false, content: result.message, errorCode: 'INVALID_INPUT' };
    },
  };

  const askQuestion: ToolDefinition<{
    acknowledgement?: string;
    question: string;
    options: string[];
    mode?: 'single' | 'multi';
  }> = {
    name: 'ask_question',
    description:
      '向用户提出下一个初始化问题（访谈中提问只能用这个工具）。会以卡片形式展示问题与候选答案，用户点选或自行输入后回答你。acknowledgement 是对上一条回答的简短确认（可选）。options 给 2~4 个贴合用户情况的候选答案——不必放「其他」之类兜底项，界面会自动提供自定义输入（多选下用户输入的自定义内容也会成为选中的条目）。mode：single（缺省，单选，适合只有一个答案的决定）/ multi（多选，适合「有哪些/要哪些」这类可多项并存的列举问题，如要处理的事务、要建的 Bot 职责）。调用后本轮立即结束，所以它必须是本轮最后一个动作。',
    parameters: Type.Object({
      acknowledgement: Type.Optional(
        Type.String({ description: '对用户上一条回答的简短确认，可为空' }),
      ),
      question: Type.String({ description: '下一个问题，一次只问一个' }),
      options: Type.Array(Type.String(), {
        description: `候选答案，${SETUP_QUESTION_OPTIONS_MIN}~${SETUP_QUESTION_OPTIONS_MAX} 个`,
      }),
      mode: Type.Optional(
        Type.Union([Type.Literal('single'), Type.Literal('multi')], {
          description: '提问方式，缺省 single；列举类问题用 multi',
        }),
      ),
    }),
    execute: async (params) => {
      if (identity.botId === null) {
        return { ok: false, content: '当前执行没有 Bot 上下文', errorCode: 'INVALID_INPUT' };
      }
      const question = params.question.trim();
      const acknowledgement = params.acknowledgement?.trim() || undefined;
      const mode = params.mode ?? 'single';
      const options = params.options.map((option) => option.trim()).filter((o) => o.length > 0);
      if (question.length === 0) {
        return { ok: false, content: '问题不能为空', errorCode: 'INVALID_INPUT' };
      }
      if (
        options.length < SETUP_QUESTION_OPTIONS_MIN ||
        options.length > SETUP_QUESTION_OPTIONS_MAX
      ) {
        return {
          ok: false,
          content: `候选答案必须是 ${SETUP_QUESTION_OPTIONS_MIN}~${SETUP_QUESTION_OPTIONS_MAX} 个非空字符串`,
          errorCode: 'INVALID_INPUT',
        };
      }
      const result = await setup.askQuestion(identity.botId, {
        ...(acknowledgement !== undefined ? { acknowledgement } : {}),
        question,
        options,
        mode,
      });
      if (!result.ok) {
        return { ok: false, content: result.message, errorCode: 'INVALID_INPUT' };
      }
      // 问题卡片已落库：终止本轮且不再发 finalText（顺序与去重都由工具保证）。
      return { ok: true, content: result.message, terminate: true };
    },
  };

  const finishSetup: ToolDefinition<Record<string, never>> = {
    name: 'finish_setup',
    description: butler
      ? '结束管家访谈但不提议组队：仅在用户明确表示现在不需要组建 Bot 团队时使用（正常情况下用 propose_bots 提交提议，访谈会自动结束）。'
      : '结束你的初始化访谈：调用后你进入正常运行状态（访谈指引与 setup 工具随即失效）。请在向用户确认信息已保存后再调用。',
    parameters: Type.Object({}),
    execute: async () => {
      if (identity.botId === null) {
        return { ok: false, content: '当前执行没有 Bot 上下文', errorCode: 'INVALID_INPUT' };
      }
      const result = await setup.finishSetup(identity.botId);
      return result.ok
        ? { ok: true, content: result.message }
        : { ok: false, content: result.message, errorCode: 'INVALID_INPUT' };
    },
  };

  if (input.surface === 'project' && !butler) return [saveProfile];
  return butler ? [askQuestion, finishSetup] : [saveProfile, askQuestion, finishSetup];
}

/** Question-cap enforcement message shared by the facade implementations. */
export function questionCapReached(variant: 'bot' | 'butler' = 'bot'): {
  ok: false;
  message: string;
} {
  return {
    ok: false,
    message:
      variant === 'butler'
        ? `已达 ${SETUP_MAX_QUESTIONS} 个问题的上限，不能再提问：请根据已了解的情况直接调用 propose_bots 提出组队建议。`
        : `已达 ${SETUP_MAX_QUESTIONS} 个问题的上限，不能再提问：请直接调用 save_profile 保存已有信息，然后调用 finish_setup 结束访谈。`,
  };
}
