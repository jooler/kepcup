import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(new URL('./GlobalSearchDialog.svelte', import.meta.url), 'utf8');

describe('GlobalSearchDialog 消息检索接线', () => {
  it('requests messages.search and clamps results before rendering message rows', () => {
    expect(SOURCE).toContain("call('messages.search'");
    expect(SOURCE).toContain('MESSAGE_SEARCH_RESULT_CAP');
    expect(SOURCE).toContain('MessageSearchController');
    expect(SOURCE).toContain('currentMessageHits');
  });

  it('renders highlighted snippets as plain Svelte text nodes (no HTML injection)', () => {
    expect(SOURCE).toContain('highlightParts(row.hit.snippet, messageHitsQuery)');
    expect(SOURCE).toContain('{#each parts as part, partIndex (partIndex)}');
    expect(SOURCE).toContain('<mark');
    expect(SOURCE).not.toContain('{@html');
    expect(SOURCE).not.toContain('dangerouslySetInnerHTML');
    expect(SOURCE).not.toContain('innerHTML');
  });

  it('shows conversation/sender/time metadata and triggers jumpToMessage on activation', () => {
    expect(SOURCE).toContain('messageConversationTitle(row.hit)');
    expect(SOURCE).toContain('conversationTypeLabel(row.hit.conversationType)');
    expect(SOURCE).toContain('messageSenderLabel(row.hit)');
    expect(SOURCE).toContain('formatSearchHitTime(row.hit.createdAt');
    expect(SOURCE).toContain('jumpToSearchHit(row.hit');
    expect(SOURCE).toContain('chat.jumpToMessageResult(conversationId, messageId');
    expect(SOURCE).toContain(
      "if (result === 'not-found') toast.error(t('search.messageJumpFailed'))",
    );
    expect(SOURCE).toContain('maxlength="200"');
  });

  it('shows grouped results and a loading/empty state', () => {
    expect(SOURCE).toContain('searchGroups');
    expect(SOURCE).toContain('group.heading');
    expect(SOURCE).toContain('global-search-loading');
    expect(SOURCE).toContain('global-search-empty');
  });
});
