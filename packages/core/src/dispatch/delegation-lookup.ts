import type { Delegation } from '@kepcup/shared';
import type { DelegationsService } from '../domain/delegations.js';

/**
 * D157: resolves which delegation a run / task belongs to when a `bot_direct`
 * conversation is a persistent pair conversation shared by many delegations.
 * Lookup order:
 * 1. `run_id` = the run itself (a delegated turn, including an update turn);
 * 2. the task's `originRunId` (a task started by a delegated turn);
 * 3. the task id in `task_ids_json` (a followed task, e.g. a retry whose
 *    origin run was rebound to a later update turn).
 */
export async function delegationOfRun(
  deps: {
    runs?: { get(id: string): Promise<{ id: string; originRunId: string | null } | null> };
    delegations: Pick<DelegationsService, 'anyByRun' | 'byTaskId'>;
  },
  runId: string | null | undefined,
): Promise<Delegation | null> {
  if (runId === null || runId === undefined || runId.length === 0) return null;
  const direct = await deps.delegations.anyByRun(runId);
  if (direct !== null) return direct;
  const byTask = await deps.delegations.byTaskId(runId);
  if (byTask !== null) return byTask;
  const run = deps.runs !== undefined ? await deps.runs.get(runId) : null;
  if (run === null || run.originRunId === null) return null;
  return (
    (await deps.delegations.anyByRun(run.originRunId)) ??
    (await deps.delegations.byTaskId(run.originRunId))
  );
}
