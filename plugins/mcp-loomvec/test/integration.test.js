import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
// M：每次运行用唯一的临时目录，启动时执行该目录下的 server.mjs，结束后清理。
const buildDir = await mkdtemp(path.join(tmpdir(), 'kepcup-mcp-loomvec-build-'));
const serverPath = path.join(buildDir, 'server.mjs');
after(() => rm(buildDir, { recursive: true, force: true }));

// 每次都按当前源码重建（没有第三方依赖，很快），避免命中旧 bundle。
try {
  execFileSync(
    process.execPath,
    [path.join(pluginDir, 'build.mjs'), '--no-zip', '--build-dir', buildDir],
    { stdio: 'inherit' },
  );
} catch (error) {
  await rm(buildDir, { recursive: true, force: true });
  throw error;
}

const requireFromCore = createRequire(path.join(repoRoot, 'packages', 'core', 'package.json'));
const { Client } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/index.js')).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href
);
const { classifyRiskDetailed } = await import(
  pathToFileURL(path.join(repoRoot, 'packages', 'shared', 'dist', 'policy', 'risk.js')).href
);

const KEY_A = 'lv_test_key_AAAAAAAAAAAA_1234';
const KEY_B = 'lv_test_key_BBBBBBBBBBBB_5678';

const EXPECTED_TOOLS = {
  read: [
    'get_connection_context',
    'list_spaces',
    'get_space',
    'get_space_usage',
    'get_extraction_profiles',
    'get_space_taxonomy',
    'list_folders',
    'list_assets',
    'get_asset',
    'get_asset_preview',
    'list_asset_jobs',
    'list_asset_units',
    'search_knowledge',
    'get_graph_stats',
    'list_graph_entities',
    'list_graph_merges',
    'list_knowledge_bases',
    'list_knowledge_base_members',
    'list_space_members',
    'get_review_queue',
    'list_notifications',
    'list_public_spaces',
    'get_asset_playback',
    'read_loomvec_api',
  ],
  write: [
    'create_space',
    'update_space',
    'create_folder',
    'rename_folder',
    'move_folder',
    'copy_folder',
    'create_text_asset',
    'upload_local_file_asset',
    'update_asset',
    'copy_asset',
    'auto_rename_asset',
    'retry_asset',
    'create_unit',
    'update_unit',
    'run_graph_merge',
    'create_knowledge_base',
    'update_knowledge_base',
    'confirm_knowledge_base',
    'merge_knowledge_bases',
    'set_knowledge_base_member',
    'add_space_member',
    'change_member_role',
    'review_asset',
    'link_public_space',
    'mark_notifications_read',
  ],
  destructive: [
    'call_loomvec_api',
    'rollback_graph_merge',
    'remove_knowledge_base_member',
    'delete_asset',
    'delete_folder',
    'delete_space',
    'delete_units',
    'rebuild_space_graph',
    'delete_knowledge_base',
    'remove_space_member',
  ],
};

const SPACE_1 = {
  id: 'sp-1',
  name: '研发知识库',
  slug: 'rd-kb',
  space_type: 'shared',
  description: '团队共享空间',
  my_role: 'owner',
  owner_id: 'u1',
  member_count: 3,
  quota_file_count: 100,
  quota_storage_bytes: 1048576,
  review_required: false,
  embedding_model: 'text-embedding-v4',
  chunk_strategy: 'structural',
  chunk_preset: 'balanced',
  extraction_profile: 'general',
  extraction_profile_valid: true,
  graph_extraction: 'on',
  created_at: '2026-12-01T00:00:00Z',
};

function asset(id, name) {
  return {
    id,
    space_id: 'sp-1',
    name,
    mime_type: 'application/pdf',
    ext: '.pdf',
    size_bytes: 2048,
    status: 'ready',
    status_reason: null,
    review_status: null,
    is_image: false,
    page_count: 3,
    checksum: 'abc123',
    folder_id: null,
    paper: null,
    created_at: '2026-12-01T00:00:00Z',
    created_by: 'u1',
  };
}

