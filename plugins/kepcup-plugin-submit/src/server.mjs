/**
 * MCP stdio 服务端（newline-delimited JSON-RPC 2.0）：initialize / ping / tools/list /
 * tools/call / notifications/cancelled。不依赖第三方 SDK。
 */
import readline from 'node:readline';

const PROTOCOL_FALLBACK = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-12-05',
  '2024-11-05',
  '2024-10-07',
]);

/**
 * @param {{
 *   serverInfo: { name: string, version: string },
 *   instructions?: string,
 *   tools: Array<Record<string, unknown>>,
 *   callTool: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>,
 *   debug?: (line: string) => void,
 * }} options
 */
export function createJsonRpcServer(options) {
  const debug = options.debug ?? (() => {});
  /** @type {Map<string, AbortController>} */
  const inFlight = new Map();

  function responseOk(id, result) {
    return { jsonrpc: '2.0', id, result };
  }
  function responseError(id, code, message) {
    return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
  }

  async function handleRequest(request) {
    const id = request.id;
    const method = typeof request.method === 'string' ? request.method : '';
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    if (method === 'initialize') {
      const requested = params.protocolVersion;
      return responseOk(id, {
        protocolVersion:
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : PROTOCOL_FALLBACK,
        capabilities: { tools: { listChanged: false } },
        serverInfo: options.serverInfo,
        ...(options.instructions ? { instructions: options.instructions } : {}),
      });
    }
    if (method === 'ping') return responseOk(id, {});
    if (method === 'tools/list') return responseOk(id, { tools: options.tools });
    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments !== null &&
        typeof params.arguments === 'object' &&
        !Array.isArray(params.arguments)
          ? params.arguments
          : {};
      const controller = new AbortController();
      inFlight.set(String(id), controller);
      try {
        const text = await options.callTool(name, args, controller.signal);
        return responseOk(id, { content: [{ type: 'text', text }], isError: false });
      } catch (error) {
        debug(
          `tool ${name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
        const message = error instanceof Error ? error.message : String(error);
        return responseOk(id, {
          content: [{ type: 'text', text: `错误：${message}` }],
          isError: true,
        });
      } finally {
        inFlight.delete(String(id));
      }
    }
    return responseError(id, -32601, `Method not found: ${method}`);
  }

  async function handleMessage(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return responseError(null, -32600, 'Invalid Request');
    }
    if (typeof message.id === 'undefined') {
      if (message.method === 'notifications/cancelled') {
        const params =
          message.params !== null && typeof message.params === 'object' ? message.params : {};
        const controller = inFlight.get(String(params.requestId));
        if (controller !== undefined) controller.abort(new Error('cancelled'));
      }
      return null;
    }
    try {
      return await handleRequest(message);
    } catch (error) {
      debug(
        `request failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      return responseError(message.id, -32603, 'Internal error');
    }
  }

  /** 解析一行 JSON 文本并处理（解析失败返回 -32700）。 */
  async function handleLine(line) {
    const raw = String(line ?? '').trim();
    if (raw === '') return null;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return responseError(null, -32700, 'Parse error');
    }
    return await handleMessage(message);
  }

  function runStdio() {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      void handleLine(line).then((response) => {
        if (response !== null && response !== undefined) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      });
    });
    rl.on('close', () => {
      process.exit(0);
    });
    process.stdout.on('error', (error) => {
      if (error.code !== 'EPIPE') throw error;
    });
    process.on('uncaughtException', (error) => {
      debug(`uncaught: ${error.stack ?? error.message}`);
      process.exit(1);
    });
    process.on('unhandledRejection', (error) => {
      debug(
        `unhandled: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
    });
  }

  return { handleMessage, handleLine, runStdio };
}
