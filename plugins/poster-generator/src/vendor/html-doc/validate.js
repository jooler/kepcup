/* Vendored from poster_generator@3519ec1 packages/html-doc/src/validate.ts; TS stripped by esbuild. Do not edit by hand. */
import {
  EL_ID_PATTERN,
  EL_TYPES,
  MAX_ASSETS_PER_DOC,
  SIZE_PRESETS,
  SLOT_PATTERN,
  CSS_PROPERTY_SET,
  DANGEROUS_TAGS,
  DOC_VERSION,
  DEFAULT_FONT_CSS_HOSTS,
  isAllowedFontCssHref
} from "./whitelists.js";
import { checkCssValue, firstFontFamily, collectUrls, parseDeclarations } from "./css.js";
import { getAttr, walkElements } from "./tree.js";
function parsePx(value) {
  if (value === void 0) return null;
  const m = /^(\d+(?:\.\d+)?)px$/.exec(value.trim());
  return m ? parseFloat(m[1]) : null;
}
function parseAttrInt(value) {
  if (value === void 0 || !/^\d+$/.test(value)) return null;
  return parseInt(value, 10);
}
function issue(level, code, message, elId) {
  return { level, code, message, elId };
}
const SECURITY_TAGS = /* @__PURE__ */ new Set(["script", "iframe", "object", "embed", "base", "form", "frame"]);
function checkStyleAttr(el, warnings, fontWhitelist) {
  const style = getAttr(el, "style");
  if (style === void 0) return;
  const elId = getAttr(el, "data-el-id");
  for (const { prop: rawProp, value } of parseDeclarations(style)) {
    const prop = rawProp.toLowerCase();
    if (!CSS_PROPERTY_SET.has(prop)) {
      warnings.push(
        issue("warning", "style-prop-not-whitelisted", `CSS \u5C5E\u6027 ${prop} \u4E0D\u5728\u767D\u540D\u5355`, elId)
      );
      continue;
    }
    for (const v of checkCssValue(prop, value)) {
      warnings.push(
        issue(
          "warning",
          v.kind === "unit" ? "style-unit-invalid" : "style-color-invalid",
          v.detail,
          elId
        )
      );
    }
    if (prop === "font-family" && fontWhitelist) {
      const family = firstFontFamily(value);
      if (family && !fontWhitelist.some((f) => f.toLowerCase() === family.toLowerCase())) {
        warnings.push(
          issue(
            "warning",
            "font-not-whitelisted",
            `\u5B57\u4F53 ${family} \u4E0D\u5728\u767D\u540D\u5355\uFF0C\u5C06\u88AB\u94B3\u5236\u4E3A fallback`,
            elId
          )
        );
      }
    }
  }
}
function validateDocument(root, opts = {}) {
  const errors = [];
  const warnings = [];
  const presets = opts.sizePresets ?? SIZE_PRESETS;
  const fontWhitelist = opts.fontWhitelist;
  const hosts = opts.fontCssHosts ?? DEFAULT_FONT_CSS_HOSTS;
  const stages = [];
  walkElements(root, (el) => {
    if (el.attributes.some((a) => a.key === "data-stage")) stages.push(el);
  });
  if (stages.length === 0) {
    errors.push(issue("error", "stage-missing", "\u7F3A\u5C11 [data-stage] \u753B\u5E03"));
  } else {
    if (stages.length > 1) {
      errors.push(
        issue("error", "stage-duplicate", `\u5B58\u5728 ${stages.length} \u4E2A [data-stage]\uFF0C\u5E94\u6070\u597D 1 \u4E2A`)
      );
    }
    const stage = stages[0];
    const w = parseAttrInt(getAttr(stage, "data-width"));
    const h = parseAttrInt(getAttr(stage, "data-height"));
    const sizeOk = w !== null && h !== null && Object.values(presets).some((p) => p.width === w && p.height === h);
    if (!sizeOk) {
      errors.push(issue("error", "stage-size-invalid", `stage \u5C3A\u5BF8 ${w}\xD7${h} \u4E0D\u5728\u5C3A\u5BF8\u9884\u8BBE\u8868\u5185`));
    } else if (opts.expectedWidth !== void 0 && opts.expectedHeight !== void 0 && (w !== opts.expectedWidth || h !== opts.expectedHeight)) {
      errors.push(
        issue(
          "error",
          "stage-meta-mismatch",
          `stage \u5C3A\u5BF8 ${w}\xD7${h} \u4E0E meta \u58F0\u660E ${opts.expectedWidth}\xD7${opts.expectedHeight} \u4E0D\u4E00\u81F4`
        )
      );
    }
    const styleW = parsePx(getStyleDecl(stage, "width"));
    const styleH = parsePx(getStyleDecl(stage, "height"));
    if (styleW !== null && styleW !== w || styleH !== null && styleH !== h) {
      warnings.push(
        issue(
          "warning",
          "stage-style-mismatch",
          "stage style \u5C3A\u5BF8\u4E0E data-width/height \u4E0D\u4E00\u81F4\uFF0C\u5DF2\u540C\u6B65",
          getAttr(stage, "data-el-id")
        )
      );
    }
  }
  walkElements(root, (el) => {
    const elId = getAttr(el, "data-el-id");
    if (SECURITY_TAGS.has(el.tagName) || DANGEROUS_TAGS.has(el.tagName)) {
      errors.push(issue("error", "security-tag", `\u5371\u9669\u6807\u7B7E <${el.tagName}> \u4E0D\u5141\u8BB8\u51FA\u73B0`, elId));
    }
    for (const a of el.attributes) {
      if (/^on/i.test(a.key)) {
        errors.push(issue("error", "security-attr", `\u4E8B\u4EF6\u5C5E\u6027 ${a.key} \u4E0D\u5141\u8BB8\u51FA\u73B0`, elId));
      }
      if ((a.key === "href" || a.key === "src") && /^\s*(javascript|vbscript|data:text\/html)/i.test(a.value)) {
        errors.push(issue("error", "security-url", `${a.key} \u542B\u5371\u9669\u534F\u8BAE`, elId));
      }
    }
    if (el.tagName === "img") {
      const src = getAttr(el, "src") ?? "";
      if (/^(https?:)?\/\//i.test(src)) {
        errors.push(
          issue("error", "security-external", `img \u7981\u6B62\u8FDC\u7A0B\u76F4\u94FE\uFF1A${src.slice(0, 60)}`, elId)
        );
      }
    }
    if (el.tagName === "link") {
      const href = getAttr(el, "href") ?? "";
      if (href !== "" && !isAllowedFontCssHref(href, hosts)) {
        errors.push(
          issue("error", "security-external", `link \u4EC5\u5141\u8BB8\u540C\u6E90 /fonts/* \u6216\u5B57\u4F53\u767D\u540D\u5355\u57DF\uFF1A${href.slice(0, 60)}`)
        );
      }
    }
  });
  const seenIds = /* @__PURE__ */ new Map();
  const allElements = [];
  walkElements(root, (el) => allElements.push(el));
  for (const el of allElements) {
    const elId = getAttr(el, "data-el-id");
    const elType = getAttr(el, "data-el-type");
    if (elType !== void 0) {
      if (!elId) {
        errors.push(
          issue("error", "annotation-id-missing", "\u5E26 data-el-type \u7684\u5143\u7D20\u7F3A\u5C11 data-el-id", elId)
        );
      } else if (!EL_ID_PATTERN.test(elId)) {
        errors.push(
          issue(
            "error",
            "annotation-id-format",
            `data-el-id\u300C${elId}\u300D\u4E0D\u7B26\u5408 [a-z0-9_]{2,24}`,
            elId
          )
        );
      }
      if (!EL_TYPES.includes(elType)) {
        errors.push(
          issue("error", "annotation-type-invalid", `data-el-type\u300C${elType}\u300D\u4E0D\u5728\u679A\u4E3E\u5185`, elId)
        );
      }
    }
    if (elId) {
      const n = seenIds.get(elId) ?? 0;
      seenIds.set(elId, n + 1);
      if (n > 0) {
        errors.push(issue("error", "annotation-id-duplicate", `data-el-id\u300C${elId}\u300D\u91CD\u590D`, elId));
      }
    }
    const slot = getAttr(el, "data-slot");
    if (slot !== void 0 && slot !== "" && !SLOT_PATTERN.test(slot)) {
      warnings.push(
        issue("warning", "annotation-slot-format", `data-slot\u300C${slot}\u300D\u683C\u5F0F\u975E\u6CD5`, elId)
      );
    }
    for (const key of ["data-hidden", "data-locked"]) {
      const v = getAttr(el, key);
      if (v !== void 0 && v !== "" && v !== "true") {
        warnings.push(
          issue("warning", "annotation-bool-value", `${key} \u4EC5\u63A5\u53D7 "true"\uFF0C\u6536\u5230\u300C${v}\u300D`, elId)
        );
      }
    }
    if (elType === "text") {
      const text = el.children.map((c) => c.type === "text" ? c.value : "").join("");
      if (text.trim() === "") {
        warnings.push(issue("warning", "text-empty", "text \u5143\u7D20\u65E0\u6587\u672C\u5185\u5BB9", elId));
      }
      if (el.children.some((c) => c.type === "element")) {
        warnings.push(
          issue("warning", "text-rich-content", "text \u5143\u7D20\u542B\u5B50\u5143\u7D20\uFF08v1 \u6587\u672C\u5E94\u4E3A\u7EAF\u6587\u672C\uFF09", elId)
        );
      }
    }
    if (elType === "image" && el.tagName === "img" && (getAttr(el, "src") ?? "") === "") {
      warnings.push(issue("warning", "image-src-missing", "image \u5143\u7D20\u7F3A\u5C11 src", elId));
    }
    if (elType === "decor") {
      const w = parsePx(getStyleDecl(el, "width"));
      const h = parsePx(getStyleDecl(el, "height"));
      if (w === null || h === null || w <= 0 || h <= 0) {
        warnings.push(issue("warning", "decor-size-invalid", "decor \u5143\u7D20\u5C3A\u5BF8\u7F3A\u5931\u6216 \u22640", elId));
      }
    }
    checkStyleAttr(el, warnings, fontWhitelist);
  }
  const assets = collectAssetRefs(root);
  const maxAssets = opts.maxAssets ?? MAX_ASSETS_PER_DOC;
  if (assets.length > maxAssets) {
    errors.push(
      issue("error", "asset-count-limit", `\u8D44\u6E90\u6570 ${assets.length} \u8D85\u8FC7\u4E0A\u9650 ${maxAssets}`)
    );
  }
  for (const ref of assets) {
    const m = /^asset:\/\/([a-z0-9_-]+)\/(.+)$/i.exec(ref);
    if (!m) {
      errors.push(issue("error", "asset-format", `asset \u5F15\u7528\u683C\u5F0F\u975E\u6CD5\uFF1A${ref.slice(0, 60)}`));
    } else if (opts.assetManifest && !opts.assetManifest.includes(ref)) {
      errors.push(issue("error", "asset-missing", `asset \u5F15\u7528\u4E0D\u5728\u6E05\u5355\u4E2D\uFF1A${ref}`));
    }
  }
  walkElements(root, (el) => {
    if (el.tagName === "html") {
      const v = getAttr(el, "data-doc-version");
      if (v !== void 0 && v !== "" && v !== String(DOC_VERSION)) {
        warnings.push(
          issue(
            "warning",
            "doc-version-mismatch",
            `docVersion ${v} \u2260 \u5F53\u524D ${DOC_VERSION}\uFF0C\u8BF7\u8D70 migrate`
          )
        );
      }
    }
  });
  return { errors, warnings };
}
function getStyleDecl(el, prop) {
  const style = getAttr(el, "style");
  if (style === void 0) return void 0;
  return parseDeclarations(style).find((d) => d.prop.toLowerCase() === prop)?.value;
}
function collectAssetRefs(root) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const push = (ref) => {
    if (!seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  };
  walkElements(root, (el) => {
    const src = getAttr(el, "src");
    if (src && src.startsWith("asset://")) push(src);
    const style = getAttr(el, "style");
    if (style) {
      for (const { value } of parseDeclarations(style)) {
        for (const url of collectUrls(value)) {
          if (url.startsWith("asset://")) push(url);
        }
      }
    }
  });
  return out;
}
export {
  collectAssetRefs,
  validateDocument
};
