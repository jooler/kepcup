/**
 * 视频相关的本机能力：ffmpeg 探测、格式说明 / 指引、视频截帧。
 *
 * 平台没有对外暴露的转码接口，插件也**不做转码实现**：本机文件在检测到不是
 * MP4（容器 / 文件头不是 ftyp，或 major brand 为 QuickTime `qt  `）时直接报错，
 * 并给出转码命令与 ffmpeg 安装指引，由用户自行处理。
 *
 * 截帧（视频封面 fallback / 市集带视频时的截帧 images）是可选增强：仅在用户
 * 机器上确实装了 ffmpeg 时调用（固定超时），缺少 ffmpeg 或截帧失败都不阻塞投稿，
 * 调用方降级为提示用户自行提供封面。
 *
 * 子进程一律异步 `spawn`（不经 shell）：超时 / 调用方取消时 SIGKILL，不阻塞
 * MCP server 的事件循环（stdin 取消通知与 ping 在截帧期间仍可响应）。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sniffImageExtension } from './lib.mjs';

/** 各平台安装 ffmpeg 的命令（只作为提示，绝不自动执行安装）。 */
export const FFMPEG_INSTALL_HINTS = [
  'macOS：brew install ffmpeg',
  'Windows：winget install Gyan.FFmpeg',
  'Linux：sudo apt install ffmpeg（Debian/Ubuntu）或 sudo dnf install ffmpeg（Fedora）',
];

/** ffmpeg 可执行文件名；测试可用 SHIYANPAI_FFMPEG_BIN 指向替身脚本。 */
export function ffmpegCommand() {
  const override = String(process.env.SHIYANPAI_FFMPEG_BIN ?? '').trim();
  return override !== '' ? override : 'ffmpeg';
}

/**
 * 异步运行外部命令（`spawn`，不经 shell；argv 逐项传递）。
 * 超时或调用方 signal 中止时 SIGKILL 子进程，等子进程真正退出（close）后再返回。
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs: number, captureStdout?: boolean, signal?: AbortSignal }} options
 * @returns {Promise<{ stdout: string, stderr: string, code: number | null, timedOut: boolean, aborted: boolean, error?: Error }>}
 */
