import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(new URL('./GlobalSearchDialog.svelte', import.meta.url), 'utf8');

describe('GlobalSearchDialog 真人对话（Connect IM）检索接线', () => {
  it('接入真人成员 + 群聊名称匹配与远程用户搜索（防抖 + 代次丢弃）', () => {
    expect(SOURCE).toContain('ConnectUserSearchController');
    expect(SOURCE).toContain('matchConnectLocals');
    expect(SOURCE).toContain('mergeConnectUserHits');
    expect(SOURCE).toContain('connectIm.searchUsers');
    expect(SOURCE).toContain("connectIm.status !== 'ready'");
  });

  it('结果行渲染并跳转到对应真人会话 / 成员', () => {
    expect(SOURCE).toContain("row.kind === 'connect-member'");
    expect(SOURCE).toContain("row.kind === 'connect-group'");
    expect(SOURCE).toContain("t('search.groupConnect')");
    expect(SOURCE).toContain('shell.openConnectIm');
    expect(SOURCE).toContain('connectIm.createDirect');
    expect(SOURCE).toContain('connectIm.openSelfConversation');
  });
});
