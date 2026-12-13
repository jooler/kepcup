/**
 * Bot Home resolution and output directory policy.
 *
 * The MCPB process is shared by every Bot, so the tool call carries the path
 * from the Bot's own `<bot_home>` prompt section. We accept only a real
 * `{KEPCUP_HOME}/bots/{id}/home` directory (no arbitrary write target), then
 * lazily create `generator/plugins/poster-generator` inside it.
 */
import { lstat, mkdir, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { expandHome, text } from './text.js';

export const OUTPUT_SUBDIR = path.join('generator', 'plugins', 'poster-generator');

/** macOS/Windows filesystems are case-insensitive; the host path is canonical. */
function isHomeName(name) {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? name.toLowerCase() === 'home'
    : name === 'home';
}

function shapeError(absolute, detail) {
  return {
    error:
      `bot_home 必须是这个 Bot 的 Home 目录（${detail}）：${absolute}。` +
      '请把系统提示里 <bot_home> 的 path 原样传进来。',
  };
}

async function assertDirectory(absolute) {
  const info = await lstat(absolute).catch(() => null);
  if (info === null) return { missing: true };
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return { error: `路径不是普通目录（不能是符号链接或文件）：${absolute}` };
  }
  return {};
}

/** Resolve/validate the Bot Home; creates nothing until the caller asks. */
export async function resolveBotHome(raw) {
  const explicit = text(raw).trim();
  let candidate;
  if (explicit !== '') {
    candidate = expandHome(explicit, os.homedir());
  } else if (config.botHomeEnv !== '') {
    candidate = expandHome(config.botHomeEnv, os.homedir());
  } else {
    // Fallback only when exactly one Bot directory exists. Counting existing
    // homes would be unsafe: Bots created before the host backfill may lack a
    // home, and a single existing home could belong to a different Bot.
    const botsRoot = path.join(config.kepcupHome, 'bots');
    const entries = await readdir(botsRoot, { withFileTypes: true }).catch(() => []);
    const bots = entries.filter((entry) => entry.isDirectory());
    if (bots.length === 1) {
      candidate = path.join(botsRoot, bots[0].name, 'home');
    } else if (bots.length === 0) {
      return {
        error:
          '无法确定 Bot Home：没有传入 bot_home，也没有找到任何 Bot 目录。' +
          '请把系统提示里 <bot_home> 的 path 作为 bot_home 参数传入。',
      };
    } else {
      return {
        error:
          `无法确定 Bot Home：本机有 ${bots.length} 个 Bot，请把系统提示里 <bot_home> 的 path 作为 bot_home 参数传入。`,
      };
    }
  }

  if (typeof candidate !== 'string' || candidate === '') {
    return { error: 'bot_home 不能为空。' };
  }
  const absolute = path.resolve(candidate);
  if (!isHomeName(path.basename(absolute))) {
    return shapeError(absolute, '路径必须以 /home 结尾');
  }
  const botsRoot = path.join(config.kepcupHome, 'bots');
  const relative = path.relative(botsRoot, absolute);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return shapeError(absolute, `不在 ${botsRoot} 下`);
  }
  const parts = relative.split(path.sep);
  if (parts.length !== 2 || !isHomeName(parts[1]) || parts[0] === '' || parts[0] === '.') {
    return shapeError(absolute, '必须形如 bots/<id>/home');
  }
  const checked = await assertDirectory(absolute);
  if (checked.error !== undefined) return { error: checked.error };
  const parent = path.join(botsRoot, parts[0]);
  if (checked.missing === true) {
    // The Bot Home should already exist; creating it is safe (0700) and keeps
    // a first-use task working even if the host backfill has not run yet.
    // Check the existing chain first so mkdir cannot follow a swapped symlink.
    for (const existing of [botsRoot, parent]) {
      const info = await lstat(existing).catch(() => null);
      if (info !== null && (info.isSymbolicLink() || !info.isDirectory())) {
        return shapeError(absolute, `父目录不安全：${existing}`);
      }
    }
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await mkdir(absolute, { mode: 0o700 });
    const rechecked = await assertDirectory(absolute);
    if (rechecked.error !== undefined) return { error: rechecked.error };
  } else {
    // Existing home: its parent chain must not have been swapped for a symlink.
    for (const existing of [parent, botsRoot]) {
      const info = await lstat(existing).catch(() => null);
      if (info !== null && (info.isSymbolicLink() || !info.isDirectory())) {
        return shapeError(absolute, `父目录不安全：${existing}`);
      }
    }
  }
  return { home: absolute, outputDir: path.join(absolute, OUTPUT_SUBDIR) };
}

/** Create and validate `generator/plugins/poster-generator` without following symlinks. */
export async function ensureOutputDir(result) {
  if (result.error !== undefined) return result;
  let current = result.home;
  for (const part of OUTPUT_SUBDIR.split(path.sep)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (info === null) {
      await mkdir(current, { mode: 0o700 });
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return { error: `输出目录不安全（不是普通目录）：${current}` };
    }
  }
  return { ...result, outputDir: current };
}

/** Async convenience: resolve + create the output directory in one step. */
export async function botOutput(raw) {
  const resolved = await resolveBotHome(raw);
  if (resolved.error !== undefined) return resolved;
  return ensureOutputDir(resolved);
}
