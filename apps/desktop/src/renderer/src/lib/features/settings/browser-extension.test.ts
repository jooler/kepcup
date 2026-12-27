import { describe, expect, it, vi } from 'vitest';
import {
  REAL_BROWSER_EXTENSION_EDGE_STORE_URL,
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_EXTENSION_STORE_URL,
  openBrowserExtensionInstall,
} from './browser-extension';

describe('browser extension install entry', () => {
  it('pins the extension id and the Edge Add-ons store URL', () => {
    expect(REAL_BROWSER_EXTENSION_ID).toBe('dadnflioflaefjdeafmlbojpdpffojij');
    expect(REAL_BROWSER_EXTENSION_EDGE_STORE_URL).toBe(
      'https://microsoftedge.microsoft.com/addons/detail/kepcup-%E7%9C%9F%E5%AE%9E%E6%B5%8F%E8%A7%88%E5%99%A8%E6%A1%A5%E6%8E%A5/peaepahlajfkekkckhfpdmokmnaomnjg',
    );
    expect(REAL_BROWSER_EXTENSION_STORE_URL).toBe(
      `https://chromewebstore.google.com/detail/${REAL_BROWSER_EXTENSION_ID}`,
    );
  });

  it('opens the Edge Add-ons store URL through the desktop bridge', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    await openBrowserExtensionInstall({ desktop: true, openExternal });
    expect(openExternal).toHaveBeenCalledWith(REAL_BROWSER_EXTENSION_EDGE_STORE_URL);
  });

  it('falls back to window.open on web', async () => {
    const openWindow = vi.fn((_url: string, _target: string, _features: string) => null);
    await openBrowserExtensionInstall({ desktop: false, openWindow });
    expect(openWindow).toHaveBeenCalledWith(
      REAL_BROWSER_EXTENSION_EDGE_STORE_URL,
      '_blank',
      'noopener,noreferrer',
    );
  });
});
