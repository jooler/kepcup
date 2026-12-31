import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AppError } from '@kepcup/shared';
import { decryptPluginContainer, PluginContainerError } from '@kepcup/shared/plugin-container';

/**
 * 把加密容器文件解密成明文临时文件（设计 72 §5.5）。
 *
 * 生产构建（`dist/plugins/container-worker.js` 存在）在 worker 线程中执行
 * `crypto.scryptSync` + AES-256-GCM 分块解密，避免阻塞 main core 线程；源码 /
 * vitest 直接跑 TS 时没有编译后的 worker 文件，退化为同进程解密（测试用小容器）。
 */
export function decryptFailure(error: unknown): AppError {
  if (error instanceof PluginContainerError) {
    switch (error.reason) {
      case 'invalid_password_input':
        return new AppError('PLUGIN_INVALID', '密码长度必须为 8–128 字节');
      case 'invalid_header':
        return new AppError('PLUGIN_INVALID', `加密插件包格式不合法：${error.message}`);
      default:
        return new AppError('PLUGIN_INVALID', '解密失败：密码错误或插件包已损坏');
    }
  }
  return new AppError(
    'PLUGIN_INVALID',
    `解密失败：密码错误或插件包已损坏${error instanceof Error && error.message.length > 0 ? `（${error.message}）` : ''}`,
  );
}

interface WorkerReply {
  ok: boolean;
  reason?: string;
  message?: string;
}

export async function decryptContainerFile(
  inputPath: string,
  outputPath: string,
  password: string,
): Promise<void> {
  const workerPath = fileURLToPath(new URL('./container-worker.js', import.meta.url));
  if (!existsSync(workerPath)) {
    try {
      const container = await readFile(inputPath);
      const plaintext = decryptPluginContainer(container, password);
      await writeFile(outputPath, plaintext, { mode: 0o600, flag: 'wx' });
      return;
    } catch (error) {
      throw decryptFailure(error);
    }
  }
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData: { inputPath, outputPath, password },
    });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      worker.removeAllListeners();
      void worker.terminate().catch(() => undefined);
      if (error === undefined) resolve();
      else reject(error);
    };
    worker.once('message', (reply: WorkerReply) => {
      if (reply.ok) {
        finish();
        return;
      }
      finish(
        reply.reason === 'invalid_header' || reply.reason === 'invalid_password_input'
          ? new AppError('PLUGIN_INVALID', reply.message ?? '加密插件包格式不合法')
          : new AppError('PLUGIN_INVALID', '解密失败：密码错误或插件包已损坏'),
      );
    });
    worker.once('error', (error) => finish(decryptFailure(error)));
    worker.once('exit', (code) => {
      if (code !== 0)
        finish(new AppError('PLUGIN_INVALID', `解密失败：解密进程异常退出（${code}）`));
    });
  });
}
