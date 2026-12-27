import { writeOpenApiTypes } from './lib/generate-openapi-types.js';
import { SERVER_GENERATED_TYPES_PATH, SERVER_OPENAPI_SPEC_PATH } from './lib/spec-paths.js';

try {
  await writeOpenApiTypes();
  process.stdout.write(
    `Generated ${SERVER_GENERATED_TYPES_PATH} from ${SERVER_OPENAPI_SPEC_PATH}\n`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