async function startMock() {
  const state = {
    baseUrl: '',
    requests: [],
    tenantKey: false,
    failOnce: new Map(),
    uploads: [],
    rejectKeys: false,
    uploadUrlOverride: null,
    redirects: new Map(),
  };
  const pending = new Set();

  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = request.method ?? '';
      const headers = {};
      for (const [key, value] of Object.entries(request.headers)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value ?? '');
      }
      let body = null;
      let bodyText = '';
      if (raw.length > 0) {
        bodyText = raw.toString('utf8');
        try {
          body = JSON.parse(bodyText);
        } catch {
          body = null;
        }
      }
      const record = {
        method,
        pathname,
        search: url.search,
        query: Object.fromEntries(url.searchParams),
        headers,
        body,
        bodyText,
        rawLength: raw.length,
      };
      state.requests.push(record);

      const sendJson = (status, payload) => {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        response.end(payload === undefined ? '' : JSON.stringify(payload));
      };
      const sendEmpty = (status) => {
        response.writeHead(status);
        response.end();
      };
      const sendText = (status, text, contentType) => {
        response.writeHead(status, { 'content-type': contentType });
        response.end(text);
      };

      // 预签名直传目标（对象存储）：不要求 x-api-key。
      if (pathname.startsWith('/upload-bucket/')) {
        state.uploads.push(record);
        if (method !== 'PUT') return sendEmpty(405);
        return sendEmpty(200);
      }

      // M2：可配置的 3xx 重定向路由（验证客户端不跟随重定向）。
      if (state.redirects.has(pathname)) {
        response.writeHead(307, { location: state.redirects.get(pathname) });
        response.end();
        return;
      }

      if (method === 'OPTIONS') return sendEmpty(204);

      const apiKey = headers['x-api-key'] ?? '';
      if (state.rejectKeys || (apiKey !== KEY_A && apiKey !== KEY_B)) {
        return sendJson(401, { code: 'unauthenticated', message: 'API Key 无效或已过期', details: {} });
      }

      const failureKey = method + ' ' + pathname;
      if (state.failOnce.has(failureKey)) {
        const injected = state.failOnce.get(failureKey);
        state.failOnce.delete(failureKey);
        return sendJson(injected.status, injected.body);
      }

      // --- 用户态接口 mock ---
      let m;
      if (method === 'GET' && pathname === '/api/v1/me') {
        if (state.tenantKey) {
          return sendJson(200, { user_id: 'apikey:tenant-1', username: 'tenant', tenant_id: 't1', roles: ['read'] });
        }
        return sendJson(200, {
          user_id: 'u1',
          username: 'alice',
          tenant_id: 't1',
          roles: ['read', 'write'],
          unread_notifications: 1,
          tenant_name: '测试租户',
        });
      }
      if (method === 'GET' && pathname === '/api/v1/spaces') {
        return sendJson(200, { items: [SPACE_1, { ...SPACE_1, id: 'sp-2', name: '个人空间', space_type: 'personal' }] });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces') {
        return sendJson(201, { ...SPACE_1, id: 'sp-new', name: body?.name ?? '', space_type: body?.space_type ?? 'shared' });
      }
      if (method === 'GET' && pathname === '/api/v1/extraction-profiles') {
        return sendJson(200, {
          default: 'general',
          items: [{ key: 'general', label: '通用', description: '通用领域', entity_types: [{ type: 'person', label: '人物' }], is_builtin: true }],
        });
      }
      if (method === 'GET' && (m = pathname.match(/^\/api\/v1\/spaces\/([^/]+)$/))) {
        return sendJson(200, { ...SPACE_1, id: decodeURIComponent(m[1]) });
      }
      if (method === 'PATCH' && (m = pathname.match(/^\/api\/v1\/spaces\/([^/]+)$/))) {
        return sendJson(200, { ...SPACE_1, id: decodeURIComponent(m[1]), ...(body ?? {}) });
      }
      if (method === 'DELETE' && pathname.match(/^\/api\/v1\/spaces\/[^/]+$/)) {
        return sendEmpty(204);
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/usage') {
        return sendJson(200, { space_id: 'sp-1', file_count: 3, storage_bytes: 6144, quota_file_count: 100, quota_storage_bytes: 1048576 });
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/categories') {
        return sendJson(200, [{ id: 'c1', name: '论文', parent_id: null }]);
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/tags') {
        return sendJson(200, [{ id: 't1', name: 'RAG', parent_id: null }]);
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/metadata-fields') {
        return sendJson(200, [{ id: 'mf1', key: 'year', name: '年份', field_type: 'number', required: false, options: null }]);
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/folders') {
        return sendJson(200, [{ id: 'f1', name: '论文', parent_id: null, space_id: 'sp-1', created_at: '2026-12-01T00:00:00Z', created_by: 'u1' }]);
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/folders') {
        return sendJson(201, { id: 'f-new', name: body?.name ?? '', parent_id: body?.parent_id ?? null, space_id: 'sp-1', created_at: '2026-12-01T00:00:00Z', created_by: 'u1' });
      }
      if (method === 'PATCH' && pathname === '/api/v1/folders/f1') {
        return sendJson(200, { id: 'f1', name: body?.name ?? '', parent_id: null, space_id: 'sp-1', created_at: '2026-12-01T00:00:00Z', created_by: 'u1' });
      }
      if (method === 'POST' && pathname === '/api/v1/folders/f1/move') {
        return sendJson(200, { id: 'f1', name: '论文', parent_id: body?.parent_id ?? null, space_id: 'sp-1', created_at: '2026-12-01T00:00:00Z', created_by: 'u1' });
      }
      if (method === 'POST' && pathname === '/api/v1/folders/f1/copy') {
        return sendJson(201, { id: 'f-copy', name: '论文（副本）', parent_id: body?.parent_id ?? null, space_id: 'sp-1', created_at: '2026-12-01T00:00:00Z', created_by: 'u1' });
      }
      if (method === 'DELETE' && pathname === '/api/v1/folders/f1') {
        return sendEmpty(204);
      }
      if (method === 'GET' && pathname === '/api/v1/assets') {
        const cursor = url.searchParams.get('cursor');
        return sendJson(200, {
          items: cursor === 'cur-2' ? [asset('a2', 'notes.md')] : [asset('a1', 'paper.pdf')],
          next_cursor: cursor === 'cur-2' ? null : 'cur-2',
        });
      }
      if (method === 'POST' && pathname === '/api/v1/assets') {
        return sendJson(201, { ...asset('a-new', body?.filename ?? 'upload.bin'), space_id: body?.space_id ?? null, folder_id: body?.folder_id ?? null });
      }
      if (method === 'POST' && pathname === '/api/v1/assets/text') {
        return sendJson(201, { ...asset('a-text', body?.name ?? 'text.md'), mime_type: 'text/markdown', ext: '.md', status: 'pending', space_id: body?.space_id ?? null, folder_id: body?.folder_id ?? null });
      }
      if (method === 'GET' && pathname === '/api/v1/assets/a1') {
        return sendJson(200, {
          ...asset('a1', 'paper.pdf'),
          chunk_method: 'structural',
          version_meta: { version: 1 },
          asset_meta: { source: 'upload' },
          tags: [{ id: 't1', name: 'RAG', parent_id: null }],
          category_id: 'c1',
          metadata: { year: 2025 },
          review_reason: null,
          renditions: [],
        });
      }
      if (method === 'PATCH' && pathname === '/api/v1/assets/a1') {
        return sendJson(200, { ...asset('a1', body?.name ?? 'paper.pdf'), ...(body ?? {}) });
      }
      if (method === 'DELETE' && pathname === '/api/v1/assets/a1') {
        return sendEmpty(204);
      }
      if (method === 'GET' && pathname === '/api/v1/assets/a1/preview') {
        return sendJson(200, { mode: 'markdown', content: '预览内容' + 'x'.repeat(5000), url: null, original_url: null, parsed_url: null, page_count: 3 });
      }
      if (method === 'GET' && pathname === '/api/v1/assets/a1/jobs') {
        return sendJson(200, [
          { id: 'j1', job_type: 'parse', status: 'succeeded', progress: 1, attempts: 1, error: null, job_meta: {}, started_at: '2026-12-01T00:00:00Z', finished_at: '2026-12-01T00:00:01Z' },
        ]);
      }
      if (method === 'GET' && pathname === '/api/v1/assets/a1/units') {
        return sendJson(200, {
          items: [{ id: 'u1', content: '分片内容' + 'y'.repeat(4000), char_count: 4004, chunk_method: 'structural', created_at: '2026-12-01T00:00:00Z', embed_model_version: 'v1', keywords: [], locator: {}, order_index: 0, title: '片 1', unit_type: 'text' }],
          total: 5,
        });
      }
      if (method === 'POST' && pathname === '/api/v1/assets/a1/units') {
        return sendJson(201, { id: 'u-new', content: body?.content ?? '', title: body?.title ?? null, keywords: body?.keywords ?? null, unit_type: body?.unit_type ?? 'text', char_count: 3, chunk_method: 'manual', created_at: '2026-12-01T00:00:00Z', embed_model_version: null, locator: {}, order_index: 9 });
      }
      if (method === 'PATCH' && pathname === '/api/v1/assets/a1/units/u1') {
        return sendJson(200, { id: 'u1', content: body?.content ?? '', title: body?.title ?? null, keywords: body?.keywords ?? [], unit_type: 'text', char_count: 5, chunk_method: 'manual', created_at: '2026-12-01T00:00:00Z', embed_model_version: null, locator: {}, order_index: 0 });
      }
      if (method === 'POST' && pathname === '/api/v1/assets/a1/units/bulk-delete') {
        return sendEmpty(204);
      }
      if (method === 'POST' && pathname === '/api/v1/assets/a1/copy') {
        return sendJson(201, asset('a-copy', 'paper (copy).pdf'));
      }
      if (method === 'POST' && pathname === '/api/v1/assets/a1/auto-rename') {
        return sendJson(200, { renamed: true, name: '自动命名.pdf', reason: '按标题' });
      }
      if (method === 'POST' && pathname === '/api/v1/assets/a1/retry') {
        return sendJson(202, { id: 'j2', job_type: body?.step ?? 'parse', status: 'pending', progress: 0, attempts: 0 });
      }
      if (method === 'POST' && pathname === '/api/v1/assets/a1/review') {
        return sendJson(200, { id: 'a1', name: 'paper.pdf', mime_type: 'application/pdf', size_bytes: 2048, status: 'ready', review_status: body?.action === 'approve' ? 'approved' : 'rejected', review_reason: body?.reason ?? null, created_by: 'u1', created_at: '2026-12-01T00:00:00Z' });
      }
      if (method === 'GET' && pathname === '/api/v1/assets/a1/playback') {
        return sendJson(200, { asset_id: 'a1', duration: 12.5, keyframes: [], mime_type: 'video/mp4', mode: 'native', progress: 1, url: 'https://cdn.example.com/a1.mp4' });
      }
      if (method === 'GET' && pathname === '/api/v1/assets/a1/subtitles') {
        return sendText(200, 'WEBVTT\n\n00:00.000 --> 00:01.000\n你好\n', 'text/vtt; charset=utf-8');
      }
      if (method === 'GET' && pathname === '/api/v1/assets/duplicate-check') {
        return sendJson(200, { exists: false, assets: [] });
      }
      if (method === 'POST' && pathname === '/api/v1/search') {
        return sendJson(200, {
          total: 2,
          items: [
            { unit_id: 'u1', asset_id: 'a1', asset_name: 'paper.pdf', space_id: 'sp-1', space_name: '研发知识库', space_slug: 'rd-kb', unit_type: 'text', title: '片 1', text: 'RAG 相关文本'.repeat(500), highlight: null, score: 0.91, scores: { dense: 0.9 }, locator: {}, graph_evidence: [], parent: null },
          ],
        });
      }
      if (method === 'POST' && pathname === '/api/v1/uploads') {
        const key = 'raw/sp-1/abc/' + (body?.filename ?? 'file');
        return sendJson(201, {
          key,
          upload_url:
            state.uploadUrlOverride ?? state.baseUrl + '/upload-bucket/' + key + '?X-Amz-Signature=sig',
          method: 'PUT',
          expires_in: 3600,
        });
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/graph/stats') {
        return sendJson(200, { entity_count: 10, edge_count: 20, merge_count: 1 });
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/graph/entities') {
        return sendJson(200, { total: 1, items: [{ entity_id: 'e1', entity_key: 'rag', name: 'RAG', type: 'concept', description: '检索增强生成', aliases: ['检索增强'], community_id: null, merged_into: null, created_at: null }] });
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/graph/merges') {
        return sendJson(200, { total: 1, items: [{ log_id: 'log1', winner_id: 'e1', loser_id: 'e2', status: 'applied', reason: 'similar', score: 0.95, created_by: 'u1', created_at: null, rolled_back_at: null, snapshot_names: {} }] });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/graph/merge/run') {
        return sendJson(200, { started: true });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/graph/merges/log1/rollback') {
        return sendJson(200, { rolled_back: true, log_id: 'log1' });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/graph/rebuild') {
        return sendJson(200, { started: true, reprocess_assets: body?.reprocess_assets });
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/knowledge-bases') {
        return sendJson(200, { items: [{ id: 'kb1', name: '基线知识库', parent_id: null, role: 'owner', status: 'active' }] });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/knowledge-bases') {
        return sendJson(201, { id: 'kb-new', name: body?.name ?? '', parent_id: body?.parent_id ?? null, role: 'owner', status: 'pending' });
      }
      if (method === 'PATCH' && pathname === '/api/v1/spaces/sp-1/knowledge-bases/kb1') {
        return sendJson(200, { id: 'kb1', name: body?.name ?? '基线知识库', parent_id: body?.parent_id ?? null, role: 'owner', status: 'active' });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/knowledge-bases/kb1/confirm') {
        return sendJson(200, { id: 'kb1', name: '基线知识库', parent_id: null, role: 'owner', status: 'active' });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/knowledge-bases/kb1/merge') {
        return sendJson(200, { id: 'kb1', name: '基线知识库', parent_id: null, role: 'owner', status: 'active' });
      }
      if (method === 'DELETE' && pathname === '/api/v1/spaces/sp-1/knowledge-bases/kb1') {
        return sendEmpty(204);
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/knowledge-bases/kb1/members') {
        return sendJson(200, { items: [{ user_id: 'u1', username: 'alice', display_name: 'Alice', role: 'owner' }] });
      }
      if (method === 'PUT' && pathname === '/api/v1/spaces/sp-1/knowledge-bases/kb1/members') {
        return sendJson(200, { user_id: 'u2', username: body?.username ?? '', display_name: 'Bob', role: body?.role ?? 'viewer' });
      }
      if (method === 'DELETE' && pathname === '/api/v1/spaces/sp-1/knowledge-bases/kb1/members/u2') {
        return sendEmpty(204);
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/members') {
        return sendJson(200, { items: [{ user_id: 'u1', username: 'alice', display_name: 'Alice', role: 'owner' }] });
      }
      if (method === 'POST' && pathname === '/api/v1/spaces/sp-1/members') {
        return sendJson(200, { user_id: 'u2', username: body?.username ?? '', display_name: 'Bob', role: body?.role ?? 'viewer' });
      }
      if (method === 'PATCH' && pathname === '/api/v1/spaces/sp-1/members/u2') {
        return sendJson(200, { user_id: 'u2', username: 'bob', display_name: 'Bob', role: body?.role ?? 'viewer' });
      }
      if (method === 'DELETE' && pathname === '/api/v1/spaces/sp-1/members/u2') {
        return sendEmpty(204);
      }
      if (method === 'GET' && pathname === '/api/v1/spaces/sp-1/review/queue') {
        return sendJson(200, { items: [{ id: 'a3', name: '待审.pdf', mime_type: 'application/pdf', size_bytes: 10, status: 'ready', review_status: 'pending_review', review_reason: null, created_by: 'u1', created_at: '2026-12-01T00:00:00Z' }] });
      }
      if (method === 'GET' && pathname === '/api/v1/notifications') {
        return sendJson(200, { items: [{ id: 'n1', title: '处理完成', type: 'asset_ready', payload: { asset_id: 'a1' }, read: false, created_at: '2026-12-01T00:00:00Z' }], unread_count: 1 });
      }
      if (method === 'POST' && pathname === '/api/v1/notifications/n1/read') {
        return sendJson(200, { id: 'n1', title: '处理完成', type: 'asset_ready', payload: {}, read: true, created_at: '2026-12-01T00:00:00Z' });
      }
      if (method === 'POST' && pathname === '/api/v1/notifications/read-all') {
        return sendEmpty(204);
      }
      if (method === 'GET' && pathname === '/api/v1/public-spaces') {
        return sendJson(200, { items: [{ id: 'ps-1', slug: 'public-kb', name: '公共知识库', description: null, created_at: null, linked: false }] });
      }
      if (method === 'PUT' && pathname === '/api/v1/public-spaces/ps-1/link') {
        return sendJson(200, { space_id: 'ps-1', linked: body?.linked ?? false });
      }
      // 通用工具会打的少数接口
      if (method === 'GET' && pathname === '/api/v1/agent/status') {
        return sendJson(200, { enabled: true, runtime_ok: true });
      }
      if (method === 'POST' && pathname === '/api/v1/agent/sessions') {
        return sendJson(201, { id: 's1', title: body?.title ?? null, created_at: '2026-12-01T00:00:00Z' });
      }
      if (method === 'GET' && pathname === '/api/v1/agent/sessions') {
        return sendJson(200, { items: [], total: 0 });
      }
      // S3：服务端回显 API Key，用于验证成功响应统一脱敏。
      if (method === 'GET' && pathname === '/api/v1/leak-key') {
        return sendJson(200, { ok: true, leaked: headers['x-api-key'], nested: { message: 'key=' + headers['x-api-key'] } });
      }
      // M2：普通接口重定向测试路由（实际重定向由 state.redirects 配置）。
      if (method === 'GET' && pathname === '/api/v1/redirect-me') {
        return sendJson(200, { ok: true });
      }
      if (pathname.startsWith('/api/v1/')) {
        return sendJson(200, { echo: true, method, path: pathname, query: Object.fromEntries(url.searchParams), body: body ?? null });
      }
      return sendJson(404, { code: 'not_found', message: 'mock 未实现 ' + method + ' ' + pathname });
    });
  });
  server.on('connection', (socket) => {
    pending.add(socket);
    socket.on('close', () => pending.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock server has no port');
  state.baseUrl = 'http://127.0.0.1:' + address.port;
  return {
    state,
    close: () =>
      new Promise((resolve, reject) => {
        for (const socket of pending) socket.destroy();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

function makeEnv(mock, overrides = {}) {
  const values = {
    LOOMVEC_NOTE: '测试库 A',
    LOOMVEC_BASE_URL: mock.state.baseUrl,
    LOOMVEC_API_KEY: KEY_A,
    ...overrides,
  };
  const merged = { ...process.env };
  for (const key of Object.keys(merged)) {
    if (key.startsWith('LOOMVEC_')) delete merged[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete merged[key];
    else merged[key] = String(value);
  }
  return merged;
}

async function connect(mock, overrides = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: makeEnv(mock, overrides),
  });
  const client = new Client({ name: 'mcp-loomvec-test', version: '0.0.1' });
  await client.connect(transport);
  return client;
}

function firstText(result) {
  const item = Array.isArray(result.content)
    ? result.content.find((entry) => entry.type === 'text')
    : undefined;
  return typeof item?.text === 'string' ? item.text : '';
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = firstText(result);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: result.isError === true, text, json };
}

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mcp-loomvec-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** 第二个 origin：记录收到的任何请求（用于验证重定向目标收不到 Key / 文件体）。 */
async function startRecorder(t) {
  const received = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('recorder has no port');
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: 'http://127.0.0.1:' + address.port, received };
}

function requestsSince(mock, from) {
  return mock.state.requests.slice(from);
}

// ==== 1. 工具清单 / 风险分级 / 描述 ====

test('工具清单：59 个、风险分级全部符合预期、描述带连接备注且不泄露凭据', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  const listed = await client.listTools();
  const tools = listed.tools;
  assert.equal(tools.length, 59);
  assert.ok(tools.length <= 60);
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
  const expectedNames = [...EXPECTED_TOOLS.read, ...EXPECTED_TOOLS.write, ...EXPECTED_TOOLS.destructive].sort();
  assert.deepEqual([...names].sort(), expectedNames);

  const counts = { read: 0, write: 0, destructive: 0 };
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const tool of tools) {
    const detailed = classifyRiskDetailed({ name: tool.name, annotations: tool.annotations });
    if (EXPECTED_TOOLS.read.includes(tool.name)) {
      assert.equal(detailed.risk, 'read', tool.name + ' should be read, got ' + detailed.risk + '/' + detailed.source);
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
    } else if (EXPECTED_TOOLS.write.includes(tool.name)) {
      assert.equal(detailed.risk, 'write', tool.name + ' should be write, got ' + detailed.risk + '/' + detailed.source);
      assert.equal(tool.annotations?.readOnlyHint, false, tool.name);
      assert.equal(tool.annotations?.destructiveHint, false, tool.name);
    } else {
      assert.equal(detailed.risk, 'destructive', tool.name);
      assert.equal(tool.annotations?.destructiveHint, true, tool.name);
    }
    counts[detailed.risk] += 1;

    // 宿主注册名：mcp_ + plg_(12 位哈希) + _ + 工具名，总长 ≤ 64。
    assert.ok(('mcp_plg_0123456789ab_' + tool.name).length <= 64, tool.name + ' 名字过长');
    assert.ok(tool.description.startsWith('当前连接：测试库 A。'), tool.name + ' 描述缺少连接备注');
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema.type, 'object');
  }
  assert.deepEqual(counts, { read: 24, write: 25, destructive: 10 });

  const allText = tools.map((tool) => tool.description + JSON.stringify(tool.inputSchema)).join('\n');
  assert.ok(!allText.includes(KEY_A));
  assert.ok(!allText.includes(KEY_B));
  assert.ok(byName.get('delete_asset').description.includes('不可恢复'));
  assert.ok(byName.get('get_connection_context').description.includes('get_connection_context') === false);
});

