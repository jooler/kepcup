/** 测试共用夹具：临时目录、mock fetch、.kepcup 包构造。不联网。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildZip } from '../src/zip.mjs';

export const PHONE = '+8613800000000';

export function makeTempDir(prefix = 'kepcup-plugin-submit-test-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

export function emptyResponse(status = 204, extraHeaders = {}) {
  return new Response(null, { status, headers: extraHeaders });
}

/**
 * 可编排的 fetch：handler({ url, method, headers, bodyBuffer, rawInit }) 返回 Response。
 * 记录全部请求供断言。
 */
export function createMockFetch(handler) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = {};
    for (const [key, value] of Object.entries(init.headers ?? {})) {
      headers[key.toLowerCase()] = String(value);
    }
    let bodyBuffer = Buffer.alloc(0);
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') bodyBuffer = Buffer.from(init.body, 'utf8');
      else if (Buffer.isBuffer(init.body)) bodyBuffer = init.body;
      else if (typeof init.body?.arrayBuffer === 'function') {
        bodyBuffer = Buffer.from(await init.body.arrayBuffer());
      } else if (typeof init.body?.[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        for await (const chunk of init.body) chunks.push(Buffer.from(chunk));
        bodyBuffer = Buffer.concat(chunks);
      }
    }
    const call = { url, method, headers, bodyBuffer, rawInit: init };
    calls.push(call);
    let parsedBody = null;
    if (bodyBuffer.length > 0) {
      try {
        parsedBody = JSON.parse(bodyBuffer.toString('utf8'));
      } catch {
        parsedBody = null;
      }
    }
    call.json = parsedBody;
    const response = await handler(call);
    if (!(response instanceof Response)) throw new Error('mock handler 必须返回 Response');
    return response;
  };
  return { fetchImpl, calls };
}

export function validManifest(overrides = {}) {
  return {
    format_version: 1,
    id: 'io.github.alice/demo-plugin',
    name: '演示插件',
    icon: 'icon.svg',
    version: '1.0.0',
    description: '一个用于测试的演示插件。',
    usage: '启用即可使用：添加到 Bot 后自动加载技能。',
    author: { name: 'Alice', url: 'https://alice.example' },
    homepage: 'https://alice.example/demo',
    engines: { kepcup: '>=0.6.14' },
    contributions: { skills: [{ dir: 'skills/hello' }] },
    ...overrides,
  };
}

export const SVG_ICON = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#2563eb"/></svg>',
  'utf8',
);

export const SKILL_MD = Buffer.from(
  '---\nname: hello\ndescription: A demo skill.\n---\n\n# Hello\n',
  'utf8',
);

export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);

export function validPackageEntries(overrides = {}) {
  const manifest = overrides.manifest ?? validManifest();
  const entries = [
    { name: 'plugin.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'icon.svg', data: overrides.icon ?? SVG_ICON },
    { name: 'README.md', data: Buffer.from('# Demo\n', 'utf8') },
    { name: 'skills/hello/SKILL.md', data: overrides.skill ?? SKILL_MD },
  ];
  for (const extra of overrides.extra ?? []) entries.push(extra);
  if (overrides.drop) {
    return entries.filter((entry) => !overrides.drop.includes(entry.name));
  }
  return entries;
}

export function writePackage(dir, fileName, entries) {
  const filePath = path.join(dir, fileName);
  writeFileSync(filePath, buildZip(entries));
  return filePath;
}

export function makeValidPackage(dir, options = {}) {
  const fileName = options.fileName ?? 'demo-plugin-1.0.0.kepcup';
  return writePackage(dir, fileName, validPackageEntries(options));
}
