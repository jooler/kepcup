import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { AppError, type SkillCompatibility, type SkillScan } from '@kepcup/shared';

import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import { canonicalPath, type AppPaths } from '../infra/paths.js';
import { hashDirectory } from './library.js';
import { parseSkillDir } from './parse.js';
import { scanSkillDir } from './scan.js';
import type { SkillsService } from './registry.js';

/**
 * 本机技能（docs 本机技能第一阶段）：扫描 `~/.agents/skills`、`~/.claude/skills`、
 * `~/.codex/skills`（`npx skills add` 装到的地方）并接入现有的技能模型。
 *
 * 不新增加载路径：启用时按「技能导入」语义把目录复制到 `skills-library/{name}@{hash}`
 * 只读副本（`SkillsService.installImported`），给选中的 Bot 各写一行 `bot_skills`
 * （kind = imported，`source_url` 标记为 `local://<abs path>`）。`<skills>` 段、
 * 沙箱可读目录、权限桥与提示词装配因此完全不改。
 *
 * 扫描**只读文件**：`parseSkillDir` + `scanSkillDir` 只做静态判定，绝不执行任何代码。
 */

export const LOCAL_SKILL_ROOTS = [
  { root: 'agents', relative: '.agents/skills' },
  { root: 'claude', relative: '.claude/skills' },
  { root: 'codex', relative: '.codex/skills' },
] as const;

export type LocalSkillSourceRoot = (typeof LOCAL_SKILL_ROOTS)[number]['root'];
export type LocalSkillStatus = 'active' | 'disabled' | 'missing' | 'skipped';

/** 扫描护栏：超过这些上限的技能目录直接跳过（防恶意 / 巨仓拖垮主进程）。 */
export const LOCAL_SKILL_MAX_FILES = 2000;
export const LOCAL_SKILL_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** `skills.local.list` 的缓存窗口；超时或显式 scan 才重扫。 */
export const LOCAL_SKILL_SCAN_INTERVAL_MS = 5 * 60 * 1000;

export interface LocalSkillView {
  name: string;
  description: string;
  sourcePath: string;
  sourceRoot: LocalSkillSourceRoot;
  status: LocalSkillStatus;
  statusReason: string | null;
  /** 物化过的库版本与最新一次扫描的内容不一致（需要「更新到最新」）。 */
  updateAvailable: boolean;
  compatibility: SkillCompatibility | null;
  risks: string[];
  botIds: string[];
  lastScannedAt: number;
}

export interface LocalSkillsRootsEntry {
  root: LocalSkillSourceRoot;
  path: string;
  exists: boolean;
}

export interface LocalSkillsListing {
  skills: LocalSkillView[];
  roots: LocalSkillsRootsEntry[];
  scannedAt: number | null;
}

export interface LocalSkillsDeps {
  paths: AppPaths;
  db: Database;
  clock: Clock;
  logger: CoreLogger;
  skills: SkillsService;
  bots: {
    get(id: string): Promise<{ id: string; status: string } | null>;
    listActive(): Promise<ReadonlyArray<{ id: string }>>;
  };
  publish: (event: string, payload: unknown) => void;
  /** 测试注入临时 home；缺省 `os.homedir()`。 */
  homeDir?: string;
  /** P12 增强沙箱可用性（缺省视为不可用，与导入路径一致）。 */
  enhancedSandbox?: { available(): boolean } | undefined;
  /** 列表缓存窗口（毫秒，缺省 5 分钟）。 */
  scanIntervalMs?: number;
}

interface LocalSkillRow {
  name: string;
  source_path: string;
  source_root: string;
  content_hash: string;
  library_id: string | null;
  enabled: number;
  bot_ids: string;
  scan_json: string;
  last_scanned_at: number;
  created_at: number;
  updated_at: number;
}

/** `scan_json` 的两种形态：正常扫描结果，或带跳过原因的条目（超大 / 无法解析）。 */
interface StoredScanJson {
  scan?: SkillScan;
  skipped?: string;
  description?: string;
}

interface ScannedSkill {
  name: string;
  sourcePath: string;
  sourceRoot: LocalSkillSourceRoot;
  hash: string;
  json: string;
  description: string;
}

interface FreshSkill {
  hash: string;
  json: string;
  description: string;
  scan: SkillScan;
}