test('initialize instructions 说明连接、工作流与删除前确认', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: makeEnv(mock),
  });
  const client = new Client({ name: 'mcp-loomvec-test', version: '0.0.1' });
  await client.connect(transport);
  t.after(() => client.close());
  const instructions = client.getInstructions();
  assert.ok(typeof instructions === 'string');
  assert.ok(instructions.includes('当前连接：测试库 A'));
  assert.ok(instructions.includes('get_connection_context'));
  assert.ok(instructions.includes('list_asset_jobs'));
  assert.ok(instructions.includes('delete_asset'));
  assert.ok(instructions.includes('确认'));
  const info = client.getServerVersion();
  assert.equal(info?.name, 'loomvec');
  assert.equal(info?.version, '0.1.0');

  // M2：INSTRUCTIONS 与 SKILL.md 的破坏性工具清单必须覆盖全部 destructive 工具且与注解一致。
  const skill = await readFile(path.join(pluginDir, 'skills', 'loomvec', 'SKILL.md'), 'utf8');
  for (const name of EXPECTED_TOOLS.destructive) {
    if (name === 'call_loomvec_api') {
      assert.ok(skill.includes(name));
      assert.ok(instructions.includes(name));
      continue;
    }
    assert.ok(instructions.includes(name), 'INSTRUCTIONS 缺少破坏性工具 ' + name);
    assert.ok(skill.includes(name), 'SKILL.md 缺少破坏性工具 ' + name);
  }
});

