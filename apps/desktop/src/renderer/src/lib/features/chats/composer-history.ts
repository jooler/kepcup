/**
 * Composer 的撤销 / 重做（TipTap 3 的 UndoRedo 扩展，原名 History），以及两处
 * 必须手动处理的语义：发送后清空、程序化换内容（草稿恢复 / 切换会话 / 远端
 * 快照 / 发送失败回填）都不能变成可撤销的记录，也不能留下跨内容的历史。
 *
 * 只做纯编辑器逻辑（不碰组件状态），便于在 node 环境用 EditorState 单测；
 * 应用里的调用点在 Composer.svelte。
 */

import type { Editor, JSONContent } from '@tiptap/core';
import { UndoRedo } from '@tiptap/extensions';
import { EditorState, Selection } from '@tiptap/pm/state';

/**
 * 撤销栈深度 100 条（扩展默认值，写出来是为了升级时默认值被改掉也能看见）；
 * 500ms 内的连续输入合并成一条记录（扩展默认 newGroupDelay），符合「一段话
 * 一次撤销」的直觉。快捷键由扩展自带：Mod-z / Shift-Mod-z / Mod-y —— mac 上
 * Mod 是 Cmd（Cmd+Z / Cmd+Shift+Z），Windows / Linux 上是 Ctrl（Ctrl+Z /
 * Ctrl+Shift+Z / Ctrl+Y 都可用）。
 */
export const composerUndoRedo = UndoRedo.configure({ depth: 100 });

/** 空文档（与 `clearContent()` 的结果一致）：一个空段落。 */
const EMPTY_DOC: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

/**
 * 同一份文档 / 插件实例的新 EditorState：ProseMirror 的撤销历史挂在
 * EditorState 的 plugin state 上（history 插件的 init 即空历史），并没有公开的
 * 「清空历史」命令，所以只能重建状态来丢历史。doc 与 plugins 沿用当前值，其余
 * 插件状态（提及弹层、占位、字数、远端光标）随之重新初始化——调用点都是内容
 * 被整体替换的时刻，这些状态本来就不该跨内容存活（远端光标由 Composer 在
 * 替换后重画）。
 *
 * 光标落在文末（`Selection.atEnd`）：草稿恢复 / 切会话后继续输入就是从草稿末尾
 * 接着写；空文档时等价于文首。
 */
export function createComposerStateWithoutHistory(state: EditorState): EditorState {
  return EditorState.create({
    doc: state.doc,
    plugins: state.plugins,
    selection: Selection.atEnd(state.doc),
  });
}

/** 丢掉当前编辑器的撤销历史（内容不变，光标落到文末）。 */
function resetHistory(ed: Editor): void {
  ed.view.updateState(createComposerStateWithoutHistory(ed.state));
}

/**
 * 清空输入框（发送成功 / 任务注入成功）。
 *
 * 两步都不能省：
 * 1. `addToHistory: false` 让「清空」这一步自己不进撤销栈——否则 Cmd+Z 的第一
 *    下就是把清空撤回来；
 * 2. 再把发送前的编辑记录一起丢掉——只做第 1 步时那些记录还在栈里：对着空
 *    输入框按 Cmd+Z 会先吃掉这些上一段内容的幽灵事件（没有可见变化的空撤销），
 *    撤销栈从此和屏幕上的内容对不上（单元测试 composer-history.test.ts 锁定了
 *    这个差别）。
 *
 * 这里不用 `commands.clearContent()`：它只是 `commands.setContent('')` 的一层
 * 包装，直接把「换成哪份空文档」写出来更清楚；同一条链上的 `addToHistory`
 * meta 对两者都生效（链内命令共享事务）。
 */
export function clearComposerContent(ed: Editor): void {
  // emitUpdate 保持默认 true：清空后草稿快照 / 组件状态要跟着更新。
  ed.chain().setMeta('addToHistory', false).setContent(EMPTY_DOC).run();
  resetHistory(ed);
}

/**
 * 用给定文档替换输入框内容（草稿恢复 / 切换会话 / 远端快照 / 发送失败回填）。
 *
 * 替换本身不进撤销栈（否则按 Cmd+Z 会撤销到被替换掉的旧内容），默认连旧历史
 * 一起丢掉：换到另一份草稿后，撤销绝不能跨回上一个会话的内容。
 */
export function replaceComposerContent(
  ed: Editor,
  doc: JSONContent,
  options?: { emitUpdate?: boolean; resetHistory?: boolean },
): void {
  ed.chain()
    .setMeta('addToHistory', false)
    .setContent(doc, { emitUpdate: options?.emitUpdate ?? true })
    .run();
  if (options?.resetHistory ?? true) resetHistory(ed);
}

/**
 * 程序化插入内容且不写历史（发送失败回填）：用户在等待期间新键入的内容保留
 * 自己的历史，回填的旧内容不会变成一条可撤销记录。
 */
export function insertComposerContentQuietly(
  ed: Editor,
  content: NonNullable<JSONContent['content']>,
): void {
  ed.chain().setMeta('addToHistory', false).insertContentAt(0, content).run();
}
