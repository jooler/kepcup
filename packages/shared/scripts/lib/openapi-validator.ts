/**
 * KepCup Connect OpenAPI 3.1.0 契约的最小结构校验器。
 *
 * 校验项（都是契约演进中最容易踩坏的约束）：
 *   - openapi 版本、info.title / info.version 存在；
 *   - 路径模板参数（`{x}`）在每个操作内都有对应的 in: path 参数声明；
 *   - 每个操作有 summary、至少一个响应；
 *   - operationId 全局唯一且非空；
 *   - 所有本地 $ref（`#/...`）都能解析到文档内实际存在的位置。
 */

export interface OpenApiValidationIssue {
  readonly code: string;
  readonly location: string;
  readonly message: string;
}

export interface OpenApiValidationSummary {
  readonly openapi: string;
  readonly version: string;
  readonly paths: number;
  readonly operations: number;
  readonly operationIds: number;
  readonly schemas: number;
}

export interface OpenApiValidationResult {
  readonly ok: boolean;
  readonly issues: readonly OpenApiValidationIssue[];
  readonly summary: OpenApiValidationSummary;
}

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const SUPPORTED_OPENAPI = '3.1.0';

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolvePointer(root: JsonObject, pointer: string): unknown {
  if (!pointer.startsWith('#/')) {
    return undefined;
  }
  const parts = pointer
    .slice(2)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current: unknown = root;
  for (const part of parts) {
    if (!isObject(current) || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function collectRefs(value: unknown, path: string, out: { ref: string; location: string }[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectRefs(item, `${path}/${index}`, out));
    return;
  }
  if (!isObject(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === '$ref' && typeof child === 'string') {
      out.push({ ref: child, location: `${path}/$ref` });
    } else {
      collectRefs(child, `${path}/${key}`, out);
    }
  }
}

function pathTemplateParams(path: string): string[] {
  const params: string[] = [];
  for (const match of path.matchAll(/\{([^}]+)\}/g)) {
    params.push(match[1] ?? '');
  }
  return params;
}

export function validateOpenApiDocument(document: unknown): OpenApiValidationResult {
  const issues: OpenApiValidationIssue[] = [];
  const root = isObject(document) ? document : {};
  const openapi = typeof root.openapi === 'string' ? root.openapi : '';
  const info = isObject(root.info) ? root.info : {};
  const version = typeof info.version === 'string' ? info.version : '';

  if (openapi !== SUPPORTED_OPENAPI) {
    issues.push({
      code: 'OPENAPI_VERSION',
      location: 'openapi',
      message: `expected "${SUPPORTED_OPENAPI}", got ${JSON.stringify(openapi)}`,
    });
  }
  if (typeof info.title !== 'string' || info.title.trim() === '') {
    issues.push({ code: 'INFO_TITLE', location: 'info/title', message: 'missing info.title' });
  }
  if (version.trim() === '') {
    issues.push({
      code: 'INFO_VERSION',
      location: 'info/version',
      message: 'missing info.version',
    });
  }

  const rawPaths = isObject(root.paths) ? root.paths : {};
  const pathEntries = Object.entries(rawPaths);
  if (pathEntries.length === 0) {
    issues.push({ code: 'NO_PATHS', location: 'paths', message: 'paths must not be empty' });
  }

  const operationIds = new Set<string>();
  let operationsCount = 0;

  for (const [pathKey, rawPathItem] of pathEntries) {
    if (!pathKey.startsWith('/')) {
      issues.push({
        code: 'PATH_PREFIX',
        location: `paths/${pathKey}`,
        message: 'path must start with "/"',
      });
    }
    if (!isObject(rawPathItem)) {
      issues.push({
        code: 'PATH_ITEM',
        location: `paths/${pathKey}`,
        message: 'path item must be an object',
      });
      continue;
    }
    const inheritedParams = Array.isArray(rawPathItem.parameters) ? rawPathItem.parameters : [];
    for (const method of HTTP_METHODS) {
      const operation = rawPathItem[method];
      if (operation === undefined) continue;
      const location = `paths/${pathKey}/${method}`;
      if (!isObject(operation)) {
        issues.push({ code: 'OPERATION', location, message: 'operation must be an object' });
        continue;
      }
      operationsCount += 1;
      const operationId = operation.operationId;
      if (typeof operationId !== 'string' || operationId.trim() === '') {
        issues.push({ code: 'OPERATION_ID', location, message: 'missing operationId' });
      } else if (operationIds.has(operationId)) {
        issues.push({
          code: 'DUPLICATE_OPERATION_ID',
          location,
          message: `duplicate operationId "${operationId}"`,
        });
      } else {
        operationIds.add(operationId);
      }
      if (typeof operation.summary !== 'string' || operation.summary.trim() === '') {
        issues.push({ code: 'OPERATION_SUMMARY', location, message: 'missing summary' });
      }
      const responses = isObject(operation.responses) ? operation.responses : {};
      const responseKeys = Object.keys(responses);
      if (responseKeys.length === 0) {
        issues.push({
          code: 'NO_RESPONSES',
          location,
          message: 'operation must declare at least one response',
        });
      }
      // 路径模板参数必须被声明（operation 级或 path item 级，允许 $ref 到 components.parameters）。
      const declaredPathParams = new Set<string>();
      const collectParams = (params: unknown): void => {
        if (!Array.isArray(params)) return;
        for (const param of params) {
          let resolved: unknown = param;
          if (isObject(param) && typeof param.$ref === 'string') {
            resolved = resolvePointer(root, param.$ref);
          }
          if (isObject(resolved) && resolved.in === 'path' && typeof resolved.name === 'string') {
            declaredPathParams.add(resolved.name);
          }
        }
      };
      collectParams(inheritedParams);
      collectParams(operation.parameters);
      for (const templateParam of pathTemplateParams(pathKey)) {
        if (!declaredPathParams.has(templateParam)) {
          issues.push({
            code: 'MISSING_PATH_PARAM',
            location,
            message: `path template param "{${templateParam}}" is not declared as in: path parameter`,
          });
        }
      }
    }
  }

  // 所有本地 $ref 必须可解析。
  const refs: { ref: string; location: string }[] = [];
  collectRefs(root, '#', refs);
  for (const { ref, location } of refs) {
    if (!ref.startsWith('#/')) {
      issues.push({ code: 'EXTERNAL_REF', location, message: `external $ref not allowed: ${ref}` });
      continue;
    }
    if (resolvePointer(root, ref) === undefined) {
      issues.push({ code: 'BROKEN_REF', location, message: `unresolvable $ref: ${ref}` });
    }
  }

  const components = isObject(root.components) ? root.components : {};
  const schemas = isObject(components.schemas) ? components.schemas : {};

  return {
    ok: issues.length === 0,
    issues,
    summary: {
      openapi,
      version,
      paths: pathEntries.length,
      operations: operationsCount,
      operationIds: operationIds.size,
      schemas: Object.keys(schemas).length,
    },
  };
}
