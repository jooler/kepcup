/* Vendored from poster_generator@3519ec1 packages/html-doc/src/ids.ts; TS stripped by esbuild. Do not edit by hand. */
import { EL_ID_PATTERN } from "./whitelists.js";
function generateElId(taken, type) {
  const safe = EL_ID_PATTERN.test(type) && /^[a-z_]/.test(type) ? type : "el";
  let n = 1;
  let id = `el_${safe}_${n}`;
  while (taken.has(id)) {
    n++;
    id = `el_${safe}_${n}`;
  }
  return id;
}
export {
  EL_ID_PATTERN,
  generateElId
};
