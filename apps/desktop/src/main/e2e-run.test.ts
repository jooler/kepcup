import { describe, expect, test } from 'vitest';
import { hasE2eArgv } from '../e2e-argv.js';
import { isE2eRun } from './e2e-run.js';

describe('isE2eRun', () => {
  test('e2e（测试钩子构建 + NODE_ENV=test）才生效', () => {
    expect(isE2eRun({ NODE_ENV: 'test' }, true)).toBe(true);
  });

  test('dev（同一份测试钩子构建，但 NODE_ENV 不是 test）不生效', () => {
    // electron-vite dev 会把 NODE_ENV 固定成 development（即便 shell 里导出 test），
    // 所以 dev 永远拿不到界面测试缝——否则窗口尺寸与对话信息展示勾选每次刷新都被覆盖。
    expect(isE2eRun({ NODE_ENV: 'development' }, true)).toBe(false);
    expect(isE2eRun({}, true)).toBe(false);
  });

  test('打包产物（测试钩子被 DCE）即便 NODE_ENV=test 也不生效', () => {
    expect(isE2eRun({ NODE_ENV: 'test' }, false)).toBe(false);
  });
});

describe('hasE2eArgv', () => {
  test('argv 精确包含标记时为真', () => {
    expect(hasE2eArgv(['kepcup', '--kepcup-e2e=1'])).toBe(true);
  });

  test('缺标记、前缀变体或其他参数都不算', () => {
    expect(hasE2eArgv(['kepcup'])).toBe(false);
    expect(hasE2eArgv(['--kepcup-e2e=1-extra'])).toBe(false);
    expect(hasE2eArgv(['--kepcup-e2e'])).toBe(false);
  });
});
