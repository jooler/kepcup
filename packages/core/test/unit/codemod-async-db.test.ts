import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The codemod that moves core onto the async `Database` contract pins every
// rewrite it performs in its built-in fixtures (`selftest`); this test keeps
// them part of the package's test run.
describe('codemod-async-db', () => {
  it('passes its built-in fixtures', () => {
    const repo = path.resolve(import.meta.dirname, '../../../..');
    const result = spawnSync(
      process.execPath,
      [path.join(repo, 'scripts/codemod-async-db.mjs'), 'selftest'],
      {
        cwd: repo,
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      console.log(result.stdout);
      console.error(result.stderr);
    }
    expect(result.status).toBe(0);
  }, 120_000);
});
