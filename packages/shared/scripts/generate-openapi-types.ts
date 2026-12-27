import { writeOpenApiTypes } from './lib/generate-openapi-types.js';
import { CONNECT_GENERATED_TYPES_PATH, CONNECT_OPENAPI_SPEC_PATH } from './lib/spec-paths.js';

try {
  await writeOpenApiTypes();
  process.stdout.write(
    `Generated ${CONNECT_GENERATED_TYPES_PATH} from ${CONNECT_OPENAPI_SPEC_PATH}\n`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
