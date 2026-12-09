import type { MigrationSpec } from '@kepcup/schema';

/**
 * D153: run-level background transaction flag. Existing rows default to 0
 * (foreground), so behavior is unchanged until a caller sets it.
 */
export const spec: MigrationSpec = {
  name: 'background',
  store: 'runs',
  versions: { sqlite: 19, postgres: 2 },
  operations: [
    {
      kind: 'addColumn',
      table: 'runs',
      column: {
        name: 'background',
        type: 'bool01',
        notNull: true,
        default: { kind: 'literal', value: 0 },
      },
    },
  ],
};
