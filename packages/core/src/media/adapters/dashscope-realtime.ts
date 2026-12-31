import { AppError, VENDOR_DESCRIPTORS, isDashScopePublicBaseUrl } from '@kepcup/shared';
import { buildRealtimeConnect, type RealtimeInbound, type RealtimeProtocol } from '../realtime.js';
import type { RealtimeSessionEvent, RealtimeUsage, VendorCallContext } from '../types.js';

/**
 * 阿里云百炼实时语音（Qwen-Audio-Live）协议描述（官方「Qwen-Audio-Live
 * WebSocket 接入 / 客户端事件 / 服务端事件」，2026-12-31）。
 *
 * 本文件只声明百炼的厂商差异（wss 端点推导、握手鉴权、会话配置帧、上下行
 * 帧格式、服务端事件名 → 标准化事件）；会话生命周期（ready 结算、事件队列、
 * 关闭握手、错误归类）由 `media/realtime.ts` 的通用驱动统一处理，未来其它
 * 厂商接入实时语音时也按同一协议描述实现即可。
 *
 * 端点 / 音频参数 / 鉴权方式的事实源是 `VENDOR_DESCRIPTORS.dashscope.realtime`
 *（shared 侧声明，设置 UI 与适配器共用）；本文件只消费它。
 */

/** 实时语音（Qwen-Audio-Live）模型识别。 */
export function isRealtimeLiveModel(model: string): boolean {
  return /^qwen-audio-[\w.-]*-live$/i.test(model);
}

/**
 * 业务空间专属域名 → 实时语音 WebSocket 地址（官方「Qwen-Audio-Live WebSocket 接入」）。
 * ctx.baseUrl 是实例的生效根（shared `resolveProviderBaseUrl`：填了 workspaceId 的
 * 百炼实例已自动推导为 `https://{WorkspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1`），
 * 这里按同源 host 推导 wss 地址（协议 / 路径 / 查询参数取自厂商描述符）；仍是公共根
 *（没填 workspaceId 也没手填专属根）时不支持该通道，给出指向 workspaceId 字段的提示。
 */
export function dashscopeRealtimeUrl(baseUrl: string, model: string): string {
  const profile = VENDOR_DESCRIPTORS.dashscope.realtime;
  if (profile === undefined) {
    throw new AppError('NOT_IMPLEMENTED', '阿里云百炼未声明实时语音协议配置');
  }
  const trimmed = baseUrl.trim();
  const rawRoot = trimmed === '' ? VENDOR_DESCRIPTORS.dashscope.apiRoot : trimmed;
  let root: URL;
  try {
    root = new URL(rawRoot);
  } catch {
    throw new AppError('INVALID_INPUT', `实时语音接口根地址无效：${rawRoot}`);
  }
  if (profile.requiresWorkspaceDomain === true && isDashScopePublicBaseUrl(rawRoot)) {
    throw new AppError(
      'INVALID_INPUT',
      `${model} 的实时语音 WebSocket 仅支持业务空间专属域名：请在供应商实例中填写业务空间 ID（workspaceId），或在 API 根地址填写 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1（新加坡地域为 ap-southeast-1）`,
    );
  }
  const protocol = root.protocol === 'http:' || root.protocol === 'ws:' ? 'ws:' : 'wss:';
  const query = new URLSearchParams({ model }).toString();
  return `${protocol}//${root.host}${profile.wsPath}?${query}`;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseRealtimeUsage(raw: unknown): RealtimeUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const usage = raw as Record<string, unknown>;
  const seconds = numberOrUndefined(usage['seconds']);
  if (seconds === undefined) return undefined;
  const activeSeconds = numberOrUndefined(usage['active_seconds']);
  const pausedSeconds = numberOrUndefined(usage['paused_seconds']);
  return {
    seconds,
    ...(activeSeconds !== undefined ? { activeSeconds } : {}),
    ...(pausedSeconds !== undefined ? { pausedSeconds } : {}),
  };
}

