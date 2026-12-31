import { describe, expect, it } from 'vitest';
import {
  CONTACT_SCOPE_KINDS,
  CONVERSATION_SCOPE_KINDS,
  SEARCH_SCOPE_KINDS,
  SEARCH_SCOPE_STORAGE_KEY,
  SEARCH_SCOPE_STORAGE_VERSION,
  allSearchScopesDisabled,
  anyScopedSearchPending,
  clampActiveIndex,
  connectConversationScopeOfType,
  conversationScopeOfType,
  defaultSearchScope,
  emptyResultReason,
  filterScopedRows,
  hasEnabledContactScope,
  hasEnabledConversationScope,
  loadSearchScope,
  saveSearchScope,
  scopeAllows,
  scopeAllowsRow,
  scopedConnectMessageQuery,
  scopedConnectUserQuery,
  scopedMessagesQuery,
  searchScopeGates,
  toggleSearchScope,
  type ScopedRowClass,
  type SearchScopeState,
  type SearchScopeStorage,
} from './search-scope';

function memoryStorage(initial: Record<string, string> = {}): SearchScopeStorage & {
  data: Record<string, string>;
} {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

describe('search scope defaults and storage', () => {
  it('defaults to all six scopes enabled', () => {
    const scope = defaultSearchScope();
    expect(Object.keys(scope).sort()).toEqual([...SEARCH_SCOPE_KINDS].sort());
    for (const kind of SEARCH_SCOPE_KINDS) expect(scope[kind]).toBe(true);
    expect(CONVERSATION_SCOPE_KINDS).toEqual([
      'botConversation',
      'projectConversation',
      'humanConversation',
      'botPairConversation',
    ]);
    expect(CONTACT_SCOPE_KINDS).toEqual(['botContact', 'humanContact']);
  });

  it('loads defaults when there is no record, broken JSON, wrong version or null storage', () => {
    expect(loadSearchScope(null)).toEqual(defaultSearchScope());
    expect(loadSearchScope(memoryStorage())).toEqual(defaultSearchScope());
    expect(loadSearchScope(memoryStorage({ [SEARCH_SCOPE_STORAGE_KEY]: '{not json' }))).toEqual(
      defaultSearchScope(),
    );
    expect(
      loadSearchScope(
        memoryStorage({
          [SEARCH_SCOPE_STORAGE_KEY]: JSON.stringify({ version: 99, scope: { botContact: false } }),
        }),
      ),
    ).toEqual(defaultSearchScope());
    expect(
      loadSearchScope(memoryStorage({ [SEARCH_SCOPE_STORAGE_KEY]: JSON.stringify('null') })),
    ).toEqual(defaultSearchScope());
  });

  it('round-trips saved scope through localStorage', () => {
    const storage = memoryStorage();
    const scope = toggleSearchScope(
      toggleSearchScope(toggleSearchScope(defaultSearchScope(), 'humanConversation'), 'botContact'),
      'botPairConversation',
    );
    saveSearchScope(scope, storage);
    expect(JSON.parse(storage.data[SEARCH_SCOPE_STORAGE_KEY]!)).toEqual({
      version: SEARCH_SCOPE_STORAGE_VERSION,
      scope,
    });
    expect(loadSearchScope(storage)).toEqual(scope);
  });

  it('fills missing or non-boolean fields with the default (enabled) and ignores unknown keys', () => {
    const storage = memoryStorage({
      [SEARCH_SCOPE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        scope: { botContact: false, humanConversation: 'no', unknownKind: false },
      }),
    });
    const loaded = loadSearchScope(storage);
    expect(loaded.botContact).toBe(false);
    expect(loaded.humanConversation).toBe(true);
    expect(loaded.botConversation).toBe(true);
    expect(loaded.humanContact).toBe(true);
    expect((loaded as unknown as Record<string, unknown>).unknownKind).toBeUndefined();
  });

  it('silently ignores storage failures on load and save', () => {
    const throwing: SearchScopeStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(loadSearchScope(throwing)).toEqual(defaultSearchScope());
    expect(() => saveSearchScope(defaultSearchScope(), throwing)).not.toThrow();
    expect(() => saveSearchScope(defaultSearchScope(), null)).not.toThrow();
  });

  it('toggle flips only the given scope and does not mutate the previous state', () => {
    const before = defaultSearchScope();
    const after = toggleSearchScope(before, 'projectConversation');
    expect(after.projectConversation).toBe(false);
    expect(before.projectConversation).toBe(true);
    expect(after.botContact).toBe(true);
    expect(after.botConversation).toBe(true);
    expect(toggleSearchScope(after, 'projectConversation')).toEqual(before);
  });
});

