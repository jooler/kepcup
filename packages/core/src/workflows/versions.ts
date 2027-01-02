import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { initRepository, openRepository, type Repository } from 'es-git';
import { AppError, type WorkflowVersion } from '@kepcup/shared';
/** 版本快照只用到 info / warn（与 WorkflowServiceDeps.logger 的最小形状兼容）。 */
export interface WorkflowSnapshotLogger {
  info?(fields: Record<string, unknown>, msg: string): void;
  warn(fields: Record<string, unknown>, msg: string): void;
}

/**
 * Bot 工作流的版本快照（D74 P1）：`bots/{botId}/home/workflows/.git`，照 skills /
 * wiki 的 es-git 做法（线性 append-only 提交，只由本服务写入）。`.runs/` 运行临时
 * 目录经 `.gitignore` 排除。版本是按工作流目录（`{workflowId}/`）比较子树 oid 得出，
 * 与其它工作流互不影响。
 */

const GIT_SIGNATURE = { name: 'kepcup', email: 'workflows@localhost' } as const;

/** lstat（不跟随符号链接）：不存在返回 null；悬空符号链接也会命中。 */
function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * 版本库安全边界：`.git` 必须是工作流根下的真实目录（不能是符号链接逃逸）。
 * 存在性一律用 lstat 判定：悬空的 `.git` 符号链接 `existsSync` 返回 false，会绕过检查。
 */
function assertGitDirInside(root: string): void {
  if (!existsSync(root)) {
    throw new AppError('NOT_FOUND', '该员工还没有工作流');
  }
  const rootStats = lstatSync(root);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new AppError(
      'INVALID_INPUT',
      '工作流根目录 workflows 必须是员工文件夹下的普通目录（不能是符号链接）',
    );
  }
  const gitPath = path.join(root, '.git');
  const stats = lstatOrNull(gitPath);
  if (stats === null) return;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new AppError('INVALID_INPUT', '工作流版本库 .git 必须是工作流根目录下的普通目录');
  }
  const rootReal = realpathSync(root);
  const gitReal = realpathSync(gitPath);
  const relative = path.relative(rootReal, gitReal);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new AppError('INVALID_INPUT', '工作流版本库不在工作流根目录内');
  }
}

/**
 * 保存 / 删除前的边界检查：工作流根目录存在时，`.git`（若存在）必须是根下的真实目录。
 * 根目录还不存在（首次保存）时不报错。
 */
export function assertWorkflowRepoBoundary(root: string): void {
  if (!existsSync(root)) return;
  assertGitDirInside(root);
}

function ensureGitIgnore(root: string): void {
  const ignorePath = path.join(root, '.gitignore');
  const desired = '.runs/\n';
  if (!existsSync(ignorePath)) {
    writeFileSync(ignorePath, desired, 'utf8');
    return;
  }
  const stats = lstatSync(ignorePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new AppError('INVALID_INPUT', '.gitignore 必须是普通文件（不能是符号链接）');
  }
  const current = readFileSync(ignorePath, 'utf8');
  if (!current.includes('.runs/')) {
    writeFileSync(
      ignorePath,
      current.length > 0 && !current.endsWith('\n')
        ? `${current}\n${desired}`
        : `${current}${desired}`,
      'utf8',
    );
  }
}

async function openOrInitRepo(root: string, logger?: WorkflowSnapshotLogger): Promise<Repository> {
  assertGitDirInside(root);
  // lstat：悬空 `.git` 符号链接 = 已存在（随后被 assertGitDirInside 拒绝），不能当成 fresh。
  const fresh = lstatOrNull(path.join(root, '.git')) === null;
  const repo = fresh ? await initRepository(root) : await openRepository(root);
  if (fresh) logger?.info?.({ root }, 'workflow versions repository initialized');
  return repo;
}

async function openExistingRepo(root: string): Promise<Repository | null> {
  if (!existsSync(root)) return null;
  assertGitDirInside(root);
  if (lstatOrNull(path.join(root, '.git')) === null) return null;
  return await openRepository(root);
}

function safeHead(repo: Repository): string | null {
  try {
    return repo.head().target();
  } catch {
    return null;
  }
}

/**
 * 提交工作流根目录的当前状态（add -A 语义：含编辑与删除）。内容与 HEAD 完全一致时
 * 不产生空提交，返回 null。
 */
