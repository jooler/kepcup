import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome, text } from './lib/text.js';

const env = process.env;
const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The bundled server lives next to `assets/` (MCPB root); in source the same
 * folder is one level up from `src/`. Prefer whichever exists.
 */
function resolveAssetsDir() {
  for (const candidate of [
    path.join(here, 'assets', 'fonts'),
    path.join(here, '..', 'assets', 'fonts'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return path.join(here, '..', 'assets', 'fonts');
}

const kepcupHomeRaw = text(env.KEPCUP_HOME).trim() || path.join(os.homedir(), '.kepcup');
const kepcupHome = path.resolve(expandHome(kepcupHomeRaw, os.homedir()));

export const config = {
  debug: text(env.POSTER_DEBUG).trim() === '1',
  /** `~/.kepcup` (or KEPCUP_HOME) — also where the desktop writes its render bridge. */
  kepcupHome,
  assetsDir: resolveAssetsDir(),
  renderBridgeFile:
    text(env.POSTER_RENDER_BRIDGE_FILE).trim() ||
    path.join(kepcupHome, 'runtime', 'poster-render-bridge.json'),
  /** Host hook for per-Bot MCP servers; normally the Bot passes `<bot_home>` explicitly. */
  botHomeEnv: text(env.KEPCUP_BOT_HOME).trim(),
};

export function debug(line) {
  if (config.debug) process.stderr.write(`[poster-generator] ${line}\n`);
}