/** 百炼下行事件 → 标准化事件 / 握手信号（只做名称与字段映射）。 */
export function interpretDashscopeRealtimeFrame(raw: Record<string, unknown>): RealtimeInbound {
  const type = typeof raw['type'] === 'string' ? raw['type'] : '';
  switch (type) {
    case 'session.created':
      return {};
    case 'session.updated':
      return { ready: true };
    case 'session.input_transcript.delta': {
      const startMs = numberOrUndefined(raw['start_ms']);
      const endMs = numberOrUndefined(raw['end_ms']);
      const event: RealtimeSessionEvent = {
        type: 'input-transcript',
        delta: typeof raw['delta'] === 'string' ? raw['delta'] : '',
        ...(startMs !== undefined ? { startMs } : {}),
        ...(endMs !== undefined ? { endMs } : {}),
      };
      return { events: [event] };
    }
    case 'session.output_transcript.delta': {
      const startMs = numberOrUndefined(raw['start_ms']);
      const endMs = numberOrUndefined(raw['end_ms']);
      const event: RealtimeSessionEvent = {
        type: 'output-transcript',
        delta: typeof raw['delta'] === 'string' ? raw['delta'] : '',
        ...(startMs !== undefined ? { startMs } : {}),
        ...(endMs !== undefined ? { endMs } : {}),
      };
      return { events: [event] };
    }
    case 'session.output_audio.delta': {
      const startMs = numberOrUndefined(raw['start_ms']);
      const endMs = numberOrUndefined(raw['end_ms']);
      const event: RealtimeSessionEvent = {
        type: 'output-audio',
        audioBase64: typeof raw['delta'] === 'string' ? raw['delta'] : '',
        ...(startMs !== undefined ? { startMs } : {}),
        ...(endMs !== undefined ? { endMs } : {}),
      };
      return { events: [event] };
    }
    case 'session.usage.updated': {
      const usage = parseRealtimeUsage(raw['usage']);
      return usage === undefined ? {} : { events: [{ type: 'usage', usage }] };
    }
    case 'session.closed': {
      const usage = parseRealtimeUsage(raw['usage']);
      const reason = typeof raw['reason'] === 'string' ? raw['reason'] : undefined;
      return {
        events: [
          {
            type: 'closed',
            ...(reason !== undefined ? { reason } : {}),
            ...(usage !== undefined ? { usage } : {}),
          },
        ],
      };
    }
    case 'error': {
      const detail = (raw['error'] ?? {}) as Record<string, unknown>;
      const message =
        typeof detail['message'] === 'string' ? detail['message'] : '实时语音服务返回错误';
      const code = typeof detail['code'] === 'string' ? detail['code'] : undefined;
      const recoverable = detail['type'] === 'invalid_request_error';
      return {
        events: [
          {
            type: 'error',
            message,
            recoverable,
            ...(code !== undefined ? { code } : {}),
          },
        ],
      };
    }
    default:
      return {
        events: [{ type: 'other', eventType: type === '' ? 'unknown' : type, raw }],
      };
  }
}

/** 百炼实时语音协议描述（交给通用驱动 `createRealtimeSession` 执行）。 */
export function createDashscopeRealtimeProtocol(
  ctx: VendorCallContext,
  model: string,
): RealtimeProtocol {
  if (!isRealtimeLiveModel(model)) {
    throw new AppError(
      'INVALID_INPUT',
      `百炼实时语音适配器本期支持 qwen-audio-4-live（及 qwen-audio-3.1-live），不支持模型「${model}」`,
    );
  }
  const profile = VENDOR_DESCRIPTORS.dashscope.realtime;
  if (profile === undefined) {
    throw new AppError('NOT_IMPLEMENTED', '阿里云百炼未声明实时语音协议配置');
  }
  const url = dashscopeRealtimeUrl(ctx.baseUrl, model);
  // 模型识别正则不区分大小写（isRealtimeLiveModel），这里比较同样先归一化，
  // 避免 `Qwen-Audio-4-Live` 之类大写型号误落到 3.1 的会话配置分支。
  const normalizedModel = model.toLowerCase();
  return {
    inputAudio: profile.inputAudio,
    outputAudio: profile.outputAudio,
    connect: () => buildRealtimeConnect(profile.auth, ctx.apiKey, url, profile.authKeyParam),
    sessionFrames: (params, eventId) => {
      const session: Record<string, unknown> = {
        modalities: params.modalities ?? ['text', 'audio'],
        ...(params.voice !== undefined ? { voice: params.voice } : {}),
        ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
      };
      if (normalizedModel === 'qwen-audio-4-live') {
        // 官方「Qwen-Audio-Live 客户端事件」：qwen-audio-4-live 的 session.model
        // 省略时默认 beta；delegation.type 必须显式给出（none = 关闭任务委派）。
        session['model'] = 'beta';
        session['delegation'] = { type: 'none' };
        if (session['voice'] === undefined) session['voice'] = 'zhixia';
      } else {
        // qwen-audio-3.1-live：同通道的上一代会话配置（预览模型 + 双工轮次 + 客户端委派）。
        session['model'] = 'qwen-audio-4.0-realtime-preview';
        session['turn_detection'] = { type: 'duplex' };
        session['delegation'] = { type: 'client' };
      }
      return [{ type: 'session.update', event_id: eventId, session }];
    },
    audioFrame: (pcmBase64, eventId) => ({
      type: 'session.input_audio.append',
      event_id: eventId,
      audio: pcmBase64,
    }),
    textFrame: (text, eventId) => ({
      type: 'session.item.create',
      event_id: eventId,
      item: { role: 'user', type: 'message', content: [{ type: 'input_text', text }] },
    }),
    closeFrame: (eventId) => ({ type: 'session.close', event_id: eventId }),
    interpret: interpretDashscopeRealtimeFrame,
  };
}
