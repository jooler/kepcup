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

  it('消息搜索先走门控回调：未就绪静默为空，仅缺能力抛 CHAT_NO_API', () => {
    expect(SOURCE).toContain('connectMessageSearchRequest(');
    const start = SOURCE.indexOf('new ConnectMessageSearchController({');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = SOURCE.indexOf('onResult:', start);
    expect(end).toBeGreaterThan(start);
    const callback = SOURCE.slice(start, end);
    expect(callback).toContain('connectMessageSearchRequest(');
    expect(callback).toContain('connectIm.status');
    expect(callback).toContain('connectIm.searchMessagesAvailable');
    expect(callback).toContain('connectIm.searchMessages(');
    // 门控分支在公共 helper 里（单测直接调同一函数）：未就绪 skip 空结果，缺能力 CHAT_NO_API。
    const helper = readFileSync(new URL('./connect-search.ts', import.meta.url), 'utf8');
    const helperStart = helper.indexOf('export function connectMessageSearchRequest(');
    expect(helperStart).toBeGreaterThanOrEqual(0);
    const helperBlock = helper.slice(helperStart);
    expect(helperBlock).toContain('connectMessageSearchGate(status, searchMessagesAvailable)');
    expect(helperBlock).toContain("if (gate === 'skip') return { items: [], nextCursor: null };");
    expect(helperBlock).toContain("if (gate === 'unavailable')");
    expect(helperBlock).toContain('CHAT_NO_API');
    // 门控先于 searchMessages：未就绪 / 缺能力都不得直接发请求。
    const gateIndex = helperBlock.indexOf('connectMessageSearchGate(');
    const searchIndex = helperBlock.indexOf('searchMessages(query, limit)');
    expect(gateIndex).toBeGreaterThanOrEqual(0);
    expect(searchIndex).toBeGreaterThan(gateIndex);
  });

  it('消息搜索 effect 依赖 Connect 状态：弹框已开时状态变 ready 会自动重跑当前查询', () => {
    const updateIndex = SOURCE.indexOf(
      'connectMessageSearch.update(scopedConnectMessageQuery(scope, query))',
    );
    expect(updateIndex).toBeGreaterThanOrEqual(0);
    const effectStart = SOURCE.lastIndexOf('$effect(() => {', updateIndex);
    expect(effectStart).toBeGreaterThanOrEqual(0);
    const effectBlock = SOURCE.slice(effectStart, updateIndex + 80);
    expect(effectBlock).toContain('connectIm.status');
    expect(effectBlock).toContain(
      'connectMessageSearch.update(scopedConnectMessageQuery(scope, query))',
    );
  });

  it('任一检索在途时显示加载态（已有本地结果也显示）', () => {
    // 加载态走 searchPending：按当前范围门控，关闭范围的在途请求不算。
    expect(SOURCE).toContain('{#if isSearching && searchPending}');
    expect(SOURCE).toContain('{#if searchPending}');
    expect(SOURCE).toContain('anyScopedSearchPending(scope');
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
