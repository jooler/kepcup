import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageArtifact } from '@kepcup/shared';
import { fileViewer, fileViewerRequestStale } from './file-viewer.svelte';

/**
 * FileViewer is mounted at the app root, outside the ChatSession context of
 * temporary views (delegation exchange detail / board card dialog). Its
 * "close after switching conversation" guard must follow the session that
 * opened the file, not `chat.main`: otherwise a file card in a `bot_direct`
 * exchange is closed the moment it opens because `chat.main` points at
 * another conversation.
 */

const artifact: MessageArtifact = {
  path: '/tmp/report.md',
  name: 'report.md',
  change: 'created',
};

describe('FileViewer session ownership guard', () => {
  beforeEach(() => fileViewer.close());
  afterEach(() => fileViewer.close());

  it('stays open when a bot_direct exchange session owns the preview while chat.main is elsewhere', () => {
    const main = { conversationId: 'conv_main' };
    const exchange = $state<{ conversationId: string | null }>({ conversationId: 'conv_ex' });

    // Clicking a file row in the exchange detail opens the viewer with that
    // conversation's id and its temporary session.
    fileViewer.show(artifact, 'conv_ex', exchange);
    expect(main.conversationId).not.toBe('conv_ex');

    const stop = $effect.root(() => {
      $effect(() => {
        if (fileViewerRequestStale(fileViewer.current)) fileViewer.close();
      });
    });
    try {
      flushSync();
      expect(fileViewer.open).toBe(true);
      expect(fileViewer.current).toMatchObject({
        conversationId: 'conv_ex',
        artifact,
      });
    } finally {
      stop();
    }
  });

  it('opens message attachments scoped to the owning session', () => {
    const owner = $state<{ conversationId: string | null }>({ conversationId: 'conv_a' });
    fileViewer.showAttachment(
      { id: 'att_1', fileName: 'draft.md', mime: 'text/markdown', size: 4, source: 'local' },
      owner,
    );
    expect(fileViewer.current).toMatchObject({
      conversationId: 'conv_a',
      artifact: null,
      target: {
        kind: 'attachment',
        attachment: { id: 'att_1', fileName: 'draft.md', source: 'local' },
      },
    });
    expect(fileViewerRequestStale(fileViewer.current)).toBe(false);
    owner.conversationId = 'conv_b';
    expect(fileViewerRequestStale(fileViewer.current)).toBe(true);
  });

  it('opens bare paths with the requested path kind', () => {
    const owner = { conversationId: 'conv_a' };
    fileViewer.showPath('/tmp/dir', owner, 'directory');
    expect(fileViewer.current).toMatchObject({
      conversationId: 'conv_a',
      artifact: null,
      target: { kind: 'path', path: '/tmp/dir', pathKind: 'directory' },
    });
    fileViewer.showPath('/srv/app', owner, 'remote');
    expect(fileViewer.current?.target).toEqual({
      kind: 'path',
      path: '/srv/app',
      pathKind: 'remote',
    });
    expect(fileViewerRequestStale(fileViewer.current)).toBe(false);
  });

  it('closes when the owning session switches away or is disposed (cleared)', () => {
    const owner = $state<{ conversationId: string | null }>({ conversationId: 'conv_ex' });
    fileViewer.show(artifact, 'conv_ex', owner);
    expect(fileViewerRequestStale(fileViewer.current)).toBe(false);

    owner.conversationId = 'conv_other';
    expect(fileViewerRequestStale(fileViewer.current)).toBe(true);

    // Disposing a temporary session clears its view; the preview belongs to it.
    owner.conversationId = 'conv_ex';
    expect(fileViewerRequestStale(fileViewer.current)).toBe(false);
    owner.conversationId = null;
    expect(fileViewerRequestStale(fileViewer.current)).toBe(true);
  });
});
