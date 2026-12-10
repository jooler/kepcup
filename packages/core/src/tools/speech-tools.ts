import { mkdirSync, writeFileSync } from 'node:fs';
import { untrustedBlock } from '../infra/data-boundary.js';
import { readBodyCapped, safeFetch } from '../infra/safe-dispatcher.js';
import path from 'node:path';
import { Type } from 'typebox';
import { AppError, TOOL_OUTPUT_MAX_CHARS } from '@kepcup/shared';
import { truncateToBudget } from '../agent/tokens.js';
import { TOOL_SETUP_REQUIRED, mediaCallControls, type MediaToolFacade } from './image-tools.js';
import {
  mediaDeliveryResult,
  recordGeneratedFiles,
  type GeneratedMediaDelivery,
} from './media-delivery.js';
import { resolveMediaSource } from './media-source.js';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';
import type { AttachmentsService } from '../domain/attachments.js';
import type { ToolGateway } from '../gateway/index.js';
import { readOnlyRefusal } from './read-only.js';
import {
  ENTRY_CAPABILITY_LABELS,
  appendEntryHint,
  type MediaEntryHints,
} from './media-entry-hints.js';

/**
 * 语音合成、语音转写与视频生成的 Bot 工具（docs/design/20-conversation-media.md、
 * docs/design/25-capability-tools.md）。与 generate_image 同一模式：语音合成 /
 * 转写按 settings.capabilityModels 的全局槽位 + Bot 绑定条目配置；视频生成
 * （DEV-133）由能力模型插件条目提供，无全局槽位。未配置 / 未绑定条目（或缺
 * 凭据）返回 SETUP_REQUIRED——orchestrator 监听后中断 run 以结构化 setup
 * 需求 settle，界面内嵌设置卡 / 插件凭据卡，完成后原 run 自动重试。
 *
 * 产物按来源落盘：执行型插件条目 → 该插件私有目录的 `artifacts/`；数据型
 * 条目 / 全局槽位 → workspace 的 `.generated/`（显式 `output_dir` 优先）。
 * 落盘后由 `GeneratedMediaDelivery` 立即作为消息附件随消息发出；失败时把
 * 未送达路径与原因交还模型。视频是异步任务：工具内轮询（约 5s）并以
 * progress 汇报阶段，总时限 10 分钟。
 */

const VIDEO_POLL_INTERVAL_MS = 5_000;
const VIDEO_TIMEOUT_MS = 10 * 60_000;
const VIDEO_MAX_BYTES = 200_000_000;
const VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000;
/** 单次转写的音频字节上限（qwen3-asr 兼容通道量级内）。 */
const TRANSCRIBE_MAX_BYTES = 20_000_000;

