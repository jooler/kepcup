#!/usr/bin/env node
/**
 * 海报生成 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 每个「海报账号条目」= 插件里的一个本地 MCP 实例；宿主把实例字段经 user_config
 * 注入为环境变量。条目需要：备注（note，可选）、poster_generator 登录邮箱与密码
 * （密码 sensitive，只进 secrets）。插件用邮箱 + 密码登录 poster_generator，保存
 * 服务端下发的 `pg_session` Cookie token；之后所有生成 / 导出请求都以该用户身份发出。
 *
 * 工具分工：
 * - get_poster_context：登录状态 + 完整参数说明 + 尺寸预设 + 配额 + 最近海报；
 * - generate_poster：后台启动 AI 生成 + 导出，在本次调用预算内等待，成功即下载保存；
 * - get_poster_status：继续等待 / 领取已提交的 job；
 * - list_saved_posters / get_saved_poster：备后用（按 jobId / 文件名取图）；
 * - cancel_poster：取消在途 job（中止本地流程）；
 * - login_with_password：管理界面密码登录 / 旧宿主对话登录。
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { DEFAULT_BASE_URL, PosterApi } from './api.mjs';
import {
  CONTENT_MAX,
  FIELD_GUIDE,
  PURPOSE_MAX,
  REFERENCE_MAX_BYTES,
  REQUIREMENT_MAX,
  SIZE_PRESETS,
  STYLE_MAX,
  TITLE_MAX,
  ToolError,
  clampText,
  configuredEmail,
  jwtExpiryMs,
  maskEmail,
  mimeForExtension,
  sizePresetInfo,
  sniffImageExtension,
  stageLabel,
  text,
  validateGenerationInput,
} from './lib.mjs';
import { JobStore, newJobId } from './job-store.mjs';
import { PosterStore } from './poster-store.mjs';
import { accountScope, defaultStateDir, SessionStore } from './session.mjs';

const SERVER_NAME = 'poster-generator';
const SERVER_VERSION = '0.2.0';
const PROTOCOL_FALLBACK = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

/**
 * 宿主「密码登录」约定：
 * - `KEPCUP_INSTANCE_LOGIN=1`：这次是插件管理界面的登录临时进程。
 * - `KEPCUP_INSTANCE_LOGIN_UI=1`：宿主支持管理界面登录。
 * - `KEPCUP_INSTANCE_PASSWORD_LOGIN_UI=1`：宿主支持管理界面的账号密码登录。
 * 普通实例进程：支持密码登录时隐藏登录工具；旧宿主没有密码登录 UI 时继续暴露
 * `login_with_password`，让 Bot 在对话里也能登录。
 */
const INSTANCE_LOGIN = process.env.KEPCUP_INSTANCE_LOGIN === '1';
const HOST_LOGIN_UI = process.env.KEPCUP_INSTANCE_LOGIN_UI === '1';
const HOST_PASSWORD_LOGIN_UI = process.env.KEPCUP_INSTANCE_PASSWORD_LOGIN_UI === '1';
const EXPOSE_LOGIN_TOOLS = INSTANCE_LOGIN || !HOST_LOGIN_UI || !HOST_PASSWORD_LOGIN_UI;

const PLUGIN_LABEL = '海报生成';
const MANAGE_HINT = '「扩展中心 → 已安装 → 海报生成 → 管理」';
/**
 * 登录失败时给 Bot / 用户的下一步：旧宿主没有密码登录按钮，但普通进程暴露
 * `login_with_password`，应让 Bot 直接登录；新宿主让用户去管理界面。
 */
const LOGIN_HINT = EXPOSE_LOGIN_TOOLS
  ? '请让 Bot 调用 login_with_password（账号 / 密码已保存在条目里，不要在对话中粘贴密码），或让用户到管理界面登录。'
  : `请让用户到${MANAGE_HINT}重新登录。`;

const rawPassword =
  typeof process.env.POSTER_GENERATOR_PASSWORD === 'string'
    ? process.env.POSTER_GENERATOR_PASSWORD
    : '';
// 密码只在需要「登录工具」时留在内存配置里；同时从 env 删除，避免子进程 / 进程转储带出。
try {
  delete process.env.POSTER_GENERATOR_PASSWORD;
} catch {
  // 某些受限环境 env 不可写；失败不影响登录。
}

const config = {
  email: text(process.env.POSTER_GENERATOR_EMAIL),
  // 新宿主的管理界面负责登录，普通进程不需要密码（登录工具也不暴露）。
  password: EXPOSE_LOGIN_TOOLS ? rawPassword : '',
  note: text(process.env.POSTER_GENERATOR_NOTE),
  baseUrl: text(process.env.POSTER_GENERATOR_BASE) || DEFAULT_BASE_URL,
};

/** 凭据 / 任务 / 图片都放在插件自己的数据目录；图片与 job 按邮箱哈希隔离。 */
const stateDir = text(process.env.POSTER_GENERATOR_STATE_DIR) || defaultStateDir();
const emailScope = configuredEmail(config.email);
const accountDir = `${stateDir}/accounts/${emailScope === '' ? 'unconfigured' : accountScope(emailScope)}`;
const session = new SessionStore({ dir: stateDir });
const jobs = new JobStore({ dir: `${accountDir}/jobs` });
const posters = new PosterStore({ dir: `${accountDir}/posters` });

const api = new PosterApi({
  baseUrl: config.baseUrl,
  loginHint: LOGIN_HINT,
  log: (line) => debug(line),
});

/** 登录后缓存的账号展示信息（只用于元数据 / 上下文，不参与鉴权）。 */
let sessionAccount = null;
/** 正在运行的 job：jobId → AbortController（取消 / 进程内去重）。 */
const activeJobs = new Map();
/** jobId → runner promise：取消时等 runner 写终态，避免取消与 succeeded 互相覆盖。 */
const jobRuns = new Map();

/** @param {string} line */
function debug(line) {
  if (process.env.POSTER_GENERATOR_DEBUG === '1') {
    process.stderr.write(`[poster-generator] ${line}\n`);
  }
}

/** @param {unknown} error */
function errorText(error) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/** 判断 pid 是否仍存活（EPERM 表示进程存在但无权限查询）。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** 另一个仍存活的实例进程持有这个 job：不要判定它失败 / 重复恢复。 */
function ownedByOtherProcess(job) {
  return job.ownerPid !== null && job.ownerPid !== process.pid && pidAlive(job.ownerPid);
}

/** 条目备注在工具描述里露出来，Bot 才能在多个条目之间选对；没有备注时用掩码邮箱。 */
function entryPrefix() {
  const label = clampText(config.note || maskEmail(configuredEmail(config.email)), 80);
  return label === '' ? '' : `当前条目：${label}。`;
}

