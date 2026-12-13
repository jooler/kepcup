/* Vendored from poster_generator@3519ec1 packages/html-doc/src/api.ts; TS stripped by esbuild. Do not edit by hand. */
import { parseDocument } from "./parse.js";
import { sanitizeDocument } from "./sanitize.js";
import { normalizeDocumentTree } from "./normalize.js";
import { validateDocument, collectAssetRefs } from "./validate.js";
import { serializeDocument } from "./serialize.js";
import { walkElements, getAttr } from "./tree.js";
import { parseDeclarations, firstFontFamily } from "./css.js";
function notesToIssues(notes) {
  return notes.map((n) => ({
    level: "warning",
    code: `sanitize-${n.kind}`,
    message: n.detail
  }));
}
function dedupeIssues(issues) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const i of issues) {
    const key = `${i.code}|${i.elId ?? ""}|${i.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(i);
    }
  }
  return out;
}
function collectFonts(root) {
  const seen = /* @__PURE__ */ new Set();
  const fonts = [];
  walkElements(root, (el) => {
    const style = getAttr(el, "style");
    if (!style) return;
    for (const { prop, value } of parseDeclarations(style)) {
      if (prop.toLowerCase() !== "font-family") continue;
      const family = firstFontFamily(value);
      if (!family) continue;
      const key = family.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        fonts.push(family);
      }
    }
  });
  return fonts;
}
function normalizeDocument(html, opts) {
  const { root: sanitized, notes } = sanitizeDocument(parseDocument(html), {
    fontCssHosts: opts.fontCssHosts
  });
  const { root: normalized, clamps } = normalizeDocumentTree(sanitized, opts);
  const final = validateDocument(normalized, {
    expectedWidth: opts.width,
    expectedHeight: opts.height,
    fontWhitelist: opts.fontWhitelist,
    fontCssHosts: opts.fontCssHosts,
    assetManifest: opts.assetManifest
  });
  const warnings = dedupeIssues([...notesToIssues(notes), ...clamps, ...final.warnings]);
  return {
    html: serializeDocument(normalized),
    fonts: collectFonts(normalized),
    assets: collectAssetRefs(normalized),
    report: { errors: final.errors, warnings }
  };
}
export {
  collectFonts,
  normalizeDocument
};