export function buildSpeechTools(input: {
  identity: RunIdentity;
  media: MediaToolFacade;
  workspacePath: string;
  /** 素材来源解析（transcribe_audio）：附件字节与路径权限检查。 */
  attachments: AttachmentsService;
  gateway: ToolGateway;
  /** 产物落盘后的确定性投递（测试装配可缺省：走「请模型 send_message」旧路径）。 */
  delivery?: GeneratedMediaDelivery | undefined;
  /** 记录落盘产物（对话里的文件卡片）；测试装配可缺省。 */
  recordFile?: ((target: string) => void) | undefined;
  /**
   * D123: front gate before saving a generated artifact (throws WRITE_OUT_OF_DOMAIN).
   * The production gate reads the database, so it is async: every call site awaits
   * it before creating a directory / writing a file.
   */
  checkWritable?: ((target: string) => void | Promise<void>) | undefined;
  /**
   * D125 补丁：执行型插件 id → 该插件的产物目录（私有数据目录下的
   * `artifacts/`）。提供且本次解析命中插件条目时，未显式指定 `output_dir` 的
   * 产物默认落这里（宿主管理，不经过任务写域门槛）。
   */
  pluginArtifactDir?: ((pluginId: string) => string) | undefined;
  /**
   * D125 补丁：`output_dir` 的写权限预检（调用厂商 / 插件之前）。返回解析后的
   * 绝对目录；无权 / 越界抛 AppError（错误码原样回给模型）。
   */
  resolveWritableTarget?: ((target: string) => Promise<string>) | undefined;
  /** 轮询间隔（测试注入缩短）；默认 5s。 */
  videoPollIntervalMs?: number;
  /** D124 P3：Bot 已勾选条目摘要（注入 generate_speech / generate_video 描述；缺省 / 空清单 = 描述逐字节不变）。 */
  entryHints?: MediaEntryHints | undefined;
}): ToolDefinition[] {
  const { identity, media, workspacePath } = input;
  const pollIntervalMs = input.videoPollIntervalMs ?? VIDEO_POLL_INTERVAL_MS;

  const generateSpeech: ToolDefinition<{
    text: string;
    file_name?: string;
    output_dir?: string;
    voice?: string;
    format?: 'mp3' | 'wav' | 'opus';
    speed?: number;
    model?: string;
  }> = {
    name: 'generate_speech',
    // D124 P3：Bot 绑定了模型条目时在描述尾部追加条目清单（appendEntryHint 空清单原样返回）。
    description: appendEntryHint(
      '把文本合成为语音（TTS）。用户要配音、朗读、语音消息等真实音频文件时必须调用本工具产出，不要只给文字稿；音频保存后会自动作为消息附件发给用户，无需再调 send_message。可用 output_dir 指定保存目录（相对本次任务 cwd：workdir / home / workspace）；不指定时，执行型插件生成的音频保存到该插件的私有产物目录，内置引擎保存到 workspace（对话临时区）的 .generated/。未配置语音合成模型时本工具会返回「需要设置」，由系统引导用户完成配置并自动继续。',
      ENTRY_CAPABILITY_LABELS.tts,
      input.entryHints?.tts,
    ),
    parameters: Type.Object({
      text: Type.String({ description: '要合成的文本（限一次可读的段落，过长请分段生成）' }),
      file_name: Type.Optional(
        Type.String({ description: '保存的文件名（不含扩展名），缺省按时间戳命名' }),
      ),
      output_dir: Type.Optional(
        Type.String({
          description:
            '保存目录（相对本次任务 cwd（workdir / home / workspace）；绝对路径需在可写范围内），可留空用默认落点',
          maxLength: 1000,
        }),
      ),
      voice: Type.Optional(Type.String({ description: '音色（按厂商支持的取值）' })),
      format: Type.Optional(
        Type.Union(
          ['mp3', 'wav', 'opus'].map((f) => Type.Literal(f)),
          {
            description: '音频格式，默认 mp3',
          },
        ),
      ),
      speed: Type.Optional(Type.Number({ description: '语速（如 0.8~2.0，按厂商支持范围）' })),
      model: Type.Optional(
        Type.String({
          description: '指定模型（插件提供的模型条目名 / 模型 id），可留空用默认',
          maxLength: 200,
        }),
      ),
    }),
    execute: async (params, ctx) => {
      if (identity.conversationId === null || identity.botId === null) {
        return {
          ok: false,
          content: '当前执行没有对话上下文，无法生成语音',
          errorCode: 'INVALID_INPUT',
        };
      }
      const readOnly = await readOnlyRefusal(
        input.gateway,
        identity,
        '生成的语音需要落盘，本次执行不能生成语音',
      );
      if (readOnly !== null) return readOnly;
      // D125 补丁：显式 output_dir 在付费生成之前解析并预检写权限。
      const explicitDir = await resolveOutputDir(
        params.output_dir,
        workspacePath,
        input.resolveWritableTarget,
      );
      if (explicitDir instanceof AppError) {
        return { ok: false, content: explicitDir.message, errorCode: explicitDir.code };
      }
      let artifactPluginId: string | undefined;
      let result;
      try {
        result = await media.synthesizeSpeech(
          {
            text: params.text,
            ...(params.voice !== undefined ? { voice: params.voice } : {}),
            ...(params.format !== undefined ? { format: params.format } : {}),
            ...(params.speed !== undefined ? { speed: params.speed } : {}),
            ...(params.model !== undefined ? { model: params.model } : {}),
          },
          undefined,
          undefined,
          mediaCallControls(ctx, undefined, (origin) => {
            artifactPluginId = origin.pluginId;
          }),
        );
      } catch (error) {
        if (error instanceof AppError) {
          if (error.code === 'CAPABILITY_NOT_CONFIGURED' || error.code === 'PROVIDER_AUTH_FAILED') {
            return setupRequiredResult('语音合成模型未配置或 API Key 无效');
          }
          return { ok: false, content: error.message, errorCode: error.code };
        }
        return {
          ok: false,
          content: `语音合成失败：${error instanceof Error ? error.message : String(error)}`,
          errorCode: 'INTERNAL',
        };
      }
      const ext = params.format === 'wav' ? 'wav' : params.format === 'opus' ? 'ogg' : 'mp3';
      const usePluginDir = usesPluginDir(explicitDir, artifactPluginId, input.pluginArtifactDir);
      const dir = saveDirFor(
        explicitDir,
        usePluginDir,
        artifactPluginId,
        input.pluginArtifactDir,
        workspacePath,
      );
      const saved = await saveGenerated(
        dir,
        params.file_name ?? null,
        ext,
        Buffer.from(result.audioBase64, 'base64'),
        {
          ...(usePluginDir ? {} : { checkWritable: input.checkWritable }),
          ...(usePluginDir ? { privateDir: true } : {}),
        },
      );
      if (saved === null) {
        return { ok: false, content: '语音保存失败：内容为空', errorCode: 'PROVIDER_UNAVAILABLE' };
      }
      if (input.delivery !== undefined) {
        // 确定性投递：音频立即作为消息附件发进对话（任务内为进度消息）。
        // 全部送达才不回路径；失败则交还路径与原因供模型补救。插件目录对网关
        // 不可读，用 hostOwned 显式放行该数据根。
        const outcome = await input.delivery.send([saved], '', { hostOwned: usePluginDir });
        // 投递成功也登记文件卡；插件私有目录的文件跳过（任务打不开该目录）。
        if (!usePluginDir) recordGeneratedFiles([saved], outcome, input.recordFile);
        return mediaDeliveryResult({
          generated: '语音',
          saved: [saved],
          outcome,
          privateArtifacts: usePluginDir,
        });
      }
      if (!usePluginDir) recordGeneratedFiles([saved], null, input.recordFile);
      if (usePluginDir) {
        return {
          ok: true,
          content:
            '已生成语音并保存到执行型插件的私有产物目录（由宿主投递，任务无需也不能用 send_message 读取）。',
        };
      }
      return {
        ok: true,
        content: `已生成语音并保存到：\n${saved}\n请用 send_message 的 attachment_paths 把这个文件发给用户。`,
      };
    },
  };

  const generateVideo: ToolDefinition<{
    prompt: string;
    file_name?: string;
    output_dir?: string;
    model?: string;
  }> = {
    name: 'generate_video',
    // D124 P3：同 generate_speech——条目清单注入，空清单不追加。
    description: appendEntryHint(
      '根据文字描述生成一段短视频（文生视频，异步任务，通常需要几十秒到几分钟；由能力模型插件条目提供，应用内置引擎已移除）。用户要真实视频文件时必须调用本工具产出，不要只给分镜脚本；视频保存后会自动作为消息附件发给用户，无需再调 send_message。可用 output_dir 指定保存目录（相对本次任务 cwd：workdir / home / workspace）；不指定时，执行型插件生成的视频保存到该插件的私有产物目录，数据型条目保存到 workspace（对话临时区）的 .generated/。当前 Bot 未绑定视频生成条目（或条目缺凭据）时本工具会返回「需要设置」，由系统引导用户完成配置并自动继续。',
      ENTRY_CAPABILITY_LABELS.video,
      input.entryHints?.video,
    ),
    parameters: Type.Object({
      prompt: Type.String({ description: '视频内容描述（主体、动作、镜头、风格）' }),
      file_name: Type.Optional(
        Type.String({ description: '保存的文件名（不含扩展名），缺省按时间戳命名' }),
      ),
      output_dir: Type.Optional(
        Type.String({
          description:
            '保存目录（相对本次任务 cwd（workdir / home / workspace）；绝对路径需在可写范围内），可留空用默认落点',
          maxLength: 1000,
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: '指定模型（插件提供的模型条目名 / 模型 id），可留空用默认',
          maxLength: 200,
        }),
      ),
    }),
    execute: async (params, ctx) => {
      if (identity.conversationId === null || identity.botId === null) {
        return {
          ok: false,
          content: '当前执行没有对话上下文，无法生成视频',
          errorCode: 'INVALID_INPUT',
        };
      }
      const readOnly = await readOnlyRefusal(
        input.gateway,
        identity,
        '生成的视频需要落盘，本次执行不能生成视频',
      );
      if (readOnly !== null) return readOnly;
      // D125 补丁：output_dir 在提交（计费）之前预检——视频轮询几分钟后才发现
      // 目录不可写，成片只能丢弃。
      const explicitDir = await resolveOutputDir(
        params.output_dir,
        workspacePath,
        input.resolveWritableTarget,
      );
      if (explicitDir instanceof AppError) {
        return { ok: false, content: explicitDir.message, errorCode: explicitDir.code };
      }
      // D125 P3：插件路径的阶段文案由插件给（host.progress 透传）。一旦插件开口，
      // 宿主工具自己的轮询文案让位，避免同一状态行出现两份进度。
      let pluginProgress = false;
      let artifactPluginId: string | undefined;
      const controls = mediaCallControls(
        ctx,
        () => {
          pluginProgress = true;
        },
        (origin) => {
          artifactPluginId = origin.pluginId;
        },
      );
      let submitted;
      try {
        submitted = await media.generateVideo(
          {
            prompt: params.prompt,
            ...(params.model !== undefined ? { model: params.model } : {}),
          },
          undefined,
          undefined,
          controls,
        );
      } catch (error) {
        if (error instanceof AppError) {
          if (error.code === 'CAPABILITY_NOT_CONFIGURED' || error.code === 'PROVIDER_AUTH_FAILED') {
            return setupRequiredResult('视频生成插件条目未绑定或凭据未配齐');
          }
          return { ok: false, content: error.message, errorCode: error.code };
        }
        return {
          ok: false,
          content: `视频任务提交失败：${error instanceof Error ? error.message : String(error)}`,
          errorCode: 'INTERNAL',
        };
      }

      if (!pluginProgress) ctx.progress(`视频任务已提交（${submitted.taskId}），等待生成…`);
      const deadline = Date.now() + VIDEO_TIMEOUT_MS;
      let lastPhase = '';
      for (;;) {
        if (ctx.signal.aborted) {
          return { ok: false, content: '视频生成已取消', errorCode: 'CANCELLED' };
        }
        let status;
        try {
          status = await media.videoStatus(submitted.provider, submitted.taskId, controls);
        } catch (error) {
          return {
            ok: false,
            content: `查询视频任务状态失败：${error instanceof Error ? error.message : String(error)}`,
            errorCode: 'PROVIDER_UNAVAILABLE',
          };
        }
        if (status.status !== lastPhase) {
          lastPhase = status.status;
          if (!pluginProgress && status.status === 'queued') ctx.progress('视频排队中…');
          if (!pluginProgress && status.status === 'running') ctx.progress('视频生成中…');
        }
        if (status.status === 'failed') {
          return {
            ok: false,
            content: `视频生成失败：${status.error ?? '厂商未说明原因'}`,
            errorCode: 'PROVIDER_UNAVAILABLE',
          };
        }
        if (status.status === 'succeeded') {
          if (status.videoUrl === undefined || status.videoUrl.length === 0) {
            return {
              ok: false,
              content: '视频生成完成但厂商未返回视频地址',
              errorCode: 'PROVIDER_UNAVAILABLE',
            };
          }
          let bytes: Buffer;
          try {
            // 下载挂取消信号与独立超时：此前裸 fetch 既不响应 run 取消也无上限，
            // 慢速 CDN 可绕过 10 分钟轮询 deadline 把工具无限挂起。D125 P4：产物 URL
            // 可能来自执行型插件，统一走 SSRF 守卫（私网 / 元数据拒绝，重定向逐跳复检）。
            const response = await safeFetch(status.videoUrl, {
              signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(VIDEO_DOWNLOAD_TIMEOUT_MS)]),
            });
            if (!response.ok) {
              return {
                ok: false,
                content: `下载生成视频失败（HTTP ${response.status}）`,
                errorCode: 'PROVIDER_UNAVAILABLE',
              };
            }
            const declared = Number(response.headers.get('content-length') ?? '0');
            if (declared > VIDEO_MAX_BYTES) {
              return {
                ok: false,
                content: `生成的视频过大（约 ${Math.round(declared / 1024 / 1024)}MB），已放弃下载`,
                errorCode: 'PROVIDER_UNAVAILABLE',
              };
            }
            // D125 补丁：chunked / 谎报 content-length 的响应按流累计上限（执行型插件
            // 返回的 URL 不可信，无上限的 arrayBuffer() 会打爆宿主内存）。
            const buffer = await readBodyCapped(response, VIDEO_MAX_BYTES);
            if (buffer === null) {
              return {
                ok: false,
                content: `生成的视频过大（超过 ${Math.round(VIDEO_MAX_BYTES / 1024 / 1024)}MB），已放弃下载`,
                errorCode: 'PROVIDER_UNAVAILABLE',
              };
            }
            bytes = buffer;
          } catch (error) {
            return {
              ok: false,
              content: `下载生成视频失败：${error instanceof Error ? error.message : String(error)}`,
              errorCode: 'PROVIDER_UNAVAILABLE',
            };
          }
          const usePluginDir = usesPluginDir(
            explicitDir,
            artifactPluginId,
            input.pluginArtifactDir,
          );
          const dir = saveDirFor(
            explicitDir,
            usePluginDir,
            artifactPluginId,
            input.pluginArtifactDir,
            workspacePath,
          );
          const saved = await saveGenerated(dir, params.file_name ?? null, 'mp4', bytes, {
            ...(usePluginDir ? {} : { checkWritable: input.checkWritable }),
            ...(usePluginDir ? { privateDir: true } : {}),
          });
          if (saved === null) {
            return { ok: false, content: '视频保存失败：内容为空', errorCode: 'INTERNAL' };
          }
          if (input.delivery !== undefined) {
            // 确定性投递：视频立即作为消息附件发进对话（任务内为进度消息）。
            // 全部送达才不回路径；失败（如超过附件上限）则交还路径与原因供模型补救。
            const outcome = await input.delivery.send([saved], '', { hostOwned: usePluginDir });
            // 投递成功也登记文件卡；插件私有目录的文件跳过（任务打不开该目录）。
            if (!usePluginDir) recordGeneratedFiles([saved], outcome, input.recordFile);
            return mediaDeliveryResult({
              generated: '视频',
              saved: [saved],
              outcome,
              privateArtifacts: usePluginDir,
            });
          }
          if (!usePluginDir) recordGeneratedFiles([saved], null, input.recordFile);
          if (usePluginDir) {
            return {
              ok: true,
              content:
                '已生成视频并保存到执行型插件的私有产物目录（由宿主投递，任务无需也不能用 send_message 读取）。',
            };
          }
          return {
            ok: true,
            content: `已生成视频并保存到：\n${saved}\n请用 send_message 的 attachment_paths 把这个文件发给用户。`,
          };
        }
        if (Date.now() + pollIntervalMs > deadline) {
          return {
            ok: false,
            content: `视频任务 ${submitted.taskId} 超时（10 分钟）未完成，已放弃等待；可稍后用 get_run 查看或重新生成`,
            errorCode: 'TIMEOUT',
          };
        }
        await sleep(pollIntervalMs, ctx.signal);
      }
    },
  };

  /**
   * 语音转写（docs/design/25-capability-tools.md）：把对话附件（语音留言/
   * 录音）或 workspace 内音频文件转成文字。当前模型听不了音频时用它拿到
   * 内容；渲染层语音消息的音频附件也可由本工具转写（模型侧兜底）。
   */
  const transcribeAudio: ToolDefinition<{
    audio: string;
    language?: string;
  }> = {
    name: 'transcribe_audio',
    description:
      '把音频转写为文字（语音识别模型）。用户发来语音/录音附件而当前模型无法听音频时，必须用本工具获取内容后再回答。来源为对话附件 id（att_…）或文件路径，单次一个音频。',
    parameters: Type.Object({
      audio: Type.String({ description: '音频来源：附件 id（att_…）或文件路径' }),
      language: Type.Optional(
        Type.String({ description: '语言提示（BCP-47，如 zh），可提高识别准确度' }),
      ),
    }),
    execute: async (params, ctx) => {
      if (identity.conversationId === null || identity.botId === null) {
        return {
          ok: false,
          content: '当前执行没有对话上下文，无法转写音频',
          errorCode: 'INVALID_INPUT',
        };
      }
      let audioBase64: string;
      let audioMime: string;
      try {
        const resolved = await resolveMediaSource({
          identity,
          gateway: input.gateway,
          attachments: input.attachments,
          source: params.audio,
        });
        if (resolved.bytes.length > TRANSCRIBE_MAX_BYTES) {
          return {
            ok: false,
            content: `音频过大（约 ${Math.round(resolved.bytes.length / 1024 / 1024)}MB，上限 20MB）`,
            errorCode: 'INVALID_INPUT',
          };
        }
        audioBase64 = resolved.bytes.toString('base64');
        audioMime = resolved.mime;
      } catch (error) {
        return {
          ok: false,
          content: error instanceof AppError ? error.message : String(error),
          errorCode: error instanceof AppError ? error.code : 'INVALID_INPUT',
        };
      }
      let result: { text: string };
      try {
        result = await media.transcribeSpeech(
          {
            audioBase64,
            audioMime,
            ...(params.language !== undefined ? { language: params.language } : {}),
          },
          undefined,
          undefined,
          mediaCallControls(ctx),
        );
      } catch (error) {
        if (error instanceof AppError) {
          if (error.code === 'CAPABILITY_NOT_CONFIGURED' || error.code === 'PROVIDER_AUTH_FAILED') {
            return setupRequiredResult('语音识别模型未配置或 API Key 无效');
          }
          return { ok: false, content: error.message, errorCode: error.code };
        }
        return {
          ok: false,
          content: `语音转写失败：${error instanceof Error ? error.message : String(error)}`,
          errorCode: 'INTERNAL',
        };
      }
      const text = result.text.trim();
      if (text.length === 0) {
        return {
          ok: false,
          content: '语音识别完成但没有识别出文字内容',
          errorCode: 'PROVIDER_UNAVAILABLE',
        };
      }
      // D145 M2：codemode 嵌套调用拿完整识别文本（不截断、不包裹）；顶层照常整形。
      if (ctx?.nested === true) return { ok: true, content: text };
      const truncated = truncateToBudget(text, TOOL_OUTPUT_MAX_CHARS).text;
      return { ok: true, content: untrustedBlock(truncated) };
    },
  };

  return [generateSpeech, generateVideo, transcribeAudio];
}