export class LocalSkillsService {
  readonly #deps: LocalSkillsDeps;
  /** 进程内的扫描水位：重启后第一次 list 会重扫一次。 */
  #lastScanAt = 0;

  constructor(deps: LocalSkillsDeps) {
    this.#deps = deps;
  }

  get #db(): Database {
    return this.#deps.db;
  }

  get #home(): string {
    return this.#deps.homeDir ?? homedir();
  }

  get #scanIntervalMs(): number {
    return this.#deps.scanIntervalMs ?? LOCAL_SKILL_SCAN_INTERVAL_MS;
  }

  // --- 扫描 ------------------------------------------------------------------

  /** 扫描三个来源根并落库；新技能一律 enabled=0，绝不自动启用 / 自动加给 Bot。 */
  async scan(): Promise<void> {
    const home = this.#home;
    const realHome = canonicalPath(home);
    const now = this.#deps.clock.now();
    const found = new Map<string, ScannedSkill>();
    const seenPaths = new Set<string>();

    for (const definition of LOCAL_SKILL_ROOTS) {
      const rootPath = path.join(home, definition.relative);
      if (!existsSync(rootPath)) continue;
      for (const dir of locateLocalSkillDirs(rootPath)) {
        const realDir = canonicalPath(dir);
        if (seenPaths.has(realDir)) continue; // `~/.claude/skills/x` → `~/.agents/skills/x`
        seenPaths.add(realDir);
        if (realDir !== realHome && !realDir.startsWith(realHome + path.sep)) {
          this.#deps.logger.warn(
            { dir: realDir, root: definition.root },
            'local skill directory resolves outside the home directory; skipped',
          );
          continue;
        }
        const scanned = this.#inspect(realDir, definition.root);
        if (scanned === null) continue;
        const kept = found.get(scanned.name);
        if (kept !== undefined) {
          // 同名冲突：扫描根顺序 agents > claude > codex，先扫到的优先。
          this.#deps.logger.info(
            { skill: scanned.name, kept: kept.sourcePath, skipped: scanned.sourcePath },
            'duplicate local skill name; the earlier root wins',
          );
          continue;
        }
        found.set(scanned.name, scanned);
      }
    }

    for (const entry of found.values()) {
      const existing = await this.#row(entry.name);
      if (existing === null) {
        await this.#db
          .prepare(
            `insert into local_skills
               (name, source_path, source_root, content_hash, library_id, enabled, bot_ids,
                scan_json, last_scanned_at, created_at, updated_at)
             values (?, ?, ?, ?, null, 0, '[]', ?, ?, ?, ?)`,
          )
          .run(
            entry.name,
            entry.sourcePath,
            entry.sourceRoot,
            entry.hash,
            entry.json,
            now,
            now,
            now,
          );
        continue;
      }
      // 已存在：只刷新扫描结果，不动启用状态 / Bot 可见性 / 库引用。
      await this.#db
        .prepare(
          `update local_skills
             set source_path = ?, source_root = ?, content_hash = ?, scan_json = ?,
                 last_scanned_at = ?, updated_at = ?
           where name = ?`,
        )
        .run(entry.sourcePath, entry.sourceRoot, entry.hash, entry.json, now, now, entry.name);
    }

    // 来源目录消失：保持库副本与 bot_skills 行不动（Bot 不受影响），只把开关落回停用。
    for (const row of await this.#rows()) {
      if (found.has(row.name)) continue;
      if (existsSync(path.join(row.source_path, 'SKILL.md'))) continue;
      await this.#db
        .prepare(
          `update local_skills set enabled = 0, last_scanned_at = ?, updated_at = ? where name = ?`,
        )
        .run(now, now, row.name);
      this.#deps.logger.info(
        { skill: row.name, sourcePath: row.source_path },
        'local skill source directory is gone; kept the materialized copy',
      );
    }

    this.#lastScanAt = now;
    this.#deps.logger.info(
      { skills: found.size, roots: LOCAL_SKILL_ROOTS.map((entry) => entry.root) },
      'local skill scan finished',
    );
  }

  /** 单目录静态检查；超限 / 无法解析的条目带上原因返回（不抛错）。 */
  #inspect(dir: string, root: LocalSkillSourceRoot): ScannedSkill | null {
    const parsed = parseSkillDir(dir);
    const name = parsed?.name ?? path.basename(dir);
    const measured = measureSkillDir(dir);
    if (measured.files > LOCAL_SKILL_MAX_FILES) {
      return this.#skipped(
        dir,
        root,
        name,
        parsed?.description ?? '',
        `目录包含 ${measured.files}+ 个文件，超过 ${LOCAL_SKILL_MAX_FILES} 个上限，已跳过（未执行任何代码）`,
      );
    }
    if (measured.largest > LOCAL_SKILL_MAX_FILE_BYTES) {
      return this.#skipped(
        dir,
        root,
        name,
        parsed?.description ?? '',
        `包含超过 ${Math.round(LOCAL_SKILL_MAX_FILE_BYTES / 1024 / 1024)}MB 的单文件，已跳过（未执行任何代码）`,
      );
    }
    if (parsed === null) {
      return this.#skipped(
        dir,
        root,
        name,
        '',
        'SKILL.md 缺少 name / description，无法作为技能加载',
      );
    }
    let hash: string;
    let scan: SkillScan;
    try {
      hash = hashDirectory(dir);
      scan = scanSkillDir(dir, parsed, {
        enhancedSandboxAvailable: this.#deps.enhancedSandbox?.available() ?? false,
      });
    } catch (error) {
      this.#deps.logger.warn(
        { dir, error: error instanceof Error ? error.message : String(error) },
        'local skill scan failed; entry skipped',
      );
      return this.#skipped(dir, root, name, parsed.description, '读取技能目录失败，已跳过');
    }
    return {
      name,
      sourcePath: dir,
      sourceRoot: root,
      hash,
      json: JSON.stringify({ scan } satisfies StoredScanJson),
      description: scan.description,
    };
  }

  #skipped(
    dir: string,
    root: LocalSkillSourceRoot,
    name: string,
    description: string,
    reason: string,
  ): ScannedSkill {
    return {
      name,
      sourcePath: dir,
      sourceRoot: root,
      hash: '',
      json: JSON.stringify({ skipped: reason, description } satisfies StoredScanJson),
      description,
    };
  }

  // --- 查询 ------------------------------------------------------------------

  /** 缓存命中即读表；`scan = true` 或超过缓存窗口才重扫。 */
  async list(input: { scan?: boolean } = {}): Promise<LocalSkillsListing> {
    const now = this.#deps.clock.now();
    if (input.scan === true || now - this.#lastScanAt > this.#scanIntervalMs) {
      await this.scan();
    }
    const skills: LocalSkillView[] = [];
    for (const row of await this.#rows()) skills.push(await this.#view(row));
    const scannedAt = this.#lastScanAt > 0 ? this.#lastScanAt : null;
    return {
      skills,
      roots: LOCAL_SKILL_ROOTS.map((definition) => {
        const rootPath = path.join(this.#home, definition.relative);
        return { root: definition.root, path: rootPath, exists: existsSync(rootPath) };
      }),
      scannedAt,
    };
  }

  async #view(row: LocalSkillRow): Promise<LocalSkillView> {
    const stored = parseStored(row.scan_json);
    const sourcePresent = existsSync(path.join(row.source_path, 'SKILL.md'));
    const library =
      row.library_id !== null ? await this.#deps.skills.libraryGet(row.library_id) : null;
    const updateAvailable =
      stored.scan !== undefined && library !== null && library.content_hash !== row.content_hash;
    let status: LocalSkillStatus;
    let statusReason: string | null = null;
    if (!sourcePresent) {
      status = 'missing';
      statusReason = '来源目录已不存在；已物化的副本仍可继续使用，可移除记录';
    } else if (stored.skipped !== undefined) {
      status = 'skipped';
      statusReason = stored.skipped;
    } else if (row.enabled === 1) {
      status = 'active';
    } else {
      status = 'disabled';
    }
    return {
      name: row.name,
      description: stored.scan?.description ?? stored.description ?? '',
      sourcePath: row.source_path,
      sourceRoot: normalizeRoot(row.source_root),
      status,
      statusReason,
      updateAvailable,
      compatibility: stored.scan?.compatibility ?? null,
      risks: stored.scan?.risks ?? [],
      botIds: parseIds(row.bot_ids).filter((id) => this.#deps.bots.get(id) !== null),
      lastScannedAt: row.last_scanned_at,
    };
  }

  // --- 启用 / 可见性 / 更新 / 遗忘 ---------------------------------------------

  async setEnabled(input: { name: string; enabled: boolean }): Promise<LocalSkillsListing> {
    const row = await this.#requireRow(input.name);
    if (input.enabled) await this.#enable(row);
    else await this.#disable(row);
    return await this.list();
  }

  async setBots(input: { name: string; botIds: string[] }): Promise<LocalSkillsListing> {
    const row = await this.#requireRow(input.name);
    const nextIds = await this.#validBotIds(input.botIds);
    const currentIds = await this.#existingBotIds(parseIds(row.bot_ids));
    const added = nextIds.filter((id) => !currentIds.includes(id));
    const removed = currentIds.filter((id) => !nextIds.includes(id));

    if (row.enabled === 1) {
      for (const botId of added) {
        if ((await this.#deps.skills.botSkillRow(botId, row.name)) !== null) continue;
        await this.#assertInstallable(botId, row.name, row.content_hash);
        const fresh = this.#freshFromRow(row);
        await this.#installFor(botId, row.name, row.source_path, fresh);
      }
      for (const botId of removed) await this.#uninstallFor(botId, row.name);
    }
    const now = this.#deps.clock.now();
    await this.#db
      .prepare('update local_skills set bot_ids = ?, updated_at = ? where name = ?')
      .run(JSON.stringify(nextIds), now, row.name);
    this.#publish([...added, ...removed]);
    return await this.list();
  }

  /** 内容有更新时把各 Bot 的行重指向新库版本。 */
  async update(input: { name: string }): Promise<LocalSkillsListing> {
    const row = await this.#requireRow(input.name);
    const fresh = this.#refresh(row);
    // 和「已物化的库版本」比，而不是与 content_hash 比：扫描已经刷过 content_hash 时，
    // 后者会掩盖「库版本仍是旧的」这个事实。
    const materialized =
      row.library_id !== null ? await this.#deps.skills.libraryGet(row.library_id) : null;
    const changed = fresh.hash !== (materialized?.content_hash ?? row.content_hash);
    let libraryId = row.library_id;
    if (row.enabled === 1 && changed) {
      const botIds = parseIds(row.bot_ids).filter((id) => this.#deps.bots.get(id) !== null);
      for (const botId of botIds) {
        if ((await this.#deps.skills.botSkillRow(botId, row.name)) !== null) {
          await this.#assertInstallable(botId, row.name, fresh.hash);
        }
      }
      for (const botId of botIds) {
        if ((await this.#deps.skills.botSkillRow(botId, row.name)) === null) continue;
        await this.#installFor(botId, row.name, row.source_path, fresh);
      }
      libraryId = (await this.#deps.skills.libraryByNameAndHash(row.name, fresh.hash))?.id ?? null;
      this.#publish(botIds);
    }
    await this.#writeRow(row.name, fresh, {
      libraryId,
      enabled: row.enabled === 1,
      botIds: parseIds(row.bot_ids),
    });
    return await this.list();
  }

  /** 只删 local_skills 记录（先停用 / 卸载）；绝不删源目录。 */
  async forget(input: { name: string }): Promise<LocalSkillsListing> {
    const row = await this.#requireRow(input.name);
    if (row.enabled === 1) await this.#disable(row);
    await this.#db.prepare('delete from local_skills where name = ?').run(row.name);
    return await this.list();
  }

  async #enable(row: LocalSkillRow): Promise<void> {
    const fresh = this.#refresh(row);
    let botIds = await this.#existingBotIds(parseIds(row.bot_ids));
    // 首次启用：默认给当前全部 active Bot 建可见性（不自动扩展给以后新建的 Bot）。
    if (botIds.length === 0) botIds = await this.#activeBotIds();
    if (botIds.length === 0) {
      throw new AppError('INVALID_INPUT', '没有可用的 Bot，无法启用本机技能');
    }
    for (const botId of botIds) await this.#assertInstallable(botId, row.name, fresh.hash);
    for (const botId of botIds) {
      await this.#installFor(botId, row.name, row.source_path, fresh);
    }
    const libraryId =
      (await this.#deps.skills.libraryByNameAndHash(row.name, fresh.hash))?.id ?? null;
    await this.#writeRow(row.name, fresh, { libraryId, enabled: true, botIds });
    this.#publish(botIds);
    this.#deps.logger.info(
      { skill: row.name, bots: botIds.length, hash: fresh.hash },
      'local skill enabled (materialized into the skill library)',
    );
  }

  async #disable(row: LocalSkillRow): Promise<void> {
    const botIds = parseIds(row.bot_ids).filter((id) => this.#deps.bots.get(id) !== null);
    const now = this.#deps.clock.now();
    // 先断开软引用：最后一个 Bot 卸载会走库版本 GC，删掉 skill_library 行与副本。
    await this.#db
      .prepare(
        'update local_skills set enabled = 0, library_id = null, updated_at = ? where name = ?',
      )
      .run(now, row.name);
    for (const botId of botIds) await this.#uninstallFor(botId, row.name);
    this.#publish(botIds);
    this.#deps.logger.info({ skill: row.name }, 'local skill disabled');
  }

  async #installFor(
    botId: string,
    name: string,
    sourcePath: string,
    fresh: FreshSkill,
  ): Promise<void> {
    await this.#deps.skills.installImported({
      botId,
      conversationId: '',
      name,
      scan: fresh.scan,
      sourceUrl: `local://${sourcePath}`,
      commitOid: fresh.hash,
      contentHash: fresh.hash,
      stagingDir: sourcePath,
      reuseExisting: true,
      replaceLocal: true,
    });
  }

  async #uninstallFor(botId: string, name: string): Promise<void> {
    if ((await this.#deps.skills.botSkillRow(botId, name)) === null) return;
    await this.#deps.skills.uninstall(botId, name);
  }

  /**
   * 同名规则不放宽：Bot 已有同名技能且内容不同时，只有那一行本身就来自本机技能
   * （`local://`）才允许替换；其它来源要求先卸载。
   */
  async #assertInstallable(botId: string, name: string, targetHash: string): Promise<void> {
    const existing = await this.#deps.skills.botSkillRow(botId, name);
    if (existing === null || existing.status === 'draft') return;
    const library =
      existing.library_id !== null ? await this.#deps.skills.libraryGet(existing.library_id) : null;
    if (library !== null && library.content_hash === targetHash) return;
    const replaceable =
      existing.kind === 'imported' && (library?.source_url.startsWith('local://') ?? false);
    if (!replaceable) {
      throw new AppError(
        'ALREADY_EXISTS',
        `Bot ${botId} 已有同名技能 ${name}（来自其它来源），请先在技能面板卸载`,
      );
    }
  }

  #refresh(row: LocalSkillRow): FreshSkill {
    const sourcePath = row.source_path;
    if (!existsSync(path.join(sourcePath, 'SKILL.md'))) {
      throw new AppError('NOT_FOUND', `本机技能来源目录已不存在：${sourcePath}`);
    }
    const parsed = parseSkillDir(sourcePath);
    if (parsed === null) {
      throw new AppError('SKILL_IMPORT_FAILED', '来源目录里的 SKILL.md 缺少 name / description');
    }
    const measured = measureSkillDir(sourcePath);
    if (measured.files > LOCAL_SKILL_MAX_FILES || measured.largest > LOCAL_SKILL_MAX_FILE_BYTES) {
      throw new AppError('SKILL_IMPORT_FAILED', '技能目录超过扫描上限（文件数 / 单文件体积）');
    }
    const scan = scanSkillDir(sourcePath, parsed, {
      enhancedSandboxAvailable: this.#deps.enhancedSandbox?.available() ?? false,
    });
    const hash = hashDirectory(sourcePath);
    return {
      hash,
      json: JSON.stringify({ scan } satisfies StoredScanJson),
      description: scan.description,
      scan,
    };
  }

  /** 用已存的扫描结果物化（setBots 新增 Bot 时不重扫整个目录）。 */
  #freshFromRow(row: LocalSkillRow): FreshSkill {
    const stored = parseStored(row.scan_json);
    if (stored.scan === undefined) return this.#refresh(row);
    return {
      hash: row.content_hash,
      json: row.scan_json,
      description: stored.scan.description,
      scan: stored.scan,
    };
  }

  async #writeRow(
    name: string,
    fresh: FreshSkill,
    state: { libraryId: string | null; enabled: boolean; botIds: string[] },
  ): Promise<void> {
    const now = this.#deps.clock.now();
    await this.#db
      .prepare(
        `update local_skills
           set content_hash = ?, scan_json = ?, library_id = ?, enabled = ?, bot_ids = ?,
               last_scanned_at = ?, updated_at = ?
         where name = ?`,
      )
      .run(
        fresh.hash,
        fresh.json,
        state.libraryId,
        state.enabled ? 1 : 0,
        JSON.stringify(state.botIds),
        now,
        now,
        name,
      );
  }

  // --- 行与工具方法 -----------------------------------------------------------

  async #rows(): Promise<LocalSkillRow[]> {
    return (await this.#db
      .prepare('select * from local_skills order by name')
      .all()) as LocalSkillRow[];
  }

  async #row(name: string): Promise<LocalSkillRow | null> {
    const row = (await this.#db.prepare('select * from local_skills where name = ?').get(name)) as
      LocalSkillRow | undefined;
    return row ?? null;
  }

  async #requireRow(name: string): Promise<LocalSkillRow> {
    const row = await this.#row(name);
    if (row === null) {
      throw new AppError('NOT_FOUND', `没有扫描到本机技能 ${name}`);
    }
    return row;
  }

  async #activeBotIds(): Promise<string[]> {
    return (await this.#deps.bots.listActive()).map((bot) => bot.id);
  }

  /** 只保留存在且 active 的 Bot（archived / deleted 不写行）。 */
  async #validBotIds(ids: readonly string[]): Promise<string[]> {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const id of ids) {
      const bot = await this.#deps.bots.get(id);
      if (bot === null || bot.status !== 'active' || seen.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
    return result;
  }

  /** 只保留有 Bot 行的 id（archived / deleted 丢掉；保留原顺序）。 */
  async #existingBotIds(ids: readonly string[]): Promise<string[]> {
    const result: string[] = [];
    for (const id of ids) {
      if ((await this.#deps.bots.get(id)) !== null) result.push(id);
    }
    return result;
  }

  #publish(botIds: readonly string[]): void {
    for (const botId of new Set(botIds)) {
      this.#deps.publish('skills.changed', { botId });
    }
  }
}

