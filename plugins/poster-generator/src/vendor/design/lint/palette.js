/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/lint/palette.ts; TS stripped by esbuild. Do not edit by hand. */
import { parseCssColor } from "./contrast.js";
function splitValueTokens(value) {
  const out = [];
  let cur = "";
  let depth = 0;
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(ch)) {
      if (cur !== "") out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur !== "") out.push(cur);
  return out;
}
function splitTopLevel(value, delim) {
  const out = [];
  let cur = "";
  let depth = 0;
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && ch === delim) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}
function extractColors(value) {
  const out = [];
  for (const token of splitValueTokens(value)) {
    if (/^(linear|radial|conic|repeating-linear|repeating-radial|repeating-conic)-gradient\(/i.test(token)) continue;
    const c = parseCssColor(token);
    if (c) out.push(c);
  }
  return out;
}
function gradientStops(value) {
  const out = [];
  const re = /(repeating-)?(linear|radial|conic)-gradient\(/gi;
  let m;
  while (m = re.exec(value)) {
    const kind = m[2].toLowerCase();
    let depth = 0;
    let end = -1;
    for (let i = m.index + m[0].length - 1; i < value.length; i++) {
      if (value[i] === "(") depth++;
      else if (value[i] === ")") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    const inner = value.slice(m.index + m[0].length, end);
    const stops = [];
    for (const arg of splitTopLevel(inner, ",")) {
      for (const token of splitValueTokens(arg)) {
        const c = parseCssColor(token);
        if (c) {
          stops.push(c);
          break;
        }
      }
    }
    out.push({ kind, stops });
    re.lastIndex = end;
  }
  return out;
}
function hueBucket(h) {
  const hue = (h % 360 + 360) % 360;
  if (hue < 15) return "red";
  if (hue < 40) return "orange";
  if (hue < 70) return "yellow";
  if (hue < 165) return "green";
  if (hue < 200) return "cyan";
  if (hue < 255) return "blue";
  if (hue < 300) return "purple";
  if (hue < 345) return "pink";
  return "red";
}
function rgbToHsl({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d * 60;
  else if (max === gn) h = (2 + (bn - rn) / d) * 60;
  else h = (4 + (rn - gn) / d) * 60;
  return { h: (h % 360 + 360) % 360, s, l };
}
function isPureBlackWhite(c) {
  const key = rgbKey(c);
  return key === "0,0,0" || key === "255,255,255";
}
function rgbKey(c) {
  return `${c.r},${c.g},${c.b}`;
}
function isAiTasteGradient(g) {
  const colored = g.stops.filter((s) => s.a >= 0.15).map((s) => ({ ...rgbToHsl(s), rgb: s })).filter((x) => x.s >= 0.2);
  const hasPurple = colored.some((x) => hueBucket(x.h) === "purple");
  const hasBlue = colored.some((x) => hueBucket(x.h) === "blue");
  const hasPink = colored.some((x) => hueBucket(x.h) === "pink");
  const hasCyan = colored.some((x) => hueBucket(x.h) === "cyan");
  const hasDark = colored.some((x) => x.l <= 0.16);
  return hasPurple && hasBlue || hasPurple && hasPink || hasCyan && hasDark;
}
function hasColorGlowStop(g) {
  if (g.kind !== "radial") return false;
  const colored = g.stops.some((s) => {
    const { s: sat, l } = rgbToHsl(s);
    return sat >= 0.25 && l >= 0.1 && l <= 0.9 && !isPureBlackWhite(s);
  });
  const fades = g.stops.some((s) => s.a <= 0.35);
  return colored && fades;
}
export {
  extractColors,
  gradientStops,
  hasColorGlowStop,
  isAiTasteGradient,
  isPureBlackWhite,
  rgbKey,
  splitTopLevel,
  splitValueTokens
};
