/**
 * 提及胶囊的展示名片（纯函数，无 DOM，可单测）。
 *
 * 消息正文里的 @提及 是 markdown 链接（`user-markdown` 生成），渲染时由
 * `MentionLink` 还原成胶囊；输入框里的提及是 TipTap 的 mention 节点（node view
 * 渲染）。两处都要「头像 + 名称 + 目标 Bot 的强调色」，这里把「链接/节点 →
 * 目标名片」的解析收敛成一份：目标来自同一份提及注册表（`buildMentionTargets`），
 * 解析不到时返回 null，调用方回退到原来的胶囊样式。
 */
import { parseMentionToken } from '@kepcup/shared';
import { localPathName, type MentionTarget } from './composer-text';
import type { MentionHref, MentionHrefKind } from './user-markdown';

/** 一条提及要显示的名片信息。 */
export interface MentionFace {
  /** 胶囊种类；团队成员经 `principal:` token 落到 `member`（href 里仍是 bot 类）。 */
  kind: MentionHrefKind;
  /** 头像 / 去重用的 token：Bot 为 bot id，本地路径为 `file:`/`folder:` token。 */
  token: string;
  /** 展示名（不含 `@`；本地路径为完整路径，渲染时再取 basename）。 */
  name: string;
  avatar: string | null;
  accentColor: string | null;
  /** 本地文件/文件夹的绝对路径（`title` 用）。 */
  path: string | null;
}

function faceOf(target: MentionTarget, kind: MentionHrefKind): MentionFace {
  return {
    kind,
    token: target.token,
    name: target.name,
    avatar: target.avatar ?? null,
    accentColor: target.accentColor ?? null,
    path: target.path ?? null,
  };
}

/**
 * 提及链接 → 展示名片；解析不到目标 Bot / 成员时返回 null（调用方回退默认样式）。
 *
 * - `bot`：按 bot id 在注册表里找（token 就是裸 bot id）；
 * - `project`：按 `project:<id>` token 找（只作引用展示，没有头像/强调色）；
 * - `file` / `folder`：按路径字面量找（正文里是 `@绝对路径`）；
 * - 团队成员：token 是 `principal:<id>`，`parseMentionToken` 认不出，链接会按
 *   `bot` 种类带出整串 id——这里补一次成员匹配，胶囊回到成员图标形态。
 */
export function resolveMentionFace(
  mention: MentionHref | null,
  targets: readonly MentionTarget[],
): MentionFace | null {
  if (mention === null) return null;

  if (mention.kind === 'file' || mention.kind === 'folder') {
    const local = targets.find((t) => t.kind === mention.kind && t.path === mention.value);
    if (local === undefined) return null;
    return { ...faceOf(local, mention.kind), name: localPathName(mention.value) };
  }

  const target = targets.find(
    (t) => t.kind === mention.kind && parseMentionToken(t.token).id === mention.value,
  );
  if (target !== undefined) return faceOf(target, mention.kind);

  // 团队成员：href 按 bot 种类落地，value 是完整 token（`principal:<id>`）。
  if (mention.kind === 'bot') {
    const member = targets.find(
      (t) =>
        t.kind === 'member' &&
        (t.token === mention.value || t.token === `principal:${mention.value}`),
    );
    if (member !== undefined) return faceOf(member, 'member');
  }
  return null;
}
