import {
  AppError,
  powerInvokeOutputSchema,
  type PowerInvokeInput,
  type PowerInvokeOutput,
} from '@kepcup/shared';

/**
 * 电源控制的端口 B 客户端门面（docs/design/70-macos-power-helper.md）。
 * 镜像 computer 的 Deferred 模式：main 在端口 B serve `powerControl.invoke`，
 * core 侧未绑定（headless / 远程端点 / 服务端）时拒调（POWER_UNAVAILABLE）。
 */

export interface PowerRpcClient {
  call(method: string, input?: unknown): Promise<unknown>;
  rejectPending(reason: string): void;
}

export interface PowerHostRpc {
  invoke(input: PowerInvokeInput): Promise<PowerInvokeOutput>;
}

export interface DeferredPowerHostRpc extends PowerHostRpc {
  bind(client: PowerRpcClient | null): void;
  bindFacade(facade: PowerHostRpc | null): void;
}

function unavailable(): AppError {
  return new AppError('POWER_UNAVAILABLE', '电源控制宿主未连接：需要 KepCup 桌面端应用。');
}

const HOST_DISCONNECTED = 'power host disconnected';

class DeferredRpc implements DeferredPowerHostRpc {
  #client: PowerRpcClient | null = null;
  #facade: PowerHostRpc | null = null;

  bind(client: PowerRpcClient | null): void {
    this.#client?.rejectPending(HOST_DISCONNECTED);
    this.#client = client;
  }

  bindFacade(facade: PowerHostRpc | null): void {
    this.#facade = facade;
  }

  async invoke(input: PowerInvokeInput): Promise<PowerInvokeOutput> {
    let raw: unknown;
    try {
      if (this.#facade !== null) {
        raw = await this.#facade.invoke(input);
      } else if (this.#client !== null) {
        raw = await this.#client.call('powerControl.invoke', input);
      } else {
        throw unavailable();
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (message === HOST_DISCONNECTED) {
        throw new AppError('POWER_UNAVAILABLE', '电源控制宿主已断开：需要 KepCup 桌面端应用。');
      }
      throw new AppError('POWER_HELPER_ERROR', message);
    }
    const parsed = powerInvokeOutputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AppError('POWER_HELPER_ERROR', '电源控制宿主返回了无效结果。');
    }
    return parsed.data;
  }
}

export function createPowerHostRpc(): DeferredPowerHostRpc {
  return new DeferredRpc();
}
