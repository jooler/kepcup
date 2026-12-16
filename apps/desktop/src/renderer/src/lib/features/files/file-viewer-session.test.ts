import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Wiring guard for the FileViewer session-ownership fix: FileArtifacts must
 * pass the session of its own subtree (delegation exchange / card dialog) to
 * the root-mounted overlay, and FileViewer must not read the main session from
 * context (it always resolves to `chat.main` at the app root).
 */
describe('FileViewer session ownership wiring', () => {
  it('FileArtifacts hands its context session to the viewer', () => {
    const source = readFileSync(new URL('./FileArtifacts.svelte', import.meta.url), 'utf8');
    expect(source).toContain("from '$lib/features/chats/chat-session-context'");
    expect(source).toContain('const session = getChatSession()');
    expect(source).toContain('fileViewer.show(artifact, conversationId, session)');
  });

  it('FileViewer guards against its owning session instead of chat.main', () => {
    const source = readFileSync(new URL('./FileViewer.svelte', import.meta.url), 'utf8');
    expect(source).not.toContain('getChatSession');
    expect(source).toContain('fileViewerRequestStale');
  });
});