describe('scopeAllows and aggregate checks', () => {
  const scopeOf = (overrides: Partial<SearchScopeState>): SearchScopeState => ({
    ...defaultSearchScope(),
    ...overrides,
  });

  it('unclassified rows (null / undefined, e.g. settings) always pass', () => {
    const none = scopeOf({
      botConversation: false,
      projectConversation: false,
      humanConversation: false,
      botPairConversation: false,
      botContact: false,
      humanContact: false,
    });
    expect(scopeAllows(none, null)).toBe(true);
    expect(scopeAllows(none, undefined)).toBe(true);
  });

  it('checks each of the six scope kinds independently', () => {
    for (const kind of SEARCH_SCOPE_KINDS) {
      const blocked = scopeOf({ [kind]: false });
      expect(scopeAllows(blocked, kind)).toBe(false);
      for (const other of SEARCH_SCOPE_KINDS) {
        if (other === kind) continue;
        expect(scopeAllows(blocked, other)).toBe(true);
      }
    }
  });

  it('reports whether any conversation / contact scope remains enabled', () => {
    const onlyContacts = scopeOf({
      botConversation: false,
      projectConversation: false,
      humanConversation: false,
      botPairConversation: false,
    });
    expect(hasEnabledConversationScope(onlyContacts)).toBe(false);
    expect(hasEnabledContactScope(onlyContacts)).toBe(true);

    const onlyConversations = scopeOf({ botContact: false, humanContact: false });
    expect(hasEnabledContactScope(onlyConversations)).toBe(false);
    expect(hasEnabledConversationScope(onlyConversations)).toBe(true);

    const none = scopeOf({
      botConversation: false,
      projectConversation: false,
      humanConversation: false,
      botPairConversation: false,
      botContact: false,
      humanContact: false,
    });
    expect(hasEnabledConversationScope(none)).toBe(false);
    expect(hasEnabledContactScope(none)).toBe(false);
  });
});

describe('cross-end classification', () => {
  it('maps conversation types identically for local and team-server data', () => {
    // 同一套 type 语义：本机与 team-server 用同一个归类函数，不按来源端区分。
    expect(conversationScopeOfType('direct')).toBe('botConversation');
    expect(conversationScopeOfType('project')).toBe('projectConversation');
    expect(conversationScopeOfType('dm')).toBe('humanConversation');
    expect(conversationScopeOfType('bot_direct')).toBe('botPairConversation');
  });

  it('treats non-searchable conversation types as unclassified (not filtered)', () => {
    expect(conversationScopeOfType('card')).toBeNull();
    expect(conversationScopeOfType('remote_delegation')).toBeNull();
    expect(conversationScopeOfType(undefined)).toBeNull();
    expect(conversationScopeOfType(null)).toBeNull();
    expect(conversationScopeOfType('')).toBeNull();
  });

  it('maps Connect conversation types: people chats vs official account', () => {
    expect(connectConversationScopeOfType('direct')).toBe('humanConversation');
    expect(connectConversationScopeOfType('group')).toBe('humanConversation');
    expect(connectConversationScopeOfType('self')).toBe('humanConversation');
    expect(connectConversationScopeOfType('official')).toBe('botConversation');
    // 联合外的未知类型按真人对话兜底（不隐藏未知条目）。
    expect(connectConversationScopeOfType('bot')).toBe('humanConversation');
    expect(connectConversationScopeOfType(undefined)).toBe('humanConversation');
  });

  it('message hits from every end are classified by their conversation type', () => {
    const hits: Array<{ type: string; expected: string }> = [
      { type: 'direct', expected: 'botConversation' },
      { type: 'project', expected: 'projectConversation' },
      { type: 'dm', expected: 'humanConversation' },
      { type: 'bot_direct', expected: 'botPairConversation' },
    ];
    for (const hit of hits) {
      expect(conversationScopeOfType(hit.type)).toBe(hit.expected);
    }
    expect(connectConversationScopeOfType('direct')).toBe('humanConversation');
    expect(connectConversationScopeOfType('group')).toBe('humanConversation');
    expect(connectConversationScopeOfType('official')).toBe('botConversation');
  });
});

