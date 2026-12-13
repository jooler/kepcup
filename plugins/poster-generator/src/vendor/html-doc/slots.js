/* Vendored from poster_generator@3519ec1 packages/html-doc/src/slots.ts; TS stripped by esbuild. Do not edit by hand. */
import { parseDocument } from "./parse.js";
import { getAttr, walkElements } from "./tree.js";
import { parseDeclarations } from "./css.js";
import { SLOT_PATTERN } from "./whitelists.js";
const TEXT_LABELS = ["\u4E3B\u6807\u9898", "\u526F\u6807\u9898", "\u6B63\u6587"];
const CN_ORDINALS = ["\u4E00", "\u4E8C", "\u4E09", "\u56DB", "\u4E94", "\u516D", "\u4E03", "\u516B", "\u4E5D", "\u5341"];
function fontSizeOf(el) {
  const style = getAttr(el, "style");
  if (!style) return 0;
  const decl = parseDeclarations(style).find((d) => d.prop.toLowerCase() === "font-size");
  const m = decl ? /^-?\d+(?:\.\d+)?/.exec(decl.value.trim()) : null;
  return m ? Number.parseFloat(m[0]) : 0;
}
function deriveSlots(html) {
  const root = parseDocument(html);
  const candidates = [];
  const textEls = [];
  walkElements(root, (el) => {
    const type = getAttr(el, "data-el-type");
    if (type !== "text" && type !== "image") return;
    if (!getAttr(el, "data-el-id")) return;
    candidates.push({ el, type });
    if (type === "text") textEls.push({ el, size: fontSizeOf(el) });
  });
  const textRank = /* @__PURE__ */ new Map();
  [...textEls].sort((a, b) => b.size - a.size).forEach(({ el }, i) => {
    textRank.set(el, i);
  });
  const slots = [];
  const usedKeys = /* @__PURE__ */ new Set();
  let nextKey = 1;
  let imageCount = 0;
  for (const { el, type } of candidates) {
    const elId = getAttr(el, "data-el-id");
    const annotated = getAttr(el, "data-slot");
    if (annotated && SLOT_PATTERN.test(annotated) && !usedKeys.has(annotated)) {
      usedKeys.add(annotated);
      slots.push({
        elId,
        key: annotated,
        // label 沿用注解：data-name（02 §2 meta 样例即 key=data-slot ↔ label=data-name），
        // 缺省/空串用注解值
        label: getAttr(el, "data-name") || annotated,
        type
      });
      continue;
    }
    let label;
    if (type === "text") {
      const rank = textRank.get(el);
      label = rank < TEXT_LABELS.length ? TEXT_LABELS[rank] : `\u8F85\u6587${rank - TEXT_LABELS.length + 1}`;
    } else {
      label = imageCount === 0 ? "\u914D\u56FE" : imageCount < CN_ORDINALS.length ? `\u914D\u56FE${CN_ORDINALS[imageCount]}` : `\u914D\u56FE${imageCount + 1}`;
      imageCount++;
    }
    const key = `slot${nextKey++}`;
    usedKeys.add(key);
    slots.push({ elId, key, label, type });
  }
  return slots;
}
export {
  deriveSlots
};
