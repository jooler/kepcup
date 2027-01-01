/**
 * MCP 工具定义与调度（账号 / 投稿 + 开发者指南）。
 *
 * 命名与风险分级（packages/shared/src/policy/risk.ts）：
 * - 只读工具以 get_ / list_ / check_ 开头并声明 readOnlyHint: true → read；
 * - 写工具声明 readOnlyHint: false + destructiveHint: false → write（每次确认）；
 * - 提交 / 撤回 / 下架声明 destructiveHint: true → destructive（每次确认 + 警示色）。
 */
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isValidPluginId,
  maskPhone,
  README_MAX_BYTES,
  redactText,
  RELEASE_NOTES_MAX_CHARS,
  text,
  ToolError,
  tryNormalizePhone,
} from './lib.mjs';
import { LOGIN_HINT } from './connect.mjs';
import { getGuide, GUIDE_TOPICS } from './guides.mjs';
import { inspectPackageFile } from './package.mjs';
import { initPluginDirectory, validatePluginDirectory } from './validate.mjs';

const LOGIN_UI_PATH = '「扩展中心 → 已安装 → KepCup 插件投稿 → 管理」';
const PHONE_MISSING_MESSAGE = `这个条目还没有填写有效的 Connect 账号手机号（E.164，如 +8613800000000）。请在${LOGIN_UI_PATH}的条目里填写后再试。`;

function runeLength(value) {
  return [...value].length;
}

function requireAbsolutePath(value, label) {
  const raw = text(value);
  if (raw === '') throw new ToolError('INVALID_INPUT', `缺少 ${label}（本机绝对路径）。`);
  if (!path.isAbsolute(raw)) {
    throw new ToolError('INVALID_INPUT', `${label} 必须是本机绝对路径：${raw}`);
  }
  return raw;
}