describe('范围门控：关闭的范围不发检索、不显示在途与错误', () => {
  const scopeOf = (overrides: Partial<SearchScopeState>): SearchScopeState => ({
    ...defaultSearchScope(),
    ...overrides,
  });
  const noConversations = {
    botConversation: false,
    projectConversation: false,
    humanConversation: false,
    botPairConversation: false,
  } as const;

  it('默认全开：三类远程检索均放行', () => {
    const gates = searchScopeGates(defaultSearchScope());
    expect(gates).toEqual({
      messages: true,
      connectUsers: true,
      connectMessages: true,
      botPairs: true,
    });
  });

  it('对话范围全关：不发 messages / Connect 消息 / 配对会话，但仍可搜真人联系人', () => {
    const scope = scopeOf(noConversations);
    const gates = searchScopeGates(scope);
    expect(gates.messages).toBe(false);
    expect(gates.connectMessages).toBe(false);
    expect(gates.botPairs).toBe(false);
    expect(gates.connectUsers).toBe(true);
    expect(scopedMessagesQuery(scope, 'hello')).toBe('');
    expect(scopedConnectMessageQuery(scope, 'hello')).toBe('');
    expect(scopedConnectUserQuery(scope, 'hello')).toBe('hello');
  });

  it('仅保留「与数字员工的对话」：仍发 Connect 消息搜索（官方账号归该类）', () => {
    const scope = scopeOf({
      ...noConversations,
      botConversation: true,
    });
    expect(searchScopeGates(scope).messages).toBe(true);
    expect(searchScopeGates(scope).connectMessages).toBe(true);
    expect(scopedConnectMessageQuery(scope, 'q')).toBe('q');
  });

  it('关闭「真人联系人」：不发 Connect 用户搜索；关闭「数字员工」不影响用户搜索', () => {
    const noHuman = scopeOf({ humanContact: false });
    expect(searchScopeGates(noHuman).connectUsers).toBe(false);
    expect(scopedConnectUserQuery(noHuman, 'alice')).toBe('');
    expect(scopedConnectUserQuery(scopeOf({ botContact: false }), 'alice')).toBe('alice');
  });

  it('加载态只看已启用范围的在途检索', () => {
    const onlyContacts = scopeOf(noConversations);
    const pending = { messages: true, connectUsers: false, connectMessages: true };
    expect(anyScopedSearchPending(onlyContacts, pending)).toBe(false);
    expect(anyScopedSearchPending(onlyContacts, { ...pending, connectUsers: true })).toBe(true);
    expect(anyScopedSearchPending(defaultSearchScope(), pending)).toBe(true);
    expect(
      anyScopedSearchPending(defaultSearchScope(), {
        messages: false,
        connectUsers: false,
        connectMessages: false,
      }),
    ).toBe(false);
  });
});

