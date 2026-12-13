/* Vendored from poster_generator@3519ec1 packages/html-doc/src/index.ts; TS stripped by esbuild. Do not edit by hand. */
export * from "./types.js";
export * from "./whitelists.js";
import { parseDocument } from "./parse.js";
import {
  sanitizeDocument
} from "./sanitize.js";
import { validateDocument, collectAssetRefs } from "./validate.js";
import { normalizeDocumentTree } from "./normalize.js";
import { serializeDocument } from "./serialize.js";
import { normalizeDocument, collectFonts } from "./api.js";
import { deriveSlots } from "./slots.js";
import { migrate } from "./migrate.js";
import { generateElId, EL_ID_PATTERN } from "./ids.js";
import {
  parseDeclarations,
  serializeDeclarations,
  sortDeclarations,
  dedupeDeclarations,
  formatCssValue,
  checkCssValue,
  firstFontFamily,
  collectUrls,
  isAllowedUrl,
  NAMED_COLORS
} from "./css.js";
import {
  getAttr,
  setAttr,
  removeAttr,
  walkElements,
  findStage,
  mergeAdjacentText
} from "./tree.js";
export {
  EL_ID_PATTERN,
  NAMED_COLORS,
  checkCssValue,
  collectAssetRefs,
  collectFonts,
  collectUrls,
  dedupeDeclarations,
  deriveSlots,
  findStage,
  firstFontFamily,
  formatCssValue,
  generateElId,
  getAttr,
  isAllowedUrl,
  mergeAdjacentText,
  migrate,
  normalizeDocument,
  normalizeDocumentTree,
  parseDeclarations,
  parseDocument,
  removeAttr,
  sanitizeDocument,
  serializeDeclarations,
  serializeDocument,
  setAttr,
  sortDeclarations,
  validateDocument,
  walkElements
};
