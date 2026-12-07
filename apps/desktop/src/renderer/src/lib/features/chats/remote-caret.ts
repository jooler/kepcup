import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import {
  remoteCaretInRange,
  remoteCaretInline,
  type RemoteCaret,
} from './remote-caret-model';

export type { RemoteCaret } from './remote-caret-model';

/**
 * 远端光标（D121，docs/design/57-multi-client-collaboration.md §5）。
 *
 * 只有共享草稿的租约持有者上报 selection（ProseMirror 文档位置 + docVersion）；
 * 读端在版本一致时用 Decoration 绘制彩色光标与名字标签。位置经事务重新映射，
 * 文档替换（setContent）后由调用方清空 / 重设。
 *
 * 光标元素必须是零布局占位的：外层只做定位锚点（width 0，无边框 / 负 margin），
 * 竖线与名字标签都绝对定位。否则光标在行尾会占 1px 把行挤断，读端界面会随
 * 编辑端每次移动光标而换行跳动（2026-12 IME 反馈）。
 */

export const remoteCaretPluginKey = new PluginKey<RemoteCaret | null>('kepcupRemoteCaret');

function caretElement(caret: RemoteCaret): HTMLElement {
  const root = document.createElement('span');
  root.className = 'kepcup-remote-caret';
  root.style.display = 'inline-block';
  root.style.position = 'relative';
  root.style.width = '0';
  root.style.height = '1.1em';
  root.style.verticalAlign = 'text-bottom';
  root.style.pointerEvents = 'none';

  // 竖线绝对定位：不参与行内排版，行尾也不会被挤到下一行。
  const bar = document.createElement('span');
  bar.className = 'kepcup-remote-caret-bar';
  bar.style.position = 'absolute';
  bar.style.left = '0';
  bar.style.top = '0';
  bar.style.bottom = '0';
  bar.style.width = '0';
  bar.style.borderLeft = `2px solid ${caret.color}`;
  bar.style.pointerEvents = 'none';
  root.appendChild(bar);

  const label = document.createElement('span');
  label.className = 'kepcup-remote-caret-label';
  label.textContent = caret.name;
  label.style.position = 'absolute';
  label.style.left = '-2px';
  label.style.bottom = '100%';
  label.style.padding = '0 4px';
  label.style.borderRadius = '3px';
  label.style.backgroundColor = caret.color;
  label.style.color = '#fff';
  label.style.fontSize = '10px';
  label.style.lineHeight = '14px';
  label.style.whiteSpace = 'nowrap';
  label.style.pointerEvents = 'none';
  root.appendChild(label);
  return root;
}

export const RemoteCaretExtension = Extension.create({
  name: 'kepcupRemoteCaret',
  addProseMirrorPlugins() {
    return [
      new Plugin<RemoteCaret | null>({
        key: remoteCaretPluginKey,
        state: {
          init: () => null,
          apply: (transaction, value) => {
            const meta = transaction.getMeta(remoteCaretPluginKey) as
              RemoteCaret | null | undefined;
            if (meta !== undefined) return meta;
            if (value === null || !transaction.docChanged) return value;
            return {
              ...value,
              anchor: transaction.mapping.map(value.anchor),
              head: transaction.mapping.map(value.head),
            };
          },
        },
        props: {
          decorations(state) {
            const caret = remoteCaretPluginKey.getState(state);
            if (caret === null || caret === undefined) return null;
            const size = state.doc.content.size;
            // 越界 = selection 指向的是读端还没有的版本（IME 组合 / 未推送的
            // 本地修改）；块边界位置（NodeSelection）同理。两种都隐藏，clamp
            // 到文末会把光标画到最后一个块之外，读端看到的就是「换到新的一行」。
            if (
              !remoteCaretInRange(caret, size) ||
              !remoteCaretInline(state.doc, caret.anchor) ||
              !remoteCaretInline(state.doc, caret.head)
            ) {
              return null;
            }
            const decorations: Decoration[] = [];
            if (caret.anchor !== caret.head) {
              decorations.push(
                Decoration.inline(
                  Math.min(caret.anchor, caret.head),
                  Math.max(caret.anchor, caret.head),
                  { style: `background-color: ${caret.color}22` },
                ),
              );
            }
            decorations.push(
              Decoration.widget(caret.head, () => caretElement(caret), { side: 1 }),
            );
            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});

export function setRemoteCaret(editor: Editor, caret: RemoteCaret | null): void {
  editor.view.dispatch(editor.state.tr.setMeta(remoteCaretPluginKey, caret));
}
