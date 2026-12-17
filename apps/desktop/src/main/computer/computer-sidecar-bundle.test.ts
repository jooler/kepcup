import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildComputerSidecar } from '../../../scripts/build-computer-sidecar.mjs';

const require = createRequire(import.meta.url);
const guard = require('../../../scripts/computer-sidecar-bundle-guard.cjs') as {
  findSidecarUnresolvedImports(code: string): { specifier: string; reason: string }[];
  assertSelfContainedSidecarCode(code: string, label?: string): string;
};

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-sidecar-bundle-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('computer sidecar 自包含单文件构建', () => {
  it('esbuild 产物无相对 chunk / 裸包 import，并以 out/main/computer-sidecar.js 落盘', async () => {
    const dir = makeTempDir();
    const outfile = path.join(dir, 'out', 'main', 'computer-sidecar.js');
    const built = await buildComputerSidecar({ outfile, write: false });

    expect(built.outfile).toBe(outfile);
    expect(guard.findSidecarUnresolvedImports(built.code)).toEqual([]);
    // 旧的坏形态是 rollup 多入口拆出的 chunk + external 的 @kepcup/shared。
    expect(built.code).not.toMatch(/from\s+["']\.\/(?:chunks\/)?[^"']+\.js["']/);
    expect(built.code).not.toMatch(/from\s+["']@kepcup\/shared["']/);
    // CuaDriver 资源定位依赖 bundle 自身路径（out/main → ../../ 回溯），不能被改写成别处。
    expect(built.code).toContain('import.meta.url');
    expect(built.inputs.length).toBeGreaterThan(0);
    for (const input of built.inputs) {
      expect(path.isAbsolute(input), input).toBe(true);
    }
  });

  it('产出的单文件可被 Node 直接 import（无未解析模块）', async () => {
    const dir = makeTempDir();
    const outfile = path.join(dir, 'out', 'main', 'computer-sidecar.js');
    await buildComputerSidecar({ outfile, write: true });

    const script =
      `import(${JSON.stringify(pathToFileURL(outfile).href)}).then(` +
      '() => process.exit(0), (error) => { process.stderr.write(String((error && error.stack) || error)); process.exit(1); });';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    expect(result.status, result.stderr ?? result.error?.message).toBe(0);
  });
});

describe('computer sidecar 静态守卫', () => {
  it('放行 Node 内置模块与 electron（node:/裸名/子路径）', () => {
    const code = [
      'import { tmpdir } from "node:os";',
      'import net, { createConnection } from "node:net";',
      'import fs from "fs/promises";',
      'import path from "path";',
      'import { createRequire } from "node:module";',
    ].join('\n');
    expect(guard.findSidecarUnresolvedImports(code)).toEqual([]);
    expect(() => guard.assertSelfContainedSidecarCode(code, 'good.js')).not.toThrow();
  });

  it('拒绝旧坏产物形态：相对 chunk 与裸包 @kepcup/shared 都报出', () => {
    const oldBroken = [
      'import { AppError } from "@kepcup/shared";',
      'import { R as RuntimeClientError, v as validate } from "./chunks/computer-clipboard-paste-validation-_yjvqgqu.js";',
      'export const used = [AppError, RuntimeClientError, validate];',
    ].join('\n');
    const findings = guard.findSidecarUnresolvedImports(oldBroken);
    expect(findings.map((finding) => finding.specifier)).toEqual([
      '@kepcup/shared',
      './chunks/computer-clipboard-paste-validation-_yjvqgqu.js',
    ]);
    expect(() => guard.assertSelfContainedSidecarCode(oldBroken, 'computer-sidecar.js')).toThrow(
      /不是自包含单文件 bundle.*@kepcup\/shared.*computer-clipboard-paste-validation/,
    );
  });

  it('拒绝字面量动态 import 与 require 的未内联依赖', () => {
    const code = ['const a = () => import("zod");', 'const b = require("./chunks/x.js");'].join(
      '\n',
    );
    expect(guard.findSidecarUnresolvedImports(code).map((finding) => finding.specifier)).toEqual([
      'zod',
      './chunks/x.js',
    ]);
  });
});
