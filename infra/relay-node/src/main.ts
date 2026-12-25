/**
 * 进程入口：加载环境变量 → 启动 Node 中转 → 处理 SIGTERM / SIGINT 优雅退出。
 * 日志只输出生命周期事件，不包含客户端 IP 或会话 id。
 */

import type { RelayPushSender } from '../../cloudflare/relay/src/push-protocol';
import { createNodeApnsSender } from './apns';
import { loadConfig } from './config';
import { createRelayServer } from './server';

function log(message: string): void {
  process.stdout.write(`${new Date().toISOString()} relay-node ${message}\n`);
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(
      `relay-node invalid config: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  const logError = (error: Error): void => {
    process.stderr.write(`relay-node server error: ${error.message}\n`);
  };
  let pushSender: RelayPushSender | undefined;
  if (config.apns.enabled) {
    try {
      pushSender = createNodeApnsSender({
        keyId: config.apns.keyId,
        teamId: config.apns.teamId,
        keyP8: config.apns.keyP8,
        bundleId: config.apns.bundleId,
        onError: (message) => {
          process.stderr.write(`relay-node ${message}\n`);
        },
      });
    } catch (error) {
      // 推送初始化失败不能影响中转转发：降级为未配置。
      log(
        `apns push disabled (initialization failed: ${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
  } else {
    log(`apns push disabled (${config.apns.reason})`);
  }

  const relay = createRelayServer({
    host: config.host,
    port: config.port,
    trustProxy: config.trustProxy,
    staticDir: config.staticDir,
    ...(pushSender === undefined ? {} : { pushSender }),
    onError: logError,
  });

  try {
    const address = await relay.listen();
    log(`listening on ${address.host}:${address.port} (trustProxy=${String(config.trustProxy)})`);
  } catch (error) {
    process.stderr.write(
      `relay-node failed to listen: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received, draining`);
    // 兜底：close() 本身有 3s 强制终止；若外部原因仍未退出，10s 后强制退出。
    const hardDeadline = setTimeout(() => process.exit(1), 10_000);
    hardDeadline.unref();
    void relay.close(3000).then(() => {
      log('closed');
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

void main();
