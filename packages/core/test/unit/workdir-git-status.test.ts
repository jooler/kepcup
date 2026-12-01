import { describe, expect, it } from 'vitest';

import { formatGitStatusLine } from '../../src/workdir/context.js';

/**
 * 任务派发摩擦①：派单快照里的 git 状态必须明确是"快照 + 采集时间 + 以实测为准"，
 * 不再把（可能陈旧的）未提交计数当事实陈述——否则任务会把近半轮次花在防御性核验上。
 */
describe('formatGitStatusLine', () => {
  const collectedAt = Date.UTC(2026, 11, 1, 5, 52, 19);

  it('渲染快照标记、采集时间与"以实测为准"', () => {
    const line = formatGitStatusLine({
      branch: 'v0.6.9',
      dirtyCount: 83,
      headSummary: 'fix(core): x',
      collectedAt,
    });
    expect(line).toContain('快照');
    expect(line).toContain('采集于 2026-12-01T05:52:19.000Z（UTC）');
    expect(line).toContain('以 git status --porcelain 实测为准');
    expect(line).toContain('分支 v0.6.9');
    expect(line).toContain('83 个文件有未提交改动');
    expect(line).toContain('最新提交：fix(core): x');
  });

  it('干净工作区仍带快照标记与实测提示', () => {
    const line = formatGitStatusLine({ branch: 'main', dirtyCount: 0, headSummary: null, collectedAt });
    expect(line).toContain('工作区干净');
    expect(line).toContain('快照');
    expect(line).toContain('以 git status --porcelain 实测为准');
    expect(line).not.toContain('最新提交');
  });

  it('游离 HEAD 渲染占位分支', () => {
    const line = formatGitStatusLine({ branch: null, dirtyCount: 2, headSummary: null, collectedAt });
    expect(line).toContain('（游离 HEAD）');
    expect(line).toContain('2 个文件有未提交改动');
  });
});
