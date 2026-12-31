import { describe, expect, it } from 'vitest';
import {
  SCREENSHOT_PNG_DATA_URL_PREFIX,
  screenshotDataUrlToFile,
  screenshotErrorNotice,
  screenshotFileName,
} from './screenshot-attach';
import { isScreenshotOverlayLocation } from './screenshot-overlay-mode';
import { isScreenshotPinLocation } from './screenshot-pin-mode';

describe('截图结果转附件 / 错误提示', () => {
  it('PNG data URL → File（类型 / 文件名 / 字节）', () => {
    const now = new Date(2026, 11, 31, 3, 5, 9);
    expect(screenshotFileName(now)).toBe('screenshot-20261231-030509.png');
    // 字节 0x89 0x50 0x4e 0x47（PNG 魔数前缀）。
    const dataUrl = `${SCREENSHOT_PNG_DATA_URL_PREFIX}iVBORw==`;
    const file = screenshotDataUrlToFile(dataUrl, now);
    expect(file).not.toBeNull();
    expect(file?.name).toBe('screenshot-20261231-030509.png');
    expect(file?.type).toBe('image/png');
    expect(file?.size).toBe(4);
  });

  it('非法 data URL 返回 null（非 PNG / 空 / 坏 base64）', () => {
    expect(screenshotDataUrlToFile('')).toBeNull();
    expect(screenshotDataUrlToFile('data:image/jpeg;base64,AAAA')).toBeNull();
    expect(screenshotDataUrlToFile(SCREENSHOT_PNG_DATA_URL_PREFIX)).toBeNull();
    expect(screenshotDataUrlToFile(`${SCREENSHOT_PNG_DATA_URL_PREFIX}***`)).toBeNull();
    // 合法 base64 但解码后不是 PNG 魔数 / 长度不足 / 非法 padding。
    expect(screenshotDataUrlToFile(`${SCREENSHOT_PNG_DATA_URL_PREFIX}AAAA`)).toBeNull();
    expect(screenshotDataUrlToFile(`${SCREENSHOT_PNG_DATA_URL_PREFIX}iVBOR`)).toBeNull();
    expect(screenshotDataUrlToFile(`${SCREENSHOT_PNG_DATA_URL_PREFIX}iVBORw=`)).toBeNull();
  });

  it('错误码 → 提示类型', () => {
    expect(screenshotErrorNotice('permission-denied', 'denied')).toEqual({
      kind: 'permission-denied',
      messageKey: 'composer.screenshotPermissionDenied',
      actionKey: 'composer.screenshotOpenSettings',
    });
    expect(screenshotErrorNotice('busy', 'busy now')).toEqual({
      kind: 'busy',
      messageKey: 'composer.screenshotBusy',
    });
    expect(screenshotErrorNotice('unsupported', 'nope')).toEqual({
      kind: 'unsupported',
      messageKey: 'composer.screenshotUnavailable',
    });
    expect(screenshotErrorNotice('capture-failed', '  no display  ')).toEqual({
      kind: 'failed',
      messageKey: 'composer.screenshotFailed',
      reason: 'no display',
    });
    expect(screenshotErrorNotice('overlay-failed', '')).toEqual({
      kind: 'failed',
      messageKey: 'composer.screenshotFailed',
      reason: '',
    });
  });

  it('截图 overlay 窗口位置识别（?kcWindow=screenshot）', () => {
    expect(isScreenshotOverlayLocation('?kcWindow=screenshot')).toBe(true);
    expect(isScreenshotOverlayLocation('?kcWindow=widget')).toBe(false);
    expect(isScreenshotOverlayLocation('?kcWindow=bot&botId=b1')).toBe(false);
    expect(isScreenshotOverlayLocation('')).toBe(false);
  });

  it('钉图窗口位置识别（?kcWindow=screenshot-pin）', () => {
    expect(isScreenshotPinLocation('?kcWindow=screenshot-pin')).toBe(true);
    expect(isScreenshotPinLocation('?kcWindow=screenshot')).toBe(false);
    expect(isScreenshotPinLocation('?kcWindow=widget')).toBe(false);
    expect(isScreenshotPinLocation('')).toBe(false);
  });
});