test('S8：README / DESIGN / API.md / plugin.json / manifest 清单与工具清单一致', async () => {
  // M：测试执行的 server.mjs 位于每次运行唯一的临时目录（目录名带随机后缀），不是固定共享路径。
  assert.ok(buildDir.startsWith(path.join(tmpdir(), 'kepcup-mcp-loomvec-build-') + path.sep) || buildDir.startsWith(path.join(tmpdir(), 'kepcup-mcp-loomvec-build-')));
  assert.notEqual(path.dirname(serverPath), path.join(tmpdir(), 'kepcup-mcp-loomvec-build'));
  assert.notEqual(buildDir, path.join(tmpdir(), 'kepcup-mcp-loomvec-build'));
  const plugin = JSON.parse(await readFile(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(pluginDir, 'mcp', 'manifest.json'), 'utf8'));
  assert.equal(plugin.id, 'io.kepcup/mcp-loomvec');
  assert.equal(plugin.version, '0.1.0');
  assert.equal(manifest.version, plugin.version);
  const instanceFieldKeys = plugin.contributions.mcp[0].instanceFields.map((field) => field.key).sort();
  assert.deepEqual(instanceFieldKeys, Object.keys(manifest.user_config).sort());
  const skillDir = plugin.contributions.skills[0].dir;
  const skillContent = await readFile(path.join(pluginDir, skillDir, 'SKILL.md'), 'utf8');
  assert.ok(skillContent.length > 0);

  const readme = await readFile(path.join(pluginDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('**59 个专用工具**'));
  assert.ok(
    readme.includes(
      `只读 ${EXPECTED_TOOLS.read.length} / 写入 ${EXPECTED_TOOLS.write.length} / 破坏性 ${EXPECTED_TOOLS.destructive.length}`,
    ),
  );
  assert.ok(readme.includes(`### 只读（${EXPECTED_TOOLS.read.length}）`));
  assert.ok(readme.includes(`### 写入（${EXPECTED_TOOLS.write.length}）`));
  assert.ok(readme.includes(`### 破坏性（${EXPECTED_TOOLS.destructive.length}）`));
  for (const name of [...EXPECTED_TOOLS.read, ...EXPECTED_TOOLS.write, ...EXPECTED_TOOLS.destructive]) {
    assert.ok(readme.includes('`' + name + '`'), 'README 缺少工具 ' + name);
  }

  const design = await readFile(path.join(pluginDir, 'DESIGN.md'), 'utf8');
  for (const [label, names] of [
    ['read', EXPECTED_TOOLS.read],
    ['write', EXPECTED_TOOLS.write],
    ['destructive', EXPECTED_TOOLS.destructive],
  ]) {
    const line = design
      .split('\n')
      .find((item) => item.startsWith('- **' + label + ' ' + names.length + '**：'));
    assert.ok(line !== undefined, 'DESIGN 缺少 ' + label + ' 清单行');
    const listed = [...line.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]).sort();
    assert.deepEqual(listed, [...names].sort(), 'DESIGN 的 ' + label + ' 清单与工具不一致');
  }

  // S9：API.md 的「工具」列必须覆盖全部专用工具（通用 call_loomvec_api 不在接口表内）且不出现未知工具名。
  const apiDoc = await readFile(path.join(pluginDir, 'API.md'), 'utf8');
  const documented = new Set();
  for (const line of apiDoc.split('\n')) {
    if (!line.startsWith('|')) continue;
    const columns = line.split('|');
    const toolCell = columns[3] ?? '';
    for (const match of toolCell.matchAll(/`([a-z_]+)`/g)) documented.add(match[1]);
  }
  const expectedDocumented = [
    ...EXPECTED_TOOLS.read,
    ...EXPECTED_TOOLS.write,
    ...EXPECTED_TOOLS.destructive,
  ]
    .filter((name) => name !== 'call_loomvec_api')
    .sort();
  assert.deepEqual([...documented].sort(), expectedDocumented, 'API.md 工具表与工具清单不一致');
});

// ==== 2. get_connection_context 与配置 ====

test('get_connection_context：X-API-Key 认证头、返回 /me、脱敏 Key、不发 Authorization', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  const ctx = await call(client, 'get_connection_context');
  assert.equal(ctx.isError, false, ctx.text);
  assert.equal(ctx.json.ok, true);
  assert.equal(ctx.json.connection.note, '测试库 A');
  assert.equal(ctx.json.connection.apiKey, 'lv_****1234');
  assert.equal(ctx.json.connection.apiKeyConfigured, true);
  assert.equal(ctx.json.me.username, 'alice');
  assert.match(ctx.json.connection.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(!ctx.text.includes(KEY_A));
  assert.ok(ctx.json.scope_note.includes('read'));
  assert.ok(ctx.json.scope_note.includes('write'));

  const meRequest = mock.state.requests.find((item) => item.pathname === '/api/v1/me');
  assert.ok(meRequest);
  assert.equal(meRequest.method, 'GET');
  assert.equal(meRequest.headers['x-api-key'], KEY_A);
  assert.equal(meRequest.headers.authorization, undefined);

  // 租户级 Key 警告。
  mock.state.tenantKey = true;
  const tenant = await call(client, 'get_connection_context');
  assert.equal(tenant.json.ok, true);
  assert.ok(tenant.json.warnings.some((item) => item.includes('租户级')));
  assert.ok(tenant.json.warnings.some((item) => item.includes('用户中心')));
  mock.state.tenantKey = false;
});

test('S3：成功响应统一脱敏，服务端回显的 API Key 被替换为 [REDACTED]', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  const result = await call(client, 'read_loomvec_api', { path: '/api/v1/leak-key' });
  assert.equal(result.isError, false, result.text);
  assert.ok(!result.text.includes(KEY_A), '成功响应不应回显明文 API Key');
  assert.ok(result.text.includes('[REDACTED]'), result.text);
});

test('配置缺失 / 地址非法：get_connection_context 返回结构化状态，其它工具给出可执行指引', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());

  const badUrl = await connect(mock, { LOOMVEC_BASE_URL: 'ftp://kb.example.com' });
  t.after(() => badUrl.close());
  const badCtx = await call(badUrl, 'get_connection_context');
  assert.equal(badCtx.isError, false);
  assert.equal(badCtx.json.ok, false);
  assert.equal(badCtx.json.status, 'not_configured');
  assert.ok(badCtx.json.message.includes('http'));
  const badList = await call(badUrl, 'list_spaces');
  assert.equal(badList.isError, true);
  assert.ok(badList.text.includes('服务地址'));

  const noKey = await connect(mock, { LOOMVEC_API_KEY: '' });
  t.after(() => noKey.close());
  const noKeyCtx = await call(noKey, 'get_connection_context');
  assert.equal(noKeyCtx.json.ok, false);
  assert.equal(noKeyCtx.json.connection.apiKey, '（未配置）');
  assert.ok(noKeyCtx.json.message.includes('管理'));
  assert.ok(noKeyCtx.json.message.includes('API Key'));
  const noKeyList = await call(noKey, 'list_spaces');
  assert.equal(noKeyList.isError, true);
  assert.ok(noKeyList.text.includes('API Key'));
  assert.equal(mock.state.requests.filter((item) => item.pathname === '/api/v1/spaces').length, 0);

  const noUrl = await connect(mock, { LOOMVEC_BASE_URL: '' });
  t.after(() => noUrl.close());
  const noUrlCtx = await call(noUrl, 'get_connection_context');
  assert.equal(noUrlCtx.json.ok, false);
  assert.ok(noUrlCtx.json.message.includes('服务地址'));

  const goodClient = await connect(mock);
  t.after(() => goodClient.close());
  const goodCtx = await call(goodClient, 'get_connection_context');
  assert.equal(goodCtx.json.ok, true);
});

test('baseUrl 归一化：尾部 / 与 /api/v1 后缀不会导致路径重复', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock, { LOOMVEC_BASE_URL: mock.state.baseUrl + '/api/v1/' });
  t.after(() => client.close());
  const listed = await call(client, 'list_spaces');
  assert.equal(listed.isError, false, listed.text);
  assert.equal(listed.json.count, 2);
  const hit = mock.state.requests.find((item) => item.pathname === '/api/v1/spaces');
  assert.ok(hit, '应请求 /api/v1/spaces 而不是 /api/v1/api/v1/spaces');
  assert.ok(!mock.state.requests.some((item) => item.pathname.includes('/api/v1/api/v1')));
});

// ==== 3. 错误映射与脱敏 ====

test('错误映射：401（含 Key 回显脱敏）/ 403 / 422 / 429 不重试 / 404 / 502 / 500', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  // 401：上游把 Key 回显在 message 里，结果必须脱敏且只请求一次。
  let before = mock.state.requests.length;
  mock.state.failOnce.set('GET /api/v1/spaces', {
    status: 401,
    body: { code: 'unauthenticated', message: 'API Key 无效或已过期：' + KEY_A, details: {} },
  });
  const unauth = await call(client, 'list_spaces');
  assert.equal(unauth.isError, true);
  assert.ok(unauth.text.includes('401'));
  assert.ok(unauth.text.includes('用户中心'));
  assert.ok(unauth.text.includes('[REDACTED]'));
  assert.ok(!unauth.text.includes(KEY_A));
  assert.equal(requestsSince(mock, before).length, 1);

  const ctxUnauth = (mock.state.failOnce.set('GET /api/v1/me', {
    status: 401,
    body: { code: 'unauthenticated', message: 'API Key 无效或已过期', details: {} },
  }), await call(client, 'get_connection_context'));
  assert.equal(ctxUnauth.isError, false);
  assert.equal(ctxUnauth.json.ok, false);
  assert.equal(ctxUnauth.json.status, 'unauthorized');
  assert.ok(ctxUnauth.json.message.includes('401'));
  assert.ok(!ctxUnauth.text.includes(KEY_A));

  // 403：带上 required_scope 与读写提示。
  mock.state.failOnce.set('POST /api/v1/spaces/sp-1/folders', {
    status: 403,
    body: { code: 'permission_denied', message: '缺少所需权限', details: { required_scope: 'write', required_role: 'editor' } },
  });
  const forbidden = await call(client, 'create_folder', { space_id: 'sp-1', name: 'x' });
  assert.equal(forbidden.isError, true);
  assert.ok(forbidden.text.includes('403'));
  assert.ok(forbidden.text.includes('required_scope=write'));
  assert.ok(forbidden.text.includes('读取') && forbidden.text.includes('写入'));

  // 422：把 pydantic errors 整理成 字段: 说明。
  mock.state.failOnce.set('GET /api/v1/spaces/sp-1', {
    status: 422,
    body: { code: 'validation_error', message: '请求参数不合法', details: { errors: [{ loc: ['path', 'space_id'], msg: 'value is not a valid uuid' }] } },
  });
  const invalid = await call(client, 'get_space', { space_id: 'sp-1' });
  assert.equal(invalid.isError, true);
  assert.ok(invalid.text.includes('422'));
  assert.ok(invalid.text.includes('path.space_id: value is not a valid uuid'));

  // 429：限流不重试（只请求一次），提示等待。
  before = mock.state.requests.length;
  mock.state.failOnce.set('GET /api/v1/spaces', {
    status: 429,
    body: { code: 'rate_limited', message: '请求过于频繁', details: {} },
  });
  const limited = await call(client, 'list_spaces');
  assert.equal(limited.isError, true);
  assert.equal(limited.json, null);
  assert.ok(limited.text.includes('429'));
  assert.ok(limited.text.includes('限流'));
  assert.ok(limited.text.includes('不要连续重试'));
  assert.equal(requestsSince(mock, before).filter((item) => item.pathname === '/api/v1/spaces').length, 1);

  mock.state.failOnce.set('GET /api/v1/spaces', { status: 404, body: { code: 'not_found', message: '资源不存在', details: {} } });
  const notFound = await call(client, 'list_spaces');
  assert.equal(notFound.isError, true);
  assert.ok(notFound.text.includes('404'));

  mock.state.failOnce.set('GET /api/v1/spaces', { status: 502, body: { code: 'upstream_unavailable', message: '依赖服务不可用', details: {} } });
  const upstream = await call(client, 'list_spaces');
  assert.equal(upstream.isError, true);
  assert.ok(upstream.text.includes('502'));
  assert.ok(upstream.text.includes('上游依赖'));

  mock.state.failOnce.set('GET /api/v1/spaces', { status: 500, body: { code: 'internal_error', message: '服务内部错误', details: {} } });
  const serverError = await call(client, 'list_spaces');
  assert.equal(serverError.isError, true);
  assert.ok(serverError.text.includes('500'));
});

