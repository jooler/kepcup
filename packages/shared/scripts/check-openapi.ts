import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { validateOpenApiDocument, type OpenApiValidationIssue } from './lib/openapi-validator.js';
import { CONNECT_OPENAPI_SPEC_PATH } from './lib/spec-paths.js';

function printIssues(issues: readonly OpenApiValidationIssue[]): void {
  for (const issue of issues) {
    console.error(`- [${issue.code}] ${issue.location}: ${issue.message}`);
  }
}

try {
  const source = await readFile(CONNECT_OPENAPI_SPEC_PATH, 'utf8');
  // Strict YAML parsing (default uniqueKeys: true); duplicate mapping keys fail here.
  const document: unknown = parse(source);
  const result = validateOpenApiDocument(document);
  if (!result.ok) {
    console.error(`OpenAPI validation failed with ${result.issues.length} issue(s):`);
    printIssues(result.issues);
    process.exit(1);
  }
  const summary = result.summary;
  process.stdout.write(
    `Connect OpenAPI ${summary.version} (${summary.openapi}) OK: ${summary.paths} paths, ${summary.operations} operations, ${summary.operationIds} unique operationIds, ${summary.schemas} schemas.\n`,
  );
} catch (error) {
  console.error(
    `Failed to read/parse/validate connect OpenAPI spec at ${CONNECT_OPENAPI_SPEC_PATH}: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exitCode = 1;
}
