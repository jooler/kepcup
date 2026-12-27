/**
 * GitHub 连接插件的工具定义与处理函数。
 *
 * 约定：
 * - 只读工具名避开宿主风险表的写动词，并带 readOnlyHint:true + openWorldHint:true；
 * - 写入工具显式 { readOnlyHint:false, destructiveHint:false }，破坏性工具显式 destructiveHint:true；
 * - 所有 gh 调用都走固定子命令（不暴露任意子命令），参数以数组传入、不经 shell；
 * - 访问令牌只通过子进程环境变量传入，绝不出现在 argv、结果或错误消息里。
 */
import { mapGhFailure } from './gh.mjs';
import {
  DEFAULT_LIMIT,
  MAX_OUTPUT_CHARS,
  ToolError,
  buildQueryString,
  encodeRefForPath,
  errorText,
  flagArgs,
  isRecord,
  jsonResult,
  redactValueDeep,
  normalizeApiPath,
  optionalBoolArg,
  optionalContentArg,
  optionalEnumArg,
  optionalIntArg,
  optionalLimitArg,
  optionalPlainObjectArg,
  optionalRepoArg,
  optionalStringArg,
  optionalStringArrayArg,
  parseCommitSha,
  parseNumericId,
  parseOwner,
  parseRefName,
  parseWorkflowRef,
  requireContentArg,
  requireEnumArg,
  requireRepoArg,
  requireStringArg,
  truncateGhOutput,
  truncateText,
} from './lib.mjs';

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const REPO_PROP = {
  type: 'string',
  description: '仓库，owner/repo 格式（如 octocat/hello-world），不带主机名或协议。',
};
const LIMIT_PROP = {
  type: 'integer',
  description: '返回条数上限（1–100，默认 30）。',
  minimum: 1,
  maximum: 100,
};
const PAGE_PROP = {
  type: 'integer',
  description: '页码（从 1 开始，默认 1）。',
  minimum: 1,
  maximum: 1000,
};
const PER_PAGE_PROP = {
  type: 'integer',
  description: '每页条数（1–100，默认 30）。',
  minimum: 1,
  maximum: 100,
};

const ISSUE_LIST_FIELDS =
  'number,title,state,stateReason,author,labels,assignees,createdAt,updatedAt,url';
const ISSUE_DETAIL_FIELDS =
  'number,title,state,stateReason,author,body,labels,assignees,milestone,createdAt,updatedAt,closedAt,url,comments';
const SEARCH_ISSUE_FIELDS =
  'number,title,state,repository,author,labels,commentsCount,isPullRequest,createdAt,updatedAt,url';
const SEARCH_PR_FIELDS =
  'number,title,state,isDraft,repository,author,labels,commentsCount,createdAt,updatedAt,url';
const PR_LIST_FIELDS =
  'number,title,state,isDraft,author,headRefName,baseRefName,createdAt,updatedAt,url,reviewDecision,mergeable';
const PR_DETAIL_FIELDS =
  'number,title,state,isDraft,author,body,baseRefName,headRefName,mergeable,mergeStateStatus,additions,deletions,changedFiles,labels,assignees,reviewDecision,createdAt,updatedAt,url,comments,reviews';
const PR_CHECK_FIELDS = 'name,state,bucket,link,workflow,startedAt,completedAt,description,event';
const REPO_LIST_FIELDS = 'nameWithOwner,description,isPrivate,isArchived,isFork,visibility,updatedAt,url';
const REPO_DETAIL_FIELDS =
  'nameWithOwner,description,url,homepageUrl,isPrivate,isFork,isArchived,isTemplate,defaultBranchRef,stargazerCount,forkCount,primaryLanguage,licenseInfo,createdAt,updatedAt,pushedAt,viewerPermission';
const SEARCH_REPO_FIELDS =
  'fullName,description,stargazersCount,forksCount,isPrivate,isArchived,language,updatedAt,url';
const SEARCH_CODE_FIELDS = 'path,repository,sha,textMatches,url';
const RELEASE_LIST_FIELDS = 'tagName,name,isDraft,isPrerelease,isLatest,publishedAt,createdAt';
const RELEASE_DETAIL_FIELDS =
  'tagName,name,body,isDraft,isPrerelease,publishedAt,createdAt,url,author,assets,targetCommitish,isImmutable';
const RUN_LIST_FIELDS =
  'databaseId,name,displayTitle,event,status,conclusion,headBranch,headSha,workflowName,createdAt,updatedAt,url';
const RUN_DETAIL_FIELDS =
  'attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,jobs,name,number,startedAt,status,updatedAt,url,workflowName';
const WORKFLOW_LIST_FIELDS = 'id,name,path,state';

// --- 参数辅助 ------------------------------------------------------------------------

function requireSearchQuery(args) {
  const raw = args.query;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolError('INVALID_ARGS', '缺少必填参数 query（搜索关键词或 GitHub 搜索语法），应为非空字符串。');
  }
  const value = raw.trim();
  if (value.length > 256) {
    throw new ToolError('INVALID_ARGS', '参数 query 过长（最多 256 个字符）。');
  }
  if (value.startsWith('-')) {
    throw new ToolError('INVALID_ARGS', '参数 query 不能以 - 开头（避免被当作命令行选项）；请调整搜索词顺序。');
  }
  // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ToolError('INVALID_ARGS', '参数 query 不能包含控制字符或换行。');
  }
  return value;
}

