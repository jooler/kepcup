import { readFile, writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { decryptPluginContainer, PluginContainerError } from '@kepcup/shared/plugin-container';

/**
 * 加密插件包解密 worker（设计 72 §5.5）：在独立线程里执行 `scryptSync`（N=32768
 * 大约占 32MiB 内存 / 数十毫秒）与 AES-256-GCM 分块解密，避免阻塞 core 主线程。
 * 只在成功时写完整明文文件（`wx`）；任何失败都不留半成品。
 */
interface WorkerInput {
  inputPath: string;
  outputPath: string;
  password: string;
}

const { inputPath, outputPath, password } = workerData as WorkerInput;

try {
  const container = await readFile(inputPath);
  const plaintext = decryptPluginContainer(container, password);
  await writeFile(outputPath, plaintext, { mode: 0o600, flag: 'wx' });
  parentPort?.postMessage({ ok: true });
} catch (error) {
  parentPort?.postMessage({
    ok: false,
    reason: error instanceof PluginContainerError ? error.reason : 'corrupt',
    message: error instanceof Error ? error.message : String(error),
  });
}
