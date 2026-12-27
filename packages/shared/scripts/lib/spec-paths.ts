import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = dirname(fileURLToPath(import.meta.url));

/** packages/shared */
export const SHARED_PACKAGE_ROOT = resolve(currentDir, '../..');
/** 宿主仓根（kepcup） */
export const HOST_REPO_ROOT = resolve(SHARED_PACKAGE_ROOT, '../..');

/** 契约权威源：KepCup C 端 server（公开客户端可见部分）OpenAPI 3.1.0 */
export const SERVER_OPENAPI_SPEC_PATH = resolve(SHARED_PACKAGE_ROOT, 'src/server/openapi.yaml');
/** 生成的 TS 类型 */
export const SERVER_GENERATED_TYPES_PATH = resolve(
  SHARED_PACKAGE_ROOT,
  'src/server/generated/openapi.ts',
);
/** Go 服务端私有仓内的契约副本（嵌套仓未 clone 时不存在） */
export const SERVER_GO_SPEC_COPY_PATH = resolve(HOST_REPO_ROOT, 'apps/server/api/openapi.yaml');