/** @param {string} line */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** @param {AbortSignal} signal */
function throwIfAborted(signal) {
  if (signal === undefined || !signal.aborted) return;
  if (signal.reason instanceof ToolError) throw signal.reason;
  throw new ToolError('CANCELLED', '操作已取消。');
}

/** @param {unknown} user */
function accountView(user) {
  return {
    id: text(user?.id),
    email: maskEmail(text(user?.email) || configuredEmail(config.email)),
    nickname: text(user?.nickname),
    enabled: user?.enabled !== false,
  };
}

/** @param {unknown} user */
function sessionAccountOf(user) {
  return { id: text(user?.id), nickname: text(user?.nickname) };
}

function requireEmail() {
  const email = configuredEmail(config.email);
  if (email === '') {
    throw new ToolError(
      'EMAIL_MISSING',
      `这个海报条目还没有填写有效的登录邮箱。请在${MANAGE_HINT}的条目里填写后再试。`,
    );
  }
  return email;
}

function requirePassword() {
  if (config.password === '') {
    throw new ToolError(
      'PASSWORD_MISSING',
      `这个海报条目还没有保存登录密码。请在${MANAGE_HINT}的条目里填写密码后再试。`,
    );
  }
  return config.password;
}

/** 需要登录的操作：本地快速检查；真正的有效性由随后的 API 请求确认。 */
function requireLogin() {
  requireEmail();
  if (!api.hasToken) {
    throw new ToolError('AUTH_MISSING', `这个条目还没有登录海报服务。${LOGIN_HINT}`);
  }
  const expiry = jwtExpiryMs(api.token);
  if (expiry !== null && expiry <= Date.now()) {
    const error = new ToolError('AUTH', `登录已过期。${LOGIN_HINT}`);
    error.authToken = api.token;
    throw error;
  }
}

/** 会话文件写入 / 清除串行化：登录保存与旧请求的 401 不能互相覆盖。 */
let sessionLock = Promise.resolve();
function withSessionLock(fn) {
  const run = sessionLock.then(fn, fn);
  sessionLock = run.catch(() => {});
  return run;
}

/**
 * 清除登录态。`expectedToken` 是失败的请求实际使用的 token：只有它仍是当前
 * token 时才清，避免旧请求的 401 删掉刚重新登录的新会话（含跨进程）。
 * @param {string} [expectedToken]
 */
async function clearAuth(expectedToken) {
  const email = configuredEmail(config.email);
  await withSessionLock(async () => {
    if (expectedToken !== undefined && api.token !== expectedToken) return;
    api.setToken('');
    sessionAccount = null;
    if (email === '') return;
    if (expectedToken === undefined) await session.clear(email).catch(() => {});
    else await session.clearIfToken(email, expectedToken).catch(() => {});
  });
}

/**
 * 登录态：本地先看 JWT exp，再发一次只读请求确认；网络失败不阻塞上下文。
 * @param {AbortSignal} signal
 */
async function loginStatus(signal) {
  const email = configuredEmail(config.email);
  if (email === '') {
    return {
      status: 'no_email',
      loggedIn: false,
      message: `条目没有填写有效的登录邮箱。请在${MANAGE_HINT}的条目里填写后再试。`,
    };
  }
  if (!api.hasToken) {
    return {
      status: 'logged_out',
      loggedIn: false,
      message: `尚未登录。${LOGIN_HINT}`,
    };
  }
  const expiry = jwtExpiryMs(api.token);
  const expiresAt = expiry === null ? null : new Date(expiry).toISOString();
  if (expiry !== null && expiry <= Date.now()) {
    return {
      status: 'expired',
      loggedIn: false,
      expiresAt,
      message: `登录已过期。${LOGIN_HINT}`,
    };
  }
  try {
    const user = await api.me(signal);
    sessionAccount = sessionAccountOf(user);
    return {
      status: 'ok',
      loggedIn: true,
      expiresAt,
      account: accountView(user),
    };
  } catch (error) {
    if (error instanceof ToolError && error.code === 'AUTH') {
      await clearAuth(error.authToken);
      return { status: 'logged_out', loggedIn: false, message: errorText(error) };
    }
    return { status: 'unknown', loggedIn: false, message: errorText(error) };
  }
}

/** 启动时把该邮箱已保存的 session 读进内存；之后的登录会覆盖它。 */
async function bootstrap() {
  // 登录临时进程与正常实例共享 job 目录：它不能清理 / 判定别人的在途 job。
  if (!INSTANCE_LOGIN) void jobs.prune().catch(() => {});
  const email = configuredEmail(config.email);
  if (email !== '') {
    const saved = await session.load(email).catch(() => null);
    if (saved !== null) {
      api.setToken(saved.token);
      sessionAccount = saved.account;
    }
  }
}

await bootstrap();

// --- 登录 ----------------------------------------------------------------------

/**
 * 邮箱 + 密码登录 poster_generator；凭据（pg_session token）由插件自己保存。
 * 账号 / 密码来自条目环境变量，不接受工具参数，避免密码进入对话记录。
 * @param {AbortSignal} signal
 */
async function loginWithPassword(signal) {
  const email = requireEmail();
  const password = requirePassword();
  const logged = await api.login(email, password, signal);
  /** @type {Record<string, unknown> | null} */
  let user = logged.user;
  /** @type {string[]} */
  const warnings = [];
  try {
    user = await api.me(signal);
  } catch (error) {
    if (error instanceof ToolError && error.code === 'AUTH') throw error;
    warnings.push(`登录成功，但读取账号资料失败：${errorText(error)}`);
  }
  const signedInEmail = text(user?.email).toLowerCase();
  if (signedInEmail !== '' && signedInEmail !== email) {
    throw new ToolError(
      'LOGIN_ACCOUNT_MISMATCH',
      `登录返回的账号（${maskEmail(signedInEmail)}）与条目邮箱（${maskEmail(email)}）不一致，已拒绝保存。`,
    );
  }
  const account = sessionAccountOf(user);
  const tokenToSave = api.token;
  try {
    await withSessionLock(async () => {
      await session.save(email, { token: tokenToSave, account });
      sessionAccount = account;
    });
  } catch (error) {
    // 凭据没落到本机 = 这次登录不算完成（宿主表单只在成功时显示绿色提示）。
    throw new ToolError(
      'SESSION_SAVE_FAILED',
      `登录成功，但凭据保存到本机失败：${errorText(error)}。请检查插件数据目录权限后重试。`,
    );
  }
  return JSON.stringify(
    {
      ok: true,
      account: accountView(user),
      message:
        `已登录海报服务${account.nickname ? `（${account.nickname}）` : ''}，` +
        '后续生成会以该账号的身份与配额执行。',
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    null,
    2,
  );
}

// --- 生成 job ------------------------------------------------------------------

/** 一次工具调用最多在服务端等多久（宿主 MCP 调用上限 60s，留出提交 / 下载余量）。 */
const DEFAULT_WAIT_SECONDS = 30;
const MAX_WAIT_SECONDS = 35;
const JOB_POLL_INTERVAL_MS = 500;
/** 导出队列排队 + Browser Rendering 截图的最坏路径；超过即失败。 */
const EXPORT_WAIT_MS = 5 * 60_000;
const EXPORT_POLL_INTERVAL_MS = 2500;
/** 导出失败的稳定码 → 用户文案；未知内部错误不回显原文。 */
const EXPORT_FAILURE_TEXT = {
  render_failed: '海报渲染失败，请重试。',
  render_busy: '海报渲染繁忙，请稍后重试。',
  export_gate_busy: '导出服务繁忙，请稍后重试。',
  consumer_error: '导出任务异常结束，请重新生成。',
  invalid_html: '生成的设计稿未通过校验，请重新生成。',
};
/** 同一账号最多同时跑多少个生成 job（服务端还有模型并发闸门）。 */
const MAX_ACTIVE_JOBS = 3;

/** @param {unknown} value */
function waitSecondsOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_WAIT_SECONDS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_WAIT_SECONDS;
  return Math.min(Math.max(Math.round(parsed), 0), MAX_WAIT_SECONDS);
}

