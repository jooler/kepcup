/* Vendored from poster_generator@3519ec1 packages/html-doc/src/sanitize.ts; TS stripped by esbuild. Do not edit by hand. */
import {
  ANNOTATION_ATTRS,
  CSS_PROPERTY_SET,
  DANGEROUS_TAGS,
  GLOBAL_ATTRS,
  HTML_TAGS,
  isAllowedFontCssHref,
  SVG_ATTRS,
  SVG_TAGS,
  TAG_ATTRS,
  DEFAULT_FONT_CSS_HOSTS,
  PG_CLASS_PATTERN
} from "./whitelists.js";
import { formatCssValue, parseDeclarations, serializeDeclarations } from "./css.js";
const IMG_SRC_SAFE = /^(asset:\/\/|data:image\/|#)/i;
function isRelativeSrc(value) {
  if (value.startsWith("//")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  return true;
}
function sanitizeDocument(root, opts = {}) {
  const hosts = opts.fontCssHosts ?? DEFAULT_FONT_CSS_HOSTS;
  const notes = [];
  const filterElement = (el) => {
    const tag = el.tagName;
    if (DANGEROUS_TAGS.has(tag)) {
      notes.push({ kind: "tag", detail: `<${tag}> \u8FDE\u540C\u5185\u5BB9\u5220\u9664` });
      return [];
    }
    if (!HTML_TAGS.has(tag) && !SVG_TAGS.has(tag)) {
      notes.push({ kind: "tag", detail: `<${tag}> \u4E0D\u5728\u767D\u540D\u5355\uFF0C\u5DF2\u89E3\u5305\u4FDD\u7559\u5185\u5BB9` });
      return filterChildren(el.children);
    }
    if (tag === "link") {
      const rel = el.attributes.find((a) => a.key === "rel")?.value.toLowerCase();
      const href = el.attributes.find((a) => a.key === "href")?.value ?? "";
      if (rel !== "stylesheet" || !isAllowedFontCssHref(href, hosts)) {
        notes.push({
          kind: "link",
          detail: `<link href="${href.slice(0, 80)}"> \u975E\u767D\u540D\u5355\u5B57\u4F53 CSS\uFF0C\u5DF2\u5220\u9664`
        });
        return [];
      }
    }
    const el2 = { ...el, attributes: [], children: el.children };
    const allowed = /* @__PURE__ */ new Set([
      ...GLOBAL_ATTRS,
      ...ANNOTATION_ATTRS,
      ...TAG_ATTRS[tag] ?? []
    ]);
    if (SVG_TAGS.has(tag)) for (const a of SVG_ATTRS) allowed.add(a);
    for (const attr of el.attributes) {
      const key = attr.key;
      if (key === "style") {
        const css = sanitizeStyle(attr.value, notes);
        if (css !== null) el2.attributes.push({ key: "style", value: css });
        continue;
      }
      if (key === "class") {
        const tokens = attr.value.split(/\s+/).filter((t) => t !== "");
        const kept = tokens.filter((t) => PG_CLASS_PATTERN.test(t));
        if (kept.length !== tokens.length) {
          notes.push({ kind: "class", detail: `class \u4EC5\u4FDD\u7559 pg-* \u6807\u8BB0\uFF1A${attr.value}` });
        }
        if (kept.length > 0) el2.attributes.push({ key: "class", value: kept.join(" ") });
        continue;
      }
      if (key === "src" && tag === "img") {
        const v = attr.value.trim();
        if (IMG_SRC_SAFE.test(v) || isRelativeSrc(v)) {
          el2.attributes.push({ key, value: v });
        } else {
          notes.push({ kind: "src", detail: `img src \u62D2\u7EDD\u8FDC\u7A0B/\u5371\u9669\u5F15\u7528\uFF1A${v.slice(0, 60)}` });
        }
        continue;
      }
      if (/^on/i.test(key)) {
        notes.push({ kind: "attr", detail: `\u4E8B\u4EF6\u5C5E\u6027 ${key} \u5DF2\u5265\u9664` });
        continue;
      }
      if (!allowed.has(key)) {
        notes.push({ kind: "attr", detail: `\u5C5E\u6027 ${key} \u4E0D\u5728\u767D\u540D\u5355\uFF0C\u5DF2\u5265\u9664` });
        continue;
      }
      el2.attributes.push({ key, value: attr.value });
    }
    el2.children = filterChildren(el2.children);
    return [el2];
  };
  const filterNode = (node) => {
    if (node.type === "comment") return [];
    if (node.type === "element") return filterElement(node);
    return [node];
  };
  const filterChildren = (nodes) => nodes.flatMap(filterNode);
  return { root: { type: "root", children: filterChildren(root.children) }, notes };
}
function sanitizeStyle(raw, notes) {
  const decls = parseDeclarations(raw);
  const kept = [];
  for (const { prop: rawProp, value } of decls) {
    const prop = rawProp.toLowerCase();
    if (!CSS_PROPERTY_SET.has(prop)) {
      notes.push({ kind: "css", detail: `CSS \u5C5E\u6027 ${prop} \u4E0D\u5728\u767D\u540D\u5355\uFF0C\u5DF2\u5265\u9664` });
      continue;
    }
    const cssNotes = [];
    const formatted = formatCssValue(prop, value, cssNotes);
    for (const n of cssNotes) {
      notes.push({ kind: "css", detail: `${prop}: ${n.detail}` });
    }
    if (formatted === null) continue;
    kept.push({ prop, value: formatted });
  }
  if (kept.length === 0) return null;
  return serializeDeclarations(kept);
}
export {
  sanitizeDocument
};
