/* Vendored from poster_generator@3519ec1 packages/html-doc/src/parse.ts; TS stripped by esbuild. Do not edit by hand. */
import { parse } from "../parse5.mjs";
import { mergeAdjacentText } from "./tree.js";
function parseDocument(html) {
  const doc = parse(html, { scriptingEnabled: false });
  const children = [];
  for (const child of doc.childNodes) {
    children.push(...convertNode(child));
  }
  return { type: "root", children: mergeAdjacentText(children) };
}
function convertNode(node) {
  switch (node.nodeName) {
    case "#documentType":
      return [{ type: "doctype" }];
    case "#text":
      return [{ type: "text", value: node.value }];
    case "#comment":
      return [{ type: "comment", value: node.data }];
    default:
      return [
        {
          type: "element",
          tagName: node.tagName,
          attributes: node.attrs.map((a) => ({ key: a.name, value: a.value })),
          children: mergeAdjacentText(node.childNodes.flatMap(convertNode))
        }
      ];
  }
}
export {
  parseDocument
};
