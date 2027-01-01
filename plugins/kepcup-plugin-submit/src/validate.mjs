/**
 * 开发者指南类本地工具：
 * - validatePluginDirectory：对插件源码目录做离线校验，口径尽量对齐
 *   packages/app-validator 的 plugin 模式（清单字段 / 图标 / 技能 frontmatter / 内嵌 mcpb 结构 /
 *   连接器基础检查 / 目录树安全与体积上限）；插件安装后拿不到仓库，因此自带精简实现。
 * - initPluginDirectory：生成最小可用的插件骨架（plugin.json + README + NOTICE + icon + 示例技能）。
 *
 * 未覆盖项（会在结果里列明）：完整 zod 严格 schema 的全部字段级约束（mail / im / connector
 * catalog 的专属规则）、runtime 静态扫描、connector server.json 的完整 schema、MCPB 全量校验。
 */
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ICON_MAX_BYTES,
  isPluginTextSourceFile,
  isReservedNamespace,
  isUsableIcon,
  isValidPluginId,
  LOCAL_ICON_MAX_BYTES,
  MANIFEST_MAX_BYTES,
  PACKAGE_MAX_ENTRIES,
  PACKAGE_MAX_UNPACKED_BYTES,
  README_MAX_BYTES,
  SOURCE_MAX_LINES,
  text,
  ToolError,
} from './lib.mjs';
import { checkManifestFields, isSafeRelPath } from './package.mjs';
import { ZipArchive } from './zip.mjs';

const LIMITATIONS = [
  '不校验完整 zod 严格 schema 的全部字段级约束（如 mail / im 专属字段组合、connector catalog 完整 schema）',
  '不做执行型插件（runtime）的静态扫描（请在仓库内运行 scripts/scan-plugin-runtime.mjs）',
  '不校验内嵌 MCPB 的启动命令运行时兼容性与全部 user_config 规则（安装时由宿主完整校验）',
];

const SKILL_MD = `---
name: hello
description: 示例技能：说明这个技能做什么、什么时候使用。
---

# Hello

把这里替换成你自己的技能说明。KepCup 会读取 frontmatter 里的 name 与 description，
并把该目录作为 Agent Skill 提供给 Bot。
`;

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#2563eb"/>
  <path d="M20 20h10v10H20zM34 20h10v10H34zM20 34h10v10H20zM34 34h10v10H34z" fill="#fff" opacity=".92"/>
</svg>
`;

function readmeSkeleton() {
  return `# 插件说明

这是一个 KepCup 插件骨架（声明式贡献包）：包内的技能 / 连接 / 工具等能力由 plugin.json 声明。

## 包含的内容

- \`skills/hello/SKILL.md\` — 一个示例技能（frontmatter 含 name 与 description）。
- \`plugin.json\` → \`config.fields\` — 一个示例配置字段，宿主会在插件卡「设置」里自动生成表单，可按需修改或删除。

## 本地检查与打包

\`\`\`sh
# 在本插件里让插件提交助手校验目录（或用仓库的 kepcup-app validate）
# 打包成 .kepcup（需要 KepCup 仓库的 kepcup-app pack）
\`\`\`

把 \`\`plugin.json\`\` 里用不到的示例字段（config / 示例技能）替换成真实能力后，
先用本地校验确认零 error，再打成 \`.kepcup\` 包提交。
`;
}

const NOTICE_SKELETON = `# NOTICE

本插件为原创内容，未逐字引入第三方插件代码。

- 若有 vendored 代码 / 第三方依赖，请在此写明上游与许可证，并保留其版权声明。
- “KepCup” 是 KepCup 的产品名称。
`;

function makeReporter() {
  const checks = [];
  const push = (id, severity, message, extra = {}) => {
    checks.push({ id, severity, message, ...extra });
  };
  return {
    checks,
    error: (id, message, extra) => push(id, 'error', message, extra),
    warn: (id, message, extra) => push(id, 'warn', message, extra),
    info: (id, message, extra) => push(id, 'info', message, extra),
  };
}

function summarize(checks) {
  return {
    errors: checks.filter((c) => c.severity === 'error').length,
    warnings: checks.filter((c) => c.severity === 'warn').length,
    infos: checks.filter((c) => c.severity === 'info').length,
  };
}

