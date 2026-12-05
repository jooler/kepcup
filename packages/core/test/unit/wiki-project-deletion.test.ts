import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { WikiOwner } from '@kepcup/shared';

import { resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { WikiService } from '../../src/wiki/service.js';
import type { WikiIndex } from '../../src/wiki/fts.js';

/**
 * P3B project deletion: `wiki_search` is shared across projects on PostgreSQL,
 * so the project's rows do not disappear with its `wiki.db` / directory. The
 * lifecycle calls `prepareProjectDeletion` before removing the project, and
 * that hook must drop the owner's index pages (and nothing else).
 */

const dir = mkdtempSync(path.join(tmpdir(), 'wiki-project-deletion-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stubLogger = { info() {}, warn() {}, error() {}, debug() {}, child: () => stubLogger };

interface Rig {
  wiki: WikiService;
  paths: AppPaths;
  cleared: WikiOwner[];
  indexForCalls: WikiOwner[];
}

function makeRig(): Rig {
  const home = path.join(dir, `home-${Math.random().toString(36).slice(2, 8)}`);
  const paths = resolvePaths(home);
  const cleared: WikiOwner[] = [];
  const indexForCalls: WikiOwner[] = [];
  const wiki = new WikiService({
    paths,
    clock: { now: () => 1_000 },
    logger: stubLogger as never,
    jobs: {
      enqueue: async () => 'job_x',
      lastDoneAt: async () => 0,
      lastDoneAtFor: async () => 0,
    },
    bots: { get: async () => null, listActive: async () => [] },
    conversations: { get: async () => null, memberBotIds: async () => [] },
    indexFor: async (owner) => {
      indexForCalls.push(owner);
      return {
        wikiClearPages: async () => {
          cleared.push(owner);
        },
      } as unknown as WikiIndex;
    },
    publish: () => {},
  });
  return { wiki, paths, cleared, indexForCalls };
}

/** Creates the `.git` directory `WikiService.exists` checks. */
function makeWiki(paths: AppPaths, projectId: string): void {
  mkdirSync(path.join(paths.home, 'projects', projectId, 'wiki', '.git'), { recursive: true });
}

describe('WikiService.prepareProjectDeletion (P3B shared wiki_search)', () => {
  it('clears the project owner index when the project has a wiki', async () => {
    const rig = makeRig();
    makeWiki(rig.paths, 'conv_project');
    await rig.wiki.prepareProjectDeletion('conv_project');
    expect(rig.indexForCalls).toEqual([{ kind: 'project', id: 'conv_project' }]);
    expect(rig.cleared).toEqual([{ kind: 'project', id: 'conv_project' }]);
  });

  it('does not open an index for a project without a wiki', async () => {
    const rig = makeRig();
    await rig.wiki.prepareProjectDeletion('conv_without_wiki');
    expect(rig.indexForCalls).toEqual([]);
    expect(rig.cleared).toEqual([]);
  });
});
