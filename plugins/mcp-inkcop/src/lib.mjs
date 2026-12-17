/**
 * InkCop 连接插件的纯函数工具：配置校验、脱敏、只读白名单、工具镜像计划。
 *
 * 本文件不发起网络请求，便于单元测试。代理进程只使用 Node 内置模块。
 */

export const SERVER_NAME = 'inkcop';
export const GENERIC_READ_TOOL = 'read_inkcop_tools';
export const GENERIC_CALL_TOOL = 'call_inkcop_tool';
export const GENERIC_TOOL_NAMES = Object.freeze([GENERIC_READ_TOOL, GENERIC_CALL_TOOL]);
const GENERIC_TOOL_SET = new Set(GENERIC_TOOL_NAMES);

/** 上游直出工具上限（62）+ 2 个通用工具 = 宿主单 server 硬上限 64。 */
export const MIRRORED_TOOL_LIMIT = 62;
export const TOTAL_TOOL_LIMIT = 64;

/**
 * 宿主注册名 = `mcp_${serverId}_${toolName}`，serverId 为 `plg_` + 12 位十六进制
 * （{pluginId}#{instanceId} 的 sha256 前缀）。前缀样本 `mcp_plg_0123456789ab_` 共 21 字符，
 * 宿主总长截到 64，因此工具名 ≤ 43 字符才能原样注册。
 */
export const HOST_TOOL_NAME_PREFIX_SAMPLE = 'mcp_plg_0123456789ab_';
export const HOST_TOOL_NAME_MAX = 64;
export const MAX_DIRECT_TOOL_NAME_LENGTH =
  HOST_TOOL_NAME_MAX - HOST_TOOL_NAME_PREFIX_SAMPLE.length;

/**
 * 只读工具白名单（2026-12-17 对照 InkCop 仓库 /Users/pengfeilee/www/inkcop 逐条核实）。
 *
 * InkCop 的 `tools/list` 目前不返回 `annotations`，插件侧只对下列确认为只读的工具注入
 * `readOnlyHint: true`；名单外工具一律显式注入 `readOnlyHint: false`（宿主按取严处理，
 * 避免名字以 get/list/search 开头但实际有副作用的工具被宿主按名字判为只读）。
 * 依据：各 handler 的 schema 名称与实现（只查询数据库 / 只读编辑器状态 / 检索），
 * 不写入文档、知识库、记忆、技能或配置。无法核实的（如 deep_search_document_threads
 * 会拉起子任务、poster_render_html 可能落盘、get_current_library 首次会写当前库默认值）
 * 一律不列入。
 */
