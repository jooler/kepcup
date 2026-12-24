import { AsyncLocalStorage } from 'node:async_hooks';
import type { RpcMethodSpec } from './server.js';

/**
 * 逐 RPC 连接的调用上下文标记：app-port（本机 renderer）、远程遥控端点（手机
 * 连接）、会话端点（账号密码直连）各自在建立连接时分配一个唯一连接 id，该连接
 * 上的所有 RPC handler 都包在这个上下文里执行。
 *
 * 用途：绑在连接上的会话级即时态（如 `conversations.setVoiceMode` 的语音对话
 * 模式）要随连接消失而释放——客户端 reload / 崩溃 / 切后台被回收页面后不会再有
 * 显式退出同步，残留状态若留在 core 里会让后续回合仍按语音模式回复。连接关闭 /
 * 被替换时宿主用同一个 id 调 `orchestrator.releaseVoiceModeConnection()` 清掉
 * 该连接留下的状态。
 */
const storage = new AsyncLocalStorage<string>();

/** 在该连接上下文里执行 `task`（`withConnectionScope` 生成的 handler 内部用）。 */
export function withRpcConnection<T>(connectionId: string, task: () => T): T {
  return storage.run(connectionId, task);
}

/** 当前调用所属的连接 id；不在任何连接上下文里（测试 / 内嵌 core）返回 null。 */
export function currentRpcConnection(): string | null {
  return storage.getStore() ?? null;
}

/** 给一张 RPC 方法表统一套上连接上下文（返回新表，不改原对象）。 */
export function withConnectionScope(
  methods: Record<string, RpcMethodSpec>,
  connectionId: string,
): Record<string, RpcMethodSpec> {
  const wrapped: Record<string, RpcMethodSpec> = {};
  for (const [name, spec] of Object.entries(methods)) {
    wrapped[name] = {
      ...spec,
      handle: (input) => withRpcConnection(connectionId, () => spec.handle(input)),
    };
  }
  return wrapped;
}
