import { readFile } from 'node:fs/promises';
import { SERVER_GO_SPEC_COPY_PATH, SERVER_OPENAPI_SPEC_PATH } from './lib/spec-paths.js';

// 校验 Go 服务端私有仓（apps/server）里的契约副本与权威源逐字节一致。
// 公开仓 checkout 不含嵌套私有仓 → 副本不存在（ENOENT）时跳过（不失败）；其它读取异常一律报错。
let copy: string;
try {
  copy = await readFile(SERVER_GO_SPEC_COPY_PATH, 'utf8');
} catch (error) {
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    process.stdout.write(
      `Server spec copy not present at ${SERVER_GO_SPEC_COPY_PATH} (nested private repo not checked out); skipping sync check.\n`,
    );
    process.exit(0);
  }
  console.error(
    `Failed to read server spec copy at ${SERVER_GO_SPEC_COPY_PATH}: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exit(1);
}
try {
  const authoritative = await readFile(SERVER_OPENAPI_SPEC_PATH, 'utf8');
  if (copy !== authoritative) {
    console.error(
      'apps/server/api/openapi.yaml is out of sync with packages/shared/src/server/openapi.yaml. Run apps/server/scripts/sync-openapi.sh.',
    );
    process.exit(1);
  }
  process.stdout.write(
    'apps/server/api/openapi.yaml matches packages/shared/src/server/openapi.yaml.\n',
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