export const READ_ONLY_TOOL_NAMES = Object.freeze([
  // file：只读查询（readDocumentHandler / largeDocumentReaderHandler 只读文档与缓存）
  'list_libraries', // app/src/llm/tools/handlers/file/listLibrariesHandler.ts:55
  'get_file_tree', // app/src/llm/tools/handlers/file/getFileTreeHandler.ts:225
  'search_folders', // app/src/llm/tools/handlers/file/searchFoldersHandler.ts:132
  'search_documents', // app/src/llm/tools/handlers/file/searchDocumentsHandler.ts:117
  'read_document', // app/src/llm/tools/handlers/file/readDocumentHandler.ts:270
  'large_document_reader', // app/src/llm/tools/handlers/file/largeDocumentReaderHandler.ts:133

  // editor：只读编辑器状态 / 修订 / 节点
  'search_text', // app/src/llm/tools/handlers/editor/searchTextHandler.ts:35
  'get_document_info', // app/src/llm/tools/handlers/editor/getDocumentInfoHandler.ts:38
  'has_pending_changes', // app/src/llm/tools/handlers/editor/hasPendingChangesHandler.ts:36（isDocModifying:false）
  'list_document_revisions', // app/src/llm/tools/handlers/editor/listDocumentRevisionsHandler.ts:40
  'list_document_nodes', // app/src/llm/tools/handlers/editor/listDocumentNodesHandler.ts:35
  'list_surrounding_nodes', // app/src/llm/tools/handlers/editor/listSurroundingNodesHandler.ts:38
  'read_node', // app/src/llm/tools/handlers/editor/readNodeHandler.ts:35
  'list_citations', // app/src/llm/tools/handlers/editor/listCitationsHandler.ts:39

  // knowledge：检索 / 读取（reader 只调用 knowledgeApi 读取接口；candidate_entity_finder 只写会话级内存白名单）
  'search_knowledge', // app/src/llm/tools/handlers/knowledgeBase/searchKnowledgeHandler.ts:870
  'search_knowledge_by_title', // app/src/llm/tools/handlers/knowledgeBase/searchKnowledgeByTitleHandler.ts:182
  'get_knowledge_document', // app/src/llm/tools/handlers/knowledgeBase/getKnowledgeDocumentHandler.ts:188
  'get_knowledge_bases_blueprint', // app/src/llm/tools/handlers/knowledgeBase/getKnowledgeBasesBlueprintHandler.ts:99
  'get_folder_contents', // app/src/llm/tools/handlers/knowledgeBase/getFolderContentsHandler.ts:122
  'base_data_reader', // app/src/llm/tools/handlers/knowledgeBase/baseDataReaderHandler.ts:85（getLiteratureBaseData）
  'index_data_reader', // app/src/llm/tools/handlers/knowledgeBase/indexDataReaderHandler.ts:84（getLiteratureIndexData）
  'candidate_entity_finder', // app/src/llm/tools/handlers/knowledgeBase/candidateEntityFinderHandler.ts:205（只读查询）
  'research_atom_reader', // app/src/llm/tools/handlers/knowledgeBase/researchAtomReaderHandler.ts:78（listResearchAtoms）
  'check_knowledge_document_import_status', // app/src/llm/tools/handlers/knowledgeBase/checkKnowledgeDocumentImportStatusHandler.ts:59

  // paper：检索 / 读取
  'search_papers', // app/src/llm/tools/handlers/paper/searchPapersHandler.ts:164
  'get_paper_fulltext', // app/src/llm/tools/handlers/paper/getPaperFulltextHandler.ts:81
  'sciverse_semantic_search', // app/src/llm/tools/handlers/paper/sciverseSemanticSearchHandler.ts:41（toolMeta.ts:58 search）
  'sciverse_read_content', // app/src/llm/tools/handlers/paper/sciverseReadContentHandler.ts:43（toolMeta.ts:59 read）
  'sciverse_get_paper_relations', // app/src/llm/tools/handlers/paper/sciverseGetPaperRelationsHandler.ts:46（toolMeta.ts:60 read）

  // ppt：只读读取已生成页面 / 规格（写入类 ppt_write_* / ppt_submit_* / ppt_update_* 不列入）
  'ppt_get_spec_lock', // app/src/llm/tools/handlers/ppt/pptHandlers.ts:126
  'ppt_get_svg_page', // app/src/llm/tools/handlers/ppt/pptHandlers.ts:298
  'ppt_get_plan_page', // app/src/llm/tools/handlers/ppt/pptHandlers.ts:485
  'ppt_get_presentation', // app/src/llm/tools/handlers/ppt/pptEditHandlers.ts:41（只读 getPresentation / getPptPages）

  // web：只读页面内容 / 搜索 / 抓取（browser_click / browser_evaluate 等不列入）
  'browser_get_content', // app/src/llm/tools/handlers/web/browserGetContentHandler.ts:39（isDocModifying:false）
  'browser_screenshot', // app/src/llm/tools/handlers/web/browserScreenshotHandler.ts:68（只生成截图文件，不改文档）
  'browser_list_profiles', // app/src/llm/tools/handlers/web/browserListProfilesHandler.ts:52
  'web_search', // app/src/llm/tools/handlers/web/webSearchHandler.ts:34（toolMeta.ts:53 search）
  'web_fetch', // app/src/llm/tools/handlers/web/webFetchHandler.ts:122（toolMeta.ts:47 read）

  // todo / skills / conversation / agent / memories / helper / poster
  'todo_read', // app/src/llm/tools/handlers/todo/todoReadHandler.ts:79（isDocModifying:false）
  'get_skills_list', // app/src/llm/tools/handlers/skills/getSkillsListHandler.ts:59
  'read_skills', // app/src/llm/tools/handlers/skills/readSkillsHandler.ts:170（isDocModifying=false；用量计数异步上报）
  'get_references_list', // app/src/llm/tools/handlers/skills/getReferencesListHandler.ts:65
  'get_references', // app/src/llm/tools/handlers/skills/getReferencesHandler.ts:121
  'use_skill', // app/src/llm/tools/handlers/skills/useSkillHandler.ts:27（toolMeta.ts:190 渐进披露只读加载）
  'list_tools', // app/src/llm/tools/handlers/conversation/listToolsHandler.ts:51（isDocModifying:false）
  'get_conversation_history', // app/src/llm/tools/handlers/conversation/getConversationHistoryHandler.ts:72
  'get_thread_detail', // app/src/llm/tools/handlers/conversation/getThreadDetailHandler.ts:56
  'get_pi_conversation_history', // app/src/llm/tools/handlers/conversation/getPiConversationHistoryHandler.ts:85
  'list_agents', // app/src/llm/tools/handlers/agent/listAgentsHandler.ts:75
  'get_agents', // app/src/llm/tools/handlers/agent/getAgentsHandler.ts:162
  'search_memories', // app/src/llm/tools/handlers/memories/searchMemoriesHandler.ts:120
  'list_document_memories', // app/src/llm/tools/handlers/documentMemory/listDocumentMemoriesHandler.ts:23
  'get_inkcop_manual', // app/src/llm/tools/handlers/helper/getInkcopManualHandler.ts:98
  'poster_get_reference', // app/src/llm/tools/handlers/poster/posterHandlers.ts:93（只读参考资料）
]);

