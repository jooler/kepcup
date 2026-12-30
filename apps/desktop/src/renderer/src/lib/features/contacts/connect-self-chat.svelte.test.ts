import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, t } from '$lib/i18n';
import type { ConnectImStatus } from '$lib/features/connect-im/connect-im.svelte';
import {
  ConnectContactChatOpener,
  ConnectSelfChatOpener,
  type ConnectContactChatDeps,
  type ConnectSelfChatDeps,
} from './connect-self-chat.svelte';

interface FakeDeps {
  deps: ConnectSelfChatDeps;
  setStatus: (status: ConnectImStatus) => void;
  init: ReturnType<typeof vi.fn>;
  waitReady: ReturnType<typeof vi.fn>;
  openSelfConversation: ReturnType<typeof vi.fn>;
  openConversation: ReturnType<typeof vi.fn>;
  notifyError: ReturnType<typeof vi.fn>;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDeps(
  initial: ConnectImStatus,
  overrides: Partial<ConnectSelfChatDeps> = {},
): FakeDeps {
  let status = initial;
  const errorText: string | null = null;
  const init = vi.fn(async () => {
    status = 'ready';
  });
  const waitReady = vi.fn(async () => {});
  const openSelfConversation = vi.fn(async () => 'conv-self');
  const openConversation = vi.fn();
  const notifyError = vi.fn();
  const deps: ConnectSelfChatDeps = {
    status: () => status,
    init,
    waitReady,
    error: () => errorText,
    openSelfConversation,
    openConversation,
    notifyError,
    ...overrides,
  };
  return {
    deps,
    setStatus: (next) => {
      status = next;
    },
    init,
    waitReady,
    openSelfConversation,
    openConversation,
    notifyError,
  };
}

beforeEach(() => {
  i18n.setLocale('zh-CN');
  vi.clearAllMocks();
});

describe('ConnectSelfChatOpener（通讯录自己条目的「给自己发消息」）', () => {
  it('连点只发一次请求，成功后进入自我会话并复位在途状态', async () => {
    const fake = makeDeps('ready');
    const gate = deferred<string>();
    fake.openSelfConversation.mockReturnValueOnce(gate.promise);
    const opener = new ConnectSelfChatOpener(fake.deps);

    const first = opener.open();
    const second = opener.open();
    expect(opener.pending).toBe(true);
    expect(fake.openSelfConversation).toHaveBeenCalledTimes(1);

    gate.resolve('conv-self');
    await Promise.all([first, second]);
    expect(fake.openSelfConversation).toHaveBeenCalledTimes(1);
    expect(fake.openConversation).toHaveBeenCalledTimes(1);
    expect(fake.openConversation).toHaveBeenCalledWith('conv-self');
    expect(fake.notifyError).not.toHaveBeenCalled();
    expect(opener.pending).toBe(false);
  });

  it('Connect 初始化中（loading）等待就绪后再打开，不误报「尚未连接」', async () => {
    const fake = makeDeps('loading');
    fake.waitReady.mockImplementationOnce(async () => {
      fake.setStatus('ready');
    });
    const opener = new ConnectSelfChatOpener(fake.deps);

    await opener.open();
    expect(fake.waitReady).toHaveBeenCalledTimes(1);
    expect(fake.init).not.toHaveBeenCalled();
    expect(fake.openSelfConversation).toHaveBeenCalledTimes(1);
    expect(fake.openConversation).toHaveBeenCalledWith('conv-self');
    expect(fake.notifyError).not.toHaveBeenCalled();
  });

  it('idle 时先 init 再打开', async () => {
    const fake = makeDeps('idle');
    fake.init.mockImplementationOnce(async () => {
      fake.setStatus('loading');
    });
    fake.waitReady.mockImplementationOnce(async () => {
      fake.setStatus('ready');
    });
    const opener = new ConnectSelfChatOpener(fake.deps);

    await opener.open();
    expect(fake.init).toHaveBeenCalledTimes(1);
    expect(fake.waitReady).toHaveBeenCalledTimes(1);
    expect(fake.openSelfConversation).toHaveBeenCalledTimes(1);
    expect(fake.notifyError).not.toHaveBeenCalled();
  });

  it('等待超时仍未就绪：提示「尚未就绪」而非「尚未连接」或去登录', async () => {
    const fake = makeDeps('loading');
    const opener = new ConnectSelfChatOpener(fake.deps);

    await opener.open();
    expect(fake.waitReady).toHaveBeenCalledTimes(1);
    expect(fake.openSelfConversation).not.toHaveBeenCalled();
    expect(fake.notifyError).toHaveBeenCalledTimes(1);
    const message = String(fake.notifyError.mock.calls[0]?.[0] ?? '');
    expect(message).toBe(t('connectIm.selfChatNotReady'));
    expect(message).not.toBe(t('connectIm.notConnected'));
    expect(message).not.toBe(t('connectIm.notLoggedInHint'));
    expect(opener.pending).toBe(false);
  });

  it('未登录 / 错误态分别给登录引导与具体错误，不打开会话', async () => {
    const unauth = makeDeps('unauthenticated');
    await new ConnectSelfChatOpener(unauth.deps).open();
    expect(unauth.notifyError).toHaveBeenCalledWith(t('connectIm.notLoggedInHint'));
    expect(unauth.openSelfConversation).not.toHaveBeenCalled();

    const errored = makeDeps('error', { error: () => '连接配置错误' });
    await new ConnectSelfChatOpener(errored.deps).open();
    expect(errored.notifyError).toHaveBeenCalledWith('连接配置错误');

    const noText = makeDeps('error', { error: () => null });
    await new ConnectSelfChatOpener(noText.deps).open();
    expect(noText.notifyError).toHaveBeenCalledWith(t('connectIm.notConnected'));
  });

  it('openSelfConversation 失败：弹具体错误并复位 pending，不进入会话', async () => {
    const fake = makeDeps('ready');
    fake.openSelfConversation.mockRejectedValueOnce(new Error('当前应用版本不支持该操作'));
    const opener = new ConnectSelfChatOpener(fake.deps);

    await opener.open();
    expect(fake.notifyError).toHaveBeenCalledWith('当前应用版本不支持该操作');
    expect(fake.openConversation).not.toHaveBeenCalled();
    expect(opener.pending).toBe(false);
  });
});

describe('ConnectContactChatOpener（真人联系人详情顶部「发送消息」）', () => {
  function makeContactDeps(initial: ConnectImStatus): {
    deps: ConnectContactChatDeps;
    setStatus: (s: ConnectImStatus) => void;
    openDirect: ReturnType<typeof vi.fn>;
  } {
    let status = initial;
    const openDirect = vi.fn(async () => 'conv-direct');
    const deps: ConnectContactChatDeps = {
      status: () => status,
      init: vi.fn(async () => {
        status = 'ready';
      }),
      waitReady: vi.fn(async () => {}),
      error: () => null,
      openDirect,
      openConversation: vi.fn(),
      notifyError: vi.fn(),
    };
    return { deps, setStatus: (s) => (status = s), openDirect };
  }

  it('ready：创建 / 打开与联系人的 1:1 会话并进入 Connect 视图；连点只发一次', async () => {
    const fake = makeContactDeps('ready');
    const gate = deferred<string>();
    fake.openDirect.mockReturnValueOnce(gate.promise);
    const opener = new ConnectContactChatOpener(fake.deps);

    const first = opener.open('user-1');
    const second = opener.open('user-1');
    expect(opener.pending).toBe(true);
    expect(fake.openDirect).toHaveBeenCalledTimes(1);
    gate.resolve('conv-direct');
    await Promise.all([first, second]);
    expect(fake.openDirect).toHaveBeenCalledWith('user-1');
    expect(fake.deps.openConversation).toHaveBeenCalledWith('conv-direct');
    expect(fake.deps.notifyError).not.toHaveBeenCalled();
    expect(opener.pending).toBe(false);
  });

  it('未登录 / 错误态给提示，不创建会话', async () => {
    const unauth = makeContactDeps('unauthenticated');
    await new ConnectContactChatOpener(unauth.deps).open('user-1');
    expect(unauth.deps.notifyError).toHaveBeenCalledWith(t('connectIm.notLoggedInHint'));
    expect(unauth.openDirect).not.toHaveBeenCalled();

    const errored: ConnectContactChatDeps = {
      ...makeContactDeps('error').deps,
      error: () => '连接配置错误',
    };
    await new ConnectContactChatOpener(errored).open('user-1');
    expect(errored.notifyError).toHaveBeenCalledWith('连接配置错误');
    expect(errored.openDirect).not.toHaveBeenCalled();
  });

  it('loading 时等待就绪再打开，不误报「尚未连接」', async () => {
    const fake = makeContactDeps('loading');
    (fake.deps.waitReady as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      fake.setStatus('ready');
    });
    await new ConnectContactChatOpener(fake.deps).open('user-2');
    expect(fake.deps.waitReady).toHaveBeenCalledTimes(1);
    expect(fake.openDirect).toHaveBeenCalledWith('user-2');
    expect(fake.deps.notifyError).not.toHaveBeenCalled();
  });
});
