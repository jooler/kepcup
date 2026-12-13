/** Small text / formatting helpers shared by the tools. */

export function text(value) {
  return typeof value === 'string' ? value : '';
}

export function clampText(value, max) {
  const s = text(value);
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function slugify(value, fallback = 'poster') {
  const raw = text(value).trim();
  const cleaned = raw
    .replace(/./gsu, (ch) => {
      const code = ch.codePointAt(0);
      return code <= 0x1f || code === 0x7f ? '' : ch;
    })
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return (cleaned === '' ? fallback : cleaned).slice(0, 48);
}

export function formatLocalTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fileStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function byteLength(value) {
  return Buffer.byteLength(text(value), 'utf8');
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function oneLine(value, max = 200) {
  return clampText(text(value).replace(/\s+/g, ' ').trim(), max);
}

export function parseJson(value, fallback = null) {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function expandHome(value, home) {
  const s = text(value).trim();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return `${home}${s.slice(1)}`;
  return s;
}
