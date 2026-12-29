import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(new URL('./GlobalSearchDialog.svelte', import.meta.url), 'utf8');

describe('GlobalSearchDialog 真人对话（Connect IM）检索接线', () => {
  it('接入真人成员 + 群聊名称匹配与远程用户搜索（防抖 + 代次丢弃）', () => {
    expect(SOURCE).toContain('ConnectUserSearchController');
    expect(SOURCE).toContain('matchConnectLocals');
    expect(SOURCE).toContain('mergeConnectUserHits');
    expect(SOURCE).toContain('buildDirectConversationMap');
    expect(SOURCE).toContain('connectIm.searchUsers');
    expect(SOURCE).toContain("connectIm.status !== 'ready'");
  });

  it('接入真人消息内容搜索（服务端 searchImMessages）与错误提示', () => {
    expect(SOURCE).toContain('ConnectMessageSearchController');
    expect(SOURCE).toContain('connectIm.searchMessages');
    expect(SOURCE).toContain('connectIm.searchMessagesAvailable');
    expect(SOURCE).toContain('connectMessageSearchPending');
    expect(SOURCE).toContain('data-testid="global-search-connect-error"');
    expect(SOURCE).toContain('connectMessageErrorText');
    expect(SOURCE).toContain('search.connectMessageTooLong');
    expect(SOURCE).toContain('search.connectMessageFailed');
    // 命中行渲染群名 / 类型 / 发送者 / 时间 + 高亮片段。
    expect(SOURCE).toContain("row.kind === 'connect-message'");
    expect(SOURCE).toContain('connectMessageTitle(row.hit)');
    expect(SOURCE).toContain('connectMessageTime(row.hit)');
    expect(SOURCE).toContain('highlightParts(row.hit.snippet, query)');
    // 点击命中：打开 Connect 视图并跳转定位该消息（失败 toast）。
    expect(SOURCE).toContain('connectIm.jumpToMessage');
    expect(SOURCE).toContain('search.connectMessageJumpFailed');
  });

  it('任一检索在途时显示加载态（已有本地结果也显示）', () => {
    expect(SOURCE).toContain(
      '{#if isSearching && (messageSearchPending || connectSearchPending || connectMessageSearchPending)}',
    );
    expect(SOURCE).toContain(
      '{#if messageSearchPending || connectSearchPending || connectMessageSearchPending}',
    );
    // 加载态不再只在 rows.length === 0 分支内。
    const hasRowsBranch = SOURCE.slice(SOURCE.indexOf('{#if rows.length === 0}'));
    expect(hasRowsBranch).toContain('data-testid="global-search-loading"');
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