function requireShortText(value, label, { maxLength = 200, allowComma = true } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolError('INVALID_ARGS', `${label} 必须是非空字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ToolError('INVALID_ARGS', `${label} 过长（最多 ${maxLength} 个字符）。`);
  }
  // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ToolError('INVALID_ARGS', `${label} 不能包含控制字符或换行。`);
  }
  if (!allowComma && trimmed.includes(',')) {
    throw new ToolError('INVALID_ARGS', `${label} 不能包含逗号；多个值请分开放在数组里。`);
  }
  return trimmed;
}

function normalizeTitle(value, label = 'title') {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolError('INVALID_ARGS', `缺少必填参数 ${label}（标题），应为非空字符串。`);
  }
  const single = value.replace(/\s*\r?\n\s*/g, ' ').trim();
  if (single.length > 256) {
    throw new ToolError('INVALID_ARGS', `${label} 过长（最多 256 个字符）。`);
  }
  // eslint-disable-next-line no-control-regex -- 拒绝控制字符正是目的
  if (/[\u0000-\u001f\u007f]/.test(single)) {
    throw new ToolError('INVALID_ARGS', `${label} 不能包含控制字符。`);
  }
  return single;
}

function parseLabels(data, label) {
  if (data === undefined) return [];
  return data.map((item) => requireShortText(item, label, { maxLength: 100, allowComma: false }));
}

function parseLogins(data, label, { allowTeam = false } = {}) {
  if (data === undefined) return [];
  return data.map((item) => {
    const value = requireShortText(item, label, { maxLength: 100, allowComma: false });
    if (value === '@me' || value === '@copilot') return value;
    const pattern = allowTeam
      ? /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\/[A-Za-z0-9][A-Za-z0-9_-]{0,38})?$/
      : /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
    if (!pattern.test(value)) {
      throw new ToolError('INVALID_ARGS', `${label}「${truncateText(value, 40)}」不是合法的 GitHub 用户 / 团队名。`);
    }
    return value;
  });
}

function optionalMilestone(args) {
  const raw = optionalStringArg(args, 'milestone', '里程碑名称');
  if (raw === undefined) return undefined;
  return requireShortText(raw, 'milestone', { maxLength: 100 });
}

function parseStatusArg(args) {
  const status = optionalStringArg(args, 'status', '运行状态过滤');
  if (status === undefined) return undefined;
  if (!/^[a-z_]{1,32}$/.test(status)) {
    throw new ToolError(
      'INVALID_ARGS',
      '参数 status 取值如 queued / in_progress / completed / success / failure / cancelled 等小写状态名。',
    );
  }
  return status;
}

/** 取 gh 输出里的第一个 https URL（创建类命令通常打印 URL）。 */
function firstUrl(output) {
  const match = String(output ?? '').match(/https?:\/\/\S+/);
  return match === null ? null : match[0];
}

/** 格式化 `gh api` 的返回：JSON 逐字符串脱敏后压缩返回；过大时给 _truncated 与预览。 */
function formatApiOutput(stdout, redact) {
  const trimmed = String(stdout ?? '').trim();
  if (trimmed === '') return JSON.stringify({ ok: true, empty: true });
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const trunc = truncateGhOutput(redact(trimmed), { label: '响应' });
    return JSON.stringify({ text: trunc.text, truncated: trunc.truncated });
  }
  const compact = JSON.stringify(redactValueDeep(parsed, redact));
  if (compact.length <= MAX_OUTPUT_CHARS) return compact;
  return JSON.stringify({
    _truncated: true,
    note: `响应过大（${compact.length} 字符），已截断；请用 query（per_page / page）或更精确的路径缩小范围。`,
    preview: compact.slice(0, 8000),
  });
}

function parseVersion(output) {
  const first = String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '');
  if (first === undefined) return { version: 'unknown', raw: '' };
  const match = first.match(/gh version\s+([^\s]+)/i);
  return { version: match === null ? 'unknown' : match[1], raw: first };
}

function compactUser(user) {
  if (!isRecord(user)) return null;
  return {
    login: user.login ?? null,
    id: user.id ?? null,
    name: user.name ?? null,
    type: user.type ?? null,
    company: user.company ?? null,
    location: user.location ?? null,
    blog: user.blog ?? null,
    url: user.html_url ?? null,
    public_repos: user.public_repos ?? null,
    followers: user.followers ?? null,
    following: user.following ?? null,
    created_at: user.created_at ?? null,
  };
}

/**
 * 创建工具清单。
 * @param {{
 *   connectionPrefix: string,
 *   redact: (text: string) => string,
 *   connectionInfo: () => Record<string, unknown>,
 *   ghPath: string | null,
 *   runner: import('./gh.mjs').GhRunner,
 * }} ctx
 */
export function createTools(ctx) {
  /** 序列化并脱敏后再截断：避免令牌被截断在 preview 边界、外层脱敏匹配不到完整片段。 */
  function safeJson(payload, options = {}) {
    return jsonResult(payload, { ...options, redact: ctx.redact });
  }

  /** 运行 gh 并解析 JSON 输出。 */
  async function ghJson(args, signal, options = {}) {
    const result = await ctx.runner.run(args, { signal, acceptExitCodes: options.acceptExitCodes });
    if (result.truncated) {
      return { truncated: true, data: undefined, preview: result.stdout };
    }
    const trimmed = result.stdout.trim();
    const secrets = ctx.secrets ?? [];
    const parse = () => {
      if (trimmed === '') {
        if (result.exitCode !== 0) {
          throw mapGhFailure({
            stderr: result.stderr,
            stdout: result.stdout,
            exitCode: result.exitCode,
            secrets,
          });
        }
        return null;
      }
      try {
        return JSON.parse(trimmed);
      } catch {
        if (result.exitCode !== 0) {
          throw mapGhFailure({
            stderr: result.stderr,
            stdout: result.stdout,
            exitCode: result.exitCode,
            secrets,
          });
        }
        throw new ToolError(
          'GH_OUTPUT_INVALID',
          `gh 返回的不是合法 JSON：${truncateText(ctx.redact(trimmed), 300)}`,
        );
      }
    };
    return { truncated: false, data: parse() };
  }

  function truncationPayload(preview) {
    return {
      _truncated: true,
      note: 'gh 输出超过大小上限，已截断；请用 limit、过滤条件或分页缩小返回范围。',
      preview: truncateText(ctx.redact(String(preview ?? '')), 8000),
    };
  }

  async function runText(args, signal, input) {
    const result = await ctx.runner.run(args, { signal, input });
    return {
      // 先脱敏再交给调用方截断（否则令牌可能被截断在输出边界，外层脱敏匹配不到完整片段）。
      stdout: ctx.redact(result.stdout),
      stderr: result.stderr,
      truncated: result.truncated,
    };
  }

  function writePayload(result, extra = {}) {
    const output = ctx.redact(String(result.stdout ?? '').trim());
    const payload = { ok: true, ...extra };
    if (output !== '') payload.output = truncateText(output, 4000);
    if (result.truncated) {
      payload._truncated = true;
      payload.note = '命令输出过长，已截断。';
    }
    const stderr = ctx.redact(String(result.stderr ?? '').trim());
    if (stderr !== '') payload.stderr = truncateText(stderr, 1500);
    return safeJson(payload);
  }

  /** 调用 gh api（只读 / 通用）：返回格式化文本字符串。 */
  async function ghApiRequest(signal, { method, path, query, body, paginate }) {
    const queryString = buildQueryString(query);
    const fullPath = queryString === '' ? path : `${path}?${queryString}`;
    const argv = ['api', '--method', method, fullPath];
    if (paginate === true) argv.push('--paginate');
    let input;
    if (body !== undefined) {
      if (method === 'GET') {
        throw new ToolError('INVALID_ARGS', 'GET 请求不能带 body；查询参数请放到 query 对象里。');
      }
      const serialized = JSON.stringify(body);
      if (serialized.length > 200_000) {
        throw new ToolError('INVALID_ARGS', 'body 过大（JSON 超过 200000 字符）；请拆分请求或改用其他方式。');
      }
      argv.push('--input', '-');
      input = serialized;
    }
    const result = await ctx.runner.run(argv, { signal, input });
    if (result.truncated) {
      return JSON.stringify(truncationPayload(result.stdout));
    }
    return formatApiOutput(result.stdout, ctx.redact);
  }

  const tools = [
    // ==== 只读工具 ====
    {
      name: 'get_github_context',
      description:
        '查看当前 GitHub 连接信息：备注、主机、脱敏令牌、gh 可执行文件与版本，并调用 GitHub API 返回当前令牌对应的用户身份与连通性。首次使用或多连接排障时先调用。',
      inputSchema: { type: 'object', properties: {} },
      annotations: READ,
      async run(runCtx, args, signal) {
        const versionResult = await runCtx.runner.run(['--version'], { signal });
        const ghVersion = parseVersion(versionResult.stdout);
        const payload = {
          connection: runCtx.connectionInfo(),
          gh: { path: runCtx.ghPath, version: ghVersion.version, raw: ghVersion.raw },
          authenticated: false,
          user: null,
          error: null,
        };
        try {
          const userResult = await runCtx.runner.run(['api', 'user'], { signal });
          const user = JSON.parse(userResult.stdout);
          payload.authenticated = true;
          payload.user = compactUser(user);
        } catch (error) {
          if (
            error instanceof ToolError &&
            (error.code === 'CANCELLED' || error.code === 'GH_TIMEOUT' || error.code === 'GH_NOT_FOUND')
          ) {
            throw error;
          }
          payload.error = {
            code: error instanceof ToolError ? error.code : 'UNKNOWN',
            message: errorText(error),
          };
        }
        return safeJson(payload);
      },
    },
    {
      name: 'get_repo',
      description: '查看单个 GitHub 仓库的详情（默认分支、可见性、星标、语言、权限等）。',
      inputSchema: {
        type: 'object',
        properties: { repo: REPO_PROP },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const res = await ghJson(['repo', 'view', repo.fullName, '--json', REPO_DETAIL_FIELDS], signal);
        return res.truncated ? safeJson(truncationPayload(res.preview)) : safeJson(res.data);
      },
    },
    {
      name: 'list_repos',
      description: '列出某个用户 / 组织（省略时默认当前令牌对应账号）可见的仓库，最多 100 条。',
      inputSchema: {
        type: 'object',
        properties: {
          owner: { type: 'string', description: '选填：用户名或组织名；省略时列出当前账号的仓库。' },
          limit: LIMIT_PROP,
        },
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const rawOwner = optionalStringArg(args, 'owner', '用户名或组织名');
        const owner = rawOwner === undefined ? undefined : parseOwner(rawOwner);
        const limit = optionalLimitArg(args);
        const argv = ['repo', 'list'];
        if (owner !== undefined) argv.push(owner);
        argv.push('--limit', String(limit), '--json', REPO_LIST_FIELDS);
        const res = await ghJson(argv, signal);
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({
          count: items.length,
          items,
          ...(items.length >= limit
            ? { hint: `已达 limit（${limit}）上限；可调大 limit（最多 100）或按 owner 缩小范围。` }
            : {}),
        });
      },
    },
    {
      name: 'search_repos',
      description: '按关键词搜索 GitHub 仓库（支持 GitHub 搜索语法，如 "language:typescript stars:>100"）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词或 GitHub 搜索语法。' },
          limit: LIMIT_PROP,
        },
        required: ['query'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const query = requireSearchQuery(args);
        const limit = optionalLimitArg(args);
        const res = await ghJson(
          ['search', 'repos', query, '--limit', String(limit), '--json', SEARCH_REPO_FIELDS],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({ count: items.length, items });
      },
    },
    {
      name: 'list_issues',
      description: '列出仓库的 Issue（可按状态、标签、指派人和搜索语法过滤），最多 100 条。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          state: { type: 'string', enum: ['open', 'closed', 'all'], description: '状态过滤（默认 open）。' },
          label: { type: 'string', description: '选填：按标签名过滤。' },
          assignee: { type: 'string', description: '选填：按指派人登录名过滤（可用 @me）。' },
          search: { type: 'string', description: '选填：GitHub Issue 搜索语法过滤。' },
          limit: LIMIT_PROP,
        },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const state = optionalEnumArg(args, 'state', 'Issue 状态', ['open', 'closed', 'all']) ?? 'open';
        const label = optionalStringArg(args, 'label', '标签');
        const assignee = optionalStringArg(args, 'assignee', '指派人');
        const searchRaw = optionalStringArg(args, 'search', '搜索语法');
        const search =
          searchRaw === undefined
            ? undefined
            : requireShortText(searchRaw, 'search', { maxLength: 256 });
        const limit = optionalLimitArg(args);
        const argv = ['issue', 'list', `--repo=${repo.fullName}`, `--state=${state}`];
        if (label !== undefined) {
          argv.push(`--label=${requireShortText(label, 'label', { maxLength: 100, allowComma: false })}`);
        }
        if (assignee !== undefined) {
          argv.push(`--assignee=${requireShortText(assignee, 'assignee', { maxLength: 100, allowComma: false })}`);
        }
        if (search !== undefined) argv.push(`--search=${search}`);
        argv.push('--limit', String(limit), '--json', ISSUE_LIST_FIELDS);
        const res = await ghJson(argv, signal);
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({
          count: items.length,
          items,
          ...(items.length >= limit ? { hint: `已达 limit（${limit}）上限；可调大 limit 或缩小过滤范围。` } : {}),
        });
      },
    },
    {
      name: 'get_issue',
      description: '查看单个 Issue 的详情（标题、正文、标签、指派人、评论等）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Issue 编号。' },
          include_comments: { type: 'boolean', description: '是否包含评论（默认 true）。' },
        },
        required: ['repo', 'number'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'Issue 编号', { maxDigits: 10 });
        const includeComments = optionalBoolArg(args, 'include_comments', '是否包含评论') ?? true;
        const fields = includeComments
          ? ISSUE_DETAIL_FIELDS
          : ISSUE_DETAIL_FIELDS.split(',')
              .filter((item) => item !== 'comments')
              .join(',');
        const res = await ghJson(
          ['issue', 'view', number, `--repo=${repo.fullName}`, '--json', fields],
          signal,
        );
        return res.truncated ? safeJson(truncationPayload(res.preview)) : safeJson(res.data);
      },
    },
    {
      name: 'search_issues',
      description: '跨仓库搜索 GitHub Issue（支持 GitHub 搜索语法，可限定 repo / state）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词或 GitHub 搜索语法。' },
          repo: { ...REPO_PROP, description: '选填：限定在某个仓库内搜索。' },
          state: { type: 'string', enum: ['open', 'closed'], description: '选填：状态过滤。' },
          limit: LIMIT_PROP,
        },
        required: ['query'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const query = requireSearchQuery(args);
        const repo = optionalRepoArg(args);
        const state = optionalEnumArg(args, 'state', 'Issue 状态', ['open', 'closed']);
        const limit = optionalLimitArg(args);
        const argv = ['search', 'issues', query, '--limit', String(limit), '--json', SEARCH_ISSUE_FIELDS];
        if (repo !== undefined) argv.push(`--repo=${repo.fullName}`);
        if (state !== undefined) argv.push(`--state=${state}`);
        const res = await ghJson(argv, signal);
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({ count: items.length, items });
      },
    },
    {
      name: 'list_prs',
      description: '列出仓库的 Pull Request（可按状态、base / head 分支过滤），最多 100 条。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          state: { type: 'string', enum: ['open', 'closed', 'merged', 'all'], description: '状态过滤（默认 open）。' },
          base: { type: 'string', description: '选填：按 base 分支过滤。' },
          head: { type: 'string', description: '选填：按 head 分支过滤。' },
          limit: LIMIT_PROP,
        },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const state = optionalEnumArg(args, 'state', 'PR 状态', ['open', 'closed', 'merged', 'all']) ?? 'open';
        const base = optionalStringArg(args, 'base', 'base 分支');
        const head = optionalStringArg(args, 'head', 'head 分支');
        const limit = optionalLimitArg(args);
        const argv = ['pr', 'list', `--repo=${repo.fullName}`, `--state=${state}`];
        if (base !== undefined) argv.push(`--base=${parseRefName(base, 'base')}`);
        if (head !== undefined) argv.push(`--head=${parseRefName(head, 'head')}`);
        argv.push('--limit', String(limit), '--json', PR_LIST_FIELDS);
        const res = await ghJson(argv, signal);
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({
          count: items.length,
          items,
          ...(items.length >= limit ? { hint: `已达 limit（${limit}）上限；可调大 limit 或缩小过滤范围。` } : {}),
        });
      },
    },
    {
      name: 'get_pr',
      description: '查看单个 Pull Request 的详情（标题、正文、状态、可合并性、变更统计、评论与评审等）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
        },
        required: ['repo', 'number'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const res = await ghJson(
          ['pr', 'view', number, `--repo=${repo.fullName}`, '--json', PR_DETAIL_FIELDS],
          signal,
        );
        return res.truncated ? safeJson(truncationPayload(res.preview)) : safeJson(res.data);
      },
    },
    {
      name: 'get_pr_files',
      description: '查看 Pull Request 变更的文件列表（路径、增删行数）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
          limit: { type: 'integer', description: '最多返回多少个文件（1–300，默认 100）。', minimum: 1, maximum: 300 },
        },
        required: ['repo', 'number'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const limit = optionalIntArg(args, 'limit', '文件数量上限', { min: 1, max: 300, fallback: 100 });
        const res = await ghJson(
          ['pr', 'view', number, `--repo=${repo.fullName}`, '--json', 'files'],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const files = Array.isArray(res.data?.files) ? res.data.files : [];
        const sliced = files.slice(0, limit);
        return safeJson({
          number: Number(number),
          total: files.length,
          files: sliced,
          ...(files.length > sliced.length ? { note: `仅返回前 ${limit} 个文件；可调大 limit（最多 300）。` } : {}),
        });
      },
    },
    {
      name: 'get_pr_checks',
      description: '查看 Pull Request 的检查 / 状态（CI、workflow 检查项及其状态与链接）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
        },
        required: ['repo', 'number'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        // gh pr checks 在检查失败 / 待处理时仍输出完整 JSON，但退出码为 1 / 8；需要视为成功。
        const res = await ghJson(
          ['pr', 'checks', number, `--repo=${repo.fullName}`, '--json', PR_CHECK_FIELDS],
          signal,
          { acceptExitCodes: [1, 8] },
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const checks = Array.isArray(res.data) ? res.data : [];
        return safeJson({ number: Number(number), count: checks.length, checks });
      },
    },
    {
      name: 'get_pr_diff',
      description: '查看 Pull Request 的 diff（只读；可只返回变更文件名）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
          name_only: { type: 'boolean', description: '选填：只返回变更文件名（默认 false）。' },
        },
        required: ['repo', 'number'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const nameOnly = optionalBoolArg(args, 'name_only', '是否只返回文件名') ?? false;
        const argv = ['pr', 'diff', number, `--repo=${repo.fullName}`, '--color=never'];
        if (nameOnly) argv.push('--name-only');
        const result = await runText(argv, signal);
        const trunc = truncateGhOutput(result.stdout, { maxChars: MAX_OUTPUT_CHARS - 2000, label: 'diff' });
        return safeJson({
          number: Number(number),
          name_only: nameOnly,
          truncated: result.truncated || trunc.truncated,
          diff: trunc.text,
        });
      },
    },
    {
      name: 'search_prs',
      description: '跨仓库搜索 GitHub Pull Request（支持 GitHub 搜索语法，可限定 repo）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词或 GitHub 搜索语法。' },
          repo: { ...REPO_PROP, description: '选填：限定在某个仓库内搜索。' },
          limit: LIMIT_PROP,
        },
        required: ['query'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const query = requireSearchQuery(args);
        const repo = optionalRepoArg(args);
        const limit = optionalLimitArg(args);
        const argv = ['search', 'prs', query, '--limit', String(limit), '--json', SEARCH_PR_FIELDS];
        if (repo !== undefined) argv.push(`--repo=${repo.fullName}`);
        const res = await ghJson(argv, signal);
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({ count: items.length, items });
      },
    },
    {
      name: 'search_code',
      description: '在 GitHub 上搜索代码（需要令牌具备 code 搜索权限；返回路径、仓库与代码片段）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '代码搜索关键词或 GitHub 搜索语法。' },
          limit: LIMIT_PROP,
        },
        required: ['query'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const query = requireSearchQuery(args);
        const limit = optionalLimitArg(args);
        const res = await ghJson(
          ['search', 'code', query, '--limit', String(limit), '--json', SEARCH_CODE_FIELDS],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({ count: items.length, items });
      },
    },
    {
      name: 'list_releases',
      description: '列出仓库的 Release（标签、名称、草稿 / 预发布 / 最新状态、发布时间）。',
      inputSchema: {
        type: 'object',
        properties: { repo: REPO_PROP, limit: LIMIT_PROP },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const limit = optionalLimitArg(args);
        const res = await ghJson(
          ['release', 'list', `--repo=${repo.fullName}`, '--limit', String(limit), '--json', RELEASE_LIST_FIELDS],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({ count: items.length, items });
      },
    },
    {
      name: 'get_release',
      description: '查看单个 Release 的详情（发布说明、作者、附件列表、目标提交等）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          tag: { type: 'string', description: 'Release 标签名（如 v1.2.3）。' },
        },
        required: ['repo', 'tag'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const tag = parseRefName(requireStringArg(args, 'tag', 'Release 标签'), 'tag');
        const res = await ghJson(
          ['release', 'view', tag, `--repo=${repo.fullName}`, '--json', RELEASE_DETAIL_FIELDS],
          signal,
        );
        return res.truncated ? safeJson(truncationPayload(res.preview)) : safeJson(res.data);
      },
    },
    {
      name: 'list_workflow_runs',
      description: '列出仓库的 Actions 工作流运行记录（可按 workflow、分支、状态过滤）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          workflow: { type: 'string', description: '选填：工作流名称、文件名（如 ci.yml）或 id。' },
          branch: { type: 'string', description: '选填：按分支过滤。' },
          status: {
            type: 'string',
            description: '选填：按状态过滤（queued / in_progress / completed / success / failure / cancelled 等）。',
          },
          limit: LIMIT_PROP,
        },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const workflowRaw = optionalStringArg(args, 'workflow', '工作流');
        const branchRaw = optionalStringArg(args, 'branch', '分支');
        const status = parseStatusArg(args);
        const limit = optionalLimitArg(args);
        const argv = ['run', 'list', `--repo=${repo.fullName}`];
        if (workflowRaw !== undefined) argv.push(`--workflow=${parseWorkflowRef(workflowRaw)}`);
        if (branchRaw !== undefined) argv.push(`--branch=${parseRefName(branchRaw, 'branch')}`);
        if (status !== undefined) argv.push(`--status=${status}`);
        argv.push('--limit', String(limit), '--json', RUN_LIST_FIELDS);
        const res = await ghJson(argv, signal);
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({ count: items.length, items });
      },
    },
    {
      name: 'get_workflow_execution',
      description: '查看单次 Actions 工作流运行（workflow run）的详情，包括状态、结论与 job 列表。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          run_id: { type: 'integer', description: '运行 ID（databaseId，可从 list_workflow_runs 获得）。' },
        },
        required: ['repo', 'run_id'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const runId = parseNumericId(args, 'run_id', '运行 ID');
        const res = await ghJson(
          ['run', 'view', runId, `--repo=${repo.fullName}`, '--json', RUN_DETAIL_FIELDS],
          signal,
        );
        return res.truncated ? safeJson(truncationPayload(res.preview)) : safeJson(res.data);
      },
    },
    {
      name: 'get_workflow_execution_logs',
      description: '获取 Actions 工作流运行的日志文本（可只看失败步骤）；日志较长会截断。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          run_id: { type: 'integer', description: '运行 ID。' },
          failed_only: { type: 'boolean', description: '选填：只返回失败步骤的日志（默认 false）。' },
        },
        required: ['repo', 'run_id'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const runId = parseNumericId(args, 'run_id', '运行 ID');
        const failedOnly = optionalBoolArg(args, 'failed_only', '是否只看失败日志') ?? false;
        const argv = ['run', 'view', runId, `--repo=${repo.fullName}`, failedOnly ? '--log-failed' : '--log'];
        const result = await runText(argv, signal);
        const trunc = truncateGhOutput(result.stdout, { maxChars: MAX_OUTPUT_CHARS - 2000, label: '日志' });
        return safeJson({
          run_id: Number(runId),
          failed_only: failedOnly,
          truncated: result.truncated || trunc.truncated,
          logs: trunc.text,
        });
      },
    },
    {
      name: 'list_workflows',
      description: '列出仓库的 Actions 工作流（id、名称、文件路径、启用状态）。',
      inputSchema: {
        type: 'object',
        properties: { repo: REPO_PROP },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const res = await ghJson(
          ['workflow', 'list', '--all', `--repo=${repo.fullName}`, '--json', WORKFLOW_LIST_FIELDS],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({ count: items.length, items });
      },
    },
    {
      name: 'list_branches',
      description: '列出仓库的分支（分页，每页最多 100 条）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          per_page: PER_PAGE_PROP,
          page: PAGE_PROP,
        },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const perPage = optionalIntArg(args, 'per_page', '每页条数', { min: 1, max: 100, fallback: DEFAULT_LIMIT });
        const page = optionalIntArg(args, 'page', '页码', { min: 1, max: 1000, fallback: 1 });
        const res = await ghJson(
          ['api', '--method', 'GET', `/repos/${repo.owner}/${repo.name}/branches?per_page=${perPage}&page=${page}`],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({
          repo: repo.fullName,
          page,
          per_page: perPage,
          count: items.length,
          items: items.map((item) => ({
            name: item?.name,
            protected: item?.protected === true,
            sha: item?.commit?.sha ?? null,
          })),
          ...(items.length >= perPage ? { next_page: page + 1 } : {}),
        });
      },
    },
    {
      name: 'list_commits',
      description: '列出仓库的提交记录（可按分支 / 标签 / SHA 过滤，分页）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          ref: { type: 'string', description: '选填：分支名、标签名或 SHA；省略用默认分支。' },
          per_page: PER_PAGE_PROP,
          page: PAGE_PROP,
        },
        required: ['repo'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const refRaw = optionalStringArg(args, 'ref', '分支 / 标签 / SHA');
        const ref = refRaw === undefined ? undefined : parseRefName(refRaw, 'ref');
        const perPage = optionalIntArg(args, 'per_page', '每页条数', { min: 1, max: 100, fallback: DEFAULT_LIMIT });
        const page = optionalIntArg(args, 'page', '页码', { min: 1, max: 1000, fallback: 1 });
        const query = new URLSearchParams({ per_page: String(perPage), page: String(page) });
        if (ref !== undefined) query.set('sha', ref);
        const res = await ghJson(
          ['api', '--method', 'GET', `/repos/${repo.owner}/${repo.name}/commits?${query.toString()}`],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const items = Array.isArray(res.data) ? res.data : [];
        return safeJson({
          repo: repo.fullName,
          page,
          per_page: perPage,
          count: items.length,
          items: items.map((item) => ({
            sha: item?.sha ?? null,
            message: String(item?.commit?.message ?? '').split(/\r?\n/)[0],
            author: item?.commit?.author?.name ?? null,
            date: item?.commit?.author?.date ?? null,
            url: item?.html_url ?? null,
          })),
          ...(items.length >= perPage ? { next_page: page + 1 } : {}),
        });
      },
    },
    {
      name: 'get_commit',
      description: '查看单个提交的详情（提交信息、作者、变更统计与文件列表）。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          sha: { type: 'string', description: '提交 SHA（4–40 位十六进制）。' },
        },
        required: ['repo', 'sha'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const sha = parseCommitSha(requireStringArg(args, 'sha', '提交 SHA'));
        const res = await ghJson(
          ['api', '--method', 'GET', `/repos/${repo.owner}/${repo.name}/commits/${sha}`],
          signal,
        );
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const data = res.data;
        const files = Array.isArray(data?.files) ? data.files : [];
        return safeJson({
          sha: data?.sha ?? null,
          message: data?.commit?.message ?? null,
          author: data?.commit?.author ?? null,
          committer: data?.commit?.committer ?? null,
          stats: data?.stats ?? null,
          files: files.map((file) => ({
            filename: file?.filename ?? null,
            status: file?.status ?? null,
            additions: file?.additions ?? null,
            deletions: file?.deletions ?? null,
            changes: file?.changes ?? null,
          })),
          url: data?.html_url ?? null,
        });
      },
    },
    {
      name: 'get_rate_limit',
      description: '查看当前令牌的 GitHub API 速率限制（core / search / graphql 等资源的剩余额度与重置时间）。',
      inputSchema: { type: 'object', properties: {} },
      annotations: READ,
      async run(runCtx, args, signal) {
        const res = await ghJson(['api', '--method', 'GET', '/rate_limit'], signal);
        if (res.truncated) return safeJson(truncationPayload(res.preview));
        const resources = res.data?.resources ?? {};
        const summary = {};
        for (const [key, value] of Object.entries(resources)) {
          if (!isRecord(value)) continue;
          summary[key] = {
            limit: value.limit ?? null,
            remaining: value.remaining ?? null,
            used: value.used ?? null,
            reset: typeof value.reset === 'number' ? new Date(value.reset * 1000).toISOString() : null,
          };
        }
        return safeJson({
          resources: summary,
          note: '以上为主速率限制；GitHub 还有未在此显示的次级限流（每分钟），触发时按 RATE_LIMITED 提示等待。',
        });
      },
    },
    {
      name: 'read_gh_api',
      description:
        '通用只读工具：用 GET 调用任意 GitHub REST API 路径（覆盖没有专用工具的查询能力，如 /repos/{owner}/{repo}/contents、/orgs/{org}/members）。目标主机由当前连接决定，不访问其他主机。',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'GitHub API 相对路径，如 /repos/octocat/hello-world/issues 或 /repos/{owner}/{repo}/contents；不要写完整 URL 或 ? 查询串。',
          },
          query: {
            type: 'object',
            description: '选填：查询参数对象，如 {"per_page": 30, "page": 1, "state": "open"}。',
            additionalProperties: true,
          },
          repo: { ...REPO_PROP, description: '选填：用于替换 path 里的 {owner}/{repo} 占位符。' },
          paginate: { type: 'boolean', description: '选填：是否自动翻页拉全量（返回可能很大，会被截断）。' },
        },
        required: ['path'],
      },
      annotations: READ,
      async run(runCtx, args, signal) {
        const repo = optionalRepoArg(args);
        const path = normalizeApiPath(args.path, repo);
        const query = optionalPlainObjectArg(args, 'query', '查询参数');
        const paginate = optionalBoolArg(args, 'paginate', '是否自动翻页') ?? false;
        return await ghApiRequest(signal, { method: 'GET', path, query, paginate });
      },
    },

    // ==== 写入工具 ====
    {
      name: 'create_issue',
      description:
        '在仓库里创建 Issue（标题、正文、可选标签 / 指派人 / 里程碑）。写入操作，调用前先向用户复述仓库与标题并取得同意。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          title: { type: 'string', description: 'Issue 标题。' },
          body: { type: 'string', description: '选填：Issue 正文（Markdown）。' },
          labels: { type: 'array', items: { type: 'string' }, description: '选填：标签名列表。' },
          assignees: { type: 'array', items: { type: 'string' }, description: '选填：指派人登录名列表（可用 @me）。' },
          milestone: { type: 'string', description: '选填：里程碑名称。' },
        },
        required: ['repo', 'title'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const title = normalizeTitle(args.title);
        const body = optionalContentArg(args, 'body', 'Issue 正文');
        const labels = parseLabels(optionalStringArrayArg(args, 'labels', '标签列表'), 'label');
        const assignees = parseLogins(optionalStringArrayArg(args, 'assignees', '指派人列表'), 'assignee');
        const milestone = optionalMilestone(args);
        const argv = [
          'issue',
          'create',
          `--repo=${repo.fullName}`,
          `--title=${title}`,
          '--body-file',
          '-',
        ];
        argv.push(...flagArgs('--label', labels));
        argv.push(...flagArgs('--assignee', assignees));
        if (milestone !== undefined) argv.push(`--milestone=${milestone}`);
        const result = await runText(argv, signal, body ?? '');
        const output = ctx.redact(result.stdout.trim());
        return writePayload({ ...result, stdout: output }, { repo: repo.fullName, title, url: firstUrl(output) });
      },
    },
    {
      name: 'edit_issue',
      description:
        '编辑已有 Issue 的标题、正文、标签、指派人与里程碑（至少提供一项改动）。写入操作，调用前先向用户确认对象与改动内容。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Issue 编号。' },
          title: { type: 'string', description: '选填：新标题。' },
          body: { type: 'string', description: '选填：新正文（Markdown）。' },
          add_labels: { type: 'array', items: { type: 'string' }, description: '选填：要添加的标签。' },
          remove_labels: { type: 'array', items: { type: 'string' }, description: '选填：要移除的标签。' },
          add_assignees: { type: 'array', items: { type: 'string' }, description: '选填：要添加的指派人。' },
          remove_assignees: { type: 'array', items: { type: 'string' }, description: '选填：要移除的指派人。' },
          milestone: { type: 'string', description: '选填：新的里程碑名称。' },
        },
        required: ['repo', 'number'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'Issue 编号', { maxDigits: 10 });
        const title = optionalStringArg(args, 'title', '新标题');
        const body = optionalContentArg(args, 'body', '新正文');
        const addLabels = parseLabels(optionalStringArrayArg(args, 'add_labels', '添加标签'), 'add_label');
        const removeLabels = parseLabels(optionalStringArrayArg(args, 'remove_labels', '移除标签'), 'remove_label');
        const addAssignees = parseLogins(optionalStringArrayArg(args, 'add_assignees', '添加指派人'), 'add_assignee');
        const removeAssignees = parseLogins(
          optionalStringArrayArg(args, 'remove_assignees', '移除指派人'),
          'remove_assignee',
        );
        const milestone = optionalMilestone(args);
        const hasListChange =
          addLabels.length + removeLabels.length + addAssignees.length + removeAssignees.length > 0;
        if (title === undefined && body === undefined && milestone === undefined && !hasListChange) {
          throw new ToolError(
            'INVALID_ARGS',
            '至少需要提供一项修改：title / body / milestone / add_labels / remove_labels / add_assignees / remove_assignees。',
          );
        }
        const argv = ['issue', 'edit', number, `--repo=${repo.fullName}`];
        if (title !== undefined) argv.push(`--title=${normalizeTitle(title)}`);
        if (body !== undefined) argv.push('--body-file', '-');
        argv.push(...flagArgs('--add-label', addLabels));
        argv.push(...flagArgs('--remove-label', removeLabels));
        argv.push(...flagArgs('--add-assignee', addAssignees));
        argv.push(...flagArgs('--remove-assignee', removeAssignees));
        if (milestone !== undefined) argv.push(`--milestone=${milestone}`);
        const result = await runText(argv, signal, body);
        const output = ctx.redact(result.stdout.trim());
        return writePayload({ ...result, stdout: output }, { repo: repo.fullName, number: Number(number) });
      },
    },
    {
      name: 'add_issue_comment',
      description: '在 Issue 下发表评论。写入操作，调用前先向用户确认对象与评论内容。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Issue 编号。' },
          body: { type: 'string', description: '评论正文（Markdown）。' },
        },
        required: ['repo', 'number', 'body'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'Issue 编号', { maxDigits: 10 });
        const body = requireContentArg(args, 'body', '评论正文');
        const result = await runText(
          ['issue', 'comment', number, `--repo=${repo.fullName}`, '--body-file', '-'],
          signal,
          body,
        );
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, number: Number(number), url: firstUrl(output) },
        );
      },
    },
    {
      name: 'create_pr',
      description:
        '在仓库里创建 Pull Request（需要 head 分支已存在于远端；base 省略时使用仓库默认分支）。写入操作，调用前先向用户确认标题、分支与正文。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          title: { type: 'string', description: 'PR 标题。' },
          head: { type: 'string', description: 'head 分支名（包含改动的分支）。' },
          base: { type: 'string', description: '选填：base 分支名（省略用仓库默认分支）。' },
          body: { type: 'string', description: '选填：PR 正文（Markdown）。' },
          draft: { type: 'boolean', description: '选填：是否创建为草稿 PR。' },
        },
        required: ['repo', 'title', 'head'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const title = normalizeTitle(args.title);
        const head = parseRefName(requireStringArg(args, 'head', 'head 分支'), 'head');
        const baseRaw = optionalStringArg(args, 'base', 'base 分支');
        const body = optionalContentArg(args, 'body', 'PR 正文');
        const draft = optionalBoolArg(args, 'draft', '是否草稿') ?? false;
        let base = baseRaw === undefined ? undefined : parseRefName(baseRaw, 'base');
        if (base === undefined) {
          const view = await ghJson(['repo', 'view', repo.fullName, '--json', 'defaultBranchRef'], signal);
          if (view.truncated) {
            throw new ToolError('GH_OUTPUT_INVALID', '读取仓库默认分支失败（输出过大），请显式传入 base 参数。');
          }
          const name = view.data?.defaultBranchRef?.name;
          if (typeof name !== 'string' || name === '') {
            throw new ToolError('INVALID_ARGS', '无法确定仓库默认分支；请显式传入 base 参数。');
          }
          base = name;
        }
        const argv = [
          'pr',
          'create',
          `--repo=${repo.fullName}`,
          `--title=${title}`,
          `--head=${head}`,
          `--base=${base}`,
          '--body-file',
          '-',
        ];
        if (draft) argv.push('--draft');
        const result = await runText(argv, signal, body ?? '');
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, head, base, draft, url: firstUrl(output) },
        );
      },
    },
    {
      name: 'edit_pr',
      description:
        '编辑 Pull Request 的标题、正文、base 分支、标签或评审人（至少提供一项改动）。写入操作，调用前先向用户确认改动内容。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
          title: { type: 'string', description: '选填：新标题。' },
          body: { type: 'string', description: '选填：新正文。' },
          base: { type: 'string', description: '选填：新的 base 分支。' },
          add_labels: { type: 'array', items: { type: 'string' }, description: '选填：要添加的标签。' },
          remove_labels: { type: 'array', items: { type: 'string' }, description: '选填：要移除的标签。' },
          add_reviewers: {
            type: 'array',
            items: { type: 'string' },
            description: '选填：要添加的评审人（登录名或 org/team）。',
          },
          remove_reviewers: { type: 'array', items: { type: 'string' }, description: '选填：要移除的评审人。' },
        },
        required: ['repo', 'number'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const title = optionalStringArg(args, 'title', '新标题');
        const body = optionalContentArg(args, 'body', '新正文');
        const baseRaw = optionalStringArg(args, 'base', '新 base 分支');
        const base = baseRaw === undefined ? undefined : parseRefName(baseRaw, 'base');
        const addLabels = parseLabels(optionalStringArrayArg(args, 'add_labels', '添加标签'), 'add_label');
        const removeLabels = parseLabels(optionalStringArrayArg(args, 'remove_labels', '移除标签'), 'remove_label');
        const addReviewers = parseLogins(
          optionalStringArrayArg(args, 'add_reviewers', '添加评审人'),
          'add_reviewer',
          { allowTeam: true },
        );
        const removeReviewers = parseLogins(
          optionalStringArrayArg(args, 'remove_reviewers', '移除评审人'),
          'remove_reviewer',
          { allowTeam: true },
        );
        const hasListChange =
          addLabels.length + removeLabels.length + addReviewers.length + removeReviewers.length > 0;
        if (title === undefined && body === undefined && base === undefined && !hasListChange) {
          throw new ToolError(
            'INVALID_ARGS',
            '至少需要提供一项修改：title / body / base / add_labels / remove_labels / add_reviewers / remove_reviewers。',
          );
        }
        const argv = ['pr', 'edit', number, `--repo=${repo.fullName}`];
        if (title !== undefined) argv.push(`--title=${normalizeTitle(title)}`);
        if (body !== undefined) argv.push('--body-file', '-');
        if (base !== undefined) argv.push(`--base=${base}`);
        argv.push(...flagArgs('--add-label', addLabels));
        argv.push(...flagArgs('--remove-label', removeLabels));
        argv.push(...flagArgs('--add-reviewer', addReviewers));
        argv.push(...flagArgs('--remove-reviewer', removeReviewers));
        const result = await runText(argv, signal, body);
        const output = ctx.redact(result.stdout.trim());
        return writePayload({ ...result, stdout: output }, { repo: repo.fullName, number: Number(number) });
      },
    },
    {
      name: 'add_pr_comment',
      description: '在 Pull Request 下发表评论。写入操作，调用前先向用户确认对象与评论内容。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
          body: { type: 'string', description: '评论正文（Markdown）。' },
        },
        required: ['repo', 'number', 'body'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const body = requireContentArg(args, 'body', '评论正文');
        const result = await runText(
          ['pr', 'comment', number, `--repo=${repo.fullName}`, '--body-file', '-'],
          signal,
          body,
        );
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, number: Number(number), url: firstUrl(output) },
        );
      },
    },
    {
      name: 'add_pr_review',
      description:
        '对 Pull Request 提交评审：approve（批准）、comment（评论）或 request_changes（要求修改）。写入操作，调用前先向用户确认评审结论与说明。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
          action: {
            type: 'string',
            enum: ['approve', 'comment', 'request_changes'],
            description: '评审动作。',
          },
          body: { type: 'string', description: '评审说明；comment / request_changes 时必填。' },
        },
        required: ['repo', 'number', 'action'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const action = requireEnumArg(args, 'action', '评审动作', ['approve', 'comment', 'request_changes']);
        const body = optionalContentArg(args, 'body', '评审说明');
        if ((action === 'comment' || action === 'request_changes') && (body === undefined || body.trim() === '')) {
          throw new ToolError('INVALID_ARGS', `action=${action} 时 body（评审说明）必填。`);
        }
        const actionFlag =
          action === 'approve' ? '--approve' : action === 'comment' ? '--comment' : '--request-changes';
        const argv = ['pr', 'review', number, `--repo=${repo.fullName}`, actionFlag];
        if (body !== undefined && body.trim() !== '') argv.push('--body-file', '-');
        const result = await runText(argv, signal, body);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, number: Number(number), action },
        );
      },
    },
    {
      name: 'create_release',
      description:
        '在仓库里创建 GitHub Release（标签不存在时会按 target / 默认分支创建标签）。写入操作，调用前先向用户确认标签、标题与说明。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          tag: { type: 'string', description: 'Release 标签名（如 v1.2.3）。' },
          title: { type: 'string', description: '选填：Release 标题。' },
          notes: { type: 'string', description: '选填：发布说明（Markdown）。' },
          target: { type: 'string', description: '选填：目标分支或提交 SHA（省略用默认分支）。' },
          draft: { type: 'boolean', description: '选填：是否保存为草稿。' },
          prerelease: { type: 'boolean', description: '选填：是否标记为预发布。' },
        },
        required: ['repo', 'tag'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const tag = parseRefName(requireStringArg(args, 'tag', 'Release 标签'), 'tag');
        const titleRaw = optionalStringArg(args, 'title', 'Release 标题');
        const title = titleRaw === undefined ? undefined : requireShortText(titleRaw, 'title', { maxLength: 200 });
        const notes = optionalContentArg(args, 'notes', '发布说明');
        const targetRaw = optionalStringArg(args, 'target', '目标分支或 SHA');
        const target = targetRaw === undefined ? undefined : parseRefName(targetRaw, 'target');
        const draft = optionalBoolArg(args, 'draft', '是否草稿') ?? false;
        const prerelease = optionalBoolArg(args, 'prerelease', '是否预发布') ?? false;
        const argv = ['release', 'create', tag, `--repo=${repo.fullName}`, '--notes-file', '-'];
        if (title !== undefined) argv.push(`--title=${title}`);
        if (target !== undefined) argv.push(`--target=${target}`);
        if (draft) argv.push('--draft');
        if (prerelease) argv.push('--prerelease');
        const result = await runText(argv, signal, notes ?? '');
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, tag, draft, prerelease, url: firstUrl(output) },
        );
      },
    },
    {
      name: 'edit_release',
      description:
        '编辑已有 Release 的标题、说明、草稿 / 预发布状态或目标（至少提供一项改动）。写入操作，调用前先向用户确认改动。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          tag: { type: 'string', description: 'Release 标签名。' },
          title: { type: 'string', description: '选填：新标题。' },
          notes: { type: 'string', description: '选填：新发布说明。' },
          draft: { type: 'boolean', description: '选填：是否保存为草稿（false 表示发布）。' },
          prerelease: { type: 'boolean', description: '选填：是否标记为预发布。' },
          target: { type: 'string', description: '选填：新的目标分支或提交 SHA。' },
        },
        required: ['repo', 'tag'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const tag = parseRefName(requireStringArg(args, 'tag', 'Release 标签'), 'tag');
        const titleRaw = optionalStringArg(args, 'title', 'Release 标题');
        const title = titleRaw === undefined ? undefined : requireShortText(titleRaw, 'title', { maxLength: 200 });
        const notes = optionalContentArg(args, 'notes', '发布说明');
        const draft = optionalBoolArg(args, 'draft', '是否草稿');
        const prerelease = optionalBoolArg(args, 'prerelease', '是否预发布');
        const targetRaw = optionalStringArg(args, 'target', '目标分支或 SHA');
        const target = targetRaw === undefined ? undefined : parseRefName(targetRaw, 'target');
        if (
          title === undefined &&
          notes === undefined &&
          draft === undefined &&
          prerelease === undefined &&
          target === undefined
        ) {
          throw new ToolError(
            'INVALID_ARGS',
            '至少需要提供一项修改：title / notes / draft / prerelease / target。',
          );
        }
        const argv = ['release', 'edit', tag, `--repo=${repo.fullName}`];
        if (title !== undefined) argv.push(`--title=${title}`);
        if (notes !== undefined) argv.push('--notes-file', '-');
        if (draft !== undefined) argv.push(`--draft=${draft}`);
        if (prerelease !== undefined) argv.push(`--prerelease=${prerelease}`);
        if (target !== undefined) argv.push(`--target=${target}`);
        const result = await runText(argv, signal, notes);
        const output = ctx.redact(result.stdout.trim());
        return writePayload({ ...result, stdout: output }, { repo: repo.fullName, tag });
      },
    },
    {
      name: 'trigger_workflow',
      description:
        '触发 GitHub Actions 工作流（workflow_dispatch）。需要指定 ref（分支或标签）；inputs 以 --raw-field 传递（不解释 @ 语法）。写入操作，调用前先向用户确认工作流、分支与输入参数。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          workflow: { type: 'string', description: '工作流名称、文件名（如 ci.yml）或工作流 id。' },
          ref: { type: 'string', description: '运行所在的分支或标签名。' },
          inputs: {
            type: 'object',
            description: '选填：workflow_dispatch 输入参数（键值对，值可为字符串 / 数字 / 布尔）。',
            additionalProperties: true,
          },
        },
        required: ['repo', 'workflow', 'ref'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const workflow = parseWorkflowRef(requireStringArg(args, 'workflow', '工作流'));
        const ref = parseRefName(requireStringArg(args, 'ref', '分支或标签'), 'ref');
        const inputsRaw = optionalPlainObjectArg(args, 'inputs', '工作流输入');
        const fields = [];
        if (inputsRaw !== undefined) {
          if (Object.keys(inputsRaw).length > 50) {
            throw new ToolError('INVALID_ARGS', 'inputs 最多 50 个键；请拆分触发。');
          }
          let totalLength = 0;
          for (const [key, value] of Object.entries(inputsRaw)) {
            if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)) {
              throw new ToolError('INVALID_ARGS', `inputs 的键「${truncateText(key, 40)}」不合法。`);
            }
            if (value === undefined || value === null) continue;
            let str;
            if (typeof value === 'string') str = value;
            else if (typeof value === 'number' && Number.isFinite(value)) str = String(value);
            else if (typeof value === 'boolean') str = value ? 'true' : 'false';
            else throw new ToolError('INVALID_ARGS', `inputs.${key} 只能是字符串、数字或布尔值。`);
            if (str.length > 2000) {
              throw new ToolError('INVALID_ARGS', `inputs.${key} 过长（最多 2000 字符）。`);
            }
            totalLength += key.length + str.length + 13; // `--raw-field=` + `key=value`
            if (totalLength > 8000) {
              throw new ToolError(
                'INVALID_ARGS',
                'inputs 拼接后的命令行参数过长（最多约 8000 字符）；请减少键数量或缩短取值。',
              );
            }
            fields.push(`${key}=${str}`);
          }
        }
        const argv = ['workflow', 'run', workflow, `--repo=${repo.fullName}`, `--ref=${ref}`];
        for (const field of fields) argv.push(`--raw-field=${field}`);
        const result = await runText(argv, signal);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, workflow, ref, inputs: fields },
        );
      },
    },
    {
      name: 'rerun_workflow_run',
      description: '重新运行一次 Actions 工作流运行（可只重跑失败的任务）。写入操作，调用前先向用户确认运行 ID。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          run_id: { type: 'integer', description: '运行 ID。' },
          failed_only: { type: 'boolean', description: '选填：只重跑失败任务（默认 false，重跑全部）。' },
        },
        required: ['repo', 'run_id'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const runId = parseNumericId(args, 'run_id', '运行 ID');
        const failedOnly = optionalBoolArg(args, 'failed_only', '是否只重跑失败任务') ?? false;
        const argv = ['run', 'rerun', runId, `--repo=${repo.fullName}`];
        if (failedOnly) argv.push('--failed');
        const result = await runText(argv, signal);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, run_id: Number(runId), failed_only: failedOnly },
        );
      },
    },
    {
      name: 'cancel_workflow_run',
      description: '取消正在运行或排队中的 Actions 工作流运行。写入操作，调用前先向用户确认运行 ID。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          run_id: { type: 'integer', description: '运行 ID。' },
        },
        required: ['repo', 'run_id'],
      },
      annotations: WRITE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const runId = parseNumericId(args, 'run_id', '运行 ID');
        const result = await runText(['run', 'cancel', runId, `--repo=${repo.fullName}`], signal);
        const output = ctx.redact(result.stdout.trim());
        return writePayload({ ...result, stdout: output }, { repo: repo.fullName, run_id: Number(runId) });
      },
    },

    // ==== 破坏性工具 ====
    {
      name: 'close_issue',
      description:
        '关闭 Issue（可选关闭原因与关闭评论）。破坏性操作，调用前必须向用户复述 Issue 编号与关闭原因并取得明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Issue 编号。' },
          reason: {
            type: 'string',
            enum: ['completed', 'not_planned', 'duplicate'],
            description: '选填：关闭原因。',
          },
          comment: { type: 'string', description: '选填：关闭时附带的评论。' },
        },
        required: ['repo', 'number'],
      },
      annotations: DESTRUCTIVE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'Issue 编号', { maxDigits: 10 });
        const reason = optionalEnumArg(args, 'reason', '关闭原因', ['completed', 'not_planned', 'duplicate']);
        const comment = optionalContentArg(args, 'comment', '关闭评论');
        const argv = ['issue', 'close', number, `--repo=${repo.fullName}`];
        if (reason !== undefined) {
          argv.push(`--reason=${reason === 'not_planned' ? 'not planned' : reason}`);
        }
        if (comment !== undefined && comment !== '') {
          if (comment.length > 5000) {
            throw new ToolError('INVALID_ARGS', 'comment 过长（最多 5000 字符）。');
          }
          argv.push(`--comment=${comment}`);
        }
        const result = await runText(argv, signal);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, number: Number(number), closed: true },
        );
      },
    },
    {
      name: 'delete_issue_comment',
      description:
        '删除一条 Issue / PR 评论（按评论 ID）。破坏性操作且不可恢复，调用前必须先向用户复述评论 ID 与所属仓库并取得明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          comment_id: { type: 'integer', description: '评论 ID（可从 API 或评论链接获得）。' },
        },
        required: ['repo', 'comment_id'],
      },
      annotations: DESTRUCTIVE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const commentId = parseNumericId(args, 'comment_id', '评论 ID');
        const result = await runText(
          ['api', '--method', 'DELETE', `/repos/${repo.owner}/${repo.name}/issues/comments/${commentId}`],
          signal,
        );
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, comment_id: Number(commentId), deleted: true },
        );
      },
    },
    {
      name: 'delete_branch',
      description:
        '删除远端分支。破坏性操作且不可恢复（未合并的提交可能丢失），调用前必须先向用户复述仓库与分支名并取得明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          branch: { type: 'string', description: '要删除的分支名（不含 refs/heads/ 前缀）。' },
        },
        required: ['repo', 'branch'],
      },
      annotations: DESTRUCTIVE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const branch = parseRefName(requireStringArg(args, 'branch', '分支名'), 'branch');
        const path = `/repos/${repo.owner}/${repo.name}/git/refs/heads/${encodeRefForPath(branch)}`;
        const result = await runText(['api', '--method', 'DELETE', path], signal);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, branch, deleted: true },
        );
      },
    },
    {
      name: 'delete_release',
      description:
        '删除 GitHub Release（可选同时删除对应标签）。破坏性操作且不可恢复，调用前必须先向用户复述标签与是否删除标签并取得明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          tag: { type: 'string', description: 'Release 标签名。' },
          cleanup_tag: { type: 'boolean', description: '选填：是否同时删除标签（默认 false）。' },
        },
        required: ['repo', 'tag'],
      },
      annotations: DESTRUCTIVE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const tag = parseRefName(requireStringArg(args, 'tag', 'Release 标签'), 'tag');
        const cleanupTag = optionalBoolArg(args, 'cleanup_tag', '是否同时删除标签') ?? false;
        const argv = ['release', 'delete', tag, `--repo=${repo.fullName}`, '--yes'];
        if (cleanupTag) argv.push('--cleanup-tag');
        const result = await runText(argv, signal);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, tag, cleanup_tag: cleanupTag, deleted: true },
        );
      },
    },
    {
      name: 'merge_pr',
      description:
        '合并 Pull Request（merge / squash / rebase；可选合并后删除分支或启用 auto-merge）。破坏性操作且难以撤销，调用前必须先向用户复述 PR 编号、合并方式与是否删分支并取得明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
          method: { type: 'string', enum: ['merge', 'squash', 'rebase'], description: '合并方式（默认 merge）。' },
          delete_branch: { type: 'boolean', description: '选填：合并后删除分支（默认 false）。' },
          auto: { type: 'boolean', description: '选填：启用 auto-merge，等检查通过后自动合并。' },
          subject: { type: 'string', description: '选填：合并提交主题。' },
          body: { type: 'string', description: '选填：合并提交正文。' },
        },
        required: ['repo', 'number'],
      },
      annotations: DESTRUCTIVE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const method = optionalEnumArg(args, 'method', '合并方式', ['merge', 'squash', 'rebase']) ?? 'merge';
        const deleteBranch = optionalBoolArg(args, 'delete_branch', '是否删除分支') ?? false;
        const auto = optionalBoolArg(args, 'auto', '是否 auto-merge') ?? false;
        const subjectRaw = optionalStringArg(args, 'subject', '合并主题');
        const subject =
          subjectRaw === undefined ? undefined : requireShortText(subjectRaw, 'subject', { maxLength: 200 });
        const body = optionalContentArg(args, 'body', '合并正文');
        const argv = ['pr', 'merge', number, `--repo=${repo.fullName}`, `--${method}`];
        if (deleteBranch) argv.push('--delete-branch');
        if (auto) argv.push('--auto');
        if (subject !== undefined) argv.push(`--subject=${subject}`);
        if (body !== undefined) argv.push('--body-file', '-');
        const result = await runText(argv, signal, body);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, number: Number(number), method, delete_branch: deleteBranch, auto },
        );
      },
    },
    {
      name: 'close_pr',
      description:
        '关闭 Pull Request（可选删除分支与关闭评论）。破坏性操作，调用前必须先向用户复述 PR 编号与影响并取得明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          repo: REPO_PROP,
          number: { type: 'integer', description: 'Pull Request 编号。' },
          delete_branch: { type: 'boolean', description: '选填：是否同时删除分支（默认 false）。' },
          comment: { type: 'string', description: '选填：关闭时附带的评论。' },
        },
        required: ['repo', 'number'],
      },
      annotations: DESTRUCTIVE,
      async run(runCtx, args, signal) {
        const repo = requireRepoArg(args);
        const number = parseNumericId(args, 'number', 'PR 编号', { maxDigits: 10 });
        const deleteBranch = optionalBoolArg(args, 'delete_branch', '是否删除分支') ?? false;
        const comment = optionalContentArg(args, 'comment', '关闭评论');
        const argv = ['pr', 'close', number, `--repo=${repo.fullName}`];
        if (deleteBranch) argv.push('--delete-branch');
        if (comment !== undefined && comment !== '') {
          if (comment.length > 5000) {
            throw new ToolError('INVALID_ARGS', 'comment 过长（最多 5000 字符）。');
          }
          argv.push(`--comment=${comment}`);
        }
        const result = await runText(argv, signal);
        const output = ctx.redact(result.stdout.trim());
        return writePayload(
          { ...result, stdout: output },
          { repo: repo.fullName, number: Number(number), closed: true },
        );
      },
    },
    {
      name: 'call_gh_api',
      description:
        '通用接口工具（破坏性）：以任意 REST 方法（GET / POST / PUT / PATCH / DELETE）调用 GitHub API 路径，或执行 GraphQL 查询 / mutation。仅在用户明确要求时使用；调用前必须向用户复述请求目标与意图并取得明确同意。',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'REST 路径（与 method 搭配），如 /repos/octocat/hello-world/issues；不要写完整 URL 或 ? 查询串，支持 {owner}/{repo} 占位符（需同时传 repo）。',
          },
          method: {
            type: 'string',
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
            description: 'REST 方法（使用 path 时必填）。',
          },
          query: {
            type: 'object',
            description: '选填：查询参数对象（键值对，数组按同名重复参数发送）。',
            additionalProperties: true,
          },
          repo: { ...REPO_PROP, description: '选填：用于替换 path 里的 {owner}/{repo} 占位符。' },
          body: {
            type: 'object',
            description: '选填：REST 请求体 JSON 对象（GET 不允许带 body）。',
            additionalProperties: true,
          },
          graphql: {
            type: 'string',
            description: 'GraphQL 查询 / mutation 文本；提供时走 POST graphql，不能再传 path / method / query / body。',
          },
          variables: {
            type: 'object',
            description: '选填：GraphQL 变量对象（配合 graphql 使用）。',
            additionalProperties: true,
          },
        },
      },
      annotations: DESTRUCTIVE,
      async run(runCtx, args, signal) {
        const graphqlRaw = optionalStringArg(args, 'graphql', 'GraphQL 查询');
        const hasGraphql = graphqlRaw !== undefined;
        const hasPath = args.path !== undefined && args.path !== null;
        if (hasGraphql === hasPath) {
          throw new ToolError(
            'INVALID_ARGS',
            '必须且只能提供 graphql（GraphQL）或 path + method（REST）其中一种。',
          );
        }
        if (hasGraphql) {
          if (args.method !== undefined || args.body !== undefined || args.query !== undefined) {
            throw new ToolError('INVALID_ARGS', '使用 graphql 时不能同时传 method / body / query。');
          }
          const queryText = graphqlRaw;
          if (queryText.length > 100_000) {
            throw new ToolError('INVALID_ARGS', 'graphql 查询过长（最多 100000 字符）。');
          }
          const variables = optionalPlainObjectArg(args, 'variables', 'GraphQL 变量');
          const payload = { query: queryText };
          if (variables !== undefined) payload.variables = variables;
          const serialized = JSON.stringify(payload);
          if (serialized.length > 200_000) {
            throw new ToolError('INVALID_ARGS', 'GraphQL 请求过大（最多 200000 字符）。');
          }
          const result = await runCtx.runner.run(['api', 'graphql', '--input', '-'], {
            signal,
            input: serialized,
          });
          if (result.truncated) return JSON.stringify(truncationPayload(result.stdout));
          return formatApiOutput(result.stdout, ctx.redact);
        }
        const methodRaw = args.method;
        if (typeof methodRaw !== 'string' || methodRaw.trim() === '') {
          throw new ToolError('INVALID_ARGS', '使用 path 时必须提供 method（GET / POST / PUT / PATCH / DELETE）。');
        }
        const method = requireEnumArg(args, 'method', 'REST 方法', ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
        const repo = optionalRepoArg(args);
        const path = normalizeApiPath(args.path, repo);
        const query = optionalPlainObjectArg(args, 'query', '查询参数');
        const body = optionalPlainObjectArg(args, 'body', '请求体');
        return await ghApiRequest(signal, { method, path, query, body, paginate: false });
      },
    },
  ];

  return tools;
}
