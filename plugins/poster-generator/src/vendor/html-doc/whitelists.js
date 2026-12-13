/* Vendored from poster_generator@3519ec1 packages/html-doc/src/whitelists.ts; TS stripped by esbuild. Do not edit by hand. */
const DOC_VERSION = 1;
const EL_TYPES = ["text", "image", "shape", "group", "decor"];
const EL_ID_PATTERN = /^[a-z0-9_]{2,24}$/;
const SLOT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const SIZE_PRESETS = {
  "wechat-cover": { width: 900, height: 383 },
  "xhs-note": { width: 1242, height: 1660 },
  "xhs-vertical": { width: 1080, height: 1440 },
  "square-1080": { width: 1080, height: 1080 },
  // 4:3（1200×900）：发布封面等横向 4:3 场景（2026-12-10 合作方 API 新增）
  "classic-4-3": { width: 1200, height: 900 },
  "video-cover": { width: 1920, height: 1080 }
};
const MAX_ASSETS_PER_DOC = 30;
const DEFAULT_FONT_CSS_HOSTS = [];
function isAllowedFontCssHref(href, hosts) {
  if (href.startsWith("/fonts/")) return true;
  const m = /^https?:\/\/([^/?#]+)/i.exec(href);
  if (!m) return false;
  const host = m[1].toLowerCase();
  return hosts.some((h) => host === h.toLowerCase() || host.endsWith(`.${h.toLowerCase()}`));
}
const FALLBACK_FONT_FAMILY = "sans-serif";
const HTML_TAGS = /* @__PURE__ */ new Set([
  // 文档骨架
  "html",
  "head",
  "body",
  "title",
  "meta",
  "link",
  // 容器与文本
  "div",
  "span",
  "p",
  "br",
  "img",
  // 受限内联标记（v1 仅用于 text 元素内的静态排版，v2 开放富文本语义）
  "b",
  "i",
  "u",
  "s"
]);
const VOID_TAGS = /* @__PURE__ */ new Set(["meta", "link", "img", "br"]);
const SVG_TAGS = /* @__PURE__ */ new Set([
  "svg",
  "defs",
  "g",
  "circle",
  "ellipse",
  "line",
  "path",
  "polygon",
  "polyline",
  "rect",
  "linearGradient",
  "radialGradient",
  "stop"
]);
const DANGEROUS_TAGS = /* @__PURE__ */ new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "base",
  "noscript",
  "template",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "option",
  "audio",
  "video",
  "source",
  "track",
  "canvas",
  "frame",
  "frameset",
  "dialog",
  "slot",
  "math"
]);
const ANNOTATION_ATTRS = [
  "data-el-id",
  "data-el-type",
  "data-name",
  "data-slot",
  "data-hidden",
  "data-locked"
];
const GLOBAL_ATTRS = [
  "class",
  // 仅保留 pg-* 内部标记（02 §7）
  "style",
  // 内联样式承载设计（02 §1.5）
  "data-stage",
  // stage 标记
  "data-width",
  // stage 画布宽
  "data-height"
  // stage 画布高
];
const TAG_ATTRS = {
  html: ["data-doc-version"],
  meta: ["charset"],
  link: ["rel", "href"],
  img: ["src", "alt"]
};
const SVG_ATTRS = /* @__PURE__ */ new Set([
  "viewBox",
  "xmlns",
  "id",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "opacity",
  "transform",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "offset",
  "stop-color",
  "stop-opacity",
  "preserveAspectRatio"
]);
const CSS_PROPERTIES = [
  // 定位与布局
  "position",
  "left",
  "top",
  "right",
  "bottom",
  "z-index",
  "display",
  "flex-direction",
  "justify-content",
  "align-items",
  "gap",
  "overflow",
  // 盒模型
  "width",
  "min-width",
  "max-width",
  "height",
  "min-height",
  "max-height",
  "padding",
  "margin",
  // 背景
  "background",
  "background-color",
  "background-image",
  "background-size",
  "background-position",
  "background-repeat",
  // B3 文字进阶渐变字（03 §6：background-clip:text + color:transparent；
  // Chromium 导出目标需 -webkit- 前缀。02 §8 版本表补遗：03 既定能力、B0 白名单遗漏）
  "background-clip",
  "-webkit-background-clip",
  // 边框与阴影
  "border",
  "border-radius",
  "border-color",
  "border-width",
  "border-style",
  "box-shadow",
  // 文本
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  // text-align:justify 不作用于块末行（单行文本恒为末行），面板「两端」co-write
  // text-align-last:justify 才能拉开字距充满容器（分散对齐口径）；见 RightPanel
  "text-align-last",
  "text-decoration",
  "text-transform",
  "text-indent",
  "text-shadow",
  "white-space",
  "word-break",
  "writing-mode",
  // 视觉效果
  "object-fit",
  "object-position",
  "opacity",
  "transform",
  "transform-origin",
  "filter",
  "backdrop-filter",
  "mix-blend-mode",
  "clip-path",
  "pointer-events",
  // 描边字（02 §4.1：-webkit-text-stroke + paint-order 空心/实心描边；03 §6 B3 启用。
  // paint-order 为 02 §8 版本表补遗——03 既定能力、B0 白名单遗漏）
  "-webkit-text-stroke",
  "paint-order"
];
const CSS_PROPERTY_SET = new Set(CSS_PROPERTIES);
const CSS_FUNCTIONS = /* @__PURE__ */ new Set([
  // 渐变
  "linear-gradient",
  "radial-gradient",
  "conic-gradient",
  "repeating-linear-gradient",
  "repeating-radial-gradient",
  "repeating-conic-gradient",
  // 颜色
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  // 引用（受 url 策略约束：仅 asset:// / 同源相对 / data:image）
  "url",
  // 计算
  "calc",
  // filter 函数
  "blur",
  "brightness",
  "contrast",
  "grayscale",
  "sepia",
  "saturate",
  "drop-shadow",
  "invert",
  "hue-rotate",
  "opacity",
  // transform 函数
  "rotate",
  "rotateX",
  "rotateY",
  "rotateZ",
  "scale",
  "scaleX",
  "scaleY",
  "translate",
  "translateX",
  "translateY",
  "matrix",
  "skew",
  "skewX",
  "skewY",
  "perspective"
]);
const LENGTH_UNITS = /* @__PURE__ */ new Set(["px", "%"]);
const ALLOWED_UNITS = /* @__PURE__ */ new Set(["px", "%", "deg"]);
const PG_CLASS_PATTERN = /^pg-[a-z0-9-]+$/;
const ATTR_ORDER = [
  "data-doc-version",
  "class",
  "data-stage",
  "data-width",
  "data-height",
  "data-el-id",
  "data-el-type",
  "data-name",
  "data-slot",
  "data-hidden",
  "data-locked",
  // meta / link / img
  "charset",
  "name",
  "content",
  "rel",
  "href",
  "src",
  "alt",
  // svg
  "xmlns",
  "id",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "opacity",
  "transform",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "offset",
  "stop-color",
  "stop-opacity",
  "preserveAspectRatio",
  // style 恒排最后（02 示例约定）
  "style"
];
const ATTR_ORDER_INDEX = new Map(ATTR_ORDER.map((key, i) => [key, i]));
function compareAttrKeys(a, b) {
  const ia = ATTR_ORDER_INDEX.get(a) ?? Number.MAX_SAFE_INTEGER;
  const ib = ATTR_ORDER_INDEX.get(b) ?? Number.MAX_SAFE_INTEGER;
  if (ia !== ib) return ia - ib;
  return a < b ? -1 : a > b ? 1 : 0;
}
export {
  ALLOWED_UNITS,
  ANNOTATION_ATTRS,
  ATTR_ORDER,
  CSS_FUNCTIONS,
  CSS_PROPERTIES,
  CSS_PROPERTY_SET,
  DANGEROUS_TAGS,
  DEFAULT_FONT_CSS_HOSTS,
  DOC_VERSION,
  EL_ID_PATTERN,
  EL_TYPES,
  FALLBACK_FONT_FAMILY,
  GLOBAL_ATTRS,
  HTML_TAGS,
  LENGTH_UNITS,
  MAX_ASSETS_PER_DOC,
  PG_CLASS_PATTERN,
  SIZE_PRESETS,
  SLOT_PATTERN,
  SVG_ATTRS,
  SVG_TAGS,
  TAG_ATTRS,
  VOID_TAGS,
  compareAttrKeys,
  isAllowedFontCssHref
};
