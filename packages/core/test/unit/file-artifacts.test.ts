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

let rigCount = 0;

function makeRig(): {
  db: SqliteDatabase;
  messages: MessagesService;
  conversationId: string;
  botId: string;
} {
  const suffix = rigCount++;
  const home = path.join(dir, `home-${suffix}`);
  mkdirSync(home, { recursive: true });
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 9), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const clock: Clock = { now: () => 1_000_000 };
  const conversationId = `conv_files_${suffix}`;
  const botId = `bot_lead_${suffix}`;
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values (?, 'lead', '{}', 'active', 0, 0)",
  ).run(botId);
  insertProjectConversation(db, { id: conversationId, leadBotId: botId });
  return {
    db,
    messages: new MessagesService(createSqliteDatabase(db), clock),
    conversationId,
    botId,
  };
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
        senderBotId: rig.botId,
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

  it('remaps file-card paths in place (worktree apply) and reports the changed messages', async () => {
    const rig = makeRig();
    try {
      const answer = await rig.messages.append({
        conversationId: rig.conversationId,
        senderType: 'bot',
        senderBotId: rig.botId,
        kind: 'text',
        text: '改好了',
        artifacts: [
          {
            path: '/repo/.worktree/t-1/src/a.ts',
            name: 'a.ts',
            change: 'modified',
            durablePath: '/store/att_a.ts',
          },
          { path: '/repo/.worktree/t-1/notes.md', name: 'notes.md', change: 'created' },
          { path: '/elsewhere/keep.txt', name: 'keep.txt', change: 'created' },
        ],
      });
      rig.db
        .prepare(
          "insert into attachments (id, conversation_id, message_id, file_name, mime, size, sha256, rel_path, created_at) values ('att_1', ?, ?, 'a.ts', 'text/plain', 1, 'x', 'attachments/att_1', 1)",
        )
        .run(rig.conversationId, answer.id);
      // A card without artifacts is not touched by the rewrite.
      const other = await rig.messages.append({
        conversationId: rig.conversationId,
        senderType: 'bot',
        senderBotId: rig.botId,
        kind: 'text',
        text: '没有文件',
      });

      // Another conversation's card is out of scope and stays untouched.
      insertProjectConversation(rig.db, { id: 'conv_other', leadBotId: rig.botId });
      rig.db
        .prepare(
          "insert into messages (id, conversation_id, seq, sender_type, kind, content_json, created_at) values ('m_other', 'conv_other', 1, 'bot', 'text', ?, 1)",
        )
        .run(
          JSON.stringify({
            text: 'other',
            artifacts: [{ path: '/repo/.worktree/t-1/src/a.ts', name: 'a.ts', change: 'modified' }],
          }),
        );
      // A malformed artifact element is preserved and does not abort the remap.
      const nextSeq = (
        rig.db
          .prepare(
            'select coalesce(max(seq), 0) + 1 as seq from messages where conversation_id = ?',
          )
          .get(rig.conversationId) as { seq: number }
      ).seq;
      rig.db
        .prepare(
          "insert into messages (id, conversation_id, seq, sender_type, kind, content_json, created_at) values ('m_bad', ?, ?, 'bot', 'text', ?, 1)",
        )
        .run(
          rig.conversationId,
          nextSeq,
          JSON.stringify({
            text: 'bad',
            artifacts: [
              null,
              42,
              { path: '/repo/.worktree/t-1/ok.md', name: 'ok.md', change: 'created' },
            ],
          }),
        );

      const updated = await rig.messages.remapArtifactPaths(rig.conversationId, (artifact) =>
        artifact.path.startsWith('/repo/.worktree/t-1/')
          ? artifact.path.replace('/repo/.worktree/t-1/', '/repo/app/')
          : null,
      );
      expect(new Set(updated.map((message) => message.id))).toEqual(new Set([answer.id, 'm_bad']));
      const artifacts = (updated[0]!.content as { artifacts: Array<{ path: string }> }).artifacts;
      expect(artifacts.map((artifact) => artifact.path)).toEqual([
        '/repo/app/src/a.ts',
        '/repo/app/notes.md',
        '/elsewhere/keep.txt',
      ]);
      // Attachments ride along so `message.updated` does not blank them.
      expect(updated[0]!.attachments.map((attachment) => attachment.id)).toEqual(['att_1']);
      // Preview scope follows the new path; durablePath stays the library copy.
      expect(await rig.messages.hasArtifactPath(rig.conversationId, '/repo/app/src/a.ts')).toBe(
        true,
      );
      expect(
        await rig.messages.hasArtifactPath(rig.conversationId, '/repo/.worktree/t-1/src/a.ts'),
      ).toBe(false);
      expect(await rig.messages.hasArtifactPath(rig.conversationId, '/store/att_a.ts')).toBe(true);
      // Nothing to change → no messages, unrelated cards untouched.
      expect(await rig.messages.remapArtifactPaths(rig.conversationId, () => null)).toEqual([]);
      expect((await rig.messages.getById(other.id))?.content).toMatchObject({ text: '没有文件' });
      // Malformed elements survive; the valid one follows the file.
      expect((await rig.messages.getById('m_bad'))?.content).toMatchObject({
        artifacts: [null, 42, { path: '/repo/app/ok.md', name: 'ok.md', change: 'created' }],
      });
      expect((await rig.messages.getById('m_other'))?.content).toMatchObject({
        artifacts: [{ path: '/repo/.worktree/t-1/src/a.ts' }],
      });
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
