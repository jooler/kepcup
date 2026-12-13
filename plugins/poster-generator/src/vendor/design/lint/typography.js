/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/lint/typography.ts; TS stripped by esbuild. Do not edit by hand. */
import { firstFontFamily, getAttr, parseDeclarations } from "../../html-doc/index.js";
function textStats(el) {
  const decls = parseDeclarations(getAttr(el, "style") ?? "");
  const find = (prop) => decls.find((d) => d.prop.toLowerCase() === prop)?.value;
  const sizeRaw = find("font-size");
  const sizeM = /^(-?[\d.]+)px$/i.exec(sizeRaw ?? "");
  const spacingRaw = find("letter-spacing");
  const spacingM = /^(-?[\d.]+)(px)?$/i.exec(spacingRaw ?? "");
  const weightRaw = find("font-weight");
  const weight = weightRaw === "bold" ? 700 : weightRaw === "normal" || !weightRaw ? 400 : Number(weightRaw) || 400;
  const lhRaw = find("line-height");
  const lhUnitless = /^[\d.]+$/.exec(lhRaw ?? "");
  const lhPx = /^([\d.]+)px$/i.exec(lhRaw ?? "");
  return {
    el,
    elId: getAttr(el, "data-el-id"),
    text: elementText(el),
    family: (() => {
      const v = find("font-family");
      return v ? firstFontFamily(v) : void 0;
    })(),
    weight: Math.max(100, Math.min(1e3, weight)),
    sizePx: sizeM ? parseFloat(sizeM[1]) : void 0,
    spacingPx: spacingM ? parseFloat(spacingM[1]) : void 0,
    lineHeight: lhUnitless ? { kind: "unitless", v: parseFloat(lhUnitless[1]) } : lhPx ? { kind: "px", v: parseFloat(lhPx[1]) } : void 0
  };
}
function elementText(el) {
  let out = "";
  const visit = (node) => {
    if (node.type === "text") out += node.value;
    else if (node.type === "element") node.children.forEach(visit);
  };
  el.children.forEach(visit);
  return out;
}
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2B00}-\u{2B5F}]/u;
function containsEmoji(text) {
  return EMOJI_RE.test(text);
}
export {
  containsEmoji,
  elementText,
  textStats
};
