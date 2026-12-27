import {
  buildOpenApiTypesSource,
  readCommittedOpenApiTypes,
} from './lib/generate-openapi-types.js';
import { CONNECT_GENERATED_TYPES_PATH } from './lib/spec-paths.js';

try {
  const expected = await buildOpenApiTypesSource();
  let actual: string;
  try {
    actual = await readCommittedOpenApiTypes();
  } catch {
    console.error(
      `Generated connect OpenAPI types are missing at ${CONNECT_GENERATED_TYPES_PATH}; run \`pnpm --filter @kepcup/shared generate:openapi\`.`,
    );
    process.exit(1);
  }
  if (actual !== expected) {
    console.error(
      `Generated connect OpenAPI types are out of date (${CONNECT_GENERATED_TYPES_PATH}). Run \`pnpm --filter @kepcup/shared generate:openapi\` and commit the result.`,
    );
    process.exit(1);
  }
  process.stdout.write('Generated connect OpenAPI types match the OpenAPI 3.1.0 spec.\n');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