/**
 * job 状态更新串行化：SSE 阶段事件可能密集到达，避免后写覆盖先写。
 * @param {import('./job-store.mjs').Job} job
 */
function makeJobUpdater(job) {
  let chain = Promise.resolve();
  return (patch) => {
    chain = chain
      .then(async () => {
        Object.assign(job, patch, { updatedAt: Date.now() });
        await jobs.save(job);
      })
      .catch((error) => {
        debug(`save job ${job.jobId} failed: ${errorText(error)}`);
      });
    return chain;
  };
}

/**
 * 上传参考图到当前登录账号；返回服务端 referenceId。
 * @param {string} referencePath
 * @param {AbortSignal} signal
 */
async function prepareReference(referencePath, signal) {
  const raw = text(referencePath);
  if (raw === '') return null;
  if (!path.isAbsolute(raw)) {
    throw new ToolError(
      'REFERENCE_PATH',
      `参考图必须是本机绝对路径（收到相对路径：${raw}）。请让 Bot 使用工作区里的绝对路径。`,
    );
  }
  const info = await stat(raw).catch(() => null);
  if (info === null || !info.isFile()) {
    throw new ToolError('REFERENCE_PATH', `参考图不存在或不是文件：${raw}`);
  }
  if (info.size > REFERENCE_MAX_BYTES) {
    throw new ToolError(
      'REFERENCE_TOO_LARGE',
      `参考图超过 4MB 上限：${raw}（${Math.round(info.size / 1024 / 1024)}MB）。`,
    );
  }
  const bytes = await readFile(raw);
  const ext = sniffImageExtension(bytes);
  if (ext === null || ext === 'gif') {
    throw new ToolError('REFERENCE_TYPE', `参考图只支持 png / jpg / webp：${raw}`);
  }
  const mime = mimeForExtension(ext);
  const uploaded = await api.uploadReference({ bytes, filename: path.basename(raw), mime }, signal);
  return {
    id: text(uploaded.id),
    fileName: path.basename(raw),
    bytes: bytes.length,
  };
}

/**
 * 轮询导出任务直到成功，返回导出产物的相对 URL。
 * @param {string} exportTaskId
 * @param {AbortSignal} signal
 */
async function waitForExport(exportTaskId, signal) {
  const deadline = Date.now() + EXPORT_WAIT_MS;
  for (;;) {
    throwIfAborted(signal);
    let task;
    try {
      task = await api.getExportTask(exportTaskId, signal);
    } catch (error) {
      // 导出轮询期间的网络抖动 / 超时 / 5xx / 限流保持等待；其余（404 / 鉴权）直接失败。
      const retryable =
        error instanceof ToolError &&
        (error.code === 'NETWORK' ||
          error.code === 'TIMEOUT' ||
          error.code === 'POSTER_HTTP' ||
          error.code === 'POSTER_UNAVAILABLE' ||
          error.code === 'POSTER_RATE_LIMITED');
      if (retryable) {
        if (Date.now() >= deadline) break;
        await sleep(EXPORT_POLL_INTERVAL_MS, signal);
        continue;
      }
      throw error;
    }
    if (task.status === 'succeeded') {
      const url = text(task.url);
      if (url === '') {
        throw new ToolError('EXPORT_NO_URL', '导出完成但服务端没有返回图片地址。');
      }
      return url;
    }
    if (task.status === 'failed') {
      const failureText = task.error ? EXPORT_FAILURE_TEXT[task.error] : undefined;
      throw new ToolError('EXPORT_FAILED', failureText ?? '图片导出失败，请稍后重试。');
    }
    if (Date.now() >= deadline) break;
    await sleep(EXPORT_POLL_INTERVAL_MS, signal);
  }
  throw new ToolError('EXPORT_TIMEOUT', '图片导出超时，请稍后重试。');
}

/** 下载导出产物：网络 / 5xx / 限流类错误在后台重试 3 次，仍失败则留给 status 续跑。 */
async function downloadWithRetry(imageUrl, signal) {
  let last;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await api.downloadExportImage(imageUrl, signal);
    } catch (error) {
      last = error;
      if (signal.aborted) throw error;
      const retryable =
        error instanceof ToolError &&
        (error.code === 'NETWORK' ||
          error.code === 'TIMEOUT' ||
          error.code === 'POSTER_HTTP' ||
          error.code === 'POSTER_UNAVAILABLE' ||
          error.code === 'POSTER_RATE_LIMITED' ||
          error.code === 'EXPORT_DOWNLOAD');
      if (!retryable || attempt >= 2) throw error;
      await sleep(1_000 * (attempt + 1), signal);
    }
  }
  throw last;
}

/**
 * 导出成功后下载 + 保存，并把 job 置为 succeeded。
 * @param {import('./job-store.mjs').Job} job
 * @param {string} exportTaskId
 * @param {AbortSignal} signal
 * @param {(patch: Record<string, unknown>) => Promise<void>} update
 */
async function completeExport(job, exportTaskId, signal, update) {
  await update({ stage: 'rendering' });
  const imageUrl = await waitForExport(exportTaskId, signal);
  await update({ stage: 'downloading' });
  const downloaded = await downloadWithRetry(imageUrl, signal);
  // 下载完成与写盘之间用户可能已取消：取消后绝不把图片落盘。
  throwIfAborted(signal);
  const preset = sizePresetInfo(job.input.sizePreset);
  const saved = await posters.save({
    jobId: job.jobId,
    bytes: downloaded.bytes,
    mime: downloaded.mime,
    title: job.input.title,
    content: job.input.content,
    requirement: job.input.requirement,
    style: job.input.style,
    purpose: job.input.purpose,
    sizePreset: job.input.sizePreset,
    width: preset.width,
    height: preset.height,
    hasReference: job.hasReference,
    referenceDropped: job.referenceDropped,
    templateId: job.templateId,
    account: sessionAccount,
  });
  // 写盘期间用户取消：回滚刚写入的图片，不要留下「已取消但有图」的矛盾状态。
  if (signal.aborted) {
    await posters.removeByJobId(job.jobId).catch(() => {});
    throwIfAborted(signal);
  }
  await update({
    status: 'succeeded',
    stage: 'saved',
    savedFileName: saved.fileName,
    error: null,
  });
}