export const READ_ONLY_TOOL_SET = new Set(READ_ONLY_TOOL_NAMES);

/**
 * 只读白名单中会访问外部网络 / 外部检索服务的工具：额外注入 `openWorldHint: true`，
 * 让宿主在已接触不可信内容的会话里按外呼通道请求确认（宿主只对
 * `risk === 'read' && openWorldHint === true` 的自定义 MCP 只读工具走 egress 检查）。
 * 纯本地只读工具不标。
 */
export const OPEN_WORLD_TOOL_NAMES = Object.freeze([
  'web_search',
  'web_fetch',
  'sciverse_semantic_search',
  'sciverse_read_content',
  'sciverse_get_paper_relations',
  // 论文检索 / 全文抓取会访问 arXiv、PubMed 等外部服务（searchPapersHandler.ts:387-389、getPaperFulltextHandler.ts:15）。
  'search_papers',
  'get_paper_fulltext',
]);

export const OPEN_WORLD_TOOL_SET = new Set(OPEN_WORLD_TOOL_NAMES);

export const REDACTED = '[REDACTED]';

export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/** @param {unknown} value */
export function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

/** @param {unknown} error */
export function errorText(error) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/** @param {unknown} value @param {number} max */
export function truncateText(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

/**
 * 把密钥（访问令牌）的原文、URL 编码形态、JSON 转义形态统一替换为 [REDACTED]。
 * 用于工具输出、错误消息、工具描述等所有外显文本。
 * @param {unknown} input
 * @param {readonly string[]} secrets
 */
export function redactSecrets(input, secrets = []) {
  let out = String(input ?? '');
  for (const raw of secrets) {
    const secret = typeof raw === 'string' ? raw.trim() : '';
    if (secret === '') continue;
    const variants = new Set([
      secret,
      encodeURIComponent(secret),
      JSON.stringify(secret).slice(1, -1),
    ]);
    for (const variant of variants) {
      if (variant === '') continue;
      out = out.split(variant).join(REDACTED);
      const slashEscaped = variant.replace(/\//g, '\\/');
      if (slashEscaped !== variant) out = out.split(slashEscaped).join(REDACTED);
    }
  }
  return out;
}

/**
 * 递归脱敏任意 JSON 值（不改原对象）。
 * @param {unknown} value
 * @param {readonly string[]} secrets
 */
export function redactDeep(value, secrets = []) {
  if (typeof value === 'string') return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item, secrets);
    return out;
  }
  return value;
}

/**
 * 归一化接口地址：只接受本机回环（127.0.0.1 / localhost / [::1]，统一改写为 127.0.0.1），
 * 只接受 http / https，拒绝内嵌账号密码、查询串、片段与其它路径；空路径补 /mcp。
 * @param {unknown} raw
 * @returns {{ url: string, origin: string, host: string, pathname: string }}
 */
