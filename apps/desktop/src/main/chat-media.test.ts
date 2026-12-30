import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  netFetch: vi.fn(),
  handle: vi.fn(),
  registerSchemesAsPrivileged: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: mocks.registerSchemesAsPrivileged },
  shell: { openExternal: vi.fn() },
  net: { fetch: mocks.netFetch },
}));

import { registerAppsUiScheme } from './apps-ui';
import { installChatMediaProtocol } from './chat-media';
import { CHAT_MEDIA_SCHEME } from '@kepcup/chat-store';

describe('kepcup-chat 协议注册与主进程装配', () => {
  beforeEach(() => {
    mocks.netFetch.mockReset();
    mocks.handle.mockReset();
    mocks.registerSchemesAsPrivileged.mockReset();
  });

  it('registerAppsUiScheme 把 kepcup-chat 注册为特权协议（stream + supportFetchAPI）', () => {
    registerAppsUiScheme();
    expect(mocks.registerSchemesAsPrivileged).toHaveBeenCalledTimes(1);
    const schemes = mocks.registerSchemesAsPrivileged.mock.calls[0]![0] as Array<{
      scheme: string;
      privileges: Record<string, boolean>;
    }>;
    const chat = schemes.find((entry) => entry.scheme === CHAT_MEDIA_SCHEME);
    expect(chat?.privileges).toEqual({
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
      corsEnabled: false,
    });
  });

  it('installChatMediaProtocol 在默认 session 上挂 kepcup-chat handler 并经 net.fetch 转发', async () => {
    const resolve = vi.fn(async () => ({
      url: 'https://oss.example/media?sig=secret',
      mime: 'video/mp4',
    }));
    installChatMediaProtocol({ protocol: { handle: mocks.handle } } as never, { resolve });
    expect(mocks.handle).toHaveBeenCalledWith(CHAT_MEDIA_SCHEME, expect.any(Function));
    const handler = mocks.handle.mock.calls[0]![1] as (request: unknown) => Promise<Response>;
    mocks.netFetch.mockResolvedValueOnce(
      new Response('bytes', { status: 206, headers: { 'content-range': 'bytes 0-4/10' } }),
    );
    const response = await handler({
      method: 'GET',
      url: 'kepcup-chat://attachment/att-9?variant=original',
      headers: new Headers({ Range: 'bytes=0-4' }),
    });
    expect(resolve).toHaveBeenCalledWith({ attachmentId: 'att-9', variant: 'original' });
    expect(mocks.netFetch).toHaveBeenCalledWith('https://oss.example/media?sig=secret', {
      method: 'GET',
      headers: { Range: 'bytes=0-4' },
    });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('bytes');
  });
});