export async function commitWorkflowsTree(
  root: string,
  message: string,
  logger?: WorkflowSnapshotLogger,
): Promise<string | null> {
  const repo = await openOrInitRepo(root, logger);
  ensureGitIgnore(root);
  const index = repo.index();
  index.addAll(['.']);
  index.write();
  const treeId = index.writeTree();
  const parent = safeHead(repo);
  if (parent !== null) {
    try {
      if (repo.getCommit(parent).tree().id() === treeId) return null;
    } catch {
      // unusable HEAD: fall through and commit
    }
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = { ...GIT_SIGNATURE, timeOptions: { timestamp } } as const;
  return repo.commit(repo.getTree(treeId), message, {
    updateRef: 'HEAD',
    author: signature,
    committer: signature,
    parents: parent !== null ? [parent] : [],
  });
}

/**
 * 仅当版本库已存在时提交当前状态（运行前顺手把 Bot 直接编辑的文件纳入快照）：
 * 没有 `.git` 时返回 null、不新建仓库。
 */
export async function commitWorkflowsTreeIfRepoExists(
  root: string,
  message: string,
  logger?: WorkflowSnapshotLogger,
): Promise<string | null> {
  if (!existsSync(root) || lstatOrNull(path.join(root, '.git')) === null) return null;
  return await commitWorkflowsTree(root, message, logger);
}

/** 当前 HEAD 提交（没有版本库 / 还没有提交返回 null）。 */
export async function workflowHeadCommit(root: string): Promise<string | null> {
  const repo = await openExistingRepo(root);
  if (repo === null) return null;
  return safeHead(repo);
}

/**
 * 列出触及某个工作流（`{workflowId}/` 子树变化）的提交，最新在前。
 * 没有版本库或还没有提交时返回 []。
 */
export async function listWorkflowVersions(
  root: string,
  workflowId: string,
  limit = 20,
): Promise<WorkflowVersion[]> {
  const repo = await openExistingRepo(root);
  if (repo === null) return [];
  const head = safeHead(repo);
  if (head === null) return [];
  const oids: string[] = [];
  const walk = repo.revwalk();
  walk.push(head);
  for (let oid = walk.next(); oid; oid = walk.next()) oids.push(oid);
  const subtreeOid = (commitOid: string): string | null => {
    try {
      return repo.getCommit(commitOid).tree().getPath(workflowId)?.id() ?? null;
    } catch {
      return null;
    }
  };
  const versions: WorkflowVersion[] = [];
  for (let i = 0; i < oids.length; i += 1) {
    const oid = oids[i]!;
    const parent = oids[i + 1] ?? null;
    const current = subtreeOid(oid);
    const previous = parent !== null ? subtreeOid(parent) : null;
    if (current === previous || current === null) continue;
    const commit = repo.getCommit(oid);
    versions.push({
      commit: oid,
      message: commit.summary() ?? '',
      createdAt: commit.time().getTime(),
      // 只有最新一次触及该工作流的提交是 current（回滚到旧内容后，旧提交与新回滚提交
      // 的子树相同，不能按内容相等判定，否则会有两条 current）。
      current: versions.length === 0,
    });
    if (versions.length >= limit) break;
  }
  return versions;
}

/** 读取某版本里的 `workflow.md` 原文（只读 git 对象库，不触碰工作树）。 */
export async function readWorkflowVersionContent(
  root: string,
  workflowId: string,
  commitOid: string,
): Promise<{ commit: string; content: string; createdAt: number }> {
  const repo = await openExistingRepo(root);
  if (repo === null) {
    throw new AppError('NOT_FOUND', '该员工还没有工作流版本历史');
  }
  let commit;
  try {
    commit = repo.getCommit(commitOid);
  } catch {
    throw new AppError('NOT_FOUND', `提交 ${commitOid} 不存在`);
  }
  const entry = commit.tree().getPath(`${workflowId}/workflow.md`);
  if (entry === null || entry.type() !== 'Blob' || entry.filemode() === 0o120000) {
    throw new AppError(
      'NOT_FOUND',
      `提交 ${commitOid.slice(0, 10)} 中没有工作流 ${workflowId} 的 workflow.md`,
    );
  }
  const content = new TextDecoder().decode(entry.toObject(repo).peelToBlob().content());
  return { commit: commit.id(), content, createdAt: commit.time().getTime() };
}

/** 把某版本的工作流子树检出到工作树（调用方负责先校验内容并清理旧目录）。 */
export async function checkoutWorkflowVersionTree(
  root: string,
  workflowId: string,
  commitOid: string,
): Promise<void> {
  const repo = await openExistingRepo(root);
  if (repo === null) throw new AppError('NOT_FOUND', '该员工还没有工作流版本历史');
  let commit;
  try {
    commit = repo.getCommit(commitOid);
  } catch {
    throw new AppError('NOT_FOUND', `提交 ${commitOid} 不存在`);
  }
  const entry = commit.tree().getPath(workflowId);
  if (entry === null || entry.type() !== 'Tree') {
    throw new AppError('NOT_FOUND', `提交 ${commitOid.slice(0, 10)} 中没有工作流 ${workflowId}`);
  }
  repo.checkoutTree(commit.asObject(), { force: true, path: workflowId });
}
