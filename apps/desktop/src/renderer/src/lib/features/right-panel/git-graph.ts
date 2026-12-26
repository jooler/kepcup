import type { GitCommit, GitCommitRef } from '@kepcup/shared';

/**
 * Pure lane layout for the Git tab Source Control Graph, adapted from VS Code's
 * `scmHistory.ts` model: every row has `input` lanes (waiting for a commit
 * from the previous row), a node lane/colour and `output` lanes (what the next
 * row receives). SVG paths are generated per row so the component only renders
 * the resulting geometry.
 *
 * Coordinates: lane spacing 11px, row height 22px, node centred at y=11.
 */

export const GIT_GRAPH_LANE_WIDTH = 11;
export const GIT_GRAPH_ROW_HEIGHT = 22;
export const GIT_GRAPH_LANE_COLORS = 5;

export interface GitGraphLane {
  /** Commit hash this lane is waiting for. */
  id: string;
  /** 0..4 palette index (mapped to --git-graph-1..5 by the UI). */
  color: number;
}

export interface GitGraphPath {
  d: string;
  color: number;
}

export interface GitGraphRef extends GitCommitRef {
  color: number;
}

export interface GitGraphRow {
  commit: GitCommit;
  laneCount: number;
  nodeLane: number;
  nodeColor: number;
  isHead: boolean;
  isMerge: boolean;
  paths: GitGraphPath[];
  refs: GitGraphRef[];
  inputLanes: GitGraphLane[];
  outputLanes: GitGraphLane[];
}

export interface BuildGraphOptions {
  /** Current HEAD oid (for the HEAD double-ring marker). */
  head?: string | null;
}

function laneX(lane: number): number {
  return lane * GIT_GRAPH_LANE_WIDTH + GIT_GRAPH_LANE_WIDTH / 2;
}

/** Horizontal centre (px) of a graph lane; used for nodes and expanded-row lines. */
export function gitGraphLaneX(lane: number): number {
  return laneX(lane);
}

function verticalPath(lane: number, y1: number, y2: number): string {
  return `M ${String(laneX(lane))} ${String(y1)} L ${String(laneX(lane))} ${String(y2)}`;
}

function curvePath(fromLane: number, fromY: number, toLane: number, toY: number): string {
  const x1 = laneX(fromLane);
  const x2 = laneX(toLane);
  const midY = (fromY + toY) / 2;
  return `M ${String(x1)} ${String(fromY)} C ${String(x1)} ${String(midY)}, ${String(x2)} ${String(midY)}, ${String(x2)} ${String(toY)}`;
}

/**
 * Builds one graph row per commit (newest first). Lane colours and positions
 * are deterministic and recomputed from the first commit, so appending a page
 * never changes earlier rows.
 */
