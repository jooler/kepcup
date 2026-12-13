import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const mcpb = path.join(root, 'mcp', 'poster-generator.mcpb');

function unzipText(file) {
  return execFileSync('unzip', ['-p', mcpb, file], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

test(
  'shipped MCPB matches the current version and has no stale CDN / Chrome path',
  { skip: process.platform === 'win32' ? 'unzip is not available on Windows CI' : false },
  () => {
    const plugin = JSON.parse(readFileSync(path.join(root, 'plugin.json'), 'utf8'));
    const manifest = JSON.parse(unzipText('manifest.json'));
    assert.equal(manifest.version, plugin.version);
    assert.equal(manifest.name, 'poster-generator');
    assert.equal(manifest.server.entry_point, 'server.mjs');
    assert.equal(manifest.user_config, undefined);

    const server = unzipText('server.mjs');
    assert.match(server, /data-kepcup-render/);
    assert.match(server, /字体体积较大|RENDER_RESET_CSS|htmlSelfContained/);
    assert.ok(!server.includes('jsdelivr'), 'stale font CDN in MCPB');
    assert.ok(!server.includes('fastly.jsdelivr.net'), 'stale font CDN in MCPB');
    assert.ok(!server.includes('FONTSOURCE'), 'stale FONTSOURCE in MCPB');
    assert.ok(!server.includes('spawn("chrome') && !server.includes("spawn('chrome"), 'MCPB must not launch Chrome');
  },
);
