/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/lint/contrast.ts; TS stripped by esbuild. Do not edit by hand. */
const NAMED = {
  black: "#000000",
  white: "#ffffff",
  red: "#ff0000",
  green: "#008000",
  blue: "#0000ff",
  yellow: "#ffff00",
  orange: "#ffa500",
  purple: "#800080",
  pink: "#ffc0cb",
  gray: "#808080",
  grey: "#808080",
  silver: "#c0c0c0",
  gold: "#ffd700",
  navy: "#000080",
  teal: "#008080",
  maroon: "#800000"
};
function clamp255(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}
function parseHex(token) {
  const m = /^#([0-9a-f]{3,8})$/i.exec(token);
  if (!m) return null;
  const h = m[1];
  if (h.length === 3 || h.length === 4) {
    const [a2, b2, c, d] = [...h].map((x) => parseInt(x + x, 16));
    return { r: a2, g: b2, b: c, a: h.length === 4 ? d / 255 : 1 };
  }
  if (h.length !== 6 && h.length !== 8) return null;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}
function hslToRgb(h, s, l) {
  const hue = (h % 360 + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const lig = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(hue / 60 % 2 - 1));
  const m = lig - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return { r: clamp255((r + m) * 255), g: clamp255((g + m) * 255), b: clamp255((b + m) * 255) };
}
function parseCssColor(raw) {
  const token = raw.trim().toLowerCase();
  if (token === "" || token === "currentcolor") return null;
  if (token === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (token.startsWith("#")) return parseHex(token);
  if (NAMED[token]) return parseHex(NAMED[token]);
  const fn = /^([a-z]+)\(([^)]*)\)$/.exec(token);
  if (!fn) return null;
  const name = fn[1];
  const nums = (fn[2].match(/-?(?:\d+\.?\d*|\.\d+)%?/g) ?? []).map((s) => {
    if (s.endsWith("%")) return { v: parseFloat(s), pct: true };
    return { v: parseFloat(s), pct: false };
  });
  if (nums.length < 3) return null;
  const alpha = nums.length >= 4 ? nums[3].pct ? nums[3].v / 100 : nums[3].v : 1;
  const a = Math.max(0, Math.min(1, alpha));
  if (name === "rgb" || name === "rgba") {
    const ch = (i) => {
      const { v, pct } = nums[i];
      return clamp255(pct ? v / 100 * 255 : v);
    };
    return { r: ch(0), g: ch(1), b: ch(2), a };
  }
  if (name === "hsl" || name === "hsla") {
    const h = nums[0].pct ? nums[0].v / 100 * 360 : nums[0].v;
    const s = nums[1].pct ? nums[1].v / 100 : nums[1].v;
    const l = nums[2].pct ? nums[2].v / 100 : nums[2].v;
    const { r, g, b } = hslToRgb(h, s, l);
    return { r, g, b, a };
  }
  return null;
}
function luminance({ r, g, b }) {
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrastRatio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}
function composite(fg, bg) {
  const outA = fg.a + bg.a * (1 - fg.a);
  if (outA === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (f, b) => Math.round((f * fg.a + b * bg.a * (1 - fg.a)) / outA);
  return { r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b), a: outA };
}
function isOpaque(c) {
  return c.a >= 0.999;
}
export {
  composite,
  contrastRatio,
  isOpaque,
  luminance,
  parseCssColor
};