/** 深度 ≤2 找含 `SKILL.md` 的目录（跳过隐藏目录、node_modules、_drafts）。 */
export function locateLocalSkillDirs(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '_drafts') {
        continue;
      }
      const child = path.join(dir, entry.name);
      if (!isDirectoryOrSymlinkToDirectory(child, entry.isDirectory(), entry.isSymbolicLink())) {
        continue;
      }
      if (existsSync(path.join(child, 'SKILL.md'))) {
        found.push(child);
        continue; // 技能根不再向下
      }
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return found.sort();
}

function isDirectoryOrSymlinkToDirectory(
  target: string,
  isDirectory: boolean,
  isSymbolicLink: boolean,
): boolean {
  if (isDirectory) return true;
  if (!isSymbolicLink) return false;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** 目录文件数与最大单文件体积（超过上限即停：调用方只看是否超限）。 */
export function measureSkillDir(dir: string): { files: number; largest: number } {
  let files = 0;
  let largest = 0;
  const walk = (current: string): void => {
    if (files > LOCAL_SKILL_MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      try {
        largest = Math.max(largest, statSync(abs).size);
      } catch {
        // vanished mid-scan
      }
      if (files > LOCAL_SKILL_MAX_FILES) return;
    }
  };
  walk(dir);
  return { files, largest };
}

function parseStored(json: string): StoredScanJson {
  try {
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as StoredScanJson) : {};
  } catch {
    return {};
  }
}

function parseIds(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeRoot(value: string): LocalSkillSourceRoot {
  return value === 'claude' || value === 'codex' ? value : 'agents';
}

/** 供测试 / 调用方构造 `local://` 标记（与 `#installFor` 一致）。 */
export function localSkillSourceUrl(sourcePath: string): string {
  return `local://${sourcePath}`;
}
