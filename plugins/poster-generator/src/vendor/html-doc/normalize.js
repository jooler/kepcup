/* Vendored from poster_generator@3519ec1 packages/html-doc/src/normalize.ts; TS stripped by esbuild. Do not edit by hand. */
import {
  DOC_VERSION,
  EL_ID_PATTERN,
  FALLBACK_FONT_FAMILY,
  SLOT_PATTERN,
  CSS_PROPERTY_SET,
  compareAttrKeys
} from "./whitelists.js";
import {
  checkCssValue,
  dedupeDeclarations,
  firstFontFamily,
  formatCssValue,
  parseDeclarations,
  serializeDeclarations,
  sortDeclarations
} from "./css.js";
import { generateElId } from "./ids.js";
import { getAttr, removeAttr, setAttr, walkElements, findStage } from "./tree.js";
function clamp(clamps, code, message, elId) {
  clamps.push({ level: "warning", code, message, elId });
}
function parsePx(value) {
  const m = /^(\d+(?:\.\d+)?)px$/.exec((value ?? "").trim());
  return m ? parseFloat(m[1]) : null;
}
function normalizeDocumentTree(root, opts) {
  const clamps = [];
  if (!root.children.some((c) => c.type === "doctype")) {
    root.children.unshift({ type: "doctype" });
  }
  const html = root.children.find(
    (c) => c.type === "element" && c.tagName === "html"
  );
  if (html) {
    const v = getAttr(html, "data-doc-version");
    if (v === void 0 || v === "") setAttr(html, "data-doc-version", String(DOC_VERSION));
    const head = html.children.find(
      (c) => c.type === "element" && c.tagName === "head"
    );
    if (head && !head.children.some(
      (c) => c.type === "element" && c.tagName === "meta" && getAttr(c, "charset") !== void 0
    )) {
      head.children.unshift({
        type: "element",
        tagName: "meta",
        attributes: [{ key: "charset", value: "utf-8" }],
        children: []
      });
    }
  }
  const stripNodes = (node, inTextEl) => {
    if (node.type !== "element") return;
    const keepWs = inTextEl || getAttr(node, "data-el-type") === "text";
    node.children = node.children.filter((c) => {
      if (c.type === "comment") return false;
      if (c.type === "text" && !keepWs && c.value.trim() === "") return false;
      return true;
    });
    for (const c of node.children) stripNodes(c, keepWs);
  };
  stripNodes(root, false);
  const existingIds = /* @__PURE__ */ new Set();
  walkElements(root, (el) => {
    const id = getAttr(el, "data-el-id");
    if (id && EL_ID_PATTERN.test(id)) existingIds.add(id);
  });
  const claimed = /* @__PURE__ */ new Set();
  const allElements = [];
  walkElements(root, (el) => allElements.push(el));
  for (const el of allElements) {
    const elId = getAttr(el, "data-el-id");
    const elType = getAttr(el, "data-el-type");
    if (elType !== void 0) {
      if (elId === void 0) {
        assignNewId(
          el,
          elType,
          "annotation-id-missing",
          "\u7F3A\u5C11 data-el-id\uFF0C\u5DF2\u81EA\u52A8\u5206\u914D",
          existingIds,
          claimed,
          clamps
        );
      } else if (!EL_ID_PATTERN.test(elId)) {
        assignNewId(
          el,
          elType,
          "annotation-id-format",
          `data-el-id\u300C${elId}\u300D\u975E\u6CD5\uFF0C\u5DF2\u91CD\u65B0\u5206\u914D`,
          existingIds,
          claimed,
          clamps
        );
      } else if (claimed.has(elId)) {
        assignNewId(
          el,
          elType,
          "annotation-id-duplicate",
          `data-el-id\u300C${elId}\u300D\u91CD\u590D\uFF0C\u5DF2\u91CD\u6392`,
          existingIds,
          claimed,
          clamps
        );
      } else {
        claimed.add(elId);
      }
    }
    const finalId = getAttr(el, "data-el-id");
    const slot = getAttr(el, "data-slot");
    if (slot !== void 0 && slot !== "" && !SLOT_PATTERN.test(slot)) {
      removeAttr(el, "data-slot");
      clamp(clamps, "annotation-slot-format", `data-slot\u300C${slot}\u300D\u975E\u6CD5\uFF0C\u5DF2\u79FB\u9664`, finalId);
    }
    for (const key of ["data-hidden", "data-locked"]) {
      const v = getAttr(el, key);
      if (v !== void 0 && v !== "true") {
        removeAttr(el, key);
        if (v !== "") {
          clamp(clamps, "annotation-bool-value", `${key}="${v}" \u5DF2\u79FB\u9664\uFF08\u4EC5\u63A5\u53D7 "true"\uFF09`, finalId);
        }
      }
    }
  }
  const stage = findStage(root);
  if (stage) {
    const dw = getAttr(stage, "data-width");
    const dh = getAttr(stage, "data-height");
    const decls = parseDeclarations(getAttr(stage, "style") ?? "");
    const styleW = parsePx(decls.find((d) => d.prop === "width")?.value);
    const styleH = parsePx(decls.find((d) => d.prop === "height")?.value);
    const stageId = getAttr(stage, "data-el-id");
    if (/^\d+$/.test(dw ?? "") && /^\d+$/.test(dh ?? "")) {
      const w = parseInt(dw, 10);
      const h = parseInt(dh, 10);
      if (styleW !== w || styleH !== h) {
        const kept = decls.filter((d) => d.prop !== "width" && d.prop !== "height");
        const merged = serializeDeclarations([
          { prop: "width", value: `${w}px` },
          { prop: "height", value: `${h}px` },
          ...kept
        ]);
        setAttr(stage, "style", merged);
        clamp(clamps, "stage-style-mismatch", `stage style \u5C3A\u5BF8\u5DF2\u540C\u6B65\u4E3A ${w}\xD7${h}`, stageId);
      }
    } else if (styleW !== null && styleH !== null) {
      setAttr(stage, "data-width", String(Math.round(styleW)));
      setAttr(stage, "data-height", String(Math.round(styleH)));
      clamp(clamps, "stage-size-invalid", "stage data-width/height \u7F3A\u5931\uFF0C\u5DF2\u6309 style \u8865\u5168", stageId);
    }
  }
  for (const el of allElements) {
    const style = getAttr(el, "style");
    if (style === void 0) continue;
    const elId = getAttr(el, "data-el-id");
    const kept = [];
    for (const { prop: rawProp, value } of parseDeclarations(style)) {
      const prop = rawProp.toLowerCase();
      if (!CSS_PROPERTY_SET.has(prop)) {
        clamp(clamps, "style-prop-not-whitelisted", `CSS \u5C5E\u6027 ${prop} \u4E0D\u5728\u767D\u540D\u5355\uFF0C\u5DF2\u5265\u9664`, elId);
        continue;
      }
      const notes = [];
      const formatted = formatCssValue(prop, value, notes);
      if (formatted === null) {
        clamp(clamps, "style-value-invalid", `${prop}: \u503C\u65E0\u6CD5\u5F52\u4E00\u5316\uFF0C\u5DF2\u5265\u9664`, elId);
        continue;
      }
      const violations = checkCssValue(prop, formatted);
      if (violations.length > 0) {
        for (const v of violations) {
          clamp(
            clamps,
            v.kind === "unit" ? "style-unit-invalid" : "style-color-invalid",
            `${prop}: ${v.detail}\uFF0C\u58F0\u660E\u5DF2\u5265\u9664`,
            elId
          );
        }
        continue;
      }
      if (prop === "font-family") {
        const family = firstFontFamily(formatted);
        if (family && !opts.fontWhitelist.some((f) => f.toLowerCase() === family.toLowerCase())) {
          clamp(
            clamps,
            "font-not-whitelisted",
            `\u5B57\u4F53 ${family} \u4E0D\u5728\u767D\u540D\u5355\uFF0C\u5DF2\u94B3\u5236\u4E3A ${FALLBACK_FONT_FAMILY}`,
            elId
          );
          kept.push({ prop, value: FALLBACK_FONT_FAMILY });
          continue;
        }
      }
      kept.push({ prop, value: formatted });
    }
    const serialized = serializeDeclarations(sortDeclarations(dedupeDeclarations(kept)));
    if (serialized === "") {
      removeAttr(el, "style");
    } else {
      setAttr(el, "style", serialized);
    }
  }
  for (const el of allElements) {
    const seenKeys = /* @__PURE__ */ new Set();
    el.attributes = el.attributes.filter((a) => {
      if (seenKeys.has(a.key)) return false;
      seenKeys.add(a.key);
      return true;
    });
    el.attributes.sort((a, b) => compareAttrKeys(a.key, b.key));
  }
  return { root, clamps };
}
function assignNewId(el, elType, code, message, existingIds, claimed, clamps) {
  const pool = /* @__PURE__ */ new Set([...existingIds, ...claimed]);
  const newId = generateElId(pool, elType);
  claimed.add(newId);
  removeAttr(el, "data-el-id");
  setAttr(el, "data-el-id", newId);
  clamp(clamps, code, `${message} ${newId}`, newId);
}
export {
  normalizeDocumentTree
};
