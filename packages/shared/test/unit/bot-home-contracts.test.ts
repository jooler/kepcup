import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  BOT_HOME_ENTRY_LIST_MAX,
  ERROR_CODES,
  botHomeEntrySchema,
  botHomeInfoSchema,
  botsDeletionPreviewOutputSchema,
  botsHomeClearInputSchema,
  botsHomeClearOutputSchema,
  botsHomeInfoInputSchema,
  botsHomeInfoOutputSchema,
  rpcMethodSchemas,
  taskViewSchema,
} from '../../src/index.js';

/**
 * D154 Bot Home shared contracts (docs/design/67-bot-home.md §4 / §9): the
 * folder summary schemas, the `bots.home.*` RPC contracts, the
 * `cwdKind: 'home'` task projection and the error codes the core uses.
 */

const entry = {
  name: 'notes.txt',
  kind: 'file' as const,
  bytes: 12,
  modifiedAt: 1_700_000_000_000,
};

const info = {
  path: '/data/bots/bot_1/home',
  exists: true,
  bytes: 12,
  files: 1,
  truncated: false,
  entries: [entry],
  updatedAt: 1_700_000_000_000,
};

const taskView = {
  taskId: 'run_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  title: 'task',
  state: 'running',
  status: 'running',
  writes: false,
  claims: [],
  cwdKind: 'home',
  queueReason: null,
  awaitingInput: false,
  questionMessageId: null,
  createdAt: 1,
  startedAt: null,
  endedAt: null,
  error: null,
  cancelReason: null,
  injects: [],
  lastProgress: null,
  changes: null,
  setup: null,
  continuesTaskId: null,
  continuedByTaskId: null,
};

describe('botHomeEntrySchema', () => {
  it('parses a valid entry', () => {
    expect(botHomeEntrySchema.parse(entry)).toEqual(entry);
    expect(botHomeEntrySchema.safeParse({ ...entry, name: 'a'.repeat(255) }).success).toBe(true);
  });

  it('accepts every documented kind', () => {
    for (const kind of ['file', 'dir', 'link', 'other'] as const) {
      expect(botHomeEntrySchema.safeParse({ ...entry, kind }).success, kind).toBe(true);
    }
  });

  it('rejects an empty / over-long name', () => {
    expect(botHomeEntrySchema.safeParse({ ...entry, name: '' }).success).toBe(false);
    expect(botHomeEntrySchema.safeParse({ ...entry, name: 'a'.repeat(256) }).success).toBe(false);
  });

  it('rejects negative / non-integer bytes and modifiedAt', () => {
    expect(botHomeEntrySchema.safeParse({ ...entry, bytes: -1 }).success).toBe(false);
    expect(botHomeEntrySchema.safeParse({ ...entry, bytes: 1.5 }).success).toBe(false);
    expect(botHomeEntrySchema.safeParse({ ...entry, modifiedAt: -1 }).success).toBe(false);
  });

  it('rejects unknown kinds', () => {
    expect(botHomeEntrySchema.safeParse({ ...entry, kind: 'socket' }).success).toBe(false);
  });

  it('rejects missing fields', () => {
    for (const field of ['name', 'kind', 'bytes', 'modifiedAt'] as const) {
      const missing = { ...entry } as Record<string, unknown>;
      delete missing[field];
      expect(botHomeEntrySchema.safeParse(missing).success, field).toBe(false);
    }
  });
});

describe('botHomeInfoSchema', () => {
  it('parses a valid summary', () => {
    expect(botHomeInfoSchema.parse(info)).toEqual(info);
  });

  it('allows an absent home with no entries', () => {
    const absent = { ...info, exists: false, bytes: 0, files: 0, truncated: false, entries: [] };
    expect(botHomeInfoSchema.safeParse(absent).success).toBe(true);
  });

  it('rejects an entry list over BOT_HOME_ENTRY_LIST_MAX', () => {
    const atMax = {
      ...info,
      entries: Array.from({ length: BOT_HOME_ENTRY_LIST_MAX }, (_, index) => ({
        ...entry,
        name: `file-${index}`,
      })),
    };
    expect(botHomeInfoSchema.safeParse(atMax).success).toBe(true);
    const overMax = { ...atMax, entries: [...atMax.entries, entry] };
    expect(botHomeInfoSchema.safeParse(overMax).success).toBe(false);
  });

  it('rejects negative counters and an empty path', () => {
    expect(botHomeInfoSchema.safeParse({ ...info, bytes: -1 }).success).toBe(false);
    expect(botHomeInfoSchema.safeParse({ ...info, files: -1 }).success).toBe(false);
    expect(botHomeInfoSchema.safeParse({ ...info, updatedAt: -1 }).success).toBe(false);
    expect(botHomeInfoSchema.safeParse({ ...info, path: '' }).success).toBe(false);
  });

  it('rejects missing fields', () => {
    for (const field of [
      'path',
      'exists',
      'bytes',
      'files',
      'truncated',
      'entries',
      'updatedAt',
    ] as const) {
      const missing = { ...info } as Record<string, unknown>;
      delete missing[field];
      expect(botHomeInfoSchema.safeParse(missing).success, field).toBe(false);
    }
  });
});

