import { describe, expect, it } from 'vitest';
import { AppError, VENDOR_DESCRIPTORS, vendorsForCapability } from '@kepcup/shared';
import {
  createDashscopeRealtimeProtocol,
  dashscopeRealtimeUrl,
  interpretDashscopeRealtimeFrame,
  isRealtimeLiveModel,
} from '../../src/media/adapters/dashscope-realtime.js';
import type { VendorCallContext } from '../../src/media/types.js';

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

function ctx(baseUrl: string): VendorCallContext {
  return {
    vendor: 'dashscope',
    baseUrl,
    apiKey: 'sk-test',
    logger: LOGGER,
  };
}

const WORKSPACE_BASE = 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';

describe('VENDOR_DESCRIPTORS 实时语音协议声明（shared）', () => {
  it('开放 realtime 能力的厂商都声明协议参数；未开放的厂商不声明', () => {
    for (const vendor of Object.values(VENDOR_DESCRIPTORS)) {
      const declaresCapability = vendor.capabilities.includes('realtime');
      expect(vendor.realtime !== undefined, vendor.id).toBe(declaresCapability);
    }
    expect(vendorsForCapability('realtime').map((vendor) => vendor.id)).toEqual(['dashscope']);
  });

  it('百炼实时语音：同源 /api-ws/v1/live、Bearer 握手头、16k 上行 / 24k 下行 PCM16LE、需业务空间专属域名', () => {
    expect(VENDOR_DESCRIPTORS.dashscope.realtime).toEqual({
      wsPath: '/api-ws/v1/live',
      auth: 'bearer-header',
      inputAudio: { encoding: 'pcm16le', channels: 1, sampleRateHz: 16_000 },
      outputAudio: { encoding: 'pcm16le', channels: 1, sampleRateHz: 24_000 },
      requiresWorkspaceDomain: true,
    });
    expect(VENDOR_DESCRIPTORS.dashscope.presets.realtime).toContain('qwen-audio-4-live');
    expect(VENDOR_DESCRIPTORS.volcengine.realtime).toBeUndefined();
  });
});

