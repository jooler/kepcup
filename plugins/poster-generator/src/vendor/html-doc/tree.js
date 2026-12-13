/* Vendored from poster_generator@3519ec1 packages/html-doc/src/tree.ts; TS stripped by esbuild. Do not edit by hand. */
function getAttr(el, key) {
  const attr = el.attributes.find((a) => a.key === key);
  return attr?.value;
}
function setAttr(el, key, value) {
  const attr = el.attributes.find((a) => a.key === key);
  if (attr) {
    attr.value = value;
  } else {
    el.attributes.push({ key, value });
  }
}
function removeAttr(el, key) {
  el.attributes = el.attributes.filter((a) => a.key !== key);
}
function walkElements(root, fn) {
  const visit = (node) => {
    if (node.type === "element") {
      fn(node);
      node.children.forEach(visit);
    }
  };
  root.children.forEach(visit);
}
function findStage(root) {
  let found;
  walkElements(root, (el) => {
    if (el.attributes.some((a) => a.key === "data-stage") && !found) found = el;
  });
  return found;
}
function mergeAdjacentText(nodes) {
  const out = [];
  for (const node of nodes) {
    const prev = out[out.length - 1];
    if (node.type === "text" && prev?.type === "text") {
      prev.value += node.value;
    } else {
      out.push(node);
    }
  }
  return out;
}
export {
  findStage,
  getAttr,
  mergeAdjacentText,
  removeAttr,
  setAttr,
  walkElements
};
