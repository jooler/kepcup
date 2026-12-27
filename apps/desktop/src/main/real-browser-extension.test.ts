import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { REAL_BROWSER_EXTENSION_ID } from '@kepcup/shared';
import { REAL_BROWSER_EXTENSION_FALLBACK_VERSION } from './real-browser-relay.js';

/**
 * Chrome MV3 扩展静态校验（docs/design/69-real-browser-driver.md）：
 * manifest 合规、无内联脚本（MV3 CSP）、引用文件存在、脚本语法可解析、
 * 安全基线代码在位（Fetch 拦截 / CDP 白名单 / 仅连接 127.0.0.1）。
 */

const EXT_DIR = path.resolve(import.meta.dirname, '../../../../infra/chrome-extension');

function read(name: string): string {
  return readFileSync(path.join(EXT_DIR, name), 'utf8');
}

/** Chrome 扩展 ID：公钥 DER 的 sha256 前 16 字节按高/低 4 位映射到 a-p。 */
function extensionIdFromKey(base64Key: string): string {
  const bytes = createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest();
  return [...bytes.subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4)) + String.fromCharCode(97 + (byte & 0xf)))
    .join('');
}

describe('Chrome MV3 extension', () => {
  test('manifest is MV3 with the required permissions and local-only host permission', () => {
    const manifest = JSON.parse(read('manifest.json')) as Record<string, unknown>;
    expect(manifest['manifest_version']).toBe(3);
    expect(extensionIdFromKey(String(manifest['key'] ?? ''))).toBe(REAL_BROWSER_EXTENSION_ID);
    expect(manifest['name']).toBe('KepCup 真实浏览器桥接');
    expect(String(manifest['version'])).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(manifest['permissions']).toEqual(['debugger', 'tabs', 'tabGroups', 'storage', 'alarms']);
    expect(manifest['host_permissions']).toEqual(['http://127.0.0.1/*']);
    const background = manifest['background'] as { service_worker?: string; type?: string };
    expect(background.service_worker).toBe('service-worker.js');
    expect(background.type).toBe('module');
    const action = manifest['action'] as {
      default_popup?: string;
      default_icon?: Record<string, string>;
    };
    expect(action.default_popup).toBe('popup.html');
    for (const file of ['service-worker.js', 'popup.html', 'popup.js', 'popup.css']) {
      expect(existsSync(path.join(EXT_DIR, file)), file).toBe(true);
    }
  });

  test('manifest declares 16/32/48/128 icons that exist with matching PNG dimensions', () => {
    const manifest = JSON.parse(read('manifest.json')) as Record<string, unknown>;
    const icons = manifest['icons'] as Record<string, string>;
    const action = manifest['action'] as { default_icon?: Record<string, string> };
    const expected = ['16', '32', '48', '128'];
    expect(Object.keys(icons).sort((a, b) => Number(a) - Number(b))).toEqual(expected);
    expect(action.default_icon).toEqual(icons);
    for (const size of expected) {
      const rel = icons[size] ?? '';
      expect(rel, size).toBe(`icons/icon${size}.png`);
      const file = path.join(EXT_DIR, rel);
      expect(existsSync(file), rel).toBe(true);
      const png = readFileSync(file);
      expect(png.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      expect(png.readUInt32BE(16), `${rel} width`).toBe(Number(size));
      expect(png.readUInt32BE(20), `${rel} height`).toBe(Number(size));
    }
  });

  test('popup.html has no inline script or inline event handlers (MV3 CSP)', () => {
    const html = read('popup.html');
    const scriptTags = [...html.matchAll(/<script\b[^>]*>/giu)].map((match) => match[0]);
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      expect(tag).toMatch(/\bsrc="popup\.js"/u);
      expect(tag).not.toMatch(/>[\s\S]*?<script/iu);
    }
    expect(html).not.toMatch(/<script\b[^>]*>\s*[^<\s]/iu);
    expect(html).not.toMatch(/\son(?:click|load|error|change)=/iu);
    expect(html).not.toMatch(/javascript:/iu);
  });

  test('scripts parse as plain JS and avoid eval / innerHTML', () => {
    for (const file of ['popup.js', 'service-worker.js']) {
      const source = read(file);
      expect(() => new Function(source)).not.toThrow();
      expect(source).not.toMatch(/\beval\s*\(/u);
      expect(source).not.toMatch(/new\s+Function\s*\(/u);
      expect(source).not.toMatch(/\.innerHTML\b/u);
    }
  });

  test('service worker keeps loopback-only connection, fetch interception and CDP allowlist', () => {
    const sw = read('service-worker.js');
    expect(sw).toContain('ws://127.0.0.1:');
    expect(sw).not.toContain('ws://0.0.0.0');
    expect(sw).toContain('Fetch.requestPaused');
    expect(sw).toContain('Fetch.failRequest');
    expect(sw).toContain('net.decide');
    expect(sw).toContain('CDP_ALLOWED');
    expect(sw).toContain('Page.setDownloadBehavior');
    // 不允许绕过白名单直接透传任意方法：只有白名单命中才 sendCommand。
    expect(sw).toMatch(/CDP_ALLOWED\.has\(method\)/u);
  });

  test('popup exposes pause / resume, borrow / release and pairing controls', () => {
    const popup = read('popup.js');
    expect(popup).toContain('kc.pair');
    expect(popup).toContain('kc.control');
    expect(popup).toContain('kc.borrow');
    expect(popup).toContain('kc.release');
    expect(popup).toContain('kc.reset');
  });

  test('relay fallback extension version stays in sync with manifest.json', () => {
    const manifest = JSON.parse(read('manifest.json')) as Record<string, unknown>;
    expect(REAL_BROWSER_EXTENSION_FALLBACK_VERSION).toBe(manifest['version']);
  });

  test('popup.css defines every referenced color variable in both light and dark blocks', () => {
    const css = read('popup.css');
    const lightMatch = /:root\s*\{([^}]*)\}/u.exec(css);
    expect(lightMatch, 'light :root block').not.toBeNull();
    const darkMatch =
      /@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}/u.exec(css);
    expect(darkMatch, 'dark :root block').not.toBeNull();
    const lightBlock = lightMatch?.[0] ?? '';
    const darkBlock = darkMatch?.[0] ?? '';

    function parseVars(block: string): Map<string, string> {
      const inner = /:root\s*\{([^}]*)\}/u.exec(block)?.[1] ?? '';
      const vars = new Map<string, string>();
      for (const part of inner.split(';')) {
        const trimmed = part.trim();
        if (!trimmed.startsWith('--')) continue; // 非自定义属性（color-scheme / font-*）不参与校验
        const decl = /^(--[a-z0-9-]+)\s*:\s*(.+)$/iu.exec(trimmed);
        expect(decl, `自定义属性声明：${trimmed}`).not.toBeNull();
        expect(vars.has(decl?.[1] ?? ''), `重复声明 ${decl?.[1] ?? ''}`).toBe(false);
        vars.set(decl?.[1] ?? '', (decl?.[2] ?? '').trim());
      }
      return vars;
    }

    const lightVars = parseVars(lightBlock);
    const darkVars = parseVars(darkBlock);
    expect(lightVars.size).toBeGreaterThan(0);
    expect([...darkVars.keys()].sort()).toEqual([...lightVars.keys()].sort());

    // 变量声明块之外：只能引用变量，不能出现字面量颜色。
    const rest = css.replace(lightBlock, '').replace(darkBlock, '');
    expect(rest).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(rest).not.toMatch(/\b(?:rgba?|hsla?)\s*\(/iu);

    const used = new Set([...rest.matchAll(/var\((--[a-z0-9-]+)\)/giu)].map((m) => m[1] ?? ''));
    expect(used.size).toBeGreaterThan(0);
    for (const name of used) {
      expect(lightVars.has(name), `亮色缺少 ${name}`).toBe(true);
      expect(darkVars.has(name), `暗色缺少 ${name}`).toBe(true);
    }
    // 反向：已声明的变量都应被用到（避免留下死变量）。
    for (const name of lightVars.keys()) {
      expect(used.has(name), `${name} 未被引用`).toBe(true);
    }
  });
});