describe('bots.home RPC contracts', () => {
  it('bots.home.info uses the shared { id } input and the Bot Home summary output', () => {
    expect(botsHomeInfoInputSchema.parse({ id: 'bot_1' })).toEqual({ id: 'bot_1' });
    expect(botsHomeInfoInputSchema.safeParse({ id: '' }).success).toBe(false);
    expect(botsHomeInfoOutputSchema.parse(info)).toEqual(info);
  });

  it('bots.home.clear requires confirm: true', () => {
    expect(botsHomeClearInputSchema.parse({ id: 'bot_1', confirm: true })).toEqual({
      id: 'bot_1',
      confirm: true,
    });
    expect(botsHomeClearInputSchema.safeParse({ id: 'bot_1', confirm: false }).success).toBe(false);
    expect(botsHomeClearInputSchema.safeParse({ id: 'bot_1' }).success).toBe(false);
    expect(botsHomeClearInputSchema.safeParse({ id: '', confirm: true }).success).toBe(false);
  });

  it('bots.home.clear output reports ok / bytes / files', () => {
    expect(botsHomeClearOutputSchema.parse({ ok: true, bytes: 10, files: 2 })).toEqual({
      ok: true,
      bytes: 10,
      files: 2,
    });
    expect(botsHomeClearOutputSchema.safeParse({ ok: true, bytes: -1, files: 2 }).success).toBe(
      false,
    );
    expect(botsHomeClearOutputSchema.safeParse({ ok: false, bytes: 0, files: 0 }).success).toBe(
      false,
    );
  });

  it('registers both methods in rpcMethodSchemas and APP_RPC_METHODS', () => {
    for (const name of ['bots.home.info', 'bots.home.clear'] as const) {
      expect(rpcMethodSchemas[name], `${name} is missing from rpcMethodSchemas`).toBeDefined();
      expect(APP_RPC_METHODS).toContain(name);
    }
    expect(rpcMethodSchemas['bots.home.clear'].input.safeParse({ id: 'bot_1' }).success).toBe(
      false,
    );
  });
});

describe('bots.deletionPreview home occupancy (D154 §9)', () => {
  const preview = {
    conversations: 1,
    messages: 2,
    memoryItems: 3,
    wikiPages: 4,
    skills: 5,
    ledProjects: [],
    homeBytes: 6,
    homeFiles: 7,
    homeTruncated: false,
  };

  it('parses the preview with the home occupancy fields', () => {
    expect(botsDeletionPreviewOutputSchema.parse(preview)).toEqual(preview);
    // Absent / unsafe home: zeroed counters with truncated = true.
    expect(
      botsDeletionPreviewOutputSchema.safeParse({
        ...preview,
        homeBytes: 0,
        homeFiles: 0,
        homeTruncated: true,
      }).success,
    ).toBe(true);
  });

  it('rejects a preview missing any home field', () => {
    for (const field of ['homeBytes', 'homeFiles', 'homeTruncated'] as const) {
      const missing = { ...preview } as Record<string, unknown>;
      delete missing[field];
      expect(botsDeletionPreviewOutputSchema.safeParse(missing).success, field).toBe(false);
    }
  });

  it('rejects negative / non-integer counters and a non-boolean flag', () => {
    expect(botsDeletionPreviewOutputSchema.safeParse({ ...preview, homeBytes: -1 }).success).toBe(
      false,
    );
    expect(botsDeletionPreviewOutputSchema.safeParse({ ...preview, homeBytes: 1.5 }).success).toBe(
      false,
    );
    expect(botsDeletionPreviewOutputSchema.safeParse({ ...preview, homeFiles: -1 }).success).toBe(
      false,
    );
    expect(
      botsDeletionPreviewOutputSchema.safeParse({ ...preview, homeTruncated: 'no' }).success,
    ).toBe(false);
  });
});

describe('TaskView.cwdKind home', () => {
  it("accepts 'home' and every other three-tier directory kind", () => {
    for (const cwdKind of ['workdir', 'workspace', 'worktree', 'home'] as const) {
      expect(taskViewSchema.safeParse({ ...taskView, cwdKind }).success, cwdKind).toBe(true);
    }
  });

  it('still accepts a null cwdKind and rejects unknown kinds', () => {
    expect(taskViewSchema.safeParse({ ...taskView, cwdKind: null }).success).toBe(true);
    expect(taskViewSchema.safeParse({ ...taskView, cwdKind: 'sandbox' }).success).toBe(false);
  });
});

describe('Bot Home error codes', () => {
  it('registers BOT_HOME_READ_ONLY / BOT_HOME_BUSY / BOT_HOME_INVALID', () => {
    for (const code of ['BOT_HOME_READ_ONLY', 'BOT_HOME_BUSY', 'BOT_HOME_INVALID'] as const) {
      expect(ERROR_CODES).toContain(code);
    }
  });
});
