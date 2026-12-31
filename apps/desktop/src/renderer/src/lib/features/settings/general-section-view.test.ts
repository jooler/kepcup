import { describe, expect, it } from 'vitest';
import { generalSettingsViewForAnchor } from './general-section-view';

describe('generalSettingsViewForAnchor', () => {
  it('opens the subview whose fields own the anchor', () => {
    expect(generalSettingsViewForAnchor('general-task-view-mode')).toBe('task-engine');
    expect(generalSettingsViewForAnchor('general-conversation-compaction')).toBe(
      'conversation-engine',
    );
  });

  it('returns to the list for anchors that sit on the general page itself', () => {
    expect(generalSettingsViewForAnchor('general-task-loop')).toBe('root');
    expect(generalSettingsViewForAnchor('general-task-concurrency')).toBe('root');
    expect(generalSettingsViewForAnchor('general-chat-display')).toBe('root');
    expect(generalSettingsViewForAnchor('general-workbench')).toBe('root');
    expect(generalSettingsViewForAnchor('general-show-butler')).toBe('root');
    expect(generalSettingsViewForAnchor('general-show-bot-pairs')).toBe('root');
    // 外观在子视图打开时整段不渲染，深链必须先回到列表。
    expect(generalSettingsViewForAnchor('appearance')).toBe('root');
  });

  it('leaves the current view alone for unrelated anchors', () => {
    expect(generalSettingsViewForAnchor(null)).toBeNull();
    expect(generalSettingsViewForAnchor('default-models')).toBeNull();
  });
});
