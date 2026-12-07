import { describe, expect, it } from 'vitest';
import type { CollabPresenceEntry } from '@kepcup/shared';
import { presenceActionKey, presenceDisplayName, sortPresenceEntries } from './presence-display';

function entry(
  clientId: string,
  overrides: Partial<CollabPresenceEntry> = {},
): CollabPresenceEntry {
  return {
    clientId,
    clientName: clientId,
    color: '#0284c7',
    connectionId: `conn-${clientId}`,
    conversationId: 'conv-1',
    state: 'viewing',
    selection: null,
    updatedAt: 1,
    ...overrides,
  };
}

describe('presence display', () => {
  it('joins the team member name and the self-reported device name', () => {
    expect(presenceDisplayName({ clientName: 'JERR', deviceName: 'Mac 浏览器' })).toBe(
      'JERR - Mac 浏览器',
    );
  });

  it('falls back to the single name when there is no separate device name', () => {
    expect(presenceDisplayName({ clientName: 'Mac 浏览器' })).toBe('Mac 浏览器');
    expect(presenceDisplayName({ clientName: 'JERR', deviceName: 'JERR' })).toBe('JERR');
    expect(presenceDisplayName({ clientName: 'JERR', deviceName: '   ' })).toBe('JERR');
  });

  it('only has typing and viewing actions; away reads as viewing', () => {
    expect(presenceActionKey(entry('a', { state: 'typing' }))).toBe('collab.presenceTyping');
    expect(presenceActionKey(entry('a', { state: 'viewing' }))).toBe('collab.presenceViewing');
    expect(presenceActionKey(entry('a', { state: 'away' }))).toBe('collab.presenceViewing');
  });

  it('lists typing clients first and keeps a stable name order', () => {
    const sorted = sortPresenceEntries([
      entry('b', { clientName: 'Bob', state: 'viewing' }),
      entry('c', { clientName: 'Cara', state: 'typing' }),
      entry('a', { clientName: 'Alice', state: 'viewing' }),
      entry('d', { clientName: 'Dave', state: 'away' }),
    ]);
    expect(sorted.map((item) => item.clientName)).toEqual(['Cara', 'Alice', 'Bob', 'Dave']);
  });
});
