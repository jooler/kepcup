/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/lint/layout.ts; TS stripped by esbuild. Do not edit by hand. */
import { getAttr, parseDeclarations } from "../../html-doc/index.js";
function resolveLen(value, full) {
  if (value === void 0) return void 0;
  const m = /^(-?[\d.]+)(px|%)?$/i.exec(value.trim());
  if (!m) return void 0;
  const n = parseFloat(m[1]);
  if (m[2]?.toLowerCase() === "%") return full === void 0 ? void 0 : n / 100 * full;
  return n;
}
function declOf(el, prop) {
  return parseDeclarations(getAttr(el, "style") ?? "").find((d) => d.prop.toLowerCase() === prop)?.value;
}
function elementBox(el, stageW, stageH) {
  const width = resolveLen(declOf(el, "width"), stageW);
  const height = resolveLen(declOf(el, "height"), stageH);
  const leftDecl = declOf(el, "left");
  const rightDecl = declOf(el, "right");
  const topDecl = declOf(el, "top");
  const bottomDecl = declOf(el, "bottom");
  let left = resolveLen(leftDecl, stageW);
  if (left === void 0 && rightDecl !== void 0 && width !== void 0) {
    const right = resolveLen(rightDecl, stageW);
    if (right !== void 0) left = stageW - right - width;
  }
  let top = resolveLen(topDecl, stageH);
  if (top === void 0 && bottomDecl !== void 0 && height !== void 0) {
    const bottom = resolveLen(bottomDecl, stageH);
    if (bottom !== void 0) top = stageH - bottom - height;
  }
  return { left, top, width, height, heightExplicit: height !== void 0 };
}
function estimateTextHeight(stats, box) {
  if (box.heightExplicit) return box.height;
  const size = stats.sizePx;
  if (size === void 0 || box.width === void 0) return void 0;
  const lines = stats.text.split("\n").map((seg) => {
    let w = 0;
    for (const ch of seg) w += ch.charCodeAt(0) > 11903 ? size : size * 0.55;
    return Math.max(1, Math.ceil(w / Math.max(box.width, 1)));
  }).reduce((a, b) => a + b, 0);
  const lh = stats.lineHeight === void 0 ? 1.4 : stats.lineHeight.kind === "unitless" ? stats.lineHeight.v : stats.lineHeight.v / size;
  return lines * size * lh;
}
function rectsOverlap(a, b) {
  return a.left < b.left + b.width - 1 && a.left + a.width > b.left + 1 && a.top < b.top + b.height - 1 && a.top + a.height > b.top + 1;
}
function isCardLike(el, stageW, stageH) {
  const decls = parseDeclarations(getAttr(el, "style") ?? "");
  const props = new Set(decls.map((d) => d.prop.toLowerCase()));
  const hasSurface = props.has("background-color") || props.has("border") || props.has("border-color") || props.has("background") && decls.filter((d) => d.prop.toLowerCase() === "background").some((d) => !/-gradient\(/i.test(d.value));
  if (!hasSurface) return false;
  const box = elementBox(el, stageW, stageH);
  return box.width !== void 0 && box.heightExplicit;
}
export {
  elementBox,
  estimateTextHeight,
  isCardLike,
  rectsOverlap,
  resolveLen
};
