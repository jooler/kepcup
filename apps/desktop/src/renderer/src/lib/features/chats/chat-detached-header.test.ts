import { describe, expect, test } from 'vitest';
import { detachedChatHeaderClasses, detachedChatHeaderLayout } from './chat-detached-header';

describe('detachedChatHeaderLayout', () => {
  test('macOS：药丸居中、点击移除、权限按钮在右侧、不必给原生三键让位', () => {
    expect(detachedChatHeaderLayout({ isMac: true })).toEqual({
      pillPlacement: 'center',
      pillInteractive: false,
      permissionPlacement: 'end',
      reserveCaptionButtons: false,
    });
  });

  test('Windows / Linux：药丸靠左、点击移除、权限按钮在右侧、给 caption 三键让位', () => {
    expect(detachedChatHeaderLayout({ isMac: false })).toEqual({
      pillPlacement: 'start',
      pillInteractive: false,
      permissionPlacement: 'end',
      reserveCaptionButtons: true,
    });
  });
});

describe('detachedChatHeaderClasses', () => {
  test('mac：justify-center 居中 + 权限按钮绝对定位右侧 + 拖拽区', () => {
    const classes = detachedChatHeaderClasses(detachedChatHeaderLayout({ isMac: true }));
    expect(classes.header).toContain('app-drag');
    expect(classes.header).toContain('justify-center');
    expect(classes.header).not.toContain('wco-inset-end');
    expect(classes.permissionWrap).toContain('absolute');
    expect(classes.permissionWrap).toContain('right-3');
  });

  test('win/linux：justify-between 药丸左权限右 + wco-inset-end 让位 caption 三键', () => {
    const classes = detachedChatHeaderClasses(detachedChatHeaderLayout({ isMac: false }));
    expect(classes.header).toContain('app-drag');
    expect(classes.header).toContain('justify-between');
    expect(classes.header).toContain('wco-inset-end');
    expect(classes.permissionWrap).not.toContain('absolute');
    expect(classes.permissionWrap).toContain('shrink-0');
  });
});