// ==== 4. 只读工具逐一调用：全部只发安全请求 ====

test('全部只读工具：真实调用成功，只发 GET（search 为 POST /api/v1/search），不产生写请求', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  const before = mock.state.requests.length;
  const calls = [
    ['get_connection_context', {}],
    ['list_spaces', {}],
    ['get_space', { space_id: 'sp-1' }],
    ['get_space_usage', { space_id: 'sp-1' }],
    ['get_extraction_profiles', {}],
    ['get_space_taxonomy', { space_id: 'sp-1' }],
    ['list_folders', { space_id: 'sp-1' }],
    ['list_assets', { space_id: 'sp-1', q: 'paper', limit: 5 }],
    ['get_asset', { asset_id: 'a1' }],
    ['get_asset_preview', { asset_id: 'a1' }],
    ['list_asset_jobs', { asset_id: 'a1' }],
    ['list_asset_units', { asset_id: 'a1' }],
    ['search_knowledge', { query: 'RAG', space_id: 'sp-1', top_k: 3 }],
    ['get_graph_stats', { space_id: 'sp-1' }],
    ['list_graph_entities', { space_id: 'sp-1' }],
    ['list_graph_merges', { space_id: 'sp-1' }],
    ['list_knowledge_bases', { space_id: 'sp-1' }],
    ['list_knowledge_base_members', { space_id: 'sp-1', knowledge_base_id: 'kb1' }],
    ['list_space_members', { space_id: 'sp-1' }],
    ['get_review_queue', { space_id: 'sp-1' }],
    ['list_notifications', { unread_only: true, limit: 5 }],
    ['list_public_spaces', {}],
    ['get_asset_playback', { asset_id: 'a1' }],
    ['read_loomvec_api', { path: '/api/v1/agent/status' }],
  ];
  for (const [name, args] of calls) {
    const result = await call(client, name, args);
    assert.equal(result.isError, false, name + ': ' + result.text);
    assert.equal(result.json?.ok, true, name + ': ' + result.text);
  }

  const issued = requestsSince(mock, before);
  assert.ok(issued.length > 20);
  for (const request of issued) {
    const isSearch = request.method === 'POST' && request.pathname === '/api/v1/search';
    assert.ok(
      request.method === 'GET' || isSearch,
      '只读工具发起了非 GET 请求：' + request.method + ' ' + request.pathname,
    );
    assert.ok(!request.pathname.startsWith('/api/v1/admin') && !request.pathname.startsWith('/api/v1/ops'));
    assert.ok(!request.pathname.startsWith('/api/v1/api-keys'));
    assert.equal(request.headers['x-api-key'], KEY_A);
    assert.equal(request.headers.authorization, undefined);
  }

  // list_assets 的 query 序列化：tag_ids 逗号拼接、limit、q。
  const listAssetsRequest = issued.find((item) => item.pathname === '/api/v1/assets' && item.search.includes('q=paper'));
  assert.ok(listAssetsRequest);
  assert.equal(listAssetsRequest.query.space_id, 'sp-1');
  assert.equal(listAssetsRequest.query.limit, '5');
  assert.equal(listAssetsRequest.query.q, 'paper');

  // search 的 body。
  const searchRequest = issued.find((item) => item.pathname === '/api/v1/search');
  assert.deepEqual(searchRequest.body, { query: 'RAG', space_id: 'sp-1', top_k: 3 });
  assert.equal(searchRequest.headers['content-type'], 'application/json');
});

// ==== 5. 通用工具 ====

test('通用工具：任意 /api/v1 用户态接口可调用；管理域 / 密钥 / 穿越路径全部拒绝', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  const before = mock.state.requests.length;
  const deniedPaths = [
    '/api/v1/admin/settings',
    '/api/v1/admin',
    '/api/v1/ops/spaces',
    '/api/v1/api-keys',
    '/api/v1/api-keys/abc',
    '/api/v1/auth/login',
    '/api/v1/oauth/token',
    '/api/v1/../admin/settings',
    '/api/v1/%2e%2e/admin/settings',
    '/api/v4/file_parse',
    '/api/v2/spaces',
    '/../etc/passwd',
    '/api/v1/spaces?limit=1',
    // B1：单点段 / 编码点段 / 多次编码 / 编码斜杠 / 大小写 / 尾随斜杠 / 分号矩阵参数。
    '/api/v1/./admin/x',
    '/api/v1/%2e/admin/x',
    '/api/v1/./api-keys',
    '/api/v1/%2e/api-keys',
    '/api/v1/%2E/api-keys',
    '/api/v1/%252e/api-keys',
    '/api/v1/./ops/x',
    '/api/v1/foo/../admin/tenants',
    '/api/v1/api-keys/',
    '/api/v1/API-KEYS',
    '/api/v1/api-keys;x',
    '/api/v1%2fapi-keys',
    '/api/v1/%61pi-keys',
    '/api/v1/./agent/sessions/s1/messages',
    // S4：会话附件 multipart 接口显式拒绝。
    '/api/v1/agent/sessions/s1/attachments',
    '/api/v1/agent/sessions/s1/attachments/',
    '/api/v1/agent/sessions/s1/%61ttachments',
  ];
  for (const apiPath of deniedPaths) {
    const read = await call(client, 'read_loomvec_api', { path: apiPath });
    assert.equal(read.isError, true, 'read 应拒绝 ' + apiPath);
    assert.ok(read.text.includes('错误'), apiPath);
    const write = await call(client, 'call_loomvec_api', { method: 'GET', path: apiPath });
    assert.equal(write.isError, true, 'call 应拒绝 ' + apiPath);
  }
  // 被拒绝的路径不应发出任何网络请求（含 POST ./api-keys）。
  const postDotKey = await call(client, 'call_loomvec_api', {
    method: 'POST',
    path: '/api/v1/./api-keys',
    body: { name: 'x' },
  });
  assert.equal(postDotKey.isError, true);
  const postEncodedKey = await call(client, 'call_loomvec_api', {
    method: 'POST',
    path: '/api/v1/%2e/api-keys',
    body: { name: 'x' },
  });
  assert.equal(postEncodedKey.isError, true);
  assert.equal(mock.state.requests.length, before);
  assert.ok(!mock.state.requests.some((item) => item.pathname.includes('api-keys')));

  // SSE 接口（POST agent messages）明确拒绝；S4：尾斜杠 / 编码段变体同样拒绝。
  const sse = await call(client, 'call_loomvec_api', { method: 'POST', path: '/api/v1/agent/sessions/s1/messages', body: { question: 'hi' } });
  assert.equal(sse.isError, true);
  assert.ok(sse.text.includes('SSE'));
  for (const ssePath of [
    '/api/v1/agent/sessions/s1/messages/',
    '/api/v1/agent/sessions/s1/%6dessages',
    '/api/v1/agent/sessions/s1/%256dessages',
  ]) {
    const variant = await call(client, 'call_loomvec_api', { method: 'POST', path: ssePath, body: { question: 'hi' } });
    assert.equal(variant.isError, true, '应拒绝 ' + ssePath);
    assert.ok(variant.text.includes('SSE'), ssePath + ' -> ' + variant.text);
  }
  for (const attachmentPath of [
    '/api/v1/agent/sessions/s1/attachments',
    '/api/v1/agent/sessions/s1/attachments/',
    '/api/v1/agent/sessions/s1/%61ttachments',
  ]) {
    const variant = await call(client, 'call_loomvec_api', { method: 'POST', path: attachmentPath });
    assert.equal(variant.isError, true, '应拒绝 ' + attachmentPath);
    assert.ok(variant.text.includes('multipart'), attachmentPath + ' -> ' + variant.text);
  }
  assert.equal(mock.state.requests.length, before);

  // GET 允许读取 agent messages 列表。
  const messages = await call(client, 'read_loomvec_api', { path: '/api/v1/agent/sessions/s1/messages' });
  assert.equal(messages.isError, false, messages.text);

  // 文本响应（WebVTT）：返回 content_type 与 text。
  const subtitles = await call(client, 'read_loomvec_api', { path: '/api/v1/assets/a1/subtitles' });
  assert.equal(subtitles.isError, false, subtitles.text);
  assert.ok(subtitles.json.content_type.includes('text/vtt'));
  assert.ok(subtitles.json.text.includes('WEBVTT'));

  // 完整 URL 容错。
  const viaUrl = await call(client, 'read_loomvec_api', { path: mock.state.baseUrl + '/api/v1/agent/status' });
  assert.equal(viaUrl.isError, false, viaUrl.text);
  assert.equal(viaUrl.json.data.enabled, true);

  // 重复 query 参数（数组按同名重复发送）。
  const queryCall = await call(client, 'read_loomvec_api', {
    path: '/api/v1/assets',
    query: { space_id: 'sp-1', tag_ids: ['t1', 't2'], flag: true },
  });
  assert.equal(queryCall.isError, false, queryCall.text);
  const last = mock.state.requests[mock.state.requests.length - 1];
  assert.equal(last.pathname, '/api/v1/assets');
  assert.ok(last.search.includes('space_id=sp-1'));
  assert.ok(last.search.includes('tag_ids=t1'));
  assert.ok(last.search.includes('tag_ids=t2'));
  assert.ok(last.search.includes('flag=true'));
  assert.equal(last.headers['x-api-key'], KEY_A);

  // call_loomvec_api：POST JSON body；DELETE 返回 204 也能正常处理。
  const create = await call(client, 'call_loomvec_api', {
    method: 'POST',
    path: '/api/v1/agent/sessions',
    body: { title: '路由测试' },
  });
  assert.equal(create.isError, false, create.text);
  assert.equal(create.json.data.id, 's1');
  const postRequest = mock.state.requests[mock.state.requests.length - 1];
  assert.equal(postRequest.method, 'POST');
  assert.equal(postRequest.headers['content-type'], 'application/json');
  assert.deepEqual(postRequest.body, { title: '路由测试' });

  const deleted = await call(client, 'call_loomvec_api', { method: 'DELETE', path: '/api/v1/assets/a1' });
  assert.equal(deleted.isError, false, deleted.text);
  assert.equal(deleted.json.status, 204);

  const getWithBody = await call(client, 'call_loomvec_api', { method: 'GET', path: '/api/v1/agent/status', body: { x: 1 } });
  assert.equal(getWithBody.isError, true);
  assert.ok(getWithBody.text.includes('GET'));
});

