#!/usr/bin/env node
/**
 * 根目录构建入口。
 *
 *   pnpm build                  → pnpm -r build（保持原行为）
 *   pnpm build --team-server    → 产出 team-server（Node 版，小团队/内网）部署产物
 *   pnpm build --public-server  → 产出 public-server（Go 版，公网服务）部署产物
 *
 * 两个 flag 分别委托给对应闭源仓的 scripts/pack-server.mjs；公开 checkout
 * 没有该目录时会给出明确提示。其余参数原样透传：
 *
 *   pnpm build --team-server --target linux-arm64
 *   pnpm build --public-server --target linux-arm64
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEAM_SERVER_FLAG = '--team-server';
const PUBLIC_SERVER_FLAG = '--public-server';
const PACK_TARGETS = {
  [TEAM_SERVER_FLAG]: { dir: 'apps/team-server', label: 'team-server' },
  [PUBLIC_SERVER_FLAG]: { dir: 'apps/public-server', label: 'public-server' },
};

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** 优先用当前 pnpm 进程的 JS 入口，避免 PATH 上没有 pnpm。 */
function runPnpm(args, cwd) {
  const execPath = process.env.npm_execpath;
  if (execPath !== undefined && existsSync(execPath)) {
    run(process.execPath, [execPath, ...args], cwd);
  } else {
    run('pnpm', args, cwd);
  }
}

const args = process.argv.slice(2);
const packFlag = Object.keys(PACK_TARGETS).find((flag) => args.includes(flag));
if (packFlag === undefined) {
  runPnpm(['-r', 'build', ...args], root);
} else {
  const target = PACK_TARGETS[packFlag];
  const packScript = path.join(root, target.dir, 'scripts/pack-server.mjs');
  if (!existsSync(packScript)) {
    console.error(
      `[build] ${packFlag} 需要闭源私有仓挂载在 ${target.dir}/；当前 checkout 不存在该目录。`,
    );
    process.exit(1);
  }
  const otherFlag = Object.keys(PACK_TARGETS).find((flag) => flag !== packFlag && args.includes(flag));
  if (otherFlag !== undefined) {
    console.error(`[build] ${packFlag} 与 ${otherFlag} 不能同时使用。`);
    process.exit(1);
  }
  const packArgs = args.filter((arg) => arg !== packFlag);
  run(process.execPath, [packScript, ...packArgs], root);
}
