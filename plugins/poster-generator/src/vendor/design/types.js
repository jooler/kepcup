/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/types.ts; TS stripped by esbuild. Do not edit by hand. */
function parseGuideMode(raw) {
  if (raw === void 0 || raw === "") return "shadow";
  if (raw === "off" || raw === "shadow" || raw === "on") return raw;
  console.warn(`[ai:design] DESIGN_GUIDE_MODE="${raw}" \u975E\u6CD5\uFF08off/shadow/on\uFF09\uFF0C\u6309 off \u5904\u7406`);
  return "off";
}
export {
  parseGuideMode
};