/**
 * 导出阶段的可恢复错误：任务/设计稿仍在服务端，保留 exporting 让 status 再试。
 * 永久错误（404、产物无效、保存失败等）才 mark failed。
 */
function isRetryableExportError(error) {
  return (
    error instanceof ToolError &&
    (error.code === 'NETWORK' ||
      error.code === 'TIMEOUT' ||
      error.code === 'POSTER_HTTP' ||
      error.code === 'POSTER_UNAVAILABLE' ||
      error.code === 'POSTER_RATE_LIMITED' ||
      error.code === 'EXPORT_TIMEOUT' ||
      error.code === 'EXPORT_DOWNLOAD')
  );
}

/**
 * 统一的 job 失败收口：取消 / 鉴权 / 可恢复导出错误 / 永久失败。
 * @param {import('./job-store.mjs').Job} job
 * @param {unknown} error
 * @param {AbortSignal} signal
 * @param {(patch: Record<string, unknown>) => Promise<void>} update
 */
async function settleJobError(job, error, signal, update) {
  if (signal.aborted || (error instanceof ToolError && error.code === 'CANCELLED')) {
    await update({ status: 'cancelled', stage: 'cancelled', error: '用户取消了生成任务。' });
    return;
  }
  if (error instanceof ToolError && error.code === 'AUTH') {
    await clearAuth(error.authToken);
    await update({ status: 'failed', stage: 'failed', error: errorText(error) });
    return;
  }
  if (job.exportTaskId !== null && job.html !== null && isRetryableExportError(error)) {
    // 设计稿与导出任务还在：保留 exporting，get_poster_status 会重新下载/轮询。
    await update({ status: 'exporting', stage: 'rendering', error: errorText(error) });
    return;
  }
  await update({ status: 'failed', stage: 'failed', error: errorText(error) });
}

/**
 * 后台跑完 AI 生成 + 导出 + 下载保存。
 * @param {import('./job-store.mjs').Job} job
 * @param {AbortSignal} signal
 */
async function runJob(job, signal) {
  const update = makeJobUpdater(job);
  try {
    await update({ status: 'generating', stage: 'queued', error: null });
    const generated = await api.generateTemplate(
      {
        theme: job.input.title,
        copy: job.input.content,
        style: job.input.style,
        sizePreset: job.input.sizePreset,
        purpose: job.input.purpose,
        instruction: job.input.requirement,
        ...(job.referenceId !== null ? { referenceId: job.referenceId } : {}),
      },
      (event) => {
        const stage = text(event.stage);
        if (stage === '' || stage === 'done' || stage === 'failed') return;
        void update({ status: 'generating', stage });
      },
      signal,
    );
    // AI 完成与开始导出之间可能已被取消：不要让成功回调覆盖 cancelled。
    throwIfAborted(signal);
    await update({
      status: 'exporting',
      stage: 'rendering',
      templateId: generated.templateId,
      html: generated.html,
      referenceDropped: job.hasReference && generated.imageDropped === true,
    });
    const exportTaskId = await api.startExport(generated.html, signal);
    throwIfAborted(signal);
    await update({ exportTaskId });
    throwIfAborted(signal);
    await completeExport(job, exportTaskId, signal, update);
  } catch (error) {
    await settleJobError(job, error, signal, update);
  }
}

/**
 * 进程重启后恢复 job：
 * - 还在 AI 生成阶段的 job 无法续跑（SSE 已断），标记失败；
 * - 已拿到设计稿的 job 继续轮询导出并保存。
 */
async function recoverJobs() {
  let list;
  try {
    list = await jobs.list({ limit: 50 });
  } catch {
    return;
  }
  for (const job of list) {
    if (ownedByOtherProcess(job)) continue;
    if (job.status === 'queued' || job.status === 'generating') {
      const update = makeJobUpdater(job);
      await update({
        status: 'failed',
        stage: 'failed',
        error: '插件进程重启，AI 生成中断，请重新生成。',
      });
      continue;
    }
    if (job.status !== 'exporting') continue;
    if (job.exportTaskId === null || job.html === null) {
      const update = makeJobUpdater(job);
      await update({
        status: 'failed',
        stage: 'failed',
        error: '导出任务状态缺失，请重新生成。',
      });
      continue;
    }
    if (!api.hasToken) {
      // 导出任务与设计稿还在服务端：先保留 exporting，登录后 get_poster_status 会续跑。
      continue;
    }
    if (activeJobs.has(job.jobId)) continue;
    if (activeJobs.size >= MAX_ACTIVE_JOBS) break;
    const controller = new AbortController();
    activeJobs.set(job.jobId, controller);
    job.ownerPid = process.pid;
    const run = (async () => {
      const update = makeJobUpdater(job);
      await update({ ownerPid: process.pid });
      try {
        await completeExport(job, job.exportTaskId, controller.signal, update);
      } catch (error) {
        await settleJobError(job, error, controller.signal, update);
      }
    })().finally(() => {
      activeJobs.delete(job.jobId);
      jobRuns.delete(job.jobId);
    });
    jobRuns.set(job.jobId, run);
  }
}

if (!INSTANCE_LOGIN) await recoverJobs();

/** @param {Record<string, unknown>} meta */
function savedView(meta) {
  return {
    jobId: meta.jobId,
    path: meta.path,
    fileName: meta.fileName,
    bytes: meta.bytes,
    mime: meta.mime,
    width: meta.width,
    height: meta.height,
    sizePreset: meta.sizePreset,
    savedAt: meta.savedAt,
  };
}

/**
 * @param {string} jobId
 * @param {{ meta: Record<string, unknown>, bytes: Buffer }} saved
 * @param {number} waitedSeconds
 */
function readyPayload(jobId, saved, waitedSeconds) {
  const meta = saved.meta;
  const warnings = [];
  if (meta.referenceDropped === true) {
    warnings.push('参考图没有被模型接受，本次生成未使用参考图。');
  }
  return {
    ok: true,
    status: 'succeeded',
    jobId,
    waitedSeconds,
    saved: savedView(meta),
    poster: {
      title: meta.title,
      sizePreset: meta.sizePreset,
      width: meta.width,
      height: meta.height,
      requirement: meta.requirement,
      style: meta.style,
      purpose: meta.purpose,
      contentPreview: meta.contentPreview,
      hasReference: meta.hasReference,
      referenceDropped: meta.referenceDropped,
      templateId: meta.templateId,
    },
    message:
      `海报已生成并保存到本机：${meta.path}。` +
      '图片已作为 image 内容块返回，可直接展示给用户；后续可用 list_saved_posters 查找，' +
      '或把该绝对路径作为封面 / 海报交给其他工具。',
    ...(warnings.length > 0 ? { warnings } : {}),
    image: { bytes: saved.bytes, mime: meta.mime ?? 'image/png' },
  };
}