function runProcess(command, args, options) {
  return new Promise((resolve) => {
    const captureStdout = options.captureStdout === true;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {import('node:child_process').ChildProcess | undefined} */
    let child;
    /** @param {{ code?: number | null, error?: Error }} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort);
      resolve({
        stdout,
        stderr,
        code: result.code ?? null,
        timedOut,
        aborted,
        ...(result.error === undefined ? {} : { error: result.error }),
      });
    };
    const kill = () => {
      if (child === undefined || child.pid === undefined) return;
      try {
        // POSIX：spawn 时 detached 让子进程自成进程组，按组 SIGKILL 连带它的子进程一起终止，
        // 避免包装脚本（如测试替身 sh）派生的孙进程继续占着管道。
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // 子进程已退出。
        }
      }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    try {
      child = spawn(command, args, {
        stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        stdout,
        stderr,
        code: null,
        timedOut,
        aborted,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    timer.unref?.();
    if (options.signal !== undefined) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 8192) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += String(chunk);
    });
    child.on('error', (error) => finish({ code: null, error }));
    child.on('close', (code) => finish({ code: typeof code === 'number' ? code : null }));
  });
}

/** @type {{ command: string, value: { available: boolean, version: string, command: string } } | null} */
let probeCache = null;

/**
 * 探测本机 ffmpeg（`ffmpeg -version`，3 秒超时，异步不阻塞事件循环）。结果按命令名缓存。
 * @param {{ fresh?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<{ available: boolean, version: string, command: string }>}
 */
export async function probeFfmpeg(options = {}) {
  const command = ffmpegCommand();
  if (options.fresh !== true && probeCache !== null && probeCache.command === command) {
    return probeCache.value;
  }
  const result = await runProcess(command, ['-version'], {
    timeoutMs: 3000,
    captureStdout: true,
    signal: options.signal,
  });
  const available =
    result.error === undefined && !result.timedOut && !result.aborted && result.code === 0;
  const firstLine = available
    ? (String(result.stdout ?? '')
        .split(/\r?\n/)[0]
        ?.trim() ?? '')
    : '';
  const value = { available, version: firstLine.slice(0, 120), command };
  // 被取消的探测不算真实结果，不写缓存（下次调用重新探测）。
  if (!result.aborted) probeCache = { command, value };
  return value;
}

/** 测试用：清掉探测缓存。 */
export function resetFfmpegProbeCache() {
  probeCache = null;
}

/**
 * POSIX shell 单引号引用：单引号内部不展开变量 / 命令替换 / 反引号；内嵌单引号写成 `'\''`。
 * @param {string} value
 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * 转码成 H.264 + AAC MP4 的参考命令（只做指引，不自动执行）。
 * 路径按 POSIX 单引号引用（含引号 / `$()` / 反引号也不会被 shell 展开）；
 * 输入本身已是 `.mp4` 时输出名改为 `<base>.converted.mp4`，避免与输入同路径。
 * @param {string} input
 */
export function transcodeCommand(input) {
  const source = String(input);
  const hasExtension = /\.[^./\\]+$/.test(source);
  const base = hasExtension ? source.replace(/\.[^./\\]+$/, '') : source;
  const output = /\.mp4$/i.test(source) ? `${base}.converted.mp4` : `${base}.mp4`;
  return `ffmpeg -i ${shellQuote(source)} -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart ${shellQuote(output)}`;
}

/**
 * 非 MP4 容器 / 文件头时的错误文案：给出转码命令与 ffmpeg 安装指引（已安装则提示可直接执行）。
 * @param {{ input: string, detail: string, signal?: AbortSignal }} options
 * @returns {Promise<string>}
 */
export async function videoFormatMessage({ input, detail, signal }) {
  const ffmpeg = await probeFfmpeg({ signal });
  const lines = [
    `${detail}`,
    `请先把视频转成 MP4（H.264 视频 + AAC 音频）后再投稿，参考命令：`,
    `  ${transcodeCommand(input)}`,
  ];
  if (ffmpeg.available) {
    lines.push('本机已安装 ffmpeg，可直接执行上面的命令（插件不会自动转码或修改原文件）。');
  } else {
    lines.push('本机未检测到 ffmpeg；需要转码请先安装（插件不会自动执行安装命令）：');
    for (const hint of FFMPEG_INSTALL_HINTS) lines.push(`  - ${hint}`);
  }
  return lines.join('\n');
}

/** 截帧超时（毫秒）：超时即降级，不阻塞投稿。 */
export const FRAME_CAPTURE_TIMEOUT_MS = 10_000;

/**
 * 用本机 ffmpeg 从视频文件截取 1 帧 PNG（≤1280 宽）。仅在 ffmpeg 可用时执行；
 * 未安装 / 超时 / 失败 / 调用方取消都返回 { ok: false, reason }，由调用方降级，不抛异常。
 * @param {string} filePath 本机视频绝对路径
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: true, png: Buffer } | { ok: false, reason: 'ffmpeg-missing' | 'timeout' | 'failed', detail?: string }>}
 */
export async function extractVideoFrame(filePath, options = {}) {
  const signal = options.signal;
  if (signal?.aborted) return { ok: false, reason: 'failed', detail: '操作已取消' };
  const ffmpeg = await probeFfmpeg({ signal });
  if (signal?.aborted) return { ok: false, reason: 'failed', detail: '操作已取消' };
  if (!ffmpeg.available) return { ok: false, reason: 'ffmpeg-missing' };
  const timeoutMs = options.timeoutMs ?? FRAME_CAPTURE_TIMEOUT_MS;
  const output = path.join(os.tmpdir(), `kepcup-shiyanpai-frame-${randomUUID()}.png`);
  try {
    const result = await runProcess(
      ffmpeg.command,
      [
        '-y',
        '-v',
        'error',
        '-ss',
        '0',
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        "scale='min(1280,iw)':-2",
        '-f',
        'image2',
        output,
      ],
      { timeoutMs, captureStdout: false, signal },
    );
    if (result.aborted) return { ok: false, reason: 'failed', detail: '操作已取消' };
    if (result.timedOut) return { ok: false, reason: 'timeout', detail: `超过 ${timeoutMs}ms` };
    if (result.error !== undefined) {
      return { ok: false, reason: 'failed', detail: String(result.error.message ?? '') };
    }
    if (result.code !== 0) {
      return { ok: false, reason: 'failed', detail: result.stderr.trim().slice(0, 200) };
    }
    let png;
    try {
      png = await readFile(output);
    } catch (error) {
      return {
        ok: false,
        reason: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    // 与上传链路同一套 8 字节 PNG 签名（sniffImageExtension），不只看前 2 字节。
    if (sniffImageExtension(png) !== 'png') {
      return { ok: false, reason: 'failed', detail: '输出不是有效 PNG' };
    }
    return { ok: true, png };
  } finally {
    await rm(output, { force: true }).catch(() => {});
  }
}
