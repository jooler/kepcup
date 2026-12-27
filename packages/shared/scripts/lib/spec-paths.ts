import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = dirname(fileURLToPath(import.meta.url));

/** packages/shared */
export const SHARED_PACKAGE_ROOT = resolve(currentDir, '../..');
/** 宿主仓根（kepcup） */
export const HOST_REPO_ROOT = resolve(SHARED_PACKAGE_ROOT, '../..');

/** 契约权威源：KepCup Connect（C 端公共平台，公开客户端可见部分）OpenAPI 3.1.0 */
export const CONNECT_OPENAPI_SPEC_PATH = resolve(SHARED_PACKAGE_ROOT, 'src/connect/openapi.yaml');
/** 生成的 TS 类型 */
export const CONNECT_GENERATED_TYPES_PATH = resolve(
  SHARED_PACKAGE_ROOT,
  'src/connect/generated/openapi.ts',
);
/** Go 服务端私有仓内的契约副本（嵌套仓未 clone 时不存在） */
export const CONNECT_GO_SPEC_COPY_PATH = resolve(HOST_REPO_ROOT, 'apps/connect/api/openapi.yaml');