/**
 * @param {import('./job-store.mjs').Job} job
 * @param {number} waitedSeconds
 */
function pendingPayload(job, waitedSeconds) {
  const label = stageLabel(job.stage);
  return {
    ok: true,
    status: 'pending',
    jobId: job.jobId,
    progress: label,
    waitedSeconds,
    ...(job.error !== null ? { lastError: job.error } : {}),
    ...(job.referenceDropped === true
      ? { warnings: ['参考图没有被模型接受，本次生成未使用参考图。'] }
      : {}),
    message:
      `生成尚未完成（${label}）。请稍后调用 get_poster_status（job_id="${job.jobId}"）继续等待；` +
      '不要重新提交，否则会占用生成并发。',
  };
}

/**
 * 等 job 到终态或本次预算用完。
 * @param {string} jobId
 * @param {number} waitSeconds
 * @param {AbortSignal} signal
 */
async function waitForJob(jobId, waitSeconds, signal) {
  const startedAt = Date.now();
  const deadline = startedAt + waitSeconds * 1000;
  for (;;) {
    throwIfAborted(signal);
    const job = await jobs.load(jobId);
    const waited = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    if (job === null) {
      throw new ToolError(
        'JOB_NOT_FOUND',
        `没有找到生成任务 ${jobId}；可能已被清理。请重新调用 generate_poster。`,
      );
    }
    if (job.status === 'succeeded' || job.savedFileName !== null) {
      const saved = await posters.read({ jobId });
      if (saved === null) {
        throw new ToolError(
          'POSTER_SAVED_MISSING',
          `任务 ${jobId} 已完成，但本机图片缺失；请检查插件数据目录。`,
        );
      }
      return readyPayload(jobId, saved, waited);
    }
    if (job.status === 'failed') {
      throw new ToolError(
        'POSTER_JOB_FAILED',
        `${job.error || '生成失败，请重试。'}（job_id=${jobId}）`,
      );
    }
    if (job.status === 'cancelled') {
      throw new ToolError('POSTER_JOB_CANCELLED', `生成任务已取消（job_id=${jobId}）。`);
    }
    if (Date.now() >= deadline) return pendingPayload(job, waited);
    await sleep(JOB_POLL_INTERVAL_MS, signal);
  }
}

/**
 * job 所属进程重启后的状态修复：没有活动 runner 时不要永远 pending。
 * @param {import('./job-store.mjs').Job} job
 */
