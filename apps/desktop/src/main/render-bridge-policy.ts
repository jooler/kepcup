import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Local render bridge discovery contract (Electron-free helpers).
 *
 * The bridge is a loopback-only HTTP endpoint owned by the desktop main
 * process. It renders a plugin-supplied localhost page in an offscreen
 * BrowserWindow and returns a PNG. Plugins find it through a 0600 descriptor
 * file under the data home; the token never travels through argv or logs.
 */
export const RENDER_BRIDGE_FILE = 'poster-render-bridge.json';
export const RENDER_BRIDGE_PATH = '/render';
export const RENDER_BRIDGE_VERSION = 1;

/** Absolute descriptor path shared by the host writer and plugin readers. */
export function renderBridgeDescriptorPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env['KEPCUP_HOME']?.trim() ?? '';
  const home =
    raw === ''
      ? path.join(homedir(), '.kepcup')
      : raw === '~'
        ? homedir()
        : raw.startsWith('~/') || raw.startsWith('~\\')
          ? path.join(homedir(), raw.slice(2))
          : raw;
  return path.join(home, 'runtime', RENDER_BRIDGE_FILE);
}

/** Only loopback http URLs may be handed to the bridge (no file:/external SSRF). */
export function isLoopbackHttpUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/** The Host header must be exactly the loopback authority we bound (DNS-rebinding guard). */
export function isExpectedRequestHost(hostHeader: string | undefined, port: number): boolean {
  return hostHeader === `127.0.0.1:${port}`;
}