// ==== 6. 写入工具 ====

test('写入工具：请求方法 / 路径 / body 与上游契约一致', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());
  const last = () => mock.state.requests[mock.state.requests.length - 1];

  const space = await call(client, 'create_space', { name: '新空间', space_type: 'shared', review_required: false, chunk_preset: 'fine' });
  assert.equal(space.isError, false, space.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/spaces');
  assert.deepEqual(last().body, { name: '新空间', space_type: 'shared', chunk_preset: 'fine', review_required: false });

  const badSpace = await call(client, 'create_space', { name: 'x', space_type: 'weird' });
  assert.equal(badSpace.isError, true);
  assert.ok(badSpace.text.includes('shared'));

  const emptySpace = await call(client, 'update_space', { space_id: 'sp-1' });
  assert.equal(emptySpace.isError, true);
  assert.ok(emptySpace.text.includes('至少'));

  const updated = await call(client, 'update_space', { space_id: 'sp-1', name: '改名', quota_file_count: 50 });
  assert.equal(updated.isError, false, updated.text);
  assert.equal(last().method, 'PATCH');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1');
  assert.deepEqual(last().body, { name: '改名', quota_file_count: 50 });

  const folder = await call(client, 'create_folder', { space_id: 'sp-1', name: '新文件夹' });
  assert.equal(folder.isError, false, folder.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/folders');
  assert.deepEqual(last().body, { name: '新文件夹' });

  const folderWithParent = await call(client, 'create_folder', { space_id: 'sp-1', name: '子目录', parent_id: 'f1' });
  assert.equal(folderWithParent.isError, false, folderWithParent.text);
  assert.deepEqual(last().body, { name: '子目录', parent_id: 'f1' });

  const renamed = await call(client, 'rename_folder', { folder_id: 'f1', name: '新名字' });
  assert.equal(renamed.isError, false, renamed.text);
  assert.equal(last().method, 'PATCH');
  assert.equal(last().pathname, '/api/v1/folders/f1');
  assert.deepEqual(last().body, { name: '新名字' });

  const moved = await call(client, 'move_folder', { folder_id: 'f1' });
  assert.equal(moved.isError, false, moved.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/folders/f1/move');
  assert.deepEqual(last().body, { parent_id: null });

  const moved2 = await call(client, 'move_folder', { folder_id: 'f1', parent_id: 'f2' });
  assert.equal(moved2.isError, false, moved2.text);
  assert.deepEqual(last().body, { parent_id: 'f2' });

  const copied = await call(client, 'copy_folder', { folder_id: 'f1' });
  assert.equal(copied.isError, false, copied.text);
  assert.equal(last().pathname, '/api/v1/folders/f1/copy');
  assert.deepEqual(last().body, { parent_id: null });

  const textAsset = await call(client, 'create_text_asset', { name: 'notes.md', content: '# 标题\n正文', space_id: 'sp-1' });
  assert.equal(textAsset.isError, false, textAsset.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/assets/text');
  assert.deepEqual(last().body, { name: 'notes.md', content: '# 标题\n正文', space_id: 'sp-1' });

  const emptyText = await call(client, 'create_text_asset', { name: 'notes.md', content: '' });
  assert.equal(emptyText.isError, true);

  const patched = await call(client, 'update_asset', { asset_id: 'a1', name: '改名.pdf', tags: ['RAG', '论文'], unset_folder: true });
  assert.equal(patched.isError, false, patched.text);
  assert.equal(last().method, 'PATCH');
  assert.equal(last().pathname, '/api/v1/assets/a1');
  assert.deepEqual(last().body, { name: '改名.pdf', tags: ['RAG', '论文'], unset_folder: true });

  const clearTags = await call(client, 'update_asset', { asset_id: 'a1', tags: [] });
  assert.equal(clearTags.isError, false, clearTags.text);
  assert.deepEqual(last().body, { tags: [] });

  const emptyPatch = await call(client, 'update_asset', { asset_id: 'a1' });
  assert.equal(emptyPatch.isError, true);

  const copiedAsset = await call(client, 'copy_asset', { asset_id: 'a1', target_folder_id: 'f1' });
  assert.equal(copiedAsset.isError, false, copiedAsset.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/assets/a1/copy');
  assert.deepEqual(last().body, { target_folder_id: 'f1' });

  const autoRename = await call(client, 'auto_rename_asset', { asset_id: 'a1' });
  assert.equal(autoRename.isError, false, autoRename.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/assets/a1/auto-rename');
  assert.equal(autoRename.json.result.renamed, true);

  const badRetry = await call(client, 'retry_asset', { asset_id: 'a1', step: 'nope' });
  assert.equal(badRetry.isError, true);
  const retry = await call(client, 'retry_asset', { asset_id: 'a1', step: 'chunk', chunk_strategy: 'llm' });
  assert.equal(retry.isError, false, retry.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/assets/a1/retry');
  assert.deepEqual(last().body, { step: 'chunk', chunk_strategy: 'llm' });

  const unit = await call(client, 'create_unit', { asset_id: 'a1', content: '手动补充一段', title: '补充' });
  assert.equal(unit.isError, false, unit.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/assets/a1/units');
  assert.deepEqual(last().body, { content: '手动补充一段', title: '补充' });

  const emptyUnit = await call(client, 'update_unit', { asset_id: 'a1', unit_id: 'u1' });
  assert.equal(emptyUnit.isError, true);
  const unit2 = await call(client, 'update_unit', { asset_id: 'a1', unit_id: 'u1', title: '新标题' });
  assert.equal(unit2.isError, false, unit2.text);
  assert.equal(last().method, 'PATCH');
  assert.equal(last().pathname, '/api/v1/assets/a1/units/u1');
  assert.deepEqual(last().body, { title: '新标题' });

  const mergeRun = await call(client, 'run_graph_merge', { space_id: 'sp-1' });
  assert.equal(mergeRun.isError, false, mergeRun.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/graph/merge/run');

  const rollback = await call(client, 'rollback_graph_merge', { space_id: 'sp-1', log_id: 'log1' });
  assert.equal(rollback.isError, false, rollback.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/graph/merges/log1/rollback');

  const kb = await call(client, 'create_knowledge_base', { space_id: 'sp-1', name: '新知识库' });
  assert.equal(kb.isError, false, kb.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/knowledge-bases');
  assert.deepEqual(last().body, { name: '新知识库' });

  const kbEmpty = await call(client, 'update_knowledge_base', { space_id: 'sp-1', knowledge_base_id: 'kb1' });
  assert.equal(kbEmpty.isError, true);
  const kbUpdate = await call(client, 'update_knowledge_base', { space_id: 'sp-1', knowledge_base_id: 'kb1', name: '改名' });
  assert.equal(kbUpdate.isError, false, kbUpdate.text);
  assert.equal(last().method, 'PATCH');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/knowledge-bases/kb1');
  assert.deepEqual(last().body, { name: '改名' });

  const kbConfirm = await call(client, 'confirm_knowledge_base', { space_id: 'sp-1', knowledge_base_id: 'kb1' });
  assert.equal(kbConfirm.isError, false, kbConfirm.text);
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/knowledge-bases/kb1/confirm');

  const kbMerge = await call(client, 'merge_knowledge_bases', { space_id: 'sp-1', knowledge_base_id: 'kb1', target_id: 'kb2' });
  assert.equal(kbMerge.isError, false, kbMerge.text);
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/knowledge-bases/kb1/merge');
  assert.deepEqual(last().body, { target_id: 'kb2' });

  const kbMember = await call(client, 'set_knowledge_base_member', { space_id: 'sp-1', knowledge_base_id: 'kb1', username: 'bob', role: 'editor' });
  assert.equal(kbMember.isError, false, kbMember.text);
  assert.equal(last().method, 'PUT');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/knowledge-bases/kb1/members');
  assert.deepEqual(last().body, { username: 'bob', role: 'editor' });

  const kbMemberDefault = await call(client, 'set_knowledge_base_member', { space_id: 'sp-1', knowledge_base_id: 'kb1', username: 'bob' });
  assert.equal(kbMemberDefault.isError, false, kbMemberDefault.text);
  assert.deepEqual(last().body, { username: 'bob' });
  assert.equal(kbMemberDefault.json.member.role, 'viewer');

  const kbMemberRemoved = await call(client, 'remove_knowledge_base_member', { space_id: 'sp-1', knowledge_base_id: 'kb1', user_id: 'u2' });
  assert.equal(kbMemberRemoved.isError, false, kbMemberRemoved.text);
  assert.equal(last().method, 'DELETE');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/knowledge-bases/kb1/members/u2');

  const member = await call(client, 'add_space_member', { space_id: 'sp-1', username: 'bob', role: 'viewer' });
  assert.equal(member.isError, false, member.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/members');
  assert.deepEqual(last().body, { username: 'bob', role: 'viewer' });

  const badRole = await call(client, 'change_member_role', { space_id: 'sp-1', user_id: 'u2', role: 'admin' });
  assert.equal(badRole.isError, true);
  const role = await call(client, 'change_member_role', { space_id: 'sp-1', user_id: 'u2', role: 'editor' });
  assert.equal(role.isError, false, role.text);
  assert.equal(last().method, 'PATCH');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/members/u2');
  assert.deepEqual(last().body, { role: 'editor' });

  const rejectNoReason = await call(client, 'review_asset', { asset_id: 'a1', action: 'reject' });
  assert.equal(rejectNoReason.isError, true);
  assert.ok(rejectNoReason.text.includes('reason'));
  const rejected = await call(client, 'review_asset', { asset_id: 'a1', action: 'reject', reason: '重复上传' });
  assert.equal(rejected.isError, false, rejected.text);
  assert.equal(last().pathname, '/api/v1/assets/a1/review');
  assert.deepEqual(last().body, { action: 'reject', reason: '重复上传' });
  const approved = await call(client, 'review_asset', { asset_id: 'a1', action: 'approve' });
  assert.equal(approved.isError, false, approved.text);
  assert.deepEqual(last().body, { action: 'approve' });

  const linked = await call(client, 'link_public_space', { space_id: 'ps-1', linked: false });
  assert.equal(linked.isError, false, linked.text);
  assert.equal(last().method, 'PUT');
  assert.equal(last().pathname, '/api/v1/public-spaces/ps-1/link');
  assert.deepEqual(last().body, { linked: false });

  const readOne = await call(client, 'mark_notifications_read', { notification_id: 'n1' });
  assert.equal(readOne.isError, false, readOne.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/notifications/n1/read');
  const readAll = await call(client, 'mark_notifications_read', {});
  assert.equal(readAll.isError, false, readAll.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/notifications/read-all');
  assert.equal(readAll.json.all_marked_read, true);
});

test('upload_local_file_asset：三步直传（不上传 Key 到对象存储）/ 本地文件校验', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const dir = await tempDir(t);
  const pdf = path.join(dir, 'report.pdf');
  await writeFile(pdf, 'PDF-DATA-123');
  const client = await connect(mock);
  t.after(() => client.close());

  const before = mock.state.requests.length;
  const result = await call(client, 'upload_local_file_asset', { file_path: pdf, space_id: 'sp-1', folder_id: 'f1' });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.asset.id, 'a-new');
  assert.equal(result.json.uploaded.content_type, 'application/pdf');

  const issued = requestsSince(mock, before);
  assert.equal(issued.length, 3);
  const presign = issued[0];
  assert.equal(presign.method, 'POST');
  assert.equal(presign.pathname, '/api/v1/uploads');
  assert.deepEqual(presign.body, {
    filename: 'report.pdf',
    size: 12,
    content_type: 'application/pdf',
    space_id: 'sp-1',
    folder_id: 'f1',
  });
  assert.equal(presign.headers['x-api-key'], KEY_A);

  const put = issued[1];
  assert.equal(put.method, 'PUT');
  assert.ok(put.pathname.startsWith('/upload-bucket/'));
  assert.equal(put.bodyText, 'PDF-DATA-123');
  assert.equal(put.headers['content-type'], 'application/pdf');
  assert.equal(put.headers['x-api-key'], undefined);
  assert.equal(put.headers.authorization, undefined);

  const register = issued[2];
  assert.equal(register.method, 'POST');
  assert.equal(register.pathname, '/api/v1/assets');
  assert.deepEqual(register.body, {
    key: presign.body.filename === 'report.pdf' ? 'raw/sp-1/abc/report.pdf' : 'raw/sp-1/abc/report.pdf',
    filename: 'report.pdf',
    size: 12,
    content_type: 'application/pdf',
    space_id: 'sp-1',
    folder_id: 'f1',
  });
  assert.equal(register.headers['x-api-key'], KEY_A);

  // 非绝对路径 / 不存在 / 目录：本地拦截，不发网络请求。
  const countBefore = mock.state.requests.length;
  const relative = await call(client, 'upload_local_file_asset', { file_path: 'relative/a.pdf' });
  assert.equal(relative.isError, true);
  assert.ok(relative.text.includes('绝对路径'));
  const missing = await call(client, 'upload_local_file_asset', { file_path: path.join(dir, 'nope.pdf') });
  assert.equal(missing.isError, true);
  assert.ok(missing.text.includes('找不到文件'));
  const directory = await call(client, 'upload_local_file_asset', { file_path: dir });
  assert.equal(directory.isError, true);
  assert.ok(directory.text.includes('不是普通文件'));
  assert.equal(mock.state.requests.length, countBefore);

  // name 只影响上传显示名；M1：后缀校验与默认 Content-Type 以来源路径为准（note.txt → text/plain）。
  const md = path.join(dir, 'note.txt');
  await writeFile(md, 'hello');
  const before2 = mock.state.requests.length;
  const named = await call(client, 'upload_local_file_asset', { file_path: md, name: '自定义.md' });
  assert.equal(named.isError, false, named.text);
  const issued2 = requestsSince(mock, before2);
  assert.equal(issued2[0].body.filename, '自定义.md');
  assert.equal(issued2[0].body.content_type, 'text/plain');
  assert.equal(issued2[2].body.name, undefined);
  assert.equal(issued2[2].body.filename, '自定义.md');

  // M1：name 不能绕过来源后缀白名单（来源 .xyz 即使 name=report.pdf 也被拒），
  // 也不能包含路径分隔符 / 控制字符。
  const xyz = path.join(dir, 'data.xyz');
  await writeFile(xyz, 'not allowed');
  const bypassBefore = mock.state.requests.length;
  const bypass = await call(client, 'upload_local_file_asset', { file_path: xyz, name: 'report.pdf' });
  assert.equal(bypass.isError, true);
  assert.ok(bypass.text.includes('不支持的文件后缀'), bypass.text);
  const badName = await call(client, 'upload_local_file_asset', { file_path: pdf, name: '../report.pdf' });
  assert.equal(badName.isError, true);
  assert.ok(badName.text.includes('name'), badName.text);
  assert.equal(mock.state.requests.length, bypassBefore);

  // 结果回显解析后的绝对路径与大小（供确认 / 审计）。
  assert.equal(result.json.uploaded.source_path, await realpath(pdf));
  assert.equal(result.json.uploaded.size_bytes, 12);
  assert.equal(result.json.uploaded.size_human, '12 B');

  // M1：敏感路径 / 敏感文件名 / 系统目录本地拒绝，不发任何请求。
  const sensitiveDir = path.join(dir, '.ssh');
  await mkdir(sensitiveDir, { recursive: true });
  const privateKey = path.join(sensitiveDir, 'config');
  await writeFile(privateKey, 'Host *');
  const envFile = path.join(dir, '.env');
  await writeFile(envFile, 'SECRET=1');
  const envLocal = path.join(dir, '.env.local');
  await writeFile(envLocal, 'SECRET=2');
  const pemFile = path.join(dir, 'server.pem');
  await writeFile(pemFile, 'KEY');
  // 符号链接绕过：链接名是普通 .pdf，但真实目标是敏感目录里的文件。
  const linkPath = path.join(dir, 'innocent-link.pdf');
  await symlink(privateKey, linkPath);
  const sensitiveBefore = mock.state.requests.length;
  for (const bad of [privateKey, envFile, envLocal, pemFile, linkPath, '/etc/hosts']) {
    const rejected = await call(client, 'upload_local_file_asset', { file_path: bad });
    assert.equal(rejected.isError, true, '应拒绝敏感路径 ' + bad);
    assert.ok(rejected.text.includes('安全') || rejected.text.includes('不允许'), rejected.text);
  }
  // ~/.ssh、~/.aws、~/.kepcup 之类路径无需存在也会在本地被拒绝。
  for (const bad of ['~/.ssh/id_rsa', '~/.aws/credentials', '~/.kepcup/config.json']) {
    const rejected = await call(client, 'upload_local_file_asset', { file_path: bad });
    assert.equal(rejected.isError, true, '应拒绝 ' + bad);
    assert.ok(rejected.text.includes('安全'), rejected.text);
  }
  // M1：黑名单补齐 ~/.config、~/.local/share、~/Library/Application Support、shell 历史、
  // ~/.gitconfig 与 /tmp、/private/var/tmp、/opt 等可写挂载；无需存在即本地拒绝。
  for (const bad of [
    '~/.config/foo.pdf',
    '~/.local/share/foo.pdf',
    '~/Library/Application Support/kepcup/foo.pdf',
    '~/.zsh_history',
    '~/.bash_history',
    '~/.python_history',
    '~/.gitconfig',
    '/tmp/foo.pdf',
    '/private/var/tmp/foo.pdf',
    '/opt/foo.pdf',
  ]) {
    const rejected = await call(client, 'upload_local_file_asset', { file_path: bad });
    assert.equal(rejected.isError, true, '应拒绝 ' + bad);
    assert.ok(rejected.text.includes('安全'), bad + ' -> ' + rejected.text);
  }
  assert.equal(mock.state.requests.length, sensitiveBefore);
  // S1：后缀白名单在本地强制校验（与 LoomVec 默认白名单一致）。
  const unknownExt = path.join(dir, 'data.xyz');
  await writeFile(unknownExt, 'hello');
  const rejectedExt = await call(client, 'upload_local_file_asset', { file_path: unknownExt });
  assert.equal(rejectedExt.isError, true);
  assert.ok(rejectedExt.text.includes('不支持的文件后缀'), rejectedExt.text);
  assert.equal(mock.state.requests.length, sensitiveBefore);

  // S2：LoomVec 返回跨域预签名地址时拒绝 PUT，也不继续登记资产。
  const goodPdf = path.join(dir, 'ok.pdf');
  await writeFile(goodPdf, 'PDF-OK');
  mock.state.uploadUrlOverride = 'https://evil.example.org/upload-bucket/steal';
  const foreignBefore = mock.state.requests.length;
  const foreign = await call(client, 'upload_local_file_asset', { file_path: goodPdf });
  assert.equal(foreign.isError, true);
  assert.ok(foreign.text.includes('未授权的域名'), foreign.text);
  const foreignIssued = requestsSince(mock, foreignBefore);
  assert.equal(foreignIssued.length, 1);
  assert.equal(foreignIssued[0].pathname, '/api/v1/uploads');
  assert.equal(mock.state.uploads.length, 2);
  // 配置白名单后（同源到 mock 的 localhost 别名这里只用 http://127.0.0.1:port 外的跨端口场景已由单测覆盖）；
  mock.state.uploadUrlOverride = null;
});

test('M2：不跟随 3xx 重定向（API Key 与预签名 PUT 文件体都不发往重定向目标）', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const thief = await startRecorder(t);
  const dir = await tempDir(t);
  const pdf = path.join(dir, 'doc.pdf');
  await writeFile(pdf, 'PDF-BODY');
  const client = await connect(mock);
  t.after(() => client.close());

  // 1) 普通接口返回 307：请求失败，重定向目标收不到任何请求（更收不到 API Key）。
  mock.state.redirects.set('/api/v1/redirect-me', thief.url + '/stolen?x=1');
  const before = mock.state.requests.length;
  const redirected = await call(client, 'read_loomvec_api', { path: '/api/v1/redirect-me' });
  assert.equal(redirected.isError, true, redirected.text);
  assert.ok(redirected.text.includes('重定向'), redirected.text);
  const issued = requestsSince(mock, before);
  assert.equal(issued.length, 1);
  assert.equal(issued[0].headers['x-api-key'], KEY_A);
  assert.equal(thief.received.length, 0);

  // 2) 预签名上传地址返回 307：PUT 失败，文件体不发往第二个 origin。
  mock.state.redirects.set('/redirect-upload', thief.url + '/stolen-upload');
  mock.state.uploadUrlOverride = mock.state.baseUrl + '/redirect-upload';
  const beforeUpload = mock.state.requests.length;
  const uploaded = await call(client, 'upload_local_file_asset', { file_path: pdf });
  assert.equal(uploaded.isError, true, uploaded.text);
  assert.ok(uploaded.text.includes('重定向'), uploaded.text);
  const uploadIssued = requestsSince(mock, beforeUpload);
  assert.equal(uploadIssued.length, 2);
  assert.equal(uploadIssued[0].method, 'POST');
  assert.equal(uploadIssued[1].method, 'PUT');
  assert.equal(thief.received.length, 0);
  mock.state.uploadUrlOverride = null;
});

// ==== 7. 破坏性工具 ====

test('破坏性工具：DELETE / bulk-delete / rebuild 的请求与默认值', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());
  const last = () => mock.state.requests[mock.state.requests.length - 1];

  const delAsset = await call(client, 'delete_asset', { asset_id: 'a1' });
  assert.equal(delAsset.isError, false, delAsset.text);
  assert.equal(last().method, 'DELETE');
  assert.equal(last().pathname, '/api/v1/assets/a1');
  assert.equal(delAsset.json.deleted, true);
  assert.ok(delAsset.json.note.includes('不可撤销'));

  const delFolder = await call(client, 'delete_folder', { folder_id: 'f1' });
  assert.equal(delFolder.isError, false, delFolder.text);
  assert.equal(last().method, 'DELETE');
  assert.equal(last().pathname, '/api/v1/folders/f1');

  const delSpace = await call(client, 'delete_space', { space_id: 'sp-1' });
  assert.equal(delSpace.isError, false, delSpace.text);
  assert.equal(last().method, 'DELETE');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1');

  const delUnits = await call(client, 'delete_units', { asset_id: 'a1', unit_ids: ['u1', 'u2'] });
  assert.equal(delUnits.isError, false, delUnits.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/assets/a1/units/bulk-delete');
  assert.deepEqual(last().body, { unit_ids: ['u1', 'u2'] });
  const emptyUnits = await call(client, 'delete_units', { asset_id: 'a1', unit_ids: [] });
  assert.equal(emptyUnits.isError, true);

  const rebuild = await call(client, 'rebuild_space_graph', { space_id: 'sp-1' });
  assert.equal(rebuild.isError, false, rebuild.text);
  assert.equal(last().method, 'POST');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/graph/rebuild');
  assert.deepEqual(last().body, { reprocess_assets: true });

  const rebuild2 = await call(client, 'rebuild_space_graph', { space_id: 'sp-1', reprocess_assets: false });
  assert.equal(rebuild2.isError, false, rebuild2.text);
  assert.deepEqual(last().body, { reprocess_assets: false });

  const delKb = await call(client, 'delete_knowledge_base', { space_id: 'sp-1', knowledge_base_id: 'kb1' });
  assert.equal(delKb.isError, false, delKb.text);
  assert.equal(last().method, 'DELETE');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/knowledge-bases/kb1');

  const delMember = await call(client, 'remove_space_member', { space_id: 'sp-1', user_id: 'u2' });
  assert.equal(delMember.isError, false, delMember.text);
  assert.equal(last().method, 'DELETE');
  assert.equal(last().pathname, '/api/v1/spaces/sp-1/members/u2');
});

// ==== 8. 输出瘦身与分页提示 ====

test('输出瘦身：长文本截断并附 _truncated、分页游标提示、limit 默认值', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());
  const last = () => mock.state.requests[mock.state.requests.length - 1];

  const preview = await call(client, 'get_asset_preview', { asset_id: 'a1' });
  assert.equal(preview.isError, false, preview.text);
  assert.ok(preview.json.preview.content.includes('已截断'));
  assert.ok(preview.json._truncated);

  const units = await call(client, 'list_asset_units', { asset_id: 'a1' });
  assert.equal(units.isError, false, units.text);
  assert.equal(units.json.total, 5);
  assert.ok(units.json.items[0].content.includes('已截断'));
  assert.ok(units.json.hint.includes('offset'));

  const page1 = await call(client, 'list_assets', { space_id: 'sp-1' });
  assert.equal(page1.isError, false, page1.text);
  assert.equal(page1.json.next_cursor, 'cur-2');
  assert.ok(page1.json.hint.includes('next_cursor'));
  assert.equal(last().query.limit, '20');
  const page2 = await call(client, 'list_assets', { space_id: 'sp-1', cursor: 'cur-2' });
  assert.equal(page2.json.next_cursor, null);
  assert.equal(page2.json.hint, undefined);
  assert.equal(last().query.cursor, 'cur-2');

  const withTags = await call(client, 'list_assets', { space_id: 'sp-1', tag_ids: ['t1', 't2'], folder_id: 'root' });
  assert.equal(withTags.isError, false, withTags.text);
  assert.equal(last().query.tag_ids, 't1,t2');
  assert.equal(last().query.folder_id, 'root');

  const search = await call(client, 'search_knowledge', { query: 'RAG' });
  assert.equal(search.isError, false, search.text);
  assert.ok(search.json.items[0].text.includes('已截断'));

  // 非法 ID 本地拦截。
  const badId = await call(client, 'get_space', { space_id: '../admin' });
  assert.equal(badId.isError, true);
  assert.ok(badId.text.includes('space_id'));

  const notFoundTool = await client.callTool({ name: 'no_such_tool', arguments: {} });
  assert.equal(notFoundTool.isError, true);
  assert.ok(firstText(notFoundTool).includes('未知工具'));
});

// ==== 9. 多连接隔离 ====

test('多连接：两个实例各自带自己的备注与 API Key，互不混淆', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const clientA = await connect(mock, { LOOMVEC_NOTE: '测试库 A', LOOMVEC_API_KEY: KEY_A });
  t.after(() => clientA.close());
  const clientB = await connect(mock, { LOOMVEC_NOTE: '测试库 B', LOOMVEC_API_KEY: KEY_B });
  t.after(() => clientB.close());

  const toolsA = await clientA.listTools();
  const toolsB = await clientB.listTools();
  assert.ok(toolsA.tools[0].description.startsWith('当前连接：测试库 A。'));
  assert.ok(toolsB.tools[0].description.startsWith('当前连接：测试库 B。'));
  assert.ok(!toolsB.tools[0].description.includes('测试库 A'));
  assert.ok(!JSON.stringify(toolsB.tools).includes(KEY_A));
  assert.ok(!JSON.stringify(toolsA.tools).includes(KEY_B));

  const before = mock.state.requests.length;
  await call(clientA, 'list_spaces');
  await call(clientB, 'list_spaces');
  const issued = requestsSince(mock, before);
  assert.equal(issued.length, 2);
  assert.equal(issued[0].headers['x-api-key'], KEY_A);
  assert.equal(issued[1].headers['x-api-key'], KEY_B);

  const ctxB = await call(clientB, 'get_connection_context');
  assert.equal(ctxB.json.connection.note, '测试库 B');
  assert.equal(ctxB.json.connection.apiKey, 'lv_****5678');
  assert.ok(!ctxB.text.includes(KEY_B));
});
