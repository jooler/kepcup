import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_CATEGORIES,
  artifactCountSummary,
  backToArtifactsHome,
  isArtifactViewAvailable,
  openArtifactCategory,
  syncArtifactView,
  visibleArtifactCategories,
  type ArtifactView,
} from './artifacts-categories';

/**
 * 右栏「产物」tab（D74，docs/design/74-bot-workflows.md §3.5）的分类注册表与
 * 二级视图状态：首屏分类（组件 / 工作流）、团队来源隐藏工作流、分类切换与返回、
 * 团队态翻转后的视图复位、计数文案。
 */

describe('产物分类注册表（D74）', () => {
  it('首屏分类按固定顺序：组件、工作流、报告', () => {
    expect(ARTIFACT_CATEGORIES.map((entry) => entry.id)).toEqual([
      'widgets',
      'workflows',
      'reports',
    ]);
    expect(ARTIFACT_CATEGORIES.map((entry) => entry.labelKey)).toEqual([
      'rightPanel.artifactWidgets',
      'rightPanel.artifactWorkflows',
      'rightPanel.artifactReports',
    ]);
    expect(ARTIFACT_CATEGORIES.map((entry) => entry.localOnly)).toEqual([false, true, true]);
  });

  it('本机来源三个分类都可见；团队来源只保留组件（工作流 / 报告无团队投影）', () => {
    expect(visibleArtifactCategories(false).map((entry) => entry.id)).toEqual([
      'widgets',
      'workflows',
      'reports',
    ]);
    expect(visibleArtifactCategories(true).map((entry) => entry.id)).toEqual(['widgets']);
  });
});

describe('产物 tab 视图切换', () => {
  it('点分类进入对应二级页，返回回首页', () => {
    expect(openArtifactCategory('widgets')).toEqual({ kind: 'widgets' });
    expect(openArtifactCategory('workflows')).toEqual({ kind: 'workflows' });
    expect(openArtifactCategory('reports')).toEqual({ kind: 'reports' });
    expect(backToArtifactsHome()).toEqual({ kind: 'home' });
  });

  it('团队来源下工作流 / 报告二级页不可用，切到团队来源时自动复位首页', () => {
    const workflows: ArtifactView = { kind: 'workflows' };
    const reports: ArtifactView = { kind: 'reports' };
    expect(isArtifactViewAvailable(workflows, false)).toBe(true);
    expect(isArtifactViewAvailable(workflows, true)).toBe(false);
    expect(isArtifactViewAvailable(reports, false)).toBe(true);
    expect(isArtifactViewAvailable(reports, true)).toBe(false);
    expect(isArtifactViewAvailable({ kind: 'widgets' }, true)).toBe(true);
    expect(isArtifactViewAvailable({ kind: 'home' }, true)).toBe(true);

    expect(syncArtifactView(workflows, true)).toEqual({ kind: 'home' });
    expect(syncArtifactView(workflows, false)).toEqual({ kind: 'workflows' });
    expect(syncArtifactView(reports, true)).toEqual({ kind: 'home' });
    expect(syncArtifactView(reports, false)).toEqual({ kind: 'reports' });
    expect(syncArtifactView({ kind: 'widgets' }, true)).toEqual({ kind: 'widgets' });
    expect(syncArtifactView({ kind: 'home' }, true)).toEqual({ kind: 'home' });
  });
});

describe('产物分类计数', () => {
  it('拉到数量时给出计数文案；未加载 / 拉取失败不显示计数', () => {
    expect(artifactCountSummary(3, (n) => `${n} 个`)).toBe('3 个');
    expect(artifactCountSummary(0, (n) => `${n} 个`)).toBe('0 个');
    expect(artifactCountSummary(null, (n) => `${n} 个`)).toBeUndefined();
    expect(artifactCountSummary(undefined, (n) => `${n} 个`)).toBeUndefined();
  });
});
