import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteDatabase } from '../../src/data/index.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { MessagesService } from '../../src/domain/messages.js';
import { FileReadState } from '../../src/tools/fs-state.js';
import { previewMaxBytesOf, previewMimeOf } from '../../src/rpc/file-preview.js';
import type { Clock } from '../../src/infra/clock.js';
import { insertProjectConversation } from '../support/projects.js';

const dir = mkdtempSync(path.join(tmpdir(), 'file-artifacts-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeRig(): {
  db: SqliteDatabase;
  messages: MessagesService;
  conversationId: string;
} {
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 9), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const clock: Clock = { now: () => 1_000_000 };
  const conversationId = 'conv_files';
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_lead', 'lead', '{}', 'active', 0, 0)",
  ).run();
  insertProjectConversation(db, { id: conversationId, leadBotId: 'bot_lead' });
  return { db, messages: new MessagesService(createSqliteDatabase(db), clock), conversationId };
}

describe('run file artifacts', () => {
  it('dedupes writes per run and keeps the first change kind', () => {
    const state = new FileReadState();
    state.recordChange('run_1', { path: '/tmp/a.md', change: 'created', size: 3 });
    state.recordChange('run_1', { path: '/tmp/a.md', change: 'modified', size: 7 });
    state.recordChange('run_1', { path: '/tmp/b.png', change: 'modified', size: 9 });
    expect(state.changesOf('run_1')).toEqual([
      { path: '/tmp/a.md', change: 'created', size: 7 },
      { path: '/tmp/b.png', change: 'modified', size: 9 },
    ]);
    state.release('run_1');
    expect(state.changesOf('run_1')).toEqual([]);
    expect(state.artifactsOf('run_1')).toEqual([]);
  });

  it('artifactsOf merges artifact-only entries after real writes without duplicating', () => {
    const state = new FileReadState();
    state.recordChange('run_2', { path: '/tmp/written.md', change: 'modified', size: 10 });
    state.recordArtifact('run_2', { path: '/tmp/sent.docx', change: 'created', size: 20 });
    state.recordArtifact('run_2', {
      path: '/tmp/written.md',
      change: 'created',
      size: 99,
      durablePath: '/store/written-copy.md',
    });
    expect(state.artifactsOf('run_2')).toEqual([
      {
        path: '/tmp/written.md',
        change: 'modified',
        size: 10,
        durablePath: '/store/written-copy.md',
      },
      { path: '/tmp/sent.docx', change: 'created', size: 20 },
    ]);
    // 附件不进写归因：只发过、没写过的文件不在 changesOf 里。
    expect(state.changesOf('run_2')).toEqual([
      { path: '/tmp/written.md', change: 'modified', size: 10 },
    ]);
    state.release('run_2');
    expect(state.artifactsOf('run_2')).toEqual([]);
  });

  it('persists artifacts on the message and exposes the preview path scope', async () => {
    const rig = makeRig();
    try {
      const message = await rig.messages.append({
        conversationId: rig.conversationId,
        senderType: 'bot',
        senderBotId: 'bot_lead',
        kind: 'text',
        text: '改好了',
        artifacts: [
          {
            path: '/tmp/report.md',
            name: 'report.md',
            change: 'created',
            size: 12,
            durablePath: '/store/att_report.md',
          },
        ],
      });
      expect(message.content).toMatchObject({
        text: '改好了',
        artifacts: [{ path: '/tmp/report.md', name: 'report.md', change: 'created' }],
      });
      expect(await rig.messages.hasArtifactPath(rig.conversationId, '/tmp/report.md')).toBe(true);
      // 附件库副本同样在文件卡的读取范围内（源文件被清理时的预览回退）。
      expect(await rig.messages.hasArtifactPath(rig.conversationId, '/store/att_report.md')).toBe(
        true,
      );
      expect(await rig.messages.hasArtifactPath(rig.conversationId, '/tmp/other.md')).toBe(false);
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('classifies preview paths and mime types', () => {
    expect(previewMimeOf('/x/report.MD')).toBe('text/markdown');
    expect(previewMimeOf('/x/slides.pptx')).toContain('presentationml');
    expect(previewMimeOf('/x/unknown.bin')).toBe('application/octet-stream');
    expect(previewMaxBytesOf('/x/clip.mp4')).toBeGreaterThan(previewMaxBytesOf('/x/a.md'));
    expect(previewMaxBytesOf('/x/sheet.xlsx')).toBeLessThanOrEqual(12 * 1024 * 1024);
  });
});