describe('行归类与分组过滤（给定 scope + 行 → 允许/过滤）', () => {
  interface DemoRow {
    id: string;
    group: string;
    cls: ScopedRowClass;
  }

  const ROWS: DemoRow[] = [
    { id: 'bot', group: 'bots', cls: { kind: 'bot' } },
    {
      id: 'conv-direct',
      group: 'conversations',
      cls: { kind: 'conversation', conversationType: 'direct' },
    },
    {
      id: 'conv-project',
      group: 'conversations',
      cls: { kind: 'conversation', conversationType: 'project' },
    },
    {
      id: 'conv-dm',
      group: 'conversations',
      cls: { kind: 'conversation', conversationType: 'dm' },
    },
    {
      id: 'conv-card',
      group: 'conversations',
      cls: { kind: 'conversation', conversationType: 'card' },
    },
    { id: 'pair', group: 'botPairs', cls: { kind: 'bot-pair' } },
    { id: 'team-member', group: 'connect', cls: { kind: 'team-member' } },
    { id: 'connect-member', group: 'connect', cls: { kind: 'connect-member' } },
    {
      id: 'connect-group',
      group: 'connect',
      cls: { kind: 'connect-conversation', conversationType: 'group' },
    },
    {
      id: 'connect-official',
      group: 'connect',
      cls: { kind: 'connect-conversation', conversationType: 'official' },
    },
    { id: 'settings', group: 'settings', cls: { kind: 'settings' } },
  ];

  const ids = (scope: SearchScopeState): string[] =>
    filterScopedRows(scope, ROWS, (row) => row.cls).map((row) => row.id);
  const grouped = (scope: SearchScopeState): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const row of filterScopedRows(scope, ROWS, (item) => item.cls)) {
      counts[row.group] = (counts[row.group] ?? 0) + 1;
    }
    return counts;
  };

  it('默认全开：所有行原样放行且保持顺序', () => {
    expect(ids(defaultSearchScope())).toEqual(ROWS.map((row) => row.id));
  });

  it('按类关闭：只去掉对应范围的行，设置条目与未归类会话不受影响', () => {
    expect(ids({ ...defaultSearchScope(), botContact: false })).not.toContain('bot');
    expect(ids({ ...defaultSearchScope(), botConversation: false })).toEqual(
      ROWS.map((row) => row.id).filter((id) => id !== 'conv-direct' && id !== 'connect-official'),
    );
    expect(ids({ ...defaultSearchScope(), humanConversation: false })).toEqual(
      ROWS.map((row) => row.id).filter((id) => id !== 'conv-dm' && id !== 'connect-group'),
    );
    expect(ids({ ...defaultSearchScope(), humanContact: false })).toEqual(
      ROWS.map((row) => row.id).filter((id) => id !== 'team-member' && id !== 'connect-member'),
    );
    expect(ids({ ...defaultSearchScope(), botPairConversation: false })).not.toContain('pair');
    expect(ids({ ...defaultSearchScope(), projectConversation: false })).not.toContain(
      'conv-project',
    );
    // 未归类会话（card / remote_delegation）不被范围过滤，设置条目也不受影响。
    expect(ids({ ...defaultSearchScope(), botContact: false })).toContain('conv-card');
    expect(ids({ ...defaultSearchScope(), botContact: false })).toContain('settings');
  });

  it('六项全关：只剩设置条目与未归类行（设置命中仍可显示）', () => {
    const none: SearchScopeState = {
      botConversation: false,
      projectConversation: false,
      humanConversation: false,
      botPairConversation: false,
      botContact: false,
      humanContact: false,
    };
    expect(ids(none)).toEqual(['conv-card', 'settings']);
    expect(grouped(none)).toEqual({ conversations: 1, settings: 1 });
  });

  it('分组计数随范围变化（分组过滤）', () => {
    expect(grouped(defaultSearchScope())).toEqual({
      bots: 1,
      conversations: 4,
      botPairs: 1,
      connect: 4,
      settings: 1,
    });
    expect(grouped({ ...defaultSearchScope(), humanContact: false, botContact: false })).toEqual({
      conversations: 4,
      botPairs: 1,
      connect: 2,
      settings: 1,
    });
  });

  it('scopeAllowsRow 与 scopeAllows 口径一致（bot / 联系人 / 对话 / 设置）', () => {
    const scope = { ...defaultSearchScope(), botContact: false };
    expect(scopeAllowsRow(scope, { kind: 'bot' })).toBe(false);
    expect(scopeAllowsRow(scope, { kind: 'settings' })).toBe(true);
    expect(scopeAllowsRow(scope, { kind: 'conversation', conversationType: 'direct' })).toBe(true);
  });
});

describe('高亮索引与空态', () => {
  const ROWS_FOR_CLAMP: Array<{ id: string; cls: ScopedRowClass }> = [
    { id: 'bot', cls: { kind: 'bot' } },
    { id: 'pair', cls: { kind: 'bot-pair' } },
    { id: 'settings', cls: { kind: 'settings' } },
  ];

  it('clampActiveIndex 把越界索引夹到过滤后列表的合法区间', () => {
    const scope = { ...defaultSearchScope(), botPairConversation: false };
    const rowIds = filterScopedRows(scope, ROWS_FOR_CLAMP, (row) => row.cls).map((row) => row.id);
    // 范围切换前停在末尾，切换后结果变短：夹取到新列表最后一个，不越界。
    expect(rowIds).toEqual(['bot', 'settings']);
    expect(clampActiveIndex(5, rowIds.length)).toBe(1);
    // 键盘下移从夹取后的索引起算，不会因旧越界索引跳错行。
    expect((clampActiveIndex(5, rowIds.length) + 1 + rowIds.length) % rowIds.length).toBe(0);
    expect(clampActiveIndex(-3, 3)).toBe(0);
    expect(clampActiveIndex(1, 0)).toBe(0);
    expect(clampActiveIndex(Number.NaN, 4)).toBe(0);
  });

  it('全部关闭与空结果原因', () => {
    const none: SearchScopeState = {
      botConversation: false,
      projectConversation: false,
      humanConversation: false,
      botPairConversation: false,
      botContact: false,
      humanContact: false,
    };
    expect(allSearchScopesDisabled(none)).toBe(true);
    expect(emptyResultReason(none)).toBe('all-scope-off');
    expect(allSearchScopesDisabled(defaultSearchScope())).toBe(false);
    expect(emptyResultReason(defaultSearchScope())).toBe('no-results');
    const oneOn = { ...none, projectConversation: true };
    expect(allSearchScopesDisabled(oneOn)).toBe(false);
    expect(emptyResultReason(oneOn)).toBe('no-results');
  });
});
