/* Vendored from poster_generator@3519ec1 packages/html-doc/src/migrate.ts; TS stripped by esbuild. Do not edit by hand. */
import { DOC_VERSION } from "./whitelists.js";
const MIGRATIONS = {
  1: (html) => html
  // v1 恒等（基线版本）
};
function migrate(html, fromVersion, toVersion = DOC_VERSION) {
  if (fromVersion > toVersion) {
    throw new Error(`\u4E0D\u652F\u6301\u964D\u7EA7\u8FC1\u79FB\uFF1A${fromVersion} \u2192 ${toVersion}`);
  }
  let current = html;
  for (let v = fromVersion + 1; v <= toVersion; v++) {
    const step = MIGRATIONS[v];
    if (!step) throw new Error(`\u7F3A\u5C11\u5230\u7248\u672C ${v} \u7684\u8FC1\u79FB\u6B65\u9AA4`);
    current = step(current);
  }
  return current;
}
export {
  migrate
};