function setupRequiredResult(reason: string): ToolResult {
  return {
    ok: false,
    content: `${reason}：请告知用户需要先在应用中完成对应能力模型设置；设置完成后本次请求会自动继续。`,
    errorCode: TOOL_SETUP_REQUIRED,
  };
}

/**
 * D125 补丁：显式 `output_dir` 的预检。空 / 缺省 = undefined（默认落点）；解析
 * 失败以 AppError 返回（调用方原样作为错误码回给模型）——预检在付费生成之前。
 */
async function resolveOutputDir(
  raw: string | undefined,
  workspacePath: string,
  resolveWritableTarget?: ((target: string) => Promise<string>) | undefined,
): Promise<string | undefined | AppError> {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  try {
    return resolveWritableTarget !== undefined
      ? await resolveWritableTarget(trimmed)
      : path.resolve(workspacePath, trimmed);
  } catch (error) {
    if (error instanceof AppError) return error;
    return new AppError(
      'INVALID_INPUT',
      `保存目录不可用：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 本次产物是否落执行型插件的私有目录（默认落点，不经过任务写域门槛）。 */
function usesPluginDir(
  explicitDir: string | undefined,
  artifactPluginId: string | undefined,
  pluginArtifactDir: ((pluginId: string) => string) | undefined,
): boolean {
  return (
    explicitDir === undefined && artifactPluginId !== undefined && pluginArtifactDir !== undefined
  );
}

/** 产物目录选择：显式 output_dir > 插件 artifacts > workspace/.generated。 */
function saveDirFor(
  explicitDir: string | undefined,
  usePluginDir: boolean,
  artifactPluginId: string | undefined,
  pluginArtifactDir: ((pluginId: string) => string) | undefined,
  workspacePath: string,
): string {
  if (explicitDir !== undefined) return explicitDir;
  if (usePluginDir) return pluginArtifactDir!(artifactPluginId!);
  return path.join(workspacePath, '.generated');
}

/**
 * 落盘 `{dir}/{安全名}.{ext}`，返回绝对路径；空内容返回 null。`privateDir` =
 * 插件私有目录（0700，写权限预检已在生成前完成，不再走 checkWritable）。
 * 写权限门在创建目录 / 写文件之前 await（生产实现读数据库，异步拒绝必须在落盘前生效）。
 */
async function saveGenerated(
  dir: string,
  fileName: string | null,
  ext: string,
  bytes: Buffer,
  options: {
    checkWritable?: ((target: string) => void | Promise<void>) | undefined;
    privateDir?: boolean | undefined;
  } = {},
): Promise<string | null> {
  if (bytes.length === 0) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = sanitizeFileName(fileName?.trim() || stamp);
  const target = path.join(dir, `${base}.${ext}`);
  // Gate before creating the directory / writing the file.
  await options.checkWritable?.(dir);
  if (options.privateDir === true) mkdirSync(dir, { recursive: true, mode: 0o700 });
  else mkdirSync(dir, { recursive: true });
  await options.checkWritable?.(target);
  writeFileSync(target, bytes);
  return target;
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[^\w\u4e00-\u9fff.-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'media';
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