function isInside(rootReal, target) {
  const relative = path.relative(rootReal, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function runeLength(value) {
  return [...value].length;
}

function parseFrontmatter(content, skillDir, reporter) {
  const lines = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  if (!(lines[0] ?? '').startsWith('---')) {
    reporter.error('plugin.skill-frontmatter', 'SKILL.md 必须以 --- frontmatter 开头。', {
      subject: skillDir,
      hint: '文件开头写 ---，接着 name: 与 description:，再用 --- 结束。',
    });
    return;
  }
  const end = lines.findIndex((line, index) => index >= 1 && line.startsWith('---'));
  if (end < 0) {
    reporter.error('plugin.skill-frontmatter', 'SKILL.md 的 frontmatter 缺少结束的 ---。', {
      subject: skillDir,
    });
    return;
  }
  const block = lines.slice(1, end).join('\n');
  const missing = ['name', 'description'].filter(
    (key) => !new RegExp(`^${key}\\s*:`, 'm').test(block),
  );
  if (missing.length > 0) {
    reporter.error(
      'plugin.skill-frontmatter',
      `SKILL.md frontmatter 缺少：${missing.join(', ')}。`,
      {
        subject: skillDir,
      },
    );
  }
}

function isPublicHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
  return host.includes('.');
}

async function checkConnector(relPath, absPath, reporter) {
  let raw;
  try {
    raw = JSON.parse(await readFile(absPath, 'utf8'));
  } catch (error) {
    reporter.error(
      'plugin.connector-entry',
      `连接器文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      {
        subject: relPath,
      },
    );
    return;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    reporter.error('plugin.connector-entry', '连接器文件必须是 JSON 对象。', { subject: relPath });
    return;
  }
  if (Array.isArray(raw.packages) && raw.packages.length > 0) {
    reporter.error(
      'plugin.connector-packages',
      '插件内的连接器条目不能带 packages[]；本地执行请改用 mcp 贡献。',
      {
        subject: relPath,
      },
    );
  }
  const remotes = Array.isArray(raw.remotes) ? raw.remotes : [];
  if (remotes.length === 0) {
    reporter.error('plugin.connector-remote', '连接器条目至少需要一个远端端点（remotes）。', {
      subject: relPath,
    });
  }
  for (const remote of remotes) {
    const url = remote && typeof remote === 'object' ? remote.url : undefined;
    if (!isPublicHttpsUrl(url)) {
      reporter.error('plugin.connector-remote', `连接器远端必须是公网 https 地址：${String(url)}`, {
        subject: relPath,
      });
    }
  }
  reporter.info(
    'plugin.connector-entry',
    '连接器已做基础检查（JSON / packages[] / remotes）；完整 catalog schema 需在仓库内用 kepcup-app validate 复核。',
    { subject: relPath },
  );
}

async function checkMcpb(relPath, absPath, reporter) {
  let zip;
  try {
    zip = await ZipArchive.open(absPath, { label: '.mcpb' });
  } catch (error) {
    reporter.error(
      'plugin.mcpb-package',
      `内嵌 .mcpb 不是有效压缩包：${error instanceof Error ? error.message : String(error)}`,
      {
        subject: relPath,
      },
    );
    return;
  }
  try {
    const manifestEntry = zip.entries.find((entry) => entry.name === 'manifest.json');
    if (manifestEntry === undefined) {
      reporter.error('plugin.mcpb-package', '内嵌 .mcpb 缺少 manifest.json。', {
        subject: relPath,
      });
      return;
    }
    if (manifestEntry.size > 1024 * 1024) {
      reporter.error('plugin.mcpb-package', '内嵌 .mcpb 的 manifest.json 超过 1MiB。', {
        subject: relPath,
      });
      return;
    }
    let manifest;
    try {
      manifest = JSON.parse(
        (await zip.read(manifestEntry, { maxBytes: 1024 * 1024 })).toString('utf8'),
      );
    } catch (error) {
      reporter.error(
        'plugin.mcpb-package',
        `内嵌 .mcpb 的 manifest.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
        {
          subject: relPath,
        },
      );
      return;
    }
    const version = manifest?.manifest_version ?? manifest?.dxt_version;
    if (!['0.1', '0.2', '0.3'].includes(version)) {
      reporter.error(
        'plugin.mcpb-package',
        `不支持的 MCPB manifest_version：${String(version ?? '缺失')}（支持 0.1 / 0.2 / 0.3）。`,
        {
          subject: relPath,
        },
      );
      return;
    }
    const server =
      manifest?.server !== null && typeof manifest?.server === 'object' ? manifest.server : null;
    const entryPoint = typeof server?.entry_point === 'string' ? server.entry_point : '';
    if (entryPoint === '') {
      reporter.error('plugin.mcpb-package', '内嵌 .mcpb 缺少 server.entry_point。', {
        subject: relPath,
      });
      return;
    }
    if (server?.type !== 'uv') {
      const normalized = entryPoint.replace(/^\.\//, '');
      if (!zip.entries.some((entry) => entry.name === normalized)) {
        reporter.error('plugin.mcpb-package', `server.entry_point 不在包内：${entryPoint}`, {
          subject: relPath,
        });
        return;
      }
    }
    reporter.info('plugin.mcpb-package', '内嵌 MCPB 基础结构合法（完整校验在安装时进行）。', {
      subject: relPath,
    });
  } finally {
    await zip.close();
  }
}

/**
 * 校验一个插件源码目录（离线、不执行目录中的任何代码）。
 * @param {string} dirPath 绝对路径
 */
export async function validatePluginDirectory(dirPath) {
  if (typeof dirPath !== 'string' || dirPath === '' || !path.isAbsolute(dirPath)) {
    throw new ToolError('INVALID_INPUT', 'directory 必须是插件目录的本机绝对路径。');
  }
  const reporter = makeReporter();
  const root = path.resolve(dirPath);
  const finish = (manifestSummary = null) => {
    const summary = summarize(reporter.checks);
    reporter.info('plugin.limitations', `简化校验未覆盖：${LIMITATIONS.join('；')}。`);
    const allChecks = reporter.checks;
    return {
      ok: summary.errors === 0,
      target: root,
      manifest: manifestSummary,
      summary: { ...summarize(allChecks) },
      checks: allChecks,
      limitations: LIMITATIONS,
    };
  };

  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    reporter.error(
      'plugin.files-path',
      `无法读取插件目录：${error instanceof Error ? error.message : String(error)}`,
      {
        subject: root,
      },
    );
    return finish();
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    reporter.error('plugin.files-path', '目标路径不是目录（或不能是符号链接）。', {
      subject: root,
    });
    return finish();
  }
  const rootReal = await realpath(root);
  let entryCount = 0;
  let totalBytes = 0;
  /** @type {Map<string, { abs: string, size: number }>} */
  const files = new Map();
  /** @type {Set<string>} */
  const dirs = new Set();
  let aborted = false;

  const walk = async (relative) => {
    if (aborted) return;
    const absolute = relative === '' ? root : path.join(root, ...relative.split('/'));
    let info;
    try {
      info = await lstat(absolute);
    } catch (error) {
      reporter.error(
        'plugin.files-path',
        `无法读取：${error instanceof Error ? error.message : String(error)}`,
        {
          subject: relative || '.',
        },
      );
      aborted = true;
      return;
    }
    if (info.isSymbolicLink()) {
      reporter.error('plugin.files-path', `不允许符号链接：${relative}`, { subject: relative });
      aborted = true;
      return;
    }
    let resolved;
    try {
      resolved = await realpath(absolute);
    } catch {
      resolved = absolute;
    }
    if (!isInside(rootReal, resolved)) {
      reporter.error('plugin.files-path', `路径逃逸出插件目录：${relative}`, { subject: relative });
      aborted = true;
      return;
    }
    if (info.isDirectory()) {
      if (relative !== '') {
        if (!isSafeRelPath(relative)) {
          reporter.error('plugin.files-path', `目录路径不合法：${relative}`, { subject: relative });
          aborted = true;
          return;
        }
        entryCount += 1;
        dirs.add(relative);
        if (entryCount > PACKAGE_MAX_ENTRIES) {
          reporter.error(
            'plugin.files-limits',
            `插件目录条目数超过 ${PACKAGE_MAX_ENTRIES} 个上限。`,
          );
          aborted = true;
          return;
        }
      }
      let children;
      try {
        children = await readdir(absolute);
      } catch (error) {
        reporter.error(
          'plugin.files-path',
          `无法读取目录：${error instanceof Error ? error.message : String(error)}`,
          {
            subject: relative || '.',
          },
        );
        aborted = true;
        return;
      }
      for (const child of children.sort()) {
        await walk(relative === '' ? child : `${relative}/${child}`);
        if (aborted) return;
      }
      return;
    }
    if (!info.isFile()) {
      reporter.error('plugin.files-path', `不是普通文件：${relative}`, { subject: relative });
      aborted = true;
      return;
    }
    if (!isSafeRelPath(relative)) {
      reporter.error('plugin.files-path', `文件路径不合法：${relative}`, { subject: relative });
      aborted = true;
      return;
    }
    entryCount += 1;
    if (entryCount > PACKAGE_MAX_ENTRIES) {
      reporter.error('plugin.files-limits', `插件目录条目数超过 ${PACKAGE_MAX_ENTRIES} 个上限。`);
      aborted = true;
      return;
    }
    totalBytes += info.size;
    if (totalBytes > PACKAGE_MAX_UNPACKED_BYTES) {
      reporter.error(
        'plugin.files-limits',
        `插件目录总大小超过 ${Math.floor(PACKAGE_MAX_UNPACKED_BYTES / 1024 / 1024)}MiB 上限。`,
      );
      aborted = true;
      return;
    }
    files.set(relative, { abs: absolute, size: info.size });
  };

  await walk('');
  if (aborted) return finish();

  const hasFile = (rel) => files.has(rel);
  const hasDir = (rel) => dirs.has(rel) || [...files.keys()].some((f) => f.startsWith(`${rel}/`));
  const requireFile = (rel, checkId, label) => {
    if (!hasFile(rel)) {
      reporter.error(checkId, `${label}缺失：${rel}`, { subject: rel });
      return false;
    }
    return true;
  };

  const manifestPath = path.join(root, 'plugin.json');
  if (!hasFile('plugin.json')) {
    reporter.error('plugin.manifest-read', '缺少 plugin.json。', {
      subject: 'plugin.json',
      hint: '插件包根目录必须包含 plugin.json。',
    });
    return finish();
  }
  const manifestInfo = files.get('plugin.json');
  if (manifestInfo.size > MANIFEST_MAX_BYTES) {
    reporter.error('plugin.manifest-read', `plugin.json 超过 ${MANIFEST_MAX_BYTES} 字节上限。`, {
      subject: 'plugin.json',
    });
    return finish();
  }
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    reporter.error(
      'plugin.manifest-read',
      `plugin.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      {
        subject: 'plugin.json',
      },
    );
    return finish();
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    reporter.error('plugin.manifest-read', 'plugin.json 必须是 JSON 对象。', {
      subject: 'plugin.json',
    });
    return finish();
  }
  const summary = {
    id: typeof manifest.id === 'string' ? manifest.id : null,
    version: typeof manifest.version === 'string' ? manifest.version : null,
    name: typeof manifest.name === 'string' ? manifest.name : null,
  };
  const result = {
    pluginId: summary.id,
    version: summary.version,
    name: summary.name,
    description: null,
    author: null,
    usagePresent: false,
    hasRuntime: false,
  };
  const errors = [];
  const warnings = [];
  checkManifestFields(manifest, errors, warnings, result);
  for (const message of errors)
    reporter.error('plugin.manifest-schema', message, { subject: 'plugin.json' });
  for (const message of warnings)
    reporter.warn('plugin.manifest-metadata', message, { subject: 'plugin.json' });

  // README / NOTICE
  if (!hasFile('README.md')) {
    reporter.warn('plugin.readme', '插件目录没有 README.md（插件详情页会展示它）。');
  } else if (files.get('README.md').size > README_MAX_BYTES) {
    reporter.warn(
      'plugin.readme',
      'README.md 超过 64KiB（插件投稿的 readmeMarkdown 上限为 64KiB）。',
    );
  }
  if (!hasFile('NOTICE.md')) {
    reporter.info('plugin.notice', '没有 NOTICE.md（KepCup 官方仓库插件约定包含来源声明）。');
  }

  // 图标
  if (manifest.icon === undefined) {
    reporter.error(
      'plugin.icon',
      '插件未声明 icon；市场插件必须提供自己的图标（包内 .svg / .png）。',
      {
        hint: '添加 icon.svg（建议 64×64 或更大）并在 plugin.json 里写 "icon": "icon.svg"。',
        subject: 'icon',
      },
    );
  } else if (typeof manifest.icon === 'string' && isSafeRelPath(manifest.icon)) {
    const iconRel = manifest.icon;
    if (!requireFile(iconRel, 'plugin.icon', '图标')) {
      // already reported
    } else {
      const info = files.get(iconRel);
      if (info.size > LOCAL_ICON_MAX_BYTES) {
        reporter.error(
          'plugin.icon',
          `图标超过 ${Math.floor(LOCAL_ICON_MAX_BYTES / 1024)}KiB 本地安装上限：${iconRel}`,
          {
            subject: iconRel,
          },
        );
      } else if (info.size > ICON_MAX_BYTES) {
        reporter.warn(
          'plugin.icon',
          `图标超过 ${Math.floor(ICON_MAX_BYTES / 1024)}KiB 市场索引上限：${iconRel}（市场卡片会回落默认图标，请压缩）。`,
          {
            subject: iconRel,
          },
        );
      }
      try {
        const data = await readFile(info.abs);
        if (!isUsableIcon(iconRel, data)) {
          reporter.error('plugin.icon', `图标不是可用的 SVG / PNG 文件：${iconRel}`, {
            subject: iconRel,
          });
        } else {
          reporter.info('plugin.icon', `插件图标：${iconRel}`);
        }
      } catch (error) {
        reporter.error(
          'plugin.icon',
          `无法读取图标：${error instanceof Error ? error.message : String(error)}`,
          {
            subject: iconRel,
          },
        );
      }
    }
  }

  const contributions =
    manifest.contributions && typeof manifest.contributions === 'object'
      ? manifest.contributions
      : {};
  // 技能
  if (Array.isArray(contributions.skills)) {
    for (const skill of contributions.skills) {
      if (!skill || typeof skill.dir !== 'string' || !isSafeRelPath(skill.dir)) continue;
      const dir = skill.dir.replace(/\/$/, '');
      if (!hasDir(dir)) {
        reporter.error('plugin.files-path', `技能目录缺失：${dir}`, { subject: dir });
        continue;
      }
      const skillFile = `${dir}/SKILL.md`;
      if (!requireFile(skillFile, 'plugin.files-path', '技能文件')) continue;
      try {
        parseFrontmatter(await readFile(files.get(skillFile).abs, 'utf8'), dir, reporter);
      } catch (error) {
        reporter.error(
          'plugin.skill-frontmatter',
          `读取 SKILL.md 失败：${error instanceof Error ? error.message : String(error)}`,
          {
            subject: dir,
          },
        );
      }
    }
  }
  // 连接器
  if (Array.isArray(contributions.connectors)) {
    for (const connector of contributions.connectors) {
      if (!connector || typeof connector.file !== 'string' || !isSafeRelPath(connector.file))
        continue;
      if (!requireFile(connector.file, 'plugin.files-path', '连接器文件')) continue;
      await checkConnector(connector.file, files.get(connector.file).abs, reporter);
    }
  }
  // MCP 贡献
  if (Array.isArray(contributions.mcp)) {
    for (const mcp of contributions.mcp) {
      if (!mcp || typeof mcp !== 'object') continue;
      if (mcp.kind === 'mcpb' && typeof mcp.file === 'string' && isSafeRelPath(mcp.file)) {
        if (!requireFile(mcp.file, 'plugin.files-path', 'MCPB 包')) continue;
        await checkMcpb(mcp.file, files.get(mcp.file).abs, reporter);
      }
    }
  }
  // runtime
  if (
    manifest.runtime &&
    typeof manifest.runtime.entry === 'string' &&
    isSafeRelPath(manifest.runtime.entry)
  ) {
    requireFile(manifest.runtime.entry, 'plugin.files-path', 'runtime 入口');
  }
  // 源码行数（打包后服务端会拒绝）
  for (const [rel, info] of files) {
    if (!isPluginTextSourceFile(rel) || info.size > 8 * 1024 * 1024) continue;
    try {
      const content = await readFile(info.abs, 'utf8');
      const lines = Math.max(
        (content.match(/\n/g)?.length ?? 0) +
          (content.length > 0 && !content.endsWith('\n') ? 1 : 0),
        content.split(/\r\n|\r|\n/).length - (content.endsWith('\n') || content === '' ? 1 : 0),
      );
      if (lines > SOURCE_MAX_LINES) {
        reporter.warn(
          'plugin.source-lines',
          `源码文件超过 ${SOURCE_MAX_LINES} 行（投稿打包会被服务端拒绝）：${rel}（${lines} 行）`,
          {
            subject: rel,
          },
        );
      }
    } catch {
      // ignore
    }
  }

  return finish({ ...summary, usagePresent: result.usagePresent, hasRuntime: result.hasRuntime });
}

/**
 * 在指定目录生成最小插件骨架（plugin.json + README.md + NOTICE.md + icon.svg + 示例技能）。
 * @param {{ directory: string, id?: string, name?: string, description?: string, force?: boolean }} input
 */
export async function initPluginDirectory(input) {
  const directory = text(input.directory);
  if (directory === '' || !path.isAbsolute(directory)) {
    throw new ToolError('INVALID_INPUT', 'directory 必须是目标目录的本机绝对路径。');
  }
  const dir = path.resolve(directory);
  const base = path.basename(dir) || 'my-plugin';
  let id = text(input.id);
  if (id === '') {
    const slug =
      base
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .slice(0, 60) || 'my-plugin';
    id = `io.github.your-name/${slug}`;
  }
  if (!isValidPluginId(id)) {
    throw new ToolError(
      'INVALID_INPUT',
      `插件 id 不合法：${id}（应为 <namespace>/<name>，如 io.github.alice/doc-tools）。`,
    );
  }
  if (isReservedNamespace(id)) {
    throw new ToolError(
      'INVALID_INPUT',
      `插件 id 的命名空间是保留的（com.kepcup / local.kepcup 仅内置插件可用）：${id}`,
    );
  }
  const name = text(input.name) || base;
  if (runeLength(name) > 100) {
    throw new ToolError('INVALID_INPUT', '插件名称不能超过 100 字符。');
  }
  const description = text(input.description) || 'TODO：一句话说明这个插件能做什么。';
  if (runeLength(description) > 1000) {
    throw new ToolError('INVALID_INPUT', '插件描述不能超过 1000 字符。');
  }
  let exists = false;
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink())
      throw new ToolError('INVALID_INPUT', `目标路径不能是符号链接：${dir}`);
    if (!info.isDirectory()) throw new ToolError('INVALID_INPUT', `目标路径不是目录：${dir}`);
    exists = true;
    if (input.force !== true) {
      const existing = await readdir(dir);
      if (existing.length > 0) {
        throw new ToolError(
          'DIRECTORY_NOT_EMPTY',
          `目标目录不是空的：${dir}。确认要写入请传 force=true。`,
        );
      }
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (error?.code !== 'ENOENT') {
      throw new ToolError(
        'INVALID_INPUT',
        `无法读取目标目录：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!exists) await mkdir(dir, { recursive: true });

  const manifest = {
    format_version: 1,
    id,
    name,
    icon: 'icon.svg',
    version: '0.1.0',
    description,
    usage: '启用即可使用：添加到 Bot 后，Bot 会在匹配的任务里自动加载该技能，无需再连接账号。',
    engines: { kepcup: '>=0.6.14' },
    config: {
      fields: [
        {
          key: 'greetingPrefix',
          type: 'string',
          title: 'Greeting prefix',
          description: '示例配置字段（显示在插件卡「设置」里）；可按需修改或删除。',
        },
      ],
    },
    contributions: { skills: [{ dir: 'skills/hello' }] },
  };
  const skillDir = path.join(dir, 'skills', 'hello');
  /**
   * 检查写入路径的每一段：已存在的符号链接（含中间目录）一律拒绝，
   * 防止 force 模式下预置的 symlink 把骨架内容写到目录外。
   * @param {string} relative
   */
  const assertWritableTarget = async (relative) => {
    const parts = relative.split('/');
    let current = dir;
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index]);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw new ToolError(
          'INVALID_INPUT',
          `无法检查写入目标：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (info.isSymbolicLink()) {
        throw new ToolError('INVALID_INPUT', `目标路径包含符号链接，已拒绝写入：${current}`);
      }
      if (index < parts.length - 1 && !info.isDirectory()) {
        throw new ToolError('INVALID_INPUT', `目标路径组件不是目录：${current}`);
      }
    }
  };
  const files = ['plugin.json', 'README.md', 'NOTICE.md', 'icon.svg', 'skills/hello/SKILL.md'];
  // 写入前先检查全部目标路径：任何一个已存在符号链接就整体拒绝，不做部分写入。
  await assertWritableTarget('skills/hello');
  for (const relative of files) await assertWritableTarget(relative);
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(dir, 'README.md'), readmeSkeleton());
  await writeFile(path.join(dir, 'NOTICE.md'), NOTICE_SKELETON);
  await writeFile(path.join(dir, 'icon.svg'), ICON_SVG);
  await writeFile(path.join(skillDir, 'SKILL.md'), SKILL_MD);
  return {
    ok: true,
    directory: dir,
    id,
    name,
    files,
    next: [
      '编辑 plugin.json 与贡献内容（技能目录 / 连接 / 工具 / 能力模型等）',
      '调用 validate_plugin 校验目录（或仓库内 kepcup-app validate）直到 0 error',
      '用 kepcup-app pack 打包成 .kepcup 后调用 check_plugin_package 预检',
      '让用户确认后提交投稿',
    ],
  };
}