export function buildGitGraphRows(
  commits: readonly GitCommit[],
  options: BuildGraphOptions = {},
): GitGraphRow[] {
  const rows: GitGraphRow[] = [];
  let previousOutput: GitGraphLane[] = [];
  let previousLength = 0;
  let nextColor = 0;
  const allocateColor = (): number => {
    const color = nextColor;
    nextColor = (nextColor + 1) % GIT_GRAPH_LANE_COLORS;
    return color;
  };

  for (const commit of commits) {
    const input: GitGraphLane[] = previousOutput.map((lane) => ({ ...lane }));
    const appendedTip = input.length === 0 || !input.some((lane) => lane.id === commit.hash);
    let createdLaneIndex = -1;
    if (!input.some((lane) => lane.id === commit.hash)) {
      createdLaneIndex = input.length;
      input.push({ id: commit.hash, color: allocateColor() });
    }
    const matches: number[] = [];
    input.forEach((lane, index) => {
      if (lane.id === commit.hash) matches.push(index);
    });
    const nodeLane = matches[0] ?? 0;
    const nodeColor = input[nodeLane]?.color ?? 0;
    const duplicateMatches = new Set(matches.slice(1));

    const paths: GitGraphPath[] = [];
    const output: GitGraphLane[] = [];
    /** Map original input lane index -> output lane index (for surviving lanes). */
    const survivingOutputIndex = new Map<number, number>();

    // Non-matching lanes survive; matching duplicates are merged into nodeLane.
    for (let index = 0; index < input.length; index += 1) {
      if (duplicateMatches.has(index)) continue;
      if (index === nodeLane) {
        if (commit.parents.length > 0) {
          const firstParent = commit.parents[0]!;
          output.push({ id: firstParent, color: nodeColor });
          survivingOutputIndex.set(index, output.length - 1);
        }
        continue;
      }
      output.push({ ...input[index]! });
      survivingOutputIndex.set(index, output.length - 1);
    }
    const nodeOutputIndex = survivingOutputIndex.get(nodeLane);
    const extraParentOutputIndices: number[] = [];
    for (let parentIndex = 1; parentIndex < commit.parents.length; parentIndex += 1) {
      output.push({ id: commit.parents[parentIndex]!, color: allocateColor() });
      extraParentOutputIndices.push(output.length - 1);
    }

    // Draw incoming lanes (above the node row).
    for (let index = 0; index < input.length; index += 1) {
      const lane = input[index]!;
      if (index === nodeLane) {
        if (!(appendedTip && createdLaneIndex === index) && previousLength > index) {
          paths.push({ d: verticalPath(index, 0, GIT_GRAPH_ROW_HEIGHT / 2), color: lane.color });
        }
        continue;
      }
      if (duplicateMatches.has(index)) {
        paths.push({
          d: curvePath(index, 0, nodeLane, GIT_GRAPH_ROW_HEIGHT / 2),
          color: lane.color,
        });
        continue;
      }
      const outIndex = survivingOutputIndex.get(index) ?? index;
      if (outIndex === index) {
        paths.push({ d: verticalPath(index, 0, GIT_GRAPH_ROW_HEIGHT), color: lane.color });
      } else {
        paths.push({ d: curvePath(index, 0, outIndex, GIT_GRAPH_ROW_HEIGHT), color: lane.color });
      }
    }

    // Draw outgoing continuation for the first parent and branch-outs for
    // additional merge parents.
    if (nodeOutputIndex !== undefined) {
      paths.push({
        d: verticalPath(nodeOutputIndex, GIT_GRAPH_ROW_HEIGHT / 2, GIT_GRAPH_ROW_HEIGHT),
        color: nodeColor,
      });
    }
    extraParentOutputIndices.forEach((outIndex, parentOffset) => {
      const parentColor = output[outIndex]?.color ?? nodeColor;
      // Curve starts at the node center and fans out to the new lane at the
      // bottom of the row (visible as the merge branch line).
      paths.push({
        d: curvePath(nodeLane, GIT_GRAPH_ROW_HEIGHT / 2, outIndex, GIT_GRAPH_ROW_HEIGHT),
        color: parentColor,
      });
      void parentOffset;
    });

    const maxLanes = Math.max(input.length, output.length, 1);
    const isHead = options.head != null && options.head !== '' && commit.hash === options.head;
    const refs: GitGraphRef[] = commit.refs.map((ref) => ({ ...ref, color: nodeColor }));
    rows.push({
      commit,
      laneCount: maxLanes,
      nodeLane,
      nodeColor,
      isHead,
      isMerge: commit.parents.length > 1,
      paths,
      refs,
      inputLanes: input,
      outputLanes: output,
    });
    previousOutput = output;
    previousLength = output.length;
  }
  return rows;
}

/**
 * Appends a later Graph page while dropping commits already on screen. History
 * can gain commits between page requests, so `skip` pages may overlap; duplicate
 * hashes would break the keyed `{#each}` list.
 */
export function appendUniqueCommits(
  existing: readonly GitCommit[],
  incoming: readonly GitCommit[],
): GitCommit[] {
  const seen = new Set(existing.map((commit) => commit.hash));
  const merged = [...existing];
  for (const commit of incoming) {
    if (seen.has(commit.hash)) continue;
    seen.add(commit.hash);
    merged.push(commit);
  }
  return merged;
}

/** CSS variable name for a lane palette index (0..4). */
export function graphColorVar(color: number): string {
  const index = ((color % GIT_GRAPH_LANE_COLORS) + GIT_GRAPH_LANE_COLORS) % GIT_GRAPH_LANE_COLORS;
  return `var(--git-graph-${String(index + 1)})`;
}

export interface GitGraphContinuationLane {
  /** Output-lane index (same x as the next row's input lane). */
  lane: number;
  color: number;
}

/**
 * Vertical lanes that must run through an expanded commit's file list so the
 * graph lines stay unbroken between this row and the next commit row. Empty
 * for the last loaded row (nothing below it to connect to yet).
 */
export function graphRowContinuationLanes(
  rows: readonly GitGraphRow[],
  rowIndex: number,
): GitGraphContinuationLane[] {
  const row = rows[rowIndex];
  if (row === undefined || rowIndex >= rows.length - 1) return [];
  return row.outputLanes.map((lane, index) => ({ lane: index, color: lane.color }));
}
