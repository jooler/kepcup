import { describe, expect, it } from 'vitest';
import type { GitCommit } from '@kepcup/shared';
import {
  appendUniqueCommits,
  buildGitGraphRows,
  GIT_GRAPH_LANE_WIDTH,
  GIT_GRAPH_ROW_HEIGHT,
  gitGraphLaneX,
  graphColorVar,
  graphRowContinuationLanes,
} from './git-graph';

function commit(hash: string, parents: string[], overrides: Partial<GitCommit> = {}): GitCommit {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    authorName: 'Author',
    authorEmail: 'author@example.com',
    authoredAt: 1_700_000_000_000,
    subject: `commit ${hash}`,
    message: `commit ${hash}`,
    refs: [],
    ...overrides,
  };
}

describe('git graph lane layout', () => {
  it('keeps a linear history on lane 0 with one continuous colour', () => {
    const rows = buildGitGraphRows(
      [
        commit('aaaaaaa1', ['bbbbbbb2'], {
          refs: [{ name: 'main', kind: 'local', isCurrent: true }],
        }),
        commit('bbbbbbb2', ['ccccccc3']),
        commit('ccccccc3', []),
      ],
      { head: 'aaaaaaa1' },
    );
    expect(rows.map((row) => row.laneCount)).toEqual([1, 1, 1]);
    expect(rows.map((row) => row.nodeLane)).toEqual([0, 0, 0]);
    expect(rows.map((row) => row.nodeColor)).toEqual([0, 0, 0]);
    expect(rows[0]!.isHead).toBe(true);
    expect(rows[1]!.isHead).toBe(false);
    expect(rows[0]!.paths[0]!.d).toContain('M 5.5 11 L 5.5 22');
    expect(rows[1]!.paths.some((path) => path.d === 'M 5.5 0 L 5.5 11')).toBe(true);
    expect(rows[2]!.outputLanes).toEqual([]);
    expect(rows[0]!.refs).toEqual([{ name: 'main', kind: 'local', isCurrent: true, color: 0 }]);
  });

  it('fans out merge parents into new lanes with cycling colors and converges duplicates', () => {
    const rows = buildGitGraphRows(
      [
        commit('merge001', ['parent01', 'side0002'], {
          refs: [{ name: 'main', kind: 'local', isCurrent: true }],
        }),
        commit('side0002', ['parent01']),
        commit('parent01', []),
      ],
      { head: 'merge001' },
    );
    expect(rows[0]!.isMerge).toBe(true);
    expect(rows[0]!.laneCount).toBe(2);
    expect(rows[0]!.outputLanes).toEqual([
      { id: 'parent01', color: 0 },
      { id: 'side0002', color: 1 },
    ]);
    // side commit sits on lane 1 and keeps its own color 1; both lanes now
    // wait for the shared parent commit and converge on its row below.
    expect(rows[1]!.nodeLane).toBe(1);
    expect(rows[1]!.nodeColor).toBe(1);
    expect(rows[1]!.outputLanes).toEqual([
      { id: 'parent01', color: 0 },
      { id: 'parent01', color: 1 },
    ]);
    // both lanes waited for parent01; it lands on lane 0 and merges lane 1 in
    expect(rows[2]!.nodeLane).toBe(0);
    expect(rows[2]!.inputLanes).toEqual([
      { id: 'parent01', color: 0 },
      { id: 'parent01', color: 1 },
    ]);
    expect(rows[2]!.nodeColor).toBe(0);
    expect(rows[2]!.paths.some((path) => path.color === 1 && path.d.startsWith('M 16.5 0 C'))).toBe(
      true,
    );
    const width = rows[0]!.laneCount * GIT_GRAPH_LANE_WIDTH;
    expect(width).toBeGreaterThan(0);
    expect(GIT_GRAPH_ROW_HEIGHT).toBe(22);
  });

  it('assigns a fresh lane/color to an unconnected branch tip and cycles palette', () => {
    const rows = buildGitGraphRows([
      commit('tipone01', ['base0001']),
      commit('tiptwo02', ['base0001']),
      commit('base0001', []),
    ]);
    expect(rows[0]!.nodeLane).toBe(0);
    expect(rows[0]!.nodeColor).toBe(0);
    expect(rows[1]!.nodeLane).toBe(1);
    expect(rows[1]!.nodeColor).toBe(1);
    expect(rows[2]!.nodeLane).toBe(0);
    expect(rows[2]!.inputLanes).toEqual([
      { id: 'base0001', color: 0 },
      { id: 'base0001', color: 1 },
    ]);
    expect(graphColorVar(0)).toBe('var(--git-graph-1)');
    expect(graphColorVar(4)).toBe('var(--git-graph-5)');
    expect(graphColorVar(5)).toBe('var(--git-graph-1)');
  });

  it('handles a three-parent merge and compacts lanes when duplicate lanes converge', () => {
    const rows = buildGitGraphRows([
      commit('octo0001', ['p1000001', 'p2000002', 'p3000003']),
      commit('p3000003', ['p1000001']),
      commit('p2000002', ['p1000001']),
      commit('p1000001', []),
    ]);
    expect(rows[0]!.isMerge).toBe(true);
    expect(rows[0]!.laneCount).toBe(3);
    expect(rows[0]!.outputLanes.map((lane) => lane.id)).toEqual([
      'p1000001',
      'p2000002',
      'p3000003',
    ]);
    expect(rows[1]!.nodeLane).toBe(2);
    expect(rows[2]!.nodeLane).toBe(1);
    // Three lanes now wait for p1000001; its row merges two back into lane 0
    // and compacts the surviving lanes cleanly.
    expect(rows[3]!.inputLanes.map((lane) => lane.id)).toEqual([
      'p1000001',
      'p1000001',
      'p1000001',
    ]);
    expect(rows[3]!.nodeLane).toBe(0);
    expect(rows[3]!.outputLanes).toEqual([]);
    expect(
      new Set(rows.flatMap((row) => row.paths.map((path) => path.color))).size,
    ).toBeGreaterThan(1);
  });

  it('appends later pages without duplicating commits already loaded', () => {
    const first = [commit('aaaaaaaa', ['bbbbbbbb']), commit('bbbbbbbb', [])];
    const page = [commit('bbbbbbbb', []), commit('cccccccc', []), commit('cccccccc', [])];
    const merged = appendUniqueCommits(first, page);
    expect(merged.map((item) => item.hash)).toEqual(['aaaaaaaa', 'bbbbbbbb', 'cccccccc']);
    expect(appendUniqueCommits(merged, [commit('bbbbbbbb', [])])).toHaveLength(3);
  });

  it('returns no rows for an empty history', () => {
    expect(buildGitGraphRows([])).toEqual([]);
  });

  it('keeps output lanes running through expanded rows until the next commit', () => {
    const rows = buildGitGraphRows([
      commit('merge001', ['parent01', 'side0002']),
      commit('side0002', ['parent01']),
      commit('parent01', []),
    ]);
    // First row fans out into two lanes: both must continue through the
    // expanded file list to reach the next commit row.
    expect(graphRowContinuationLanes(rows, 0)).toEqual([
      { lane: 0, color: 0 },
      { lane: 1, color: 1 },
    ]);
    expect(graphRowContinuationLanes(rows, 1)).toEqual([
      { lane: 0, color: 0 },
      { lane: 1, color: 1 },
    ]);
    // The last loaded row has nothing below it yet.
    expect(graphRowContinuationLanes(rows, 2)).toEqual([]);
    // Out-of-range indexes are safe and lane X sits at the lane centre.
    expect(graphRowContinuationLanes(rows, 9)).toEqual([]);
    expect(gitGraphLaneX(0)).toBe(GIT_GRAPH_LANE_WIDTH / 2);
    expect(gitGraphLaneX(2)).toBe(GIT_GRAPH_LANE_WIDTH * 2 + GIT_GRAPH_LANE_WIDTH / 2);
  });
});
