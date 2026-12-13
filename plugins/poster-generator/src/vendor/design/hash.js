/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/hash.ts; TS stripped by esbuild. Do not edit by hand. */
function fnv1a32(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
export {
  fnv1a32
};