/** 把 MyPlugin 响应裁剪成 Agent 需要的最小字段（不返回 iconDataUri / readmeMarkdown 等大字段）。 */
function summarizePlugin(item) {
  if (item === null || typeof item !== 'object') return null;
  const out = {
    id: item.id ?? null,
    name: item.name ?? null,
    status: item.status ?? null,
    tier: item.tier ?? null,
    latestVersion: item.latestVersion ?? null,
    pendingVersion: item.pendingVersion ?? null,
    rejectReason: item.rejectReason ?? null,
    encrypted: item.encrypted === true,
    categories: Array.isArray(item.categories) ? item.categories : [],
    capabilitySummary: item.capabilitySummary ?? null,
    hostingExpiresAt: item.hostingExpiresAt ?? null,
    publishedAt: item.publishedAt ?? null,
    unpublishedAt: item.unpublishedAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
  if (Array.isArray(item.readmeMediaWarnings) && item.readmeMediaWarnings.length > 0) {
    out.readmeMediaWarnings = item.readmeMediaWarnings;
  }
  return out;
}

function summarizeUser(user) {
  if (user === null || typeof user !== 'object') return null;
  return {
    id: user.id ?? null,
    displayName: user.displayName ?? '',
    avatarUrl: user.avatarUrl ?? null,
    status: user.status ?? null,
  };
}

function summarizeIdentities(identities) {
  if (!Array.isArray(identities)) return [];
  return identities.map((item) => ({
    provider: item?.provider ?? null,
    displayName: item?.displayName ?? null,
    email: item?.email ?? null,
    phoneMasked: item?.phoneMasked ?? null,
    isPrimary: item?.isPrimary === true,
  }));
}

function isoTime(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return null;
  return new Date(Number(ms)).toISOString();
}

/** 每类工具的注解（风险分级依据）。 */
const READ_LOCAL = { readOnlyHint: true, openWorldHint: false };
const READ_NETWORK = { readOnlyHint: true, openWorldHint: true };
const WRITE_NETWORK = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
const WRITE_LOCAL = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const DESTRUCTIVE_NETWORK = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/**
 * 构造工具清单（描述里可带当前条目备注）。
 * @param {{ note?: string }} config
 */
export function createTools(config = {}) {
  const note = text(config.note);
  const entryPrefix = note === '' ? '' : `当前条目：${note}。`;
  const readmeParams = {
    readme_markdown: {
      type: 'string',
      description: 'README 的 Markdown 原文（≤64KiB 字节）。与 readme_path 二选一。',
    },
    readme_path: {
      type: 'string',
      description: '本机 README.md 的绝对路径（≤64KiB）。与 readme_markdown 二选一。',
    },
  };
  return [
    {
      name: 'get_connect_account',
      description:
        `查询当前条目的 Connect 登录状态与账号信息（只读）。${entryPrefix}` +
        '未登录时返回 status=logged_out，并提示先调用 get_login_command 取终端登录命令。不返回任何 token。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: READ_NETWORK,
    },
    {
      name: 'get_login_command',
      description:
        `返回在本机终端登录 Connect 的命令（只读）。${entryPrefix}` +
        '用户把命令复制到终端运行，按提示输入手机号与短信验证码完成登录；验证码不经过对话，Agent 全程不接触验证码。登录成功后凭据保存在本机，插件进程直接读取。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: READ_LOCAL,
    },
    {
      name: 'list_my_plugins',
      description:
        `查询当前 Connect 账号名下的插件投稿列表与审核状态（只读）。${entryPrefix}` +
        'status 取值：pending_review（待审核）/ published（已上架）/ rejected（被拒，看 rejectReason）/ unpublished（已下架）/ destroyed（已销毁）。' +
        '接口没有分页、投稿详情、审核历史与通知，人工审核无 SLA，审核通过后自动进入市场索引；只能轮询本工具查看状态。' +
        '被拒的版本也计入最高版本，修正后必须提升版本号重新提交。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: READ_NETWORK,
    },
    {
      name: 'check_plugin_package',
      description:
        `本地预检一个已打包好的 .kepcup 插件包（只读、不联网、不上传）。${entryPrefix}` +
        '校验口径对齐 Connect 服务端与客户端预审：≤200MiB、ZIP 路径安全 / 无符号链接 / 无大小写重名 / ≤5000 条目 / 解压 ≤512MiB、' +
        '根 plugin.json（≤64KiB、format_version=1、id/name/version 合法、usage 必填 ≤500、strict 顶层字段、贡献与实例配对）、' +
        '声明的包内文件存在性、icon ≤64KiB 且 SVG/PNG 魔数合法、文本源码单文件 ≤5000 行。返回 ok、errors、warnings、sha256 与提取出的 id/version。',
      inputSchema: {
        type: 'object',
        properties: {
          package_path: {
            type: 'string',
            description: '已打包好的 .kepcup 文件绝对路径（不支持目录）。',
          },
        },
        required: ['package_path'],
        additionalProperties: false,
      },
      annotations: READ_LOCAL,
    },
    {
      name: 'create_plugin_upload',
      description:
        `为 .kepcup 插件包申请预签名直传票据（写操作，本机记录票据，不上传文件）。${entryPrefix}` +
        '需要先登录，并先通过 check_plugin_package 预检（不通过会拒绝申请）。' +
        '返回 uploadId 与过期时间；票据（预签名上传地址）保存在本机不外泄。预签名地址 15 分钟有效，uploadId 24 小时有效。' +
        '大包请走三步：create_plugin_upload → put_plugin_package → submit_plugin / submit_plugin_version。',
      inputSchema: {
        type: 'object',
        properties: {
          package_path: { type: 'string', description: '.kepcup 插件包的本机绝对路径。' },
          encrypted: {
            type: 'boolean',
            description: '是否投稿加密插件包（默认 false；true 时提交阶段还需提供 password）。',
          },
          plugin_id: {
            type: 'string',
            description: '可选：期望的插件 id；与包内 plugin.json 不一致时报错。',
          },
          version: {
            type: 'string',
            description: '可选：期望的版本号；与包内 plugin.json 不一致时报错。',
          },
        },
        required: ['package_path'],
        additionalProperties: false,
      },
      annotations: WRITE_NETWORK,
    },
    {
      name: 'put_plugin_package',
      description:
        `把插件包直传到 create_plugin_upload 返回的预签名地址（写操作）。${entryPrefix}` +
        '原样携带上传头、不带账号凭证、不跟随重定向，只允许 https，流式上传。' +
        '需要传 upload_id 与同一个 package_path；本机核对文件大小与 sha256 与票据一致后上传。预签名地址过期（15 分钟）需重新 create_plugin_upload。',
      inputSchema: {
        type: 'object',
        properties: {
          upload_id: { type: 'string', description: 'create_plugin_upload 返回的 uploadId。' },
          package_path: {
            type: 'string',
            description: '待上传的 .kepcup 文件绝对路径（与申请票据时一致）。',
          },
        },
        required: ['upload_id', 'package_path'],
        additionalProperties: false,
      },
      annotations: WRITE_NETWORK,
    },
    {
      name: 'submit_plugin',
      description:
        `提交新插件投稿到官方市场审核（写操作，destructive：提交前必须得到用户明确确认）。${entryPrefix}` +
        '两种方式：上传三步完成后传 upload_id；或传 package_path 单步完成（自动申请票据 → 直传 → 提交，大包可能超过 60 秒工具上限，建议 >20MB 用三步）。' +
        '元数据全部由服务端从 plugin.json 抽取；新投稿 tier 固定 community，进入 pending_review。' +
        '版本号不能复用已存在 / 被拒的版本；存量官方条目（owner 为空）不能用个人账号投稿。可附 readme_markdown / readme_path 作为详情页 README。',
      inputSchema: {
        type: 'object',
        properties: {
          upload_id: {
            type: 'string',
            description: '已通过 put_plugin_package 上传的 uploadId（与 package_path 二选一）。',
          },
          package_path: {
            type: 'string',
            description:
              '.kepcup 文件绝对路径，单步自动申请票据并直传后提交（与 upload_id 二选一）。',
          },
          encrypted: {
            type: 'boolean',
            description: '是否加密投稿（需与申请票据时一致；true 时必须提供 password）。',
          },
          password: {
            type: 'string',
            description: '加密插件包密码（8–128 字节，仅 encrypted=true 时使用；不会回显或保存）。',
          },
          ...readmeParams,
        },
        additionalProperties: false,
      },
      annotations: DESTRUCTIVE_NETWORK,
    },
    {
      name: 'submit_plugin_version',
      description:
        `为已有插件提交新版本投稿（写操作，destructive：提交前必须得到用户明确确认）。${entryPrefix}` +
        '需要 plugin_id（形如 io.github.alice/my-plugin）；上传两步完成后传 upload_id，或传 package_path 单步完成。' +
        '版本号必须严格大于当前最高版本（被拒版本也计入最高版本）；有待审版本时不能再提交（409），需等待或撤回；提交后进入 pending_review，当前已发布版本继续有效。',
      inputSchema: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string', description: '已有插件 id（<namespace>/<name>）。' },
          upload_id: {
            type: 'string',
            description: '已上传的 uploadId（与 package_path 二选一）。',
          },
          package_path: {
            type: 'string',
            description: '.kepcup 文件绝对路径（单步自动完成申请与直传）。',
          },
          encrypted: { type: 'boolean', description: '是否加密投稿（需与申请票据时一致）。' },
          password: {
            type: 'string',
            description: '加密插件包密码（8–128 字节，仅 encrypted=true 时使用）。',
          },
          release_notes: { type: 'string', description: '版本说明（≤4000 字符）。' },
        },
        required: ['plugin_id'],
        additionalProperties: false,
      },
      annotations: DESTRUCTIVE_NETWORK,
    },
    {
      name: 'update_my_plugin',
      description:
        `修改你名下插件的信息：名称 / 简介 / README（写操作）。${entryPrefix}` +
        '仅投稿人本人可改，待审核或已上架状态均可修改；至少提供 name / description / readme_markdown / readme_path 之一。修改 README 中的 kepcup-media:// 引用会重新同步图片绑定（每插件最多 20 张）。',
      inputSchema: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string', description: '插件 id（<namespace>/<name>）。' },
          name: { type: 'string', description: '新的插件名称（1–100 字符）。' },
          description: { type: 'string', description: '新的插件简介（≤1000 字符）。' },
          ...readmeParams,
        },
        required: ['plugin_id'],
        additionalProperties: false,
      },
      annotations: WRITE_NETWORK,
    },
    {
      name: 'withdraw_plugin_submission',
      description:
        `撤回待审核的插件投稿（写操作，destructive：需用户明确确认）。${entryPrefix}` +
        '仅 pending_review 状态可撤回；非本人 / 无待审投稿会失败。新插件的投稿被撤回后会标记为已拒绝（withdrawn），需要重新投稿。',
      inputSchema: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string', description: '要撤回待审投稿的插件 id。' },
        },
        required: ['plugin_id'],
        additionalProperties: false,
      },
      annotations: DESTRUCTIVE_NETWORK,
    },
    {
      name: 'unpublish_my_plugin',
      description:
        `自主下架你名下已上架的插件（写操作，destructive：需用户明确确认）。${entryPrefix}` +
        '仅已上架（published）插件可下架：状态置为 unpublished 并从官方市场索引移除；加密插件已交托管年费不退；不能自动重新上架（需重新投稿 / 审核）。',
      inputSchema: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string', description: '要下架的插件 id。' },
        },
        required: ['plugin_id'],
        additionalProperties: false,
      },
      annotations: DESTRUCTIVE_NETWORK,
    },
    {
      name: 'upload_readme_image',
      description:
        `上传一张 README 图片到 Connect 并返回 mediaKey（写操作）。${entryPrefix}` +
        '只接受 PNG / JPEG / WebP / GIF（≤10MiB，拒绝 SVG）；同一账号同内容幂等返回同一 mediaKey。' +
        '在 README 里写 kepcup-media://{mediaKey} 引用，每个插件最多绑定 20 张图片。',
      inputSchema: {
        type: 'object',
        properties: {
          image_path: {
            type: 'string',
            description: '本机图片文件绝对路径（PNG / JPEG / WebP / GIF，≤10MiB）。',
          },
        },
        required: ['image_path'],
        additionalProperties: false,
      },
      annotations: WRITE_NETWORK,
    },
    {
      name: 'get_plugin_guide',
      description:
        `读取内置的 KepCup 插件开发者指南（只读）。${entryPrefix}` +
        `主题：${GUIDE_TOPICS.map((item) => item.id).join(' / ')}（默认 overview）。` +
        '包含 plugin.json 字段参考、贡献类型契约、字段与凭据、安全规则、校验打包、Connect 投稿审核流程与投稿前自检清单；正文不塞在工具描述里，按需读取。',
      inputSchema: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            enum: GUIDE_TOPICS.map((item) => item.id),
            description: '指南主题，默认 overview。',
          },
        },
        additionalProperties: false,
      },
      annotations: READ_LOCAL,
    },
    {
      name: 'init_plugin',
      description:
        `在指定目录生成一个最小可用的 KepCup 插件骨架（写操作，仅写本机文件）。${entryPrefix}` +
        '生成 plugin.json、README.md、NOTICE.md、icon.svg 与示例技能 skills/hello/SKILL.md；目录必须为空（或传 force=true）。' +
        '可选指定插件 id（<namespace>/<name>）与名称。',
      inputSchema: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: '目标目录的本机绝对路径（不存在会自动创建）。',
          },
          id: {
            type: 'string',
            description:
              '可选：插件 id，如 io.github.alice/doc-tools；缺省用 io.github.your-name/<目录名>。',
          },
          name: { type: 'string', description: '可选：插件名称（1–100 字符）；缺省用目录名。' },
          description: { type: 'string', description: '可选：插件简介（≤1000 字符）。' },
          force: { type: 'boolean', description: '目标目录非空时也写入（默认 false）。' },
        },
        required: ['directory'],
        additionalProperties: false,
      },
      annotations: WRITE_LOCAL,
    },
    {
      name: 'validate_plugin',
      description:
        `离线校验一个插件源码目录（只读、不执行目录内代码）。${entryPrefix}` +
        '口径对齐仓库 kepcup-app validate 的 plugin 模式（精简复刻）：清单字段与 strict 顶层字段、usage、图标（≤256KiB / 市场 64KiB 警告）、技能 SKILL.md frontmatter、内嵌 .mcpb 结构、连接器基础检查、目录树安全与体积上限。' +
        '不覆盖完整 zod 字段级约束、mail / im 专属规则、connector catalog 完整 schema 与 runtime 静态扫描（结果里会列明 limitations）。',
      inputSchema: {
        type: 'object',
        properties: {
          directory: { type: 'string', description: '插件源码目录的本机绝对路径。' },
        },
        required: ['directory'],
        additionalProperties: false,
      },
      annotations: READ_LOCAL,
    },
  ];
}