export function normalizeEndpoint(raw) {
  const input = String(raw ?? '').trim();
  if (input === '') {
    throw new ToolError(
      'NOT_CONFIGURED',
      '这个连接条目还没有填写接口地址。请让用户打开「扩展中心 → 已安装 → InkCop 连接 → 管理」编辑该条目，填入 InkCop 服务地址（如 http://127.0.0.1:45600/mcp）后再试。',
    );
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new ToolError(
      'ENDPOINT_INVALID',
      '接口地址格式不正确。应填写如 http://127.0.0.1:45600/mcp 的本机地址（请检查是否漏写 http:// 或端口）。',
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolError(
      'ENDPOINT_INVALID',
      '接口地址只支持 http 或 https，应填写如 http://127.0.0.1:45600/mcp。',
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolError(
      'ENDPOINT_INVALID',
      '接口地址不能包含账号或密码，请填写纯地址（如 http://127.0.0.1:45600/mcp）。',
    );
  }
  const host = url.hostname.toLowerCase();
  const isLoopback =
    host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (!isLoopback) {
    throw new ToolError(
      'ENDPOINT_INVALID',
      '接口地址必须是本机地址 127.0.0.1（如 http://127.0.0.1:45600/mcp）；InkCop 的服务只在本机监听。',
    );
  }
  if (url.search !== '' || url.hash !== '') {
    throw new ToolError(
      'ENDPOINT_INVALID',
      '接口地址不能带查询参数或 # 片段，请填到 /mcp 为止（如 http://127.0.0.1:45600/mcp）。',
    );
  }
  let pathname = url.pathname;
  if (pathname === '' || pathname === '/') pathname = '/mcp';
  if (pathname !== '/mcp' && !pathname.startsWith('/mcp/')) {
    throw new ToolError(
      'ENDPOINT_INVALID',
      '接口地址的路径应为 /mcp（如 http://127.0.0.1:45600/mcp）。',
    );
  }
  const normalized = new URL(url.toString());
  normalized.hostname = '127.0.0.1';
  normalized.pathname = pathname;
  normalized.search = '';
  normalized.hash = '';
  return {
    url: normalized.toString(),
    origin: normalized.origin,
    host: normalized.host,
    pathname,
  };
}

/**
 * 归一化访问令牌：去首尾空白，容错去掉粘贴进来的 `Bearer ` 前缀；空值报缺少令牌。
 * @param {unknown} raw
 */
export function normalizeToken(raw) {
  let value = String(raw ?? '').trim();
  if (/^bearer(?:\s+|$)/i.test(value)) value = value.replace(/^bearer(?:\s+|$)/i, '').trim();
  if (value === '') {
    throw new ToolError(
      'TOKEN_MISSING',
      '这个连接条目还没有填写访问令牌。请让用户打开「扩展中心 → 已安装 → InkCop 连接 → 管理」编辑该条目，填入 InkCop 服务允许的访问令牌后再试。',
    );
  }
  return value;
}

/**
 * 工具描述前缀（多连接时 Bot 据此确认目标）。不包含访问令牌。
 * @param {unknown} note
 * @param {{ host?: string } | undefined} endpointInfo
 * @param {{ configured?: boolean }} [options]
 */
export function buildConnectionPrefix(note, endpointInfo, options = {}) {
  if (options.configured === false) {
    return '当前连接：（尚未配置接口地址，请到「扩展中心 → 已安装 → InkCop 连接 → 管理」填写）。';
  }
  const cleanNote = String(note ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (cleanNote !== '') return `当前连接：${cleanNote}。`;
  const host = endpointInfo && typeof endpointInfo.host === 'string' ? endpointInfo.host : '';
  if (host !== '') return `当前连接：${host}（未填备注）。`;
  return '当前连接：（未填备注）。';
}

/**
 * 选取工具注解：上游注解只可用于收紧，不得放宽。
 * - 只读：`readOnlyHint: true` 只与插件白名单取交集；名单外工具一律显式 `false`，
 *   即使上游声明 `readOnlyHint: true` 或工具名以 get/list/search 开头。
 * - 上游 `readOnlyHint: false` / `destructiveHint: true` 会收紧白名单工具（置为显式非只读）。
 * - 外呼：白名单中的外呼工具与上游显式 `openWorldHint: true` 注入 `openWorldHint: true`；
 *   其余（含上游 `openWorldHint: false`、`destructiveHint: false`、`idempotentHint`）不透传。
 * @param {string} name
 * @param {unknown} upstreamAnnotations
 */
export function pickAnnotations(name, upstreamAnnotations) {
  const upstream = isPlainObject(upstreamAnnotations) ? upstreamAnnotations : null;
  const listedReadOnly = READ_ONLY_TOOL_SET.has(name);
  const upstreamTightened =
    upstream !== null &&
    (upstream.readOnlyHint === false || upstream.destructiveHint === true);
  /** @type {Record<string, boolean>} */
  const picked = {
    readOnlyHint: listedReadOnly && !upstreamTightened,
  };
  if (upstream !== null && upstream.destructiveHint === true) picked.destructiveHint = true;
  if (
    (listedReadOnly && OPEN_WORLD_TOOL_SET.has(name)) ||
    (upstream !== null && upstream.openWorldHint === true)
  ) {
    picked.openWorldHint = true;
  }
  return picked;
}

/**
 * 归一化工具的 inputSchema 为宿主可用的对象形态（并脱敏其中可能回显的令牌）。
 * @param {unknown} schema
 * @param {readonly string[]} secrets
 */
export function normalizeInputSchema(schema, secrets = []) {
  const source = isPlainObject(schema) ? schema : {};
  const redacted = redactDeep(source, secrets);
  const out = {
    ...redacted,
    type: 'object',
    properties: isPlainObject(redacted.properties) ? redacted.properties : {},
  };
  if (Array.isArray(redacted.required)) {
    const required = redacted.required.filter((item) => typeof item === 'string');
    if (required.length > 0) out.required = required;
    else delete out.required;
  } else {
    delete out.required;
  }
  return out;
}

/**
 * 根据上游工具列表生成：
 * - `listed`：全部合法工具（按上游顺序去重，带 readOnly/direct/描述/schema，给 read_inkcop_tools）；
 * - `mirrored`：最多 `limit` 个直接镜像给宿主的工具定义（name/description/inputSchema/annotations）。
 *
 * 直接镜像条件：名称 ≤43 字符且只含 [A-Za-z0-9_-]、不与两个通用工具重名、不重复。
 * 其余工具仍可通过 call_inkcop_tool 调用，并在 read_inkcop_tools 中列出。
 *
 * @param {unknown} upstreamTools
 * @param {{ prefix?: string, secrets?: readonly string[], limit?: number }} [options]
 */
export function buildToolPlan(upstreamTools, options = {}) {
  const prefix = typeof options.prefix === 'string' ? options.prefix : '';
  const secrets = Array.isArray(options.secrets) ? options.secrets : [];
  const limit =
    typeof options.limit === 'number' && options.limit >= 0 ? options.limit : MIRRORED_TOOL_LIMIT;
  const list = Array.isArray(upstreamTools) ? upstreamTools : [];
  const seen = new Set();
  const usedHostKeys = new Set();
  const listed = [];
  const mirrored = [];
  let directCount = 0;

  for (const raw of list) {
    if (!isPlainObject(raw)) continue;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (name === '' || seen.has(name)) continue;
    seen.add(name);

    const rawDescription = typeof raw.description === 'string' ? raw.description : '';
    const description = redactSecrets(rawDescription.trim(), secrets);
    const annotations = pickAnnotations(name, raw.annotations);
    const readOnly = annotations?.readOnlyHint === true;
    const inputSchema = normalizeInputSchema(raw.inputSchema, secrets);

    const eligibleName =
      name.length <= MAX_DIRECT_TOOL_NAME_LENGTH &&
      /^[A-Za-z0-9_-]+$/.test(name) &&
      !GENERIC_TOOL_SET.has(name);
    const hostKey = eligibleName ? `${HOST_TOOL_NAME_PREFIX_SAMPLE}${name}` : null;
    const canMirror =
      eligibleName && !usedHostKeys.has(hostKey) && directCount < limit;

    let direct = false;
    if (canMirror) {
      direct = true;
      directCount += 1;
      usedHostKeys.add(hostKey);
      const definition = {
        name,
        description: prefix + (description === '' ? '（该工具没有说明）' : description),
        inputSchema,
      };
      if (annotations !== undefined) definition.annotations = annotations;
      mirrored.push(definition);
    }

    listed.push({
      name,
      description,
      readOnly,
      direct,
      inputSchema,
      annotations,
    });
  }

  return { total: listed.length, listed, mirrored, directCount };
}

/**
 * 统一清洗工具调用结果：只保留 content + isError，并对全部文本递归脱敏。
 * @param {{ content?: unknown, isError?: unknown }} result
 * @param {readonly string[]} secrets
 */
export function sanitizeToolResult(result, secrets = []) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return {
    content: redactDeep(content, secrets),
    isError: result?.isError === true,
  };
}
