import { describe, expect, it } from 'vitest';

import { isReadOnlyCommand } from '../../src/permissions/read-only-command.js';

/**
 * 对话轮只读命令分级（项③）：命中内置只读白名单的命令在对话轮可直接执行，
 * 其余（写入 / 联网 / 执行语义）必须拉任务。判据与权限层的只读白名单一致
 * （BUILTIN_PATTERNS + matchAllowlistCommand），宁可漏判不可误判。
 */
describe('isReadOnlyCommand', () => {
  const gitReadonly = [
    'git status',
    'git status --porcelain',
    'git log --oneline -5',
    'git diff',
    'git diff --stat',
    'git branch',
    'git branch -a',
    'git branch -vv',
    'git rev-parse --abbrev-ref HEAD',
    'git show HEAD',
    'git ls-files',
  ];

  it('放行只读查询命令（posix）', async () => {
    for (const cmd of [
      ...gitReadonly,
      'ls',
      'ls -la',
      'pwd',
      'cat README.md',
      'head -20 package.json',
      'grep -n foo src/index.ts',
      'rg -n "TODO"',
      'find . -name "*.ts"',
    ]) {
      expect(await isReadOnlyCommand(cmd, 'linux'), cmd).toBe(true);
    }
  });

  it('放行只读查询命令（windows）', async () => {
    // Windows 白名单是 dir / type / PowerShell 查看命令，不是 ls / cat / pwd。
    for (const cmd of [
      ...gitReadonly,
      'dir',
      'type README.md',
      'Get-ChildItem',
      'Get-Content README.md',
      'Select-String foo',
      'Get-Location',
      'echo hi',
      'Write-Output hi',
    ]) {
      expect(await isReadOnlyCommand(cmd, 'win32'), cmd).toBe(true);
    }
  });

  it('拒绝写入 / 状态变更命令', async () => {
    for (const cmd of [
      'git switch main',
      'git checkout -b v0.6.9',
      'git checkout main',
      'git branch foo',
      'git branch -D old',
      'git branch -m a b',
      'git commit -m "x"',
      'git push',
      'git add .',
      'git reset --hard',
      'git stash',
      'rm -rf dist',
      'touch a.txt',
      'mkdir x',
      'echo hi > file',
      'cat a | tee b',
      'find . -delete',
      'find . -exec rm {} ;',
      'npm install',
      'pnpm test',
      'node script.js',
    ]) {
      for (const platform of ['linux', 'win32'] as const) {
        expect(await isReadOnlyCommand(cmd, platform), `${platform}: ${cmd}`).toBe(false);
      }
    }
  });

  it('拒绝命令替换 / 变量展开 / 重定向', async () => {
    for (const cmd of [
      'echo $(rm -rf x)',
      'cat `whoami`',
      'git status > out.txt',
      'git log && rm -rf x',
      'git status; touch x',
    ]) {
      for (const platform of ['linux', 'win32'] as const) {
        expect(await isReadOnlyCommand(cmd, platform), `${platform}: ${cmd}`).toBe(false);
      }
    }
  });

  it('拒绝非白名单程序', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      expect(await isReadOnlyCommand('curl https://example.com', platform)).toBe(false);
      expect(await isReadOnlyCommand('bash -c "rm -rf x"', platform)).toBe(false);
      expect(await isReadOnlyCommand('python3 -c "print(1)"', platform)).toBe(false);
    }
  });

  // 审查 S1：版本探针原来按前缀命中，剩余参数不受约束（node -v --eval … 会被
  // 判为只读）；要求精确匹配。
  it('版本探针不接受额外参数', async () => {
    for (const cmd of [
      'node -v',
      'node --version',
      'python3 -V',
      'eslint --version',
      'prettier --version',
    ]) {
      for (const platform of ['linux', 'win32'] as const) {
        expect(await isReadOnlyCommand(cmd, platform), `${platform}: ${cmd}`).toBe(true);
      }
    }
    for (const cmd of [
      `node -v --eval "require('fs').writeFileSync('/tmp/pwn1','x')"`,
      "python3 -V -c \"open('/tmp/pwn2','w')\"",
      'eslint --version --fix a.ts',
      'prettier --version --write a.ts',
    ]) {
      for (const platform of ['linux', 'win32'] as const) {
        expect(await isReadOnlyCommand(cmd, platform), `${platform}: ${cmd}`).toBe(false);
      }
    }
  });
});