/**
 * 创建工具调度器。
 * @param {{
 *   config: { note: string, phone: string },
 *   api: import('./connect.mjs').ConnectApi,
 *   store: import('./session.mjs').CredentialStore,
 *   pending: import('./session.mjs').PendingUploadStore,
 *   cliPath?: string,
 *   now?: () => number,
 * }} deps
 */
export function createToolHandler(deps) {
  const { api, store, pending } = deps;
  const config = { note: text(deps.config?.note), phone: text(deps.config?.phone) };
  const now = deps.now ?? (() => Date.now());
  const tools = createTools(config);
  const notePrefix = config.note === '' ? '' : `当前条目：${config.note}。`;

  function configuredPhone() {
    return tryNormalizePhone(config.phone);
  }

  function requirePhone() {
    const phone = configuredPhone();
    if (phone === '') throw new ToolError('PHONE_MISSING', PHONE_MISSING_MESSAGE);
    return phone;
  }

  async function requireLogin() {
    const phone = requirePhone();
    api.setPhone(phone);
    const creds = await store.load(phone);
    if (creds === null) throw new ToolError('NOT_LOGGED_IN', LOGIN_HINT);
    return { phone, creds };
  }

  function cliFilePath() {
    if (typeof deps.cliPath === 'string' && deps.cliPath !== '') return deps.cliPath;
    return path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
  }

  function quote(value) {
    return `"${String(value).replace(/"/g, '\\"')}"`;
  }

  async function getConnectAccount(_args, context = {}) {
    const phone = configuredPhone();
    const entry = { note: config.note, phone: maskPhone(phone) };
    if (phone === '') {
      return JSON.stringify(
        {
          ok: true,
          entry,
          loggedIn: false,
          status: 'no_phone',
          message: PHONE_MISSING_MESSAGE,
        },
        null,
        2,
      );
    }
    api.setPhone(phone);
    const creds = await store.load(phone);
    if (creds === null) {
      return JSON.stringify(
        {
          ok: true,
          entry,
          loggedIn: false,
          status: 'logged_out',
          message:
            '尚未登录 Connect。先调用 get_login_command 获取终端登录命令，让用户在终端运行并输入短信验证码完成登录（验证码不要发到对话里）。',
        },
        null,
        2,
      );
    }
    try {
      const me = await api.me({ signal: context.signal });
      const latest = (await store.load(phone)) ?? creds;
      return JSON.stringify(
        {
          ok: true,
          entry,
          loggedIn: true,
          status: 'ok',
          user: summarizeUser(me?.user),
          identities: summarizeIdentities(me?.identities),
          session: {
            accessExpiresAt: isoTime(latest.accessExpiresAt),
            refreshExpiresAt: isoTime(latest.refreshExpiresAt),
          },
          message: '已登录 Connect。',
        },
        null,
        2,
      );
    } catch (error) {
      if (error instanceof ToolError) {
        const authFailure =
          error.code === 'NOT_LOGGED_IN' ||
          error.code === 'REFRESH_TOKEN_REUSED' ||
          error.code === 'REFRESH_TOKEN_REVOKED' ||
          error.code === 'INVALID_REFRESH_TOKEN' ||
          error.code === 'REFRESH_TOKEN_EXPIRED' ||
          error.status === 401;
        if (authFailure) {
          return JSON.stringify(
            {
              ok: true,
              entry,
              loggedIn: false,
              status: 'logged_out',
              message: error.message,
            },
            null,
            2,
          );
        }
        return JSON.stringify(
          {
            ok: true,
            entry,
            loggedIn: false,
            status: 'unknown',
            cachedUser: creds.user,
            session: {
              accessExpiresAt: isoTime(creds.accessExpiresAt),
              refreshExpiresAt: isoTime(creds.refreshExpiresAt),
            },
            message: `无法确认登录状态：${error.message}`,
          },
          null,
          2,
        );
      }
      return JSON.stringify(
        {
          ok: true,
          entry,
          loggedIn: false,
          status: 'unknown',
          cachedUser: creds.user,
          message: `无法确认登录状态：${error instanceof Error ? error.message : String(error)}`,
        },
        null,
        2,
      );
    }
  }

  function getLoginCommand() {
    const cliPath = cliFilePath();
    const nodePath = process.execPath;
    const phone = configuredPhone();
    const command = `${quote(nodePath)} ${quote(cliPath)} login`;
    const statusCommand = `${quote(nodePath)} ${quote(cliPath)} status --phone <E.164 手机号>`;
    const logoutCommand = `${quote(nodePath)} ${quote(cliPath)} logout --phone <E.164 手机号>`;
    const cliExists = existsSync(cliPath);
    const notes = [
      '凭据只保存在本机 ~/.kepcup/plugin-data/io.kepcup/plugin-submit/（目录 0700 / 文件 0600），不写入日志或工具输出。',
      '不要向 Agent 或对话发送短信验证码；验证码 5 分钟有效、60 秒后可重发、单条最多 5 次尝试。',
      `如条目手机号有误，先在${LOGIN_UI_PATH}修改条目后再登录（CLI 登录的手机号必须与条目一致）。`,
    ];
    if (String(process.env.KEPCUP_HOME ?? '').trim() !== '') {
      notes.push(
        `检测到自定义 KEPCUP_HOME（${String(process.env.KEPCUP_HOME).trim()}）：请在同一终端设置同名环境变量后再运行命令，否则插件找不到凭据。`,
      );
    }
    if (!cliExists) {
      notes.push(`未找到同目录的 cli.mjs（${cliPath}）：插件安装可能不完整，请重新安装插件。`);
    }
    return JSON.stringify(
      {
        ok: true,
        entry: { note: config.note, phone: maskPhone(phone) },
        command,
        statusCommand,
        logoutCommand,
        cliPath,
        cliExists,
        steps: [
          '把 command 原样复制到本机终端执行（全程不需要在 KepCup 对话里发送验证码）。',
          `按提示输入 Connect 账号手机号（必须与条目填写的手机号一致${phone ? `：${maskPhone(phone)}` : ''}，E.164 格式如 +8613800000000）。`,
          '输入收到的短信验证码。',
          '看到「登录成功」后回到对话，可调用 get_connect_account 确认登录状态。',
        ],
        notes,
      },
      null,
      2,
    );
  }

  async function listMyPlugins(_args, context = {}) {
    await requireLogin();
    const data = await api.listMyPlugins({ signal: context.signal });
    const items = Array.isArray(data?.items) ? data.items.map(summarizePlugin) : [];
    return JSON.stringify(
      {
        ok: true,
        count: items.length,
        items,
        notes: [
          '接口没有分页、投稿详情、审核历史与通知，人工审核无 SLA；只能轮询本工具查看状态。',
          '状态：pending_review 待审核 / published 已上架 / rejected 被拒（看 rejectReason）/ unpublished 已下架 / destroyed 已销毁。',
          '被拒的版本也计入最高版本：修正后必须提升版本号重新提交（被拒版本号不能复用）。',
        ],
      },
      null,
      2,
    );
  }

  async function checkPluginPackage(args) {
    const packagePath = requireAbsolutePath(args.package_path, 'package_path');
    const inspection = await inspectPackageFile(packagePath);
    return JSON.stringify(inspection, null, 2);
  }

  function getPluginGuideTool(args) {
    return getGuide(args.topic);
  }

  async function validatePluginTool(args) {
    const directory = requireAbsolutePath(args.directory, 'directory');
    const report = await validatePluginDirectory(directory);
    return JSON.stringify(report, null, 2);
  }

  async function initPluginTool(args) {
    const directory = requireAbsolutePath(args.directory, 'directory');
    const result = await initPluginDirectory({
      directory,
      id: args.id,
      name: args.name,
      description: args.description,
      force: args.force === true,
    });
    return JSON.stringify(result, null, 2);
  }

  async function resolveReadme(args) {
    const hasMarkdown = args.readme_markdown !== undefined && args.readme_markdown !== null;
    const hasPath =
      args.readme_path !== undefined && args.readme_path !== null && text(args.readme_path) !== '';
    if (hasMarkdown && hasPath) {
      throw new ToolError('INVALID_INPUT', 'readme_markdown 与 readme_path 只能二选一。');
    }
    if (hasMarkdown) {
      if (typeof args.readme_markdown !== 'string') {
        throw new ToolError('INVALID_INPUT', 'readme_markdown 必须是字符串。');
      }
      const bytes = Buffer.byteLength(args.readme_markdown, 'utf8');
      if (bytes > README_MAX_BYTES) {
        throw new ToolError(
          'INVALID_INPUT',
          `readme_markdown 超过 ${README_MAX_BYTES} 字节（64KiB）上限。`,
        );
      }
      return args.readme_markdown;
    }
    if (hasPath) {
      const readmePath = requireAbsolutePath(args.readme_path, 'readme_path');
      let info;
      try {
        info = await stat(readmePath);
      } catch {
        throw new ToolError('NOT_FOUND', `找不到 README 文件：${readmePath}`);
      }
      if (!info.isFile()) throw new ToolError('INVALID_INPUT', 'readme_path 不是文件。');
      if (info.size > README_MAX_BYTES) {
        throw new ToolError(
          'INVALID_INPUT',
          `README 文件超过 ${README_MAX_BYTES} 字节（64KiB）上限。`,
        );
      }
      return await readFile(readmePath, 'utf8');
    }
    return undefined;
  }

  /** 校验加密参数格式（在申请票据 / 上传之前先做，避免白传）；返回 password。 */
  function validatePasswordShape(encrypted, password) {
    if (encrypted) {
      if (typeof password !== 'string' || password === '') {
        throw new ToolError(
          'INVALID_REQUEST',
          'encrypted=true 时必须提供 password（8–128 字节）。',
        );
      }
      const bytes = Buffer.byteLength(password, 'utf8');
      if (bytes < 8 || bytes > 128) {
        throw new ToolError('INVALID_REQUEST', '加密插件密码长度必须为 8–128 字节。');
      }
      return password;
    }
    if (password !== undefined && password !== null && password !== '') {
      throw new ToolError('INVALID_REQUEST', 'encrypted 不是 true 时不能提供 password。');
    }
    return undefined;
  }

  /** 校验提交参数里的 encrypted 与直传票据是否一致。 */
  function validateTicketEncryption(encrypted, ticketEncrypted) {
    if (ticketEncrypted === encrypted) return;
    if (ticketEncrypted) {
      throw new ToolError(
        'INVALID_REQUEST',
        '该直传票据是按加密包申请的（encrypted=true），提交时必须传 encrypted=true 并提供 password（8–128 字节）。',
      );
    }
    throw new ToolError(
      'INVALID_REQUEST',
      '该直传票据是按未加密包申请的，提交时不能改成 encrypted=true；请重新申请票据。',
    );
  }

  async function createTicketAndUpload(packagePath, options) {
    const inspection = await inspectPackageFile(packagePath);
    if (!inspection.ok) {
      throw new ToolError(
        'PACKAGE_INVALID',
        `插件包未通过本地预检：${inspection.errors.slice(0, 3).join('；')}${inspection.errors.length > 3 ? ` 等 ${inspection.errors.length} 项` : ''}。请先调用 check_plugin_package 查看完整错误。`,
      );
    }
    if (options.expectedPluginId && inspection.pluginId !== options.expectedPluginId) {
      throw new ToolError(
        'INVALID_REQUEST',
        `包内 plugin.json 的 id（${inspection.pluginId}）与目标插件（${options.expectedPluginId}）不一致。`,
      );
    }
    if (options.expectedVersion && inspection.version !== options.expectedVersion) {
      throw new ToolError(
        'INVALID_REQUEST',
        `包内 plugin.json 的 version（${inspection.version}）与期望版本（${options.expectedVersion}）不一致。`,
      );
    }
    const ticket = await api.createPluginUpload(
      {
        pluginId: inspection.pluginId,
        version: inspection.version,
        fileName: inspection.fileName,
        sizeBytes: inspection.sizeBytes,
        sha256: inspection.sha256,
        encrypted: options.encrypted === true,
      },
      { signal: options.signal },
    );
    const ticketExpiresAt = new Date(now() + 24 * 60 * 60 * 1000).toISOString();
    await pending.put(ticket, { ticketExpiresAt });
    await api.putPackage(
      ticket,
      packagePath,
      { sizeBytes: inspection.sizeBytes },
      { signal: options.signal },
    );
    await pending.markUploaded(ticket.uploadId);
    return { inspection, ticket };
  }

  async function resolveUploadForSubmit(args, expectedPluginId, encryptedArg, signal) {
    const uploadId = text(args.upload_id);
    const packagePathRaw = text(args.package_path);
    if (uploadId !== '' && packagePathRaw !== '') {
      throw new ToolError('INVALID_INPUT', 'upload_id 与 package_path 只能二选一。');
    }
    if (uploadId === '' && packagePathRaw === '') {
      throw new ToolError(
        'INVALID_INPUT',
        '需要提供 upload_id（已直传）或 package_path（单步自动直传）。',
      );
    }
    if (uploadId !== '') {
      const ticket = await pending.get(uploadId);
      if (ticket === null) {
        throw new ToolError(
          'UPLOAD_NOT_FOUND',
          '本机找不到该 upload_id 的直传票据（可能已过期 / 已被清理 / 不是本机申请的）。请重新调用 create_plugin_upload。',
        );
      }
      const expiry = Date.parse(ticket.ticketExpiresAt ?? ticket.expiresAt ?? '');
      if (Number.isFinite(expiry) && expiry <= now()) {
        await pending.remove(uploadId).catch(() => {});
        throw new ToolError(
          'UPLOAD_EXPIRED',
          'uploadId 已过期（24 小时有效）；请重新调用 create_plugin_upload 申请票据并直传。',
        );
      }
      if (expectedPluginId && ticket.pluginId !== expectedPluginId) {
        throw new ToolError(
          'INVALID_REQUEST',
          `upload_id 对应的插件 id（${ticket.pluginId}）与目标插件（${expectedPluginId}）不一致。`,
        );
      }
      if (ticket.uploadedAt === null || ticket.uploadedAt === undefined) {
        throw new ToolError(
          'UPLOAD_NOT_COMPLETED',
          `upload_id ${uploadId} 对应的插件包还没有上传成功；请先调用 put_plugin_package（upload_id + package_path）。`,
        );
      }
      const encrypted = encryptedArg === true;
      validateTicketEncryption(encrypted, ticket.encrypted === true);
      return { uploadId, ticket };
    }
    const packagePath = requireAbsolutePath(packagePathRaw, 'package_path');
    const { ticket } = await createTicketAndUpload(packagePath, {
      expectedPluginId,
      encrypted: encryptedArg === true,
      signal,
    });
    return { uploadId: ticket.uploadId, ticket };
  }

  function submissionResult(action, result, message, extra = {}) {
    return JSON.stringify(
      {
        ok: true,
        action,
        plugin: summarizePlugin(result),
        message,
        ...extra,
      },
      null,
      2,
    );
  }

  async function createPluginUploadTool(args, context = {}) {
    await requireLogin();
    const packagePath = requireAbsolutePath(args.package_path, 'package_path');
    const inspection = await inspectPackageFile(packagePath);
    if (!inspection.ok) {
      throw new ToolError(
        'PACKAGE_INVALID',
        `插件包未通过本地预检：${inspection.errors.slice(0, 3).join('；')}${inspection.errors.length > 3 ? ` 等 ${inspection.errors.length} 项` : ''}。请先调用 check_plugin_package 查看完整错误。`,
      );
    }
    if (
      args.plugin_id !== undefined &&
      text(args.plugin_id) !== '' &&
      text(args.plugin_id) !== inspection.pluginId
    ) {
      throw new ToolError(
        'INVALID_REQUEST',
        `包内 plugin.json 的 id（${inspection.pluginId}）与 plugin_id 参数（${text(args.plugin_id)}）不一致。`,
      );
    }
    if (
      args.version !== undefined &&
      text(args.version) !== '' &&
      text(args.version) !== inspection.version
    ) {
      throw new ToolError(
        'INVALID_REQUEST',
        `包内 plugin.json 的 version（${inspection.version}）与 version 参数（${text(args.version)}）不一致。`,
      );
    }
    const encrypted = args.encrypted === true;
    const ticket = await api.createPluginUpload(
      {
        pluginId: inspection.pluginId,
        version: inspection.version,
        fileName: inspection.fileName,
        sizeBytes: inspection.sizeBytes,
        sha256: inspection.sha256,
        encrypted,
      },
      { signal: context.signal },
    );
    const ticketExpiresAt = new Date(now() + 24 * 60 * 60 * 1000).toISOString();
    await pending.put(ticket, { ticketExpiresAt });
    return JSON.stringify(
      {
        ok: true,
        uploadId: ticket.uploadId,
        pluginId: inspection.pluginId,
        version: inspection.version,
        fileName: inspection.fileName,
        sizeBytes: inspection.sizeBytes,
        sha256: inspection.sha256,
        encrypted,
        uploadMethod: 'PUT',
        presignExpiresAt: ticket.expiresAt || null,
        uploadIdExpiresAt: ticketExpiresAt,
        nextStep: `调用 put_plugin_package（upload_id=${ticket.uploadId}，package_path=${packagePath}）直传；预签名地址 15 分钟内有效。`,
      },
      null,
      2,
    );
  }

  async function putPluginPackageTool(args, context = {}) {
    await requireLogin();
    const uploadId = text(args.upload_id);
    if (uploadId === '') throw new ToolError('INVALID_INPUT', '缺少 upload_id。');
    const packagePath = requireAbsolutePath(args.package_path, 'package_path');
    const ticket = await pending.get(uploadId);
    if (ticket === null) {
      throw new ToolError(
        'UPLOAD_NOT_FOUND',
        '本机找不到该 upload_id 的直传票据（可能已过期 / 已被清理 / 不是本机申请的）。请重新调用 create_plugin_upload。',
      );
    }
    const uploadExpiry = Date.parse(ticket.ticketExpiresAt ?? '');
    if (Number.isFinite(uploadExpiry) && uploadExpiry <= now()) {
      await pending.remove(uploadId).catch(() => {});
      throw new ToolError(
        'UPLOAD_EXPIRED',
        'uploadId 已过期（24 小时有效）；请重新调用 create_plugin_upload。',
      );
    }
    const presignExpiry = Date.parse(ticket.expiresAt ?? '');
    if (Number.isFinite(presignExpiry) && presignExpiry <= now()) {
      await pending.remove(uploadId).catch(() => {});
      throw new ToolError(
        'PRESIGN_EXPIRED',
        '预签名直传地址已过期（15 分钟有效）；请重新调用 create_plugin_upload 申请新票据后再上传。',
      );
    }
    const inspection = await inspectPackageFile(packagePath);
    if (!inspection.ok) {
      throw new ToolError(
        'PACKAGE_INVALID',
        `插件包未通过本地预检：${inspection.errors.slice(0, 3).join('；')}${inspection.errors.length > 3 ? ` 等 ${inspection.errors.length} 项` : ''}。`,
      );
    }
    if (inspection.sha256 !== ticket.sha256 || inspection.sizeBytes !== ticket.sizeBytes) {
      throw new ToolError(
        'PACKAGE_CHANGED',
        `文件与申请票据时不一致（期望 ${ticket.sizeBytes} 字节 / sha256 ${String(ticket.sha256).slice(0, 12)}…，当前 ${inspection.sizeBytes} 字节 / ${String(inspection.sha256).slice(0, 12)}…）；请重新调用 create_plugin_upload。`,
      );
    }
    await api.putPackage(
      ticket,
      packagePath,
      { sizeBytes: ticket.sizeBytes },
      { signal: context.signal },
    );
    await pending.markUploaded(uploadId);
    return JSON.stringify(
      {
        ok: true,
        uploadId,
        pluginId: ticket.pluginId,
        version: ticket.version,
        fileName: ticket.fileName,
        sizeBytes: ticket.sizeBytes,
        sha256: ticket.sha256,
        nextStep: `直传完成。下一步调用 submit_plugin（新插件）或 submit_plugin_version（plugin_id=${ticket.pluginId}，已有插件），upload_id 传 ${uploadId}。`,
      },
      null,
      2,
    );
  }

  async function submitPluginTool(args, context = {}) {
    await requireLogin();
    const readmeMarkdown = await resolveReadme(args);
    const encrypted = args.encrypted === true;
    const password = validatePasswordShape(encrypted, args.password);
    const resolved = await resolveUploadForSubmit(args, undefined, encrypted, context.signal);
    validateTicketEncryption(encrypted, resolved.ticket.encrypted === true);
    const result = await api.submitPlugin(
      {
        uploadId: resolved.uploadId,
        encrypted,
        ...(password !== undefined ? { password } : {}),
        ...(readmeMarkdown !== undefined ? { readmeMarkdown } : {}),
      },
      { signal: context.signal },
    );
    await pending.remove(resolved.uploadId).catch(() => {});
    return submissionResult(
      'submit_plugin',
      result,
      '已提交新插件投稿，进入 pending_review（人工审核，无 SLA）。审核通过后自动进入官方市场索引；可用 list_my_plugins 轮询状态。',
      {
        nextSteps: [
          '用 list_my_plugins 查看审核状态与 rejectReason',
          '被拒后提升版本号重新打包提交（被拒版本号不能复用）',
        ],
      },
    );
  }

  async function submitPluginVersionTool(args, context = {}) {
    await requireLogin();
    const pluginId = text(args.plugin_id);
    if (!isValidPluginId(pluginId)) {
      throw new ToolError(
        'INVALID_REQUEST',
        'plugin_id 不合法（应为 <namespace>/<name>，如 io.github.alice/my-plugin）。',
      );
    }
    let releaseNotes;
    if (args.release_notes !== undefined && args.release_notes !== null) {
      if (typeof args.release_notes !== 'string') {
        throw new ToolError('INVALID_INPUT', 'release_notes 必须是字符串。');
      }
      if (runeLength(args.release_notes) > RELEASE_NOTES_MAX_CHARS) {
        throw new ToolError(
          'INVALID_INPUT',
          `release_notes 超过 ${RELEASE_NOTES_MAX_CHARS} 字符上限。`,
        );
      }
      releaseNotes = args.release_notes;
    }
    const encrypted = args.encrypted === true;
    const password = validatePasswordShape(encrypted, args.password);
    const resolved = await resolveUploadForSubmit(args, pluginId, encrypted, context.signal);
    validateTicketEncryption(encrypted, resolved.ticket.encrypted === true);
    const result = await api.submitPluginVersion(
      pluginId,
      {
        uploadId: resolved.uploadId,
        encrypted,
        ...(password !== undefined ? { password } : {}),
        ...(releaseNotes !== undefined ? { releaseNotes } : {}),
      },
      { signal: context.signal },
    );
    await pending.remove(resolved.uploadId).catch(() => {});
    return submissionResult(
      'submit_plugin_version',
      result,
      '已提交新版本投稿，进入 pending_review；当前已发布版本继续有效，通过审核后切换 latest。可用 list_my_plugins 轮询状态。',
      { nextSteps: ['用 list_my_plugins 查看待审版本（pendingVersion）与状态'] },
    );
  }

  async function updateMyPluginTool(args, context = {}) {
    await requireLogin();
    const pluginId = text(args.plugin_id);
    if (!isValidPluginId(pluginId)) {
      throw new ToolError('INVALID_REQUEST', 'plugin_id 不合法。');
    }
    const input = {};
    if (args.name !== undefined) input.name = args.name;
    if (args.description !== undefined) input.description = args.description;
    const readmeMarkdown = await resolveReadme(args);
    if (readmeMarkdown !== undefined) input.readmeMarkdown = readmeMarkdown;
    if (Object.keys(input).length === 0) {
      throw new ToolError(
        'INVALID_INPUT',
        '至少提供 name / description / readme_markdown / readme_path 之一。',
      );
    }
    const result = await api.updateMyPlugin(pluginId, input, { signal: context.signal });
    return submissionResult('update_my_plugin', result, '已更新插件信息。');
  }

  async function withdrawPluginSubmissionTool(args, context = {}) {
    await requireLogin();
    const pluginId = text(args.plugin_id);
    if (!isValidPluginId(pluginId)) {
      throw new ToolError('INVALID_REQUEST', 'plugin_id 不合法。');
    }
    const result = await api.withdrawPlugin(pluginId, { signal: context.signal });
    return submissionResult(
      'withdraw_plugin_submission',
      result,
      '已撤回待审核投稿；可用 list_my_plugins 确认最新状态。',
    );
  }

  async function unpublishMyPluginTool(args, context = {}) {
    await requireLogin();
    const pluginId = text(args.plugin_id);
    if (!isValidPluginId(pluginId)) {
      throw new ToolError('INVALID_REQUEST', 'plugin_id 不合法。');
    }
    const result = await api.unpublishPlugin(pluginId, { signal: context.signal });
    return submissionResult(
      'unpublish_my_plugin',
      result,
      '已自主下架，插件从官方市场索引移除；加密插件已交托管年费不退。可用 list_my_plugins 确认状态。',
    );
  }

  async function uploadReadmeImageTool(args, context = {}) {
    await requireLogin();
    const imagePath = requireAbsolutePath(args.image_path, 'image_path');
    const result = await api.uploadReadmeMedia(imagePath, { signal: context.signal });
    const mediaKey = text(result?.mediaKey);
    return JSON.stringify(
      {
        ok: true,
        ...result,
        reference: mediaKey ? `kepcup-media://${mediaKey}` : null,
        markdownSnippet: mediaKey ? `![图片](kepcup-media://${mediaKey})` : null,
        note: '在 README 中用 kepcup-media://{mediaKey} 引用图片；每插件最多绑定 20 张，无效引用会在 readmeMediaWarnings 里提示。',
      },
      null,
      2,
    );
  }

  const handlers = {
    get_connect_account: getConnectAccount,
    get_login_command: getLoginCommand,
    list_my_plugins: listMyPlugins,
    check_plugin_package: checkPluginPackage,
    get_plugin_guide: getPluginGuideTool,
    validate_plugin: validatePluginTool,
    init_plugin: initPluginTool,
    create_plugin_upload: createPluginUploadTool,
    put_plugin_package: putPluginPackageTool,
    submit_plugin: submitPluginTool,
    submit_plugin_version: submitPluginVersionTool,
    update_my_plugin: updateMyPluginTool,
    withdraw_plugin_submission: withdrawPluginSubmissionTool,
    unpublish_my_plugin: unpublishMyPluginTool,
    upload_readme_image: uploadReadmeImageTool,
  };

  /**
   * 调用工具；返回文本（错误也以中文可读文案抛出）。
   * signal 来自 MCP JSON-RPC 的 notifications/cancelled，透传到 ConnectApi 的 fetch。
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {AbortSignal} [signal]
   */
  async function callTool(name, args, signal) {
    const handler = handlers[name];
    if (handler === undefined) throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
    try {
      return await handler(args ?? {}, { signal });
    } catch (error) {
      // 错误文案脱敏：不回显手机号与 token / 密码。
      const phone = configuredPhone();
      let message = error instanceof Error ? error.message : String(error);
      if (phone !== '') message = message.split(phone).join(maskPhone(phone));
      const secrets = [];
      if (typeof args?.password === 'string') secrets.push(args.password);
      message = redactText(message, secrets);
      if (error instanceof ToolError) {
        throw new ToolError(error.code, message, {
          ...(error.status !== undefined ? { status: error.status } : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
          ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
          ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}),
        });
      }
      throw new ToolError('INTERNAL_ERROR', message);
    }
  }

  return { tools, callTool, notePrefix };
}
