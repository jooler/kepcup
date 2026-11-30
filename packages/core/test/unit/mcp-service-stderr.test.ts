import { describe, expect, it } from 'vitest';
import type { McpServer, Settings } from '@kepcup/shared';
import { McpService } from '../../src/mcp/service.js';

/**
 * A stdio child that exits before the initialize handshake is otherwise reported as a
 * bare "MCP connection closed" (pi-mcp's generic message). The actionable reason is on
 * its stderr — surface it, with resolved secret values redacted.
 */

const LOGGER = { info() {}, warn() {}, error() {}, debug() {} } as never;

function serviceWith(server: McpServer): McpService {
  return new McpService({
    settings: {
      get: () => ({ mcpServers: [server] }) as unknown as Settings,
      update: (patch: Partial<Settings>) => patch as Settings,
    } as never,
    secrets: {
      getValue: (name: string) => (name === 'mcp:srv:env:API_KEY' ? 'super-secret-value' : null),
      hasValue: () => true,
      redact: (text: string) => text,
    } as never,
    logger: LOGGER,
    clock: { now: () => 0 } as never,
    statusSink: { emit: () => undefined },
  });
}

describe('stdio connect failures surface child stderr', () => {
  it('appends the actionable stderr tail and redacts resolved secrets', async () => {
    const script =
      'process.stderr.write("error: No interpreter found for Python 3.12\\n");' +
      'process.stderr.write("debug key=" + process.env.API_KEY + "\\n");' +
      'process.exit(2)';
    const server: McpServer = {
      id: 'srv',
      name: '坏服务',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', script],
      env: { API_KEY: 'secret:env:API_KEY' },
      enabled: true,
      autoApprove: false,
      auth: 'none',
    };
    const error = await serviceWith(server)
      .testServer(server)
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('No interpreter found for Python 3.12');
    expect(message).not.toContain('super-secret-value');
    expect(message).toContain('***');
  });
});
