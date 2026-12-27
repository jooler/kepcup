import {
  buildOpenApiTypesSource,
  readCommittedOpenApiTypes,
} from './lib/generate-openapi-types.js';
import { SERVER_GENERATED_TYPES_PATH } from './lib/spec-paths.js';

try {
  const expected = await buildOpenApiTypesSource();
  let actual: string;
  try {
    actual = await readCommittedOpenApiTypes();
  } catch {
    console.error(
      `Generated server OpenAPI types are missing at ${SERVER_GENERATED_TYPES_PATH}; run \`pnpm --filter @kepcup/shared generate:openapi\`.`,
    );
    process.exit(1);
  }
  if (actual !== expected) {
    console.error(
      `Generated server OpenAPI types are out of date (${SERVER_GENERATED_TYPES_PATH}). Run \`pnpm --filter @kepcup/shared generate:openapi\` and commit the result.`,
    );
    process.exit(1);
  }
  process.stdout.write('Generated server OpenAPI types match the OpenAPI 3.1.0 spec.\n');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
