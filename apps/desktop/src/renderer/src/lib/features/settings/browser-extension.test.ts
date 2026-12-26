import { describe, expect, it, vi } from 'vitest';
import {
  REAL_BROWSER_EXTENSION_DOWNLOAD_URL,
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_EXTENSION_STORE_URL,
  openBrowserExtensionInstall,
} from './browser-extension';

describe('browser extension install entry', () => {
  it('pins the extension id and the R2 download URL (Edge store URL pending review)', () => {
    expect(REAL_BROWSER_EXTENSION_ID).toBe('dadnflioflaefjdeafmlbojpdpffojij');
    expect(REAL_BROWSER_EXTENSION_DOWNLOAD_URL).toBe(
      'https://updates.kepcup.com/browser-extension/kepcup-browser-extension-0.1.0.zip',
    );
    expect(REAL_BROWSER_EXTENSION_STORE_URL).toBe(
      `https://chromewebstore.google.com/detail/${REAL_BROWSER_EXTENSION_ID}`,
    );
  });

  it('opens the download URL through the desktop bridge', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    await openBrowserExtensionInstall({ desktop: true, openExternal });
    expect(openExternal).toHaveBeenCalledWith(REAL_BROWSER_EXTENSION_DOWNLOAD_URL);
  });

  it('falls back to window.open on web', async () => {
    const openWindow = vi.fn((_url: string, _target: string, _features: string) => null);
    await openBrowserExtensionInstall({ desktop: false, openWindow });
    expect(openWindow).toHaveBeenCalledWith(
      REAL_BROWSER_EXTENSION_DOWNLOAD_URL,
      '_blank',
      'noopener,noreferrer',
    );
  });
});
