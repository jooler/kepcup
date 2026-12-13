/** Local poster files: PNG + self-contained HTML + a JSON sidecar, one folder. */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileStamp, formatLocalTime, slugify } from './text.js';

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function uniqueId(title, now) {
  const rand = createHash('sha1')
    .update(`${title}|${now}|${process.pid}|${Math.random()}`)
    .digest('hex')
    .slice(0, 6);
  return `poster-${fileStamp(now)}-${rand}`;
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write the PNG and HTML, then the sidecar. Sidecar written last so a
 * half-finished save is never listed.
 */
export async function savePoster(input) {
  const now = Date.now();
  const dir = await ensureDir(input.outputDir);
  const id = uniqueId(input.title, now);
  const slug = slugify(input.title);
  const base = `${slug}-${fileStamp(now)}`;
  let pngPath = path.join(dir, `${base}.png`);
  if (await exists(pngPath)) pngPath = path.join(dir, `${base}-${id.slice(-4)}.png`);
  const htmlPath = pngPath.replace(/\.png$/i, '.html');
  const metaPath = `${pngPath}.json`;

  const tmpPng = `${pngPath}.tmp`;
  const tmpHtml = `${htmlPath}.tmp`;
  await writeFile(tmpPng, input.png, { mode: 0o600 });
  if (typeof input.html === 'string' && input.html !== '') {
    await writeFile(tmpHtml, input.html, { mode: 0o600 });
  }
  await rename(tmpPng, pngPath);
  if (await exists(tmpHtml)) await rename(tmpHtml, htmlPath);

  const meta = {
    id,
    title: input.title,
    direction: input.direction ?? null,
    directionName: input.directionName ?? null,
    preset: input.preset ?? null,
    width: input.width,
    height: input.height,
    pixelWidth: input.pixelWidth ?? input.width * (input.scale ?? 1),
    pixelHeight: input.pixelHeight ?? input.height * (input.scale ?? 1),
    scale: input.scale ?? 1,
    createdAt: now,
    createdAtText: formatLocalTime(now),
    png: pngPath,
    html: (await exists(htmlPath)) ? htmlPath : null,
    htmlSelfContained: input.htmlSelfContained === true,
    htmlFonts: input.htmlFonts ?? [],
    htmlBytes: input.htmlBytes ?? null,
    warnings: input.warnings ?? [],
    renderer: input.renderer ?? null,
  };
  const tmpMeta = `${metaPath}.tmp`;
  await writeFile(tmpMeta, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  await rename(tmpMeta, metaPath);
  return meta;
}

function metaOf(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    if (typeof parsed.png !== 'string' || typeof parsed.id !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function listPosters(dir, limit = 20) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const metas = [];
  for (const name of names) {
    if (!name.endsWith('.png.json')) continue;
    try {
      const raw = await readFile(path.join(dir, name), 'utf8');
      const meta = metaOf(raw);
      if (meta === null) continue;
      metas.push(meta);
    } catch {
      // skip unreadable sidecar
    }
  }
  metas.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const sliced = metas.slice(0, Math.max(1, Math.min(10_000, limit)));
  const out = [];
  for (const meta of sliced) {
    out.push({
      id: meta.id,
      title: meta.title,
      direction: meta.direction,
      directionName: meta.directionName,
      preset: meta.preset,
      width: meta.width,
      height: meta.height,
      createdAtText: meta.createdAtText,
      png: meta.png,
      html: meta.html,
    });
  }
  return out;
}

function insideDir(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Find by id, file name, or an absolute PNG path inside the poster directory. */
export async function findPoster(dir, idOrPath) {
  const wanted = typeof idOrPath === 'string' ? idOrPath.trim() : '';
  if (wanted === '') return null;
  if (path.isAbsolute(wanted) || wanted.endsWith('.png') || wanted.endsWith('.html')) {
    // Paths must resolve inside the Bot output directory. This prevents a
    // prompt-injected call from reading screenshots/photos elsewhere on disk.
    const dirReal = await realpath(path.resolve(dir)).catch(() => null);
    if (dirReal === null) return null;
    const candidate = path.isAbsolute(wanted) ? wanted : path.join(dirReal, wanted);
    const absolute = path.resolve(candidate);
    const pngCandidate = absolute.endsWith('.html')
      ? `${absolute.slice(0, -5)}.png`
      : absolute;
    const png = await realpath(pngCandidate).catch(() => null);
    if (png === null || !insideDir(dirReal, png)) return null;
    const info = await stat(png).catch(() => null);
    if (info === null || !info.isFile() || info.size > 30 * 1024 * 1024) return null;

    const htmlCandidate = absolute.endsWith('.html')
      ? absolute
      : png.replace(/\.png$/i, '.html');
    const htmlReal = await realpath(htmlCandidate).catch(() => null);
    const html = htmlReal !== null && insideDir(dirReal, htmlReal) ? htmlReal : null;

    const metaPath = `${png}.json`;
    let meta;
    try {
      meta = metaOf(await readFile(metaPath, 'utf8'));
    } catch {
      meta = null;
    }
    return {
      id: meta?.id ?? path.basename(png, '.png'),
      title: meta?.title ?? path.basename(png, '.png'),
      png,
      html,
      width: meta?.width,
      height: meta?.height,
      createdAtText: meta?.createdAtText,
    };
  }
  const list = await listPosters(dir, 10_000);
  const key = wanted.toLowerCase();
  const hit =
    list.find((m) => m.id.toLowerCase() === key) ??
    list.find((m) => path.basename(m.png, '.png').toLowerCase() === key) ??
    list.find((m) => path.basename(m.png, '.png').toLowerCase().includes(key));
  return hit ?? null;
}

export async function readPng(file) {
  const info = await stat(file);
  if (!info.isFile() || info.size <= 0 || info.size > 30 * 1024 * 1024) return null;
  const bytes = await readFile(file);
  if (
    bytes.length < 24 ||
    bytes[0] !== 0x89 ||
    bytes.subarray(1, 4).toString('ascii') !== 'PNG' ||
    bytes.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    return null;
  }
  return bytes;
}