async function recoverStaleJob(job) {
  if (activeJobs.has(job.jobId)) return job;
  // 另一个仍存活的实例进程正在跑这个 job：只等待，不判失败、不重复恢复。
  if (ownedByOtherProcess(job)) return job;
  if (job.status === 'queued' || job.status === 'generating') {
    const update = makeJobUpdater(job);
    await update({
      status: 'failed',
      stage: 'failed',
      error: '插件进程重启，AI 生成中断，请重新生成。',
    });
    throw new ToolError('POSTER_JOB_FAILED', '插件进程重启，AI 生成中断，请重新生成。');
  }
  if (job.status === 'exporting') {
    if (job.exportTaskId !== null && job.html !== null) {
      const controller = new AbortController();
      activeJobs.set(job.jobId, controller);
      job.ownerPid = process.pid;
      const run = (async () => {
        const update = makeJobUpdater(job);
        await update({ ownerPid: process.pid });
        try {
          await completeExport(job, job.exportTaskId, controller.signal, update);
        } catch (error) {
          await settleJobError(job, error, controller.signal, update);
        }
      })().finally(() => {
        activeJobs.delete(job.jobId);
        jobRuns.delete(job.jobId);
      });
      jobRuns.set(job.jobId, run);
      return job;
    }
    const update = makeJobUpdater(job);
    await update({
      status: 'failed',
      stage: 'failed',
      error: '导出任务状态缺失或登录已失效，请重新生成。',
    });
    throw new ToolError('POSTER_JOB_FAILED', '导出任务状态缺失或登录已失效，请重新生成。');
  }
  return job;
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function generatePoster(args, signal) {
  const startedAt = Date.now();
  requireLogin();
  const input = validateGenerationInput(args);
  const waitSeconds = waitSecondsOf(args.wait_seconds);
  // 先在同步段占一个名额：参考图上传最长 20s，不能等上传完再检查并发上限。
  if (activeJobs.size >= MAX_ACTIVE_JOBS) {
    throw new ToolError(
      'POSTER_BUSY',
      `当前已有 ${activeJobs.size} 个生成任务在跑（上限 ${MAX_ACTIVE_JOBS}）。` +
        `请先等待或取消：${[...activeJobs.keys()].join('、')}。`,
    );
  }
  const jobId = newJobId();
  const controller = new AbortController();
  activeJobs.set(jobId, controller);
  let started = false;
  try {
    // 参考图先上传（前台，失败就不创建 job）。
    const reference = input.referenceImage
      ? await prepareReference(input.referenceImage, signal)
      : null;

    /** @type {import('./job-store.mjs').Job} */
    const job = {
      version: 1,
      jobId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'queued',
      stage: 'queued',
      input: {
        title: input.title,
        content: input.content,
        requirement: input.requirement,
        style: input.style,
        sizePreset: input.sizePreset,
        purpose: input.purpose,
      },
      hasReference: reference !== null,
      referenceDropped: false,
      referenceId: reference?.id ?? null,
      templateId: null,
      html: null,
      exportTaskId: null,
      savedFileName: null,
      error: null,
      warnings: input.warnings ?? [],
      ownerPid: process.pid,
      account: sessionAccount,
    };
    await jobs.save(job);
    started = true;
    const run = runJob(job, controller.signal).finally(() => {
      activeJobs.delete(jobId);
      jobRuns.delete(jobId);
    });
    jobRuns.set(jobId, run);

    // 单个 MCP 调用总预算 60s：扣除参考图上传 / 落盘耗时，给响应编码留 5s。
    const elapsed = Date.now() - startedAt;
    const waitBudget = Math.max(
      0,
      Math.min(MAX_WAIT_SECONDS, Math.floor((55_000 - elapsed) / 1000)),
    );
    const effectiveWait = Math.min(waitSeconds, waitBudget);
    const payload = await waitForJob(jobId, effectiveWait, signal);
    if (input.warnings !== undefined) {
      payload.warnings = [...(payload.warnings ?? []), ...input.warnings];
    }
    return payload;
  } catch (error) {
    // job 已经启动时由 runJob 的 finally 释放名额；未启动（上传 / 落盘失败）在这里释放。
    if (!started) activeJobs.delete(jobId);
    if (error instanceof ToolError && error.code === 'AUTH') {
      await clearAuth(error.authToken);
    }
    if (started && error instanceof ToolError && error.code === 'CANCELLED') {
      throw new ToolError(
        'CANCELLED',
        `工具调用已取消，但后台生成仍在运行（job_id=${jobId}）；可用 get_poster_status 领取。`,
      );
    }
    throw error;
  }
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function getPosterStatus(args, signal) {
  const jobId = text(args.job_id ?? args.jobId ?? args.task_id ?? args.taskId);
  if (jobId === '') {
    throw new ToolError('JOB_ID_MISSING', '缺少 job_id：请传 generate_poster 返回的任务编号。');
  }

  // 已经保存过：直接返回本地结果，不再要求登录（poster_generator 的导出任务可能已过期）。
  const saved = await posters.read({ jobId }).catch(() => null);
  if (saved !== null) return readyPayload(jobId, saved, 0);

  requireLogin();
  const job = await jobs.load(jobId);
  if (job === null) {
    throw new ToolError(
      'JOB_NOT_FOUND',
      `没有找到生成任务 ${jobId}；可能已被清理。请重新调用 generate_poster。`,
    );
  }
  await recoverStaleJob(job);
  const payload = await waitForJob(jobId, waitSecondsOf(args.wait_seconds), signal);
  if (job.warnings.length > 0) {
    payload.warnings = [...(payload.warnings ?? []), ...job.warnings];
  }
  return payload;
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function cancelPoster(args, signal) {
  const jobId = text(args.job_id ?? args.jobId ?? args.task_id ?? args.taskId);
  if (jobId === '') {
    throw new ToolError('JOB_ID_MISSING', '缺少 job_id：请传要取消的生成任务编号。');
  }
  const job = await jobs.load(jobId);
  if (job === null) {
    throw new ToolError('JOB_NOT_FOUND', `没有找到生成任务 ${jobId}。`);
  }
  if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
    return JSON.stringify(
      {
        ok: true,
        jobId,
        cancelled: false,
        status: job.status,
        message: `任务已经结束（${job.status === 'succeeded' ? '已完成' : job.status === 'cancelled' ? '已取消' : '失败'}），无需取消。`,
      },
      null,
      2,
    );
  }
  throwIfAborted(signal);
  const controller = activeJobs.get(jobId);
  if (controller !== undefined) {
    // 先中止 runner；等它写终态，避免「取消」与「succeeded」互相覆盖。
    controller.abort(new ToolError('CANCELLED', '用户取消了生成任务。'));
    const run = jobRuns.get(jobId);
    if (run !== undefined) await run.catch(() => {});
    const final = await jobs.load(jobId);
    const status = final?.status ?? 'cancelled';
    return JSON.stringify(
      {
        ok: true,
        jobId,
        cancelled: status === 'cancelled',
        status,
        message:
          status === 'succeeded'
            ? '任务在取消前已经完成，图片已保存到本机。'
            : status === 'failed'
              ? `任务在取消前已经失败：${final?.error ?? '未知错误'}`
              : '已取消生成任务，后台流程已停止。',
      },
      null,
      2,
    );
  }

  // 没有活动 runner：可能是另一个进程刚完成，或者是重启后的残留。
  const alreadySaved = await posters.findByJobId(jobId).catch(() => null);
  if (alreadySaved !== null) {
    return JSON.stringify(
      {
        ok: true,
        jobId,
        cancelled: false,
        status: 'succeeded',
        message: `图片已经保存到本机（${alreadySaved.path}），无需取消。`,
      },
      null,
      2,
    );
  }
  const update = makeJobUpdater(job);
  await update({ status: 'cancelled', stage: 'cancelled', error: '用户取消了生成任务。' });
  return JSON.stringify(
    {
      ok: true,
      jobId,
      cancelled: true,
      message: '已在本地标记取消；服务端可能仍会完成这次生成，但结果不会保存。',
    },
    null,
    2,
  );
}

/** @param {Record<string, unknown>} args */
async function listSavedPosters(args) {
  const limit = Number.isInteger(args.limit) ? Number(args.limit) : undefined;
  const result = await posters.list({ limit });
  return JSON.stringify(
    {
      directory: result.dir,
      count: result.count,
      posters: result.posters,
      message:
        result.count === 0
          ? '本机还没有保存过海报。调用 generate_poster 生成后会自动保存。'
          : `共保存 ${result.count} 张海报；path 是本机绝对路径，可直接作为封面 / 海报交给其他工具。`,
    },
    null,
    2,
  );
}

/** @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function getSavedPoster(args, signal) {
  throwIfAborted(signal);
  const jobId = text(args.job_id ?? args.jobId ?? args.task_id ?? args.taskId);
  const fileName = text(args.file_name ?? args.fileName);
  if (jobId === '' && fileName === '') {
    throw new ToolError(
      'POSTER_REFERENCE_MISSING',
      '请传 job_id 或 file_name 指定要读取的已保存海报；可先调用 list_saved_posters 查看。',
    );
  }
  const found = await posters.read({ jobId, fileName }).catch((error) => {
    throw error instanceof ToolError
      ? error
      : new ToolError('POSTER_READ_FAILED', `读取已保存海报失败：${errorText(error)}`);
  });
  if (found === null) {
    throw new ToolError(
      'POSTER_NOT_SAVED',
      '没有找到这张已保存的海报。请调用 list_saved_posters 查看本机记录。',
    );
  }
  return {
    ok: true,
    status: 'succeeded',
    saved: savedView(found.meta),
    message: `已读取本机保存的海报：${found.meta.path}`,
    image: { bytes: found.bytes, mime: found.meta.mime ?? 'image/png' },
  };
}

/** @param {AbortSignal} signal */
async function getPosterContext(signal) {
  const login = await loginStatus(signal);
  const saved = await posters.list({ limit: 5 }).catch(() => ({
    dir: posters.dir,
    count: 0,
    posters: [],
  }));
  const recentJobs = (await jobs.list({ limit: 5 }).catch(() => [])).map((job) => ({
    jobId: job.jobId,
    status: job.status,
    stage: job.stage,
    title: job.input.title,
    sizePreset: job.input.sizePreset,
    createdAt: job.createdAt,
    savedFileName: job.savedFileName,
    error: job.error,
  }));
  const warnings = [];
  if (login.status !== 'ok') warnings.push(login.message);
  return JSON.stringify(
    {
      entry: { note: config.note, email: maskEmail(configuredEmail(config.email)) },
      login: {
        ...login,
        // 旧宿主没有密码登录按钮：普通进程会暴露 login_with_password，Bot 可直接登录。
        canLoginViaTool: EXPOSE_LOGIN_TOOLS,
      },
      service: {
        baseUrl: api.baseUrl,
        auth: {
          account: 'poster_generator 账号（邮箱 + 密码）',
          explanation:
            '插件独立登录 poster_generator 自己的用户体系；登录成功后的会话只保存在本机，' +
            '生成、参考图与导出都使用该账号的配额和模板草稿。',
        },
        limits: {
          aiPerDay: 20,
          exportPerDay: 20,
          maxActiveJobs: MAX_ACTIVE_JOBS,
          maxActiveJobsNote: '每个海报条目（实例）各 3 个；同一账号的多个条目各自计数。',
          note: '20 次/天为服务端当前上限（UTC 日界）；服务端不提供剩余次数，以 429 错误为准。',
          referenceMaxBytes: REFERENCE_MAX_BYTES,
          titleMax: TITLE_MAX,
          contentMax: CONTENT_MAX,
          requirementMax: REQUIREMENT_MAX,
          styleMax: STYLE_MAX,
        },
        sizePresets: SIZE_PRESETS.map((item) => ({
          key: item.key,
          label: item.label,
          width: item.width,
          height: item.height,
          usage: item.usage,
        })),
        sideEffects: [
          '每次生成会在当前 poster_generator 账号创建一个私有模板草稿和一条 AI 生成记录。',
          'content / requirement 等会发送到海报服务；参考图会上传到当前账号，未关联的参考图约 24 小时后由服务端清理。',
          '卸载插件会删除本机会话、job 与已保存海报；长期保留请把图片复制到其他目录。',
        ],
      },
      // Bot 与用户沟通时按这里的字段逐项确认；没有预填值，全部由用户内容决定。
      parameters: FIELD_GUIDE,
      polling: {
        waitSecondsDefault: DEFAULT_WAIT_SECONDS,
        waitSecondsMax: MAX_WAIT_SECONDS,
        behavior:
          'generate_poster 在后台启动 AI 生成 + 导出，本次调用最多等 wait_seconds 秒；' +
          '返回 pending 时用同一个 job_id 调 get_poster_status 继续等待，不要重复提交。',
      },
      saving: {
        directory: posters.dir,
        behavior:
          '导出成功后插件会立即下载图片并保存为绝对路径；get_saved_poster 可按 jobId / 文件名取回。' +
          '宿主卸载插件会删除该目录下的会话、job 与图片；长期保留请把图片复制到其他目录。',
      },
      recentPosters: saved.posters,
      recentJobs,
      ...(warnings.length > 0 ? { warnings } : {}),
      tips: [
        'title（theme）是海报主题 / 主标题；content（copy）是正文 / 文案；两者分开问用户。',
        'requirement 必填：写清必须出现的文字 / 信息、装饰元素、配色与氛围；' +
          '用户没有风格想法时给 2–3 个具体选项。',
        'style 可选，能显著影响设计方向：报刊编辑 / 瑞士网格 / 暗色信号 / 手写人文 / ' +
          '高饱和波普 / 节庆红金 / 清新自然 / 极简单色 / 数据图谱 / 孔版拼贴。',
        'size_preset 按发布渠道选：xhs-vertical 竖版（默认）、xhs-note 小红书笔记、square-1080 方形、' +
          'video-cover 视频封面、classic-4-3 横版、wechat-cover 公众号头图。',
        '参考图用本机绝对路径传入（png / jpg / webp，≤4MB）；插件会上传到当前海报账号作为 AI 参考。',
        '每次生成会在当前海报账号创建一个私有模板草稿和一条 AI 生成记录；内容与参考图会发送到海报服务。',
        '卸载插件会删除本机会话、job 与已保存图片；长期保留请把图片复制到其他目录。',
        '不要要求真实品牌 logo、明星肖像或大段文字；海报文字越少越清晰。',
      ],
    },
    null,
    2,
  );
}

// --- 工具定义 ------------------------------------------------------------------

const CONTENT_TOOLS = [
  {
    name: 'get_poster_context',
    description:
      `读取当前${PLUGIN_LABEL}条目的登录状态、账号、完整生成参数说明、尺寸预设、配额与本机已保存海报。${entryPrefix()}` +
      '准备生成封面 / 海报前先调用它，并按 parameters 里的提问建议与用户逐项确认；未登录时让用户到插件管理界面登录该条目。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'generate_poster',
    description:
      `用 poster_generator 的 AI 生成一张封面 / 海报，并在后台完成导出与本地保存。${entryPrefix()}` +
      '参数：title（海报主题 / 主标题，必填，≤120 字）、content（文案 / 正文，可选，≤50000 字）、' +
      'requirement（补充要求，必填，≤1000 字：必须出现的文字 / 信息、装饰元素、配色、氛围）、' +
      'style（风格关键词，可选，≤60 字）、' +
      'size_preset（xhs-vertical 1080×1440 默认 / xhs-note 1242×1660 / square-1080 1080×1080 / ' +
      'video-cover 1920×1080 / classic-4-3 1200×900 / wechat-cover 900×383）、' +
      'purpose（用途，可选，默认「发布封面」）、reference_image（本机参考图绝对路径，png/jpg/webp ≤4MB，可选；会先上传到当前海报账号作为 AI 参考）、' +
      `wait_seconds（本次最多等多少秒，0–${MAX_WAIT_SECONDS}，默认 ${DEFAULT_WAIT_SECONDS}）。` +
      '调用前先与用户确认主题、文案、补充要求、风格与发布渠道；用户没有风格想法时给 2–3 个具体选项。' +
      '生成成功后图片自动下载并保存到本机，返回绝对路径与图片内容；未完成返回 pending + job_id，' +
      '请用 get_poster_status 继续等待，不要重复提交。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          maxLength: TITLE_MAX,
          description: '海报主题 / 主标题；建议 30 字以内。',
        },
        content: {
          type: 'string',
          maxLength: CONTENT_MAX,
          description: '文案 / 正文 / 要点；服务端用作 copy。',
        },
        requirement: {
          type: 'string',
          maxLength: REQUIREMENT_MAX,
          description:
            '补充要求（必填）：必须出现的文字 / 信息、装饰元素、配色、氛围、禁忌。' +
            '例如「清新校园风，突出标题，加入书本、阳光和手绘装饰，整体明亮温暖」。',
        },
        style: {
          type: 'string',
          maxLength: STYLE_MAX,
          description:
            '风格关键词（可选）：报刊编辑 / 瑞士网格 / 暗色信号 / 手写人文 / 高饱和波普 / ' +
            '节庆红金 / 清新自然 / 极简单色 / 数据图谱 / 孔版拼贴，或自由描述。',
        },
        size_preset: {
          type: 'string',
          enum: SIZE_PRESETS.map((item) => item.key),
          description:
            '尺寸预设：xhs-vertical（1080×1440，默认）、xhs-note（1242×1660）、square-1080（1080×1080）、' +
            'video-cover（1920×1080）、classic-4-3（1200×900）、wechat-cover（900×383）。',
        },
        purpose: {
          type: 'string',
          maxLength: PURPOSE_MAX,
          description: '用途（可选）：文章封面 / 视频封面 / 活动海报 / 产品宣传等。',
        },
        reference_image: {
          type: 'string',
          description:
            '可选：本机参考图绝对路径（png / jpg / webp，≤4MB）；插件会先上传到当前海报账号作为 AI 参考。只传用户明确提供的图片，不要根据提示词猜路径。',
        },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description:
            `本次调用内等待生成完成的最长秒数（默认 ${DEFAULT_WAIT_SECONDS}）。` +
            '设为 0 只提交不等；超时返回 pending，之后用 get_poster_status 继续。',
        },
      },
      required: ['title', 'requirement'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'get_poster_status',
    description:
      `继续等待 / 领取已提交的生成任务。${entryPrefix()}` +
      '传 generate_poster 返回的 job_id；成功后图片自动下载保存，返回本地绝对路径与图片内容。' +
      '如果本机已经保存过该任务，直接返回本地结果，不再请求服务端。' +
      `wait_seconds 可选（0–${MAX_WAIT_SECONDS}，默认 ${DEFAULT_WAIT_SECONDS}）。`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'generate_poster 返回的任务编号。' },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `本次最多等多少秒（默认 ${DEFAULT_WAIT_SECONDS}）。`,
        },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'list_saved_posters',
    description:
      `列出本机已保存的海报（新 → 旧），含 jobId、文件名、绝对路径、标题、尺寸与保存时间。${entryPrefix()}` +
      '用于「备后用」：把 path 作为封面 / 海报交给其他工具，或用 get_saved_poster 重新取回图片。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '最多返回多少条（默认 20）。',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_saved_poster',
    description:
      `按 job_id 或 file_name 读取一张本机已保存的海报，返回图片内容与保存信息。${entryPrefix()}` +
      '先用 list_saved_posters 查看可用记录。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '生成任务编号（优先）。' },
        file_name: { type: 'string', description: '保存的文件名（list_saved_posters 返回）。' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'cancel_poster',
    description:
      `取消一个尚未完成的生成任务。${entryPrefix()}` +
      '会中止本地的 AI 流 / 导出轮询；服务端可能仍会完成这次生成，但插件不会保存结果。' +
      '已成功的任务不需要取消（图片已保存在本机）。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '要取消的生成任务编号。' },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

/** 登录工具：管理界面密码登录 / 旧宿主对话登录。账号密码来自条目环境变量。 */
const LOGIN_TOOLS = [
  {
    name: 'login_with_password',
    description:
      `用条目里保存的 poster_generator 邮箱 + 密码登录，换取会话凭据并由插件自己保存。${entryPrefix()}` +
      '不需要参数；账号 / 密码只来自插件管理界面的条目，不要在对话里让用户粘贴密码。' +
      '登录失败时提示用户到插件管理界面更新邮箱 / 密码。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

const TOOLS = INSTANCE_LOGIN
  ? LOGIN_TOOLS
  : HOST_LOGIN_UI && HOST_PASSWORD_LOGIN_UI
    ? CONTENT_TOOLS
    : [...CONTENT_TOOLS, ...LOGIN_TOOLS];

/** 在途 tools/call：requestId → AbortController，供 notifications/cancelled 中止。 */
const inFlight = new Map();

/** @param {string} name @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function dispatch(name, args, signal) {
  switch (name) {
    case 'get_poster_context':
      return getPosterContext(signal);
    case 'generate_poster':
      return generatePoster(args, signal);
    case 'get_poster_status':
      return getPosterStatus(args, signal);
    case 'list_saved_posters':
      return listSavedPosters(args);
    case 'get_saved_poster':
      return getSavedPoster(args, signal);
    case 'cancel_poster':
      return cancelPoster(args, signal);
    case 'login_with_password':
      if (!EXPOSE_LOGIN_TOOLS) throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
      return loginWithPassword(signal);
    default:
      throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
  }
}

/** @param {unknown} message */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** @param {unknown} id @param {number} code @param {string} message */
function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

/** @param {unknown} payload */
function toolContent(payload) {
  if (typeof payload === 'string') return [{ type: 'text', text: payload }];
  const { image, ...rest } = payload;
  const content = [{ type: 'text', text: JSON.stringify(rest, null, 2) }];
  if (image !== undefined) {
    content.push({
      type: 'image',
      data: image.bytes.toString('base64'),
      mimeType: image.mime,
    });
  }
  return content;
}

/** @param {Record<string, unknown>} request */
async function handleRequest(request) {
  const id = request.id;
  const method = typeof request.method === 'string' ? request.method : '';
  if (method === 'initialize') {
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    const requested = params.protocolVersion;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion:
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : PROTOCOL_FALLBACK,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          '生成封面 / 海报前先调用 get_poster_context 查看登录状态与参数说明；' +
          `未登录时${LOGIN_HINT}生成成功后图片会自动保存在本机，job_id 可用于 ` +
          'get_poster_status / get_saved_poster。',
      },
    });
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments !== null &&
      typeof params.arguments === 'object' &&
      !Array.isArray(params.arguments)
        ? params.arguments
        : {};
    const controller = new AbortController();
    inFlight.set(String(id), controller);
    try {
      const payload = await dispatch(name, args, controller.signal);
      send({
        jsonrpc: '2.0',
        id,
        result: { content: toolContent(payload), isError: false },
      });
    } catch (error) {
      debug(
        `tool ${name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `错误：${errorText(error)}` }],
          isError: true,
        },
      });
    } finally {
      inFlight.delete(String(id));
    }
    return;
  }
  sendError(id, -32601, `Method not found: ${method}`);
}

/** @param {string} line */
async function handleLine(line) {
  const raw = line.trim();
  if (raw === '') return;
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  // JSON-RPC notification（没有 id）：初始化完成通知 / 取消通知。
  if (typeof request.id === 'undefined') {
    if (request.method === 'notifications/cancelled') {
      const params =
        request.params !== null && typeof request.params === 'object' ? request.params : {};
      const controller = inFlight.get(String(params.requestId));
      if (controller !== undefined) controller.abort(new Error('cancelled'));
    }
    return;
  }
  try {
    await handleRequest(request);
  } catch (error) {
    debug(
      `request failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    sendError(request.id, -32603, 'Internal error');
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  void handleLine(line);
});
rl.on('close', () => {
  process.exit(0);
});
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') throw error;
});
process.on('uncaughtException', (error) => {
  debug(`uncaught: ${error.stack ?? error.message}`);
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  debug(`unhandled: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
});
