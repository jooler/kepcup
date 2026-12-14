import { describe, expect, it } from 'vitest';
import { MCP_CALL_TIMEOUT_MS, type McpServer, type McpServerSource } from '@kepcup/shared';

import { MCP_LOCAL_CALL_TIMEOUT_MS, mcpCallTimeoutMs } from '../../src/mcp/service.js';

/**
 * `callTool` 的时限口径：远端 server 60s；本机 MCPB 包（独立安装 / 插件内嵌 / 实例
 * 模版）允许长任务（渲染桥与插件自己的上限是 300s，调用层必须多留回传时间）。
 */
function serverWith(source?: McpServerSource): Pick<McpServer, 'source'> {
  return source === undefined ? {} : { source };
}

const pluginSource = (mcpb: boolean): McpServerSource => ({
  kind: 'plugin',
  pluginId: 'io.kepcup/poster-generator',
  version: '0.4.1',
  key: 'poster',
  ...(mcpb ? { mcpb: { name: 'poster-generator', version: '0.4.1', sha256: 'a'.repeat(64) } } : {}),
});

describe('mcpCallTimeoutMs', () => {
  it('远端 / 无来源的 server 用 60s 默认', () => {
    expect(mcpCallTimeoutMs(serverWith())).toBe(MCP_CALL_TIMEOUT_MS);
    expect(
      mcpCallTimeoutMs(
        serverWith({ kind: 'plugin', pluginId: 'io.example/remote', version: '1.0.0', key: 'api' }),
      ),
    ).toBe(MCP_CALL_TIMEOUT_MS);
  });

  it('本机 MCPB 包（独立 / 插件内嵌 / 实例模版）用长任务上限', () => {
    expect(
      mcpCallTimeoutMs(
        serverWith({
          kind: 'mcpb',
          name: 'poster-generator',
          version: '0.4.1',
          sha256: 'b'.repeat(64),
        }),
      ),
    ).toBe(MCP_LOCAL_CALL_TIMEOUT_MS);
    expect(mcpCallTimeoutMs(serverWith(pluginSource(true)))).toBe(MCP_LOCAL_CALL_TIMEOUT_MS);
    expect(
      mcpCallTimeoutMs(
        serverWith({
          kind: 'instance',
          pluginId: 'io.kepcup/poster-generator',
          instanceId: 'inst_1',
          mcpb: { name: 'poster-generator', version: '0.4.1', sha256: 'c'.repeat(64) },
        }),
      ),
    ).toBe(MCP_LOCAL_CALL_TIMEOUT_MS);
  });

  it('插件来源但没有内嵌 MCPB（http）仍按远端 60s', () => {
    expect(mcpCallTimeoutMs(serverWith(pluginSource(false)))).toBe(MCP_CALL_TIMEOUT_MS);
  });

  it('长任务上限比渲染链路自己的 300s 时限更长，超时错误能先回传', () => {
    expect(MCP_LOCAL_CALL_TIMEOUT_MS).toBeGreaterThan(300_000);
  });
});