describe('dashscope 实时语音协议描述（dashscope-realtime.ts）', () => {
  it('模型识别只认 qwen-audio-*-live', () => {
    expect(isRealtimeLiveModel('qwen-audio-4-live')).toBe(true);
    expect(isRealtimeLiveModel('qwen-audio-3.1-live')).toBe(true);
    expect(isRealtimeLiveModel('qwen-audio-4-tts')).toBe(false);
    expect(isRealtimeLiveModel('qwen3-asr-flash')).toBe(false);
  });

  it('wss 端点从生效根单点推导：同源 host + 描述符路径 + model 查询参数', () => {
    expect(dashscopeRealtimeUrl(WORKSPACE_BASE, 'qwen-audio-4-live')).toBe(
      'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live',
    );
    expect(
      dashscopeRealtimeUrl(
        'https://ws-demo.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        'qwen-audio-3.1-live',
      ),
    ).toBe(
      'wss://ws-demo.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live',
    );
    // http / ws 根沿用非加密协议（本地代理 / 测试）；路径与查询参数仍由描述符统一生成。
    expect(
      dashscopeRealtimeUrl(
        'http://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        'qwen-audio-4-live',
      ),
    ).toBe('ws://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live');
  });

  it('公共根 / 非法根：拒绝并给出可操作的 INVALID_INPUT', () => {
    for (const base of [
      '',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      'https://cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      'https://ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    ]) {
      try {
        dashscopeRealtimeUrl(base, 'qwen-audio-4-live');
        throw new Error(`expected reject for ${base}`);
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).code).toBe('INVALID_INPUT');
        expect((error as AppError).message).toMatch(/workspaceId/);
      }
    }
    expect(() => dashscopeRealtimeUrl('not a url', 'qwen-audio-4-live')).toThrow(/接口根地址无效/);
  });

  it('大写型号同样走 4-live 会话配置分支（大小写不敏感）', () => {
    const protocol = createDashscopeRealtimeProtocol(ctx(WORKSPACE_BASE), 'Qwen-Audio-4-Live');
    const session = protocol.sessionFrames({}, 'evt_1')[0]!['session'] as Record<string, unknown>;
    expect(session['model']).toBe('beta');
    expect(session['delegation']).toEqual({ type: 'none' });
    expect(session['voice']).toBe('zhixia');
  });

  it('不支持的模型在协议创建时拒绝', () => {
    expect(() => createDashscopeRealtimeProtocol(ctx(WORKSPACE_BASE), 'qwen-audio-4-tts')).toThrow(
      /不支持模型/,
    );
  });

  it('会话帧：qwen-audio-4-live（beta + 默认音色 zhixia + 关闭委派）与 qwen-audio-3.1-live（预览模型 + 双工 + 客户端委派）', () => {
    const four = createDashscopeRealtimeProtocol(ctx(WORKSPACE_BASE), 'qwen-audio-4-live');
    expect(four.connect()).toEqual({
      url: 'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live',
      headers: { Authorization: 'Bearer sk-test' },
    });
    expect(four.inputAudio).toEqual({ encoding: 'pcm16le', channels: 1, sampleRateHz: 16_000 });
    expect(four.outputAudio).toEqual({ encoding: 'pcm16le', channels: 1, sampleRateHz: 24_000 });
    expect(four.sessionFrames({ instructions: '你是助手' }, 'evt_1')).toEqual([
      {
        type: 'session.update',
        event_id: 'evt_1',
        session: {
          modalities: ['text', 'audio'],
          instructions: '你是助手',
          model: 'beta',
          delegation: { type: 'none' },
          voice: 'zhixia',
        },
      },
    ]);
    expect(
      four.sessionFrames({ voice: 'custom_voice', modalities: ['audio'] }, 'evt_2')[0]!['session'],
    ).toMatchObject({ voice: 'custom_voice', modalities: ['audio'] });

    const three = createDashscopeRealtimeProtocol(ctx(WORKSPACE_BASE), 'qwen-audio-3.1-live');
    expect(three.sessionFrames({ voice: 'v1' }, 'evt_3')).toEqual([
      {
        type: 'session.update',
        event_id: 'evt_3',
        session: {
          modalities: ['text', 'audio'],
          voice: 'v1',
          model: 'qwen-audio-4.0-realtime-preview',
          turn_detection: { type: 'duplex' },
          delegation: { type: 'client' },
        },
      },
    ]);
  });

  it('上下行帧与下行事件映射（transcript / audio / usage / closed / error / other）', () => {
    const protocol = createDashscopeRealtimeProtocol(ctx(WORKSPACE_BASE), 'qwen-audio-4-live');
    expect(protocol.audioFrame('QUJD', 'e1')).toEqual({
      type: 'session.input_audio.append',
      event_id: 'e1',
      audio: 'QUJD',
    });
    expect(protocol.textFrame('你好', 'e2')).toEqual({
      type: 'session.item.create',
      event_id: 'e2',
      item: { role: 'user', type: 'message', content: [{ type: 'input_text', text: '你好' }] },
    });
    expect(protocol.closeFrame?.('e3')).toEqual({ type: 'session.close', event_id: 'e3' });

    expect(interpretDashscopeRealtimeFrame({ type: 'session.created' })).toEqual({});
    expect(interpretDashscopeRealtimeFrame({ type: 'session.updated', session: {} })).toEqual({
      ready: true,
    });
    expect(
      interpretDashscopeRealtimeFrame({
        type: 'session.input_transcript.delta',
        delta: '用户说',
        start_ms: 1,
        end_ms: 2,
      }),
    ).toEqual({
      events: [{ type: 'input-transcript', delta: '用户说', startMs: 1, endMs: 2 }],
    });
    expect(
      interpretDashscopeRealtimeFrame({
        type: 'session.output_transcript.delta',
        delta: '回复',
        start_ms: 3,
        end_ms: 4,
      }),
    ).toEqual({
      events: [{ type: 'output-transcript', delta: '回复', startMs: 3, endMs: 4 }],
    });
    expect(
      interpretDashscopeRealtimeFrame({
        type: 'session.output_audio.delta',
        delta: 'QUJD',
        start_ms: 5,
        end_ms: 6,
      }),
    ).toEqual({
      events: [{ type: 'output-audio', audioBase64: 'QUJD', startMs: 5, endMs: 6 }],
    });
    expect(
      interpretDashscopeRealtimeFrame({
        type: 'session.usage.updated',
        usage: { seconds: 3, active_seconds: 2, paused_seconds: 1 },
      }),
    ).toEqual({
      events: [{ type: 'usage', usage: { seconds: 3, activeSeconds: 2, pausedSeconds: 1 } }],
    });
    expect(interpretDashscopeRealtimeFrame({ type: 'session.usage.updated', usage: {} })).toEqual(
      {},
    );
    expect(
      interpretDashscopeRealtimeFrame({
        type: 'session.closed',
        reason: 'close_requested',
        usage: { seconds: 4, active_seconds: 4, paused_seconds: 0 },
      }),
    ).toEqual({
      events: [
        {
          type: 'closed',
          reason: 'close_requested',
          usage: { seconds: 4, activeSeconds: 4, pausedSeconds: 0 },
        },
      ],
    });
    expect(
      interpretDashscopeRealtimeFrame({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          code: 'invalid_session_configuration',
          message: 'Invalid voice',
        },
      }),
    ).toEqual({
      events: [
        {
          type: 'error',
          code: 'invalid_session_configuration',
          message: 'Invalid voice',
          recoverable: true,
        },
      ],
    });
    expect(interpretDashscopeRealtimeFrame({ type: 'error', error: {} })).toEqual({
      events: [{ type: 'error', message: '实时语音服务返回错误', recoverable: false }],
    });
    const raw = { type: 'session.paused', event_id: 'e9' };
    expect(interpretDashscopeRealtimeFrame(raw)).toEqual({
      events: [{ type: 'other', eventType: 'session.paused', raw }],
    });
    expect(interpretDashscopeRealtimeFrame({})).toEqual({
      events: [{ type: 'other', eventType: 'unknown', raw: {} }],
    });
  });
});
