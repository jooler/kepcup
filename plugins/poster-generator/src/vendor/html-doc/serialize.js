/* Vendored from poster_generator@3519ec1 packages/html-doc/src/serialize.ts; TS stripped by esbuild. Do not edit by hand. */
import { compareAttrKeys } from "./whitelists.js";
import { VOID_TAGS, SVG_TAGS } from "./whitelists.js";
const INDENT = "  ";
const BARE_ATTRS = /* @__PURE__ */ new Set(["data-stage"]);
function escapeText(s) {
  return s.replace(/[&<>]/g, (c) => c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;");
}
function escapeAttr(s) {
  return s.replace(
    /[&<>"]/g,
    (c) => c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"
  );
}
function serializeAttrs(el) {
  const attrs = [...el.attributes].sort((a, b) => compareAttrKeys(a.key, b.key));
  let out = "";
  for (const { key, value } of attrs) {
    if (value === "" && BARE_ATTRS.has(key)) {
      out += ` ${key}`;
    } else {
      out += ` ${key}="${escapeAttr(value)}"`;
    }
  }
  return out;
}
function isWhitespaceOnly(node) {
  return node.type === "text" && node.value.trim() === "";
}
function renderInline(node, inSvg) {
  if (node.type === "text") return escapeText(node.value);
  if (node.type !== "element") return "";
  const svg = inSvg || SVG_TAGS.has(node.tagName);
  const open = `<${node.tagName}${serializeAttrs(node)}>`;
  if (VOID_TAGS.has(node.tagName)) return open;
  if (svg && node.children.length === 0) return `<${node.tagName}${serializeAttrs(node)} />`;
  return `${open}${node.children.map((c) => renderInline(c, svg)).join("")}</${node.tagName}>`;
}
function renderNode(node, depth, inSvg) {
  switch (node.type) {
    case "doctype":
      return "<!doctype html>";
    case "text":
      return escapeText(node.value);
    case "comment":
      return "";
    // 注释一律不进规范形态
    case "root":
      return node.children.map((c) => renderNode(c, depth, inSvg)).filter((s) => s !== "").join("\n");
    case "element": {
      const tag = node.tagName;
      const svg = inSvg || SVG_TAGS.has(tag);
      const open = `<${tag}${serializeAttrs(node)}>`;
      if (VOID_TAGS.has(tag)) {
        return `${INDENT.repeat(depth)}${open}`;
      }
      const children = node.children;
      if (svg && children.length === 0) {
        return `${INDENT.repeat(depth)}<${tag}${serializeAttrs(node)} />`;
      }
      const textOnly = children.every((c) => c.type === "text");
      const isTextEl = node.attributes.some((a) => a.key === "data-el-type" && a.value === "text");
      if (textOnly || isTextEl) {
        return `${INDENT.repeat(depth)}${open}${children.map((c) => renderInline(c, svg)).join("")}</${tag}>`;
      }
      const lines = [];
      for (const child of children) {
        if (isWhitespaceOnly(child)) continue;
        const rendered = renderNode(child, depth + 1, svg);
        if (rendered === "") continue;
        lines.push(INDENT.repeat(depth + 1) + rendered.trimStart());
      }
      return `${INDENT.repeat(depth)}${open}
${lines.join("\n")}
${INDENT.repeat(depth)}</${tag}>`;
    }
  }
}
function serializeDocument(root) {
  return `${renderNode(root, 0, false)}
`;
}
export {
  serializeDocument
};
