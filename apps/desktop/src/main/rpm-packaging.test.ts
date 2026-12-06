import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/**
 * RPM 不拥有 /usr/lib/.build-id。
 *
 * AlmaLinux 9（以及 Ubuntu 24.04 的 rpm 4.18）会给每个 ELF 生成
 * /usr/lib/.build-id/<前两位>/<gnu-build-id>，归主包所有。路径只看 build-id。
 * 自带的 linux-x64 rg 是
 * BuildID 4d3c2035eb828d86dce13de20f01283b4517d1ef，和 ZCode / Cursor 里同一份
 * rg 撞在 /usr/lib/.build-id/4d/3c2035eb828d86dce13de20f01283b4517d1ef。
 *
 * electron-builder 26.15.3 把 rpm.fpm 原样追加进 fpm 参数（FpmTarget
 * `args.push(...options.fpm)`）。fpm 1.17 只认
 * `--rpm-rpmbuild-define=<宏> <值>` 这一个参数；空格写成
 * `--rpm-rpmbuild-define "_build_id_links none"` 会被当成无法识别的选项。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const builderYml = readFileSync(
  path.join(repoRoot, 'apps', 'desktop', 'electron-builder.yml'),
  'utf8',
);

/** 顶层 `key:` 到下一个顶层键之间的文本（含标题行）。 */
function topLevelBlock(yml: string, key: string): string {
  const lines = yml.split('\n');
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start < 0) throw new Error(`missing top-level ${key}:`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined && /^[A-Za-z]/.test(line)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

/** 块内缩进两格的 `key:` 下列表标量。注释与空行跳过。 */
function indentedList(block: string, key: string): string[] {
  const lines = block.split('\n');
  const start = lines.findIndex((line) => line === `  ${key}:`);
  if (start < 0) return [];
  const items: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    if (line === '' || line.startsWith('  #') || line.startsWith('    #')) continue;
    const value = /^ {4}- (.*)$/.exec(line)?.[1];
    if (value !== undefined) {
      items.push(unquote(value));
      continue;
    }
    // 下一个同级键，或顶层注释（rpm 块后面的分节标题）。
    if (/^ {2}\S/.test(line) || !line.startsWith(' ')) break;
    throw new Error(`unexpected line under ${key}: ${line}`);
  }
  return items;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"');
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

describe('rpm build-id links', () => {
  const rpm = topLevelBlock(builderYml, 'rpm');

  test('fpm 收到单独的 _build_id_links none 定义', () => {
    expect(indentedList(rpm, 'fpm')).toContain('--rpm-rpmbuild-define=_build_id_links none');
  });

  test('定义不是会被 fpm 拒绝的带空格单参数', () => {
    const fpm = indentedList(rpm, 'fpm');
    expect(fpm.some((arg) => arg.startsWith('--rpm-rpmbuild-define "'))).toBe(false);
    expect(fpm.some((arg) => arg.includes('_build_id_links compat'))).toBe(false);
  });

  test('deb 不带这条只对 rpmbuild 有意义的参数', () => {
    expect(indentedList(topLevelBlock(builderYml, 'deb'), 'fpm')).not.toContain(
      '--rpm-rpmbuild-define=_build_id_links none',
    );
  });
});
