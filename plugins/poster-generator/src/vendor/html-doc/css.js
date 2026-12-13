/* Vendored from poster_generator@3519ec1 packages/html-doc/src/css.ts; TS stripped by esbuild. Do not edit by hand. */
import { ALLOWED_UNITS, CSS_FUNCTIONS, CSS_PROPERTIES } from "./whitelists.js";
function splitTopLevel(s, delims) {
  const parts = [];
  const ds = [];
  let cur = "";
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === "\\") {
        cur += s[i + 1] ?? "";
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && delims.includes(ch)) {
      parts.push(cur);
      cur = "";
      ds.push(ch);
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return { parts, delims: ds };
}
function splitTopLevelWs(s) {
  const { parts } = splitTopLevel(s, " \n\r	\f");
  const chunks = [];
  for (const p of parts) {
    if (p !== "") chunks.push(p);
  }
  return chunks;
}
function splitChunkOnSlash(chunk) {
  if (!chunk.includes("/")) return [chunk];
  const out = [];
  let depth = 0;
  let quote = null;
  let seg = "";
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (quote) {
      seg += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      seg += ch;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && ch === "/") {
      if (seg !== "") out.push(seg);
      seg = "";
      out.push("/");
      continue;
    }
    seg += ch;
  }
  if (seg !== "") out.push(seg);
  return out.length > 0 ? out : [chunk];
}
function parseDeclarations(style) {
  const { parts } = splitTopLevel(style, ";");
  const decls = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const colon = topIndexOf(trimmed, ":");
    if (colon <= 0) continue;
    const prop = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (!/^[a-zA-Z-]+$/.test(prop) || value === "") continue;
    decls.push({ prop, value });
  }
  return decls;
}
function topIndexOf(s, ch) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && c === ch) return i;
  }
  return -1;
}
function serializeDeclarations(decls) {
  return decls.map((d) => `${d.prop}:${d.value}`).join(";");
}
function sortDeclarations(decls) {
  const orderIndex = new Map(CSS_PROPERTIES.map((p, i) => [p, i]));
  return decls.map((d, i) => ({ d, i })).sort((a, b) => {
    const ia = orderIndex.get(a.d.prop) ?? Number.MAX_SAFE_INTEGER;
    const ib = orderIndex.get(b.d.prop) ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    if (a.d.prop !== b.d.prop) return a.d.prop < b.d.prop ? -1 : 1;
    return a.i - b.i;
  }).map((x) => x.d);
}
function dedupeDeclarations(decls) {
  const map = /* @__PURE__ */ new Map();
  for (const d of decls) map.set(d.prop, d);
  return [...map.values()];
}
const NUMBER_TOKEN = /^[+-]?(\d+\.?\d*|\.\d+)[a-zA-Z%]*$/;
const IDENT_TOKEN = /^-?[a-zA-Z_][a-zA-Z0-9_-]*$/;
const IMPORTANT_RE = /\s*!\s*important\s*$/i;
function normalizeNumberToken(token) {
  const m = /^[+-]?(\d+\.?\d*|\.\d+)([a-zA-Z%]*)$/.exec(token);
  if (!m) return token;
  const sign = token.startsWith("-") ? "-" : "";
  let num = m[1];
  const unit = (m[2] ?? "").toLowerCase();
  if (num.includes(".")) {
    num = num.replace(/0+$/, "").replace(/\.$/, "");
  }
  if (num.startsWith(".")) num = `0${num}`;
  if (sign === "-" && parseFloat(num) === 0) return "0";
  if (num === "0" && (unit === "px" || unit === "%")) return "0";
  return `${sign}${num}${unit}`;
}
function normalizeHexColor(token) {
  const body = token.slice(1);
  const lower = body.toLowerCase();
  if (lower.length === 3 || lower.length === 4) {
    return `#${[...lower].map((c) => c + c).join("")}`;
  }
  if (lower.length === 6 || lower.length === 8) return `#${lower}`;
  return null;
}
function isAllowedUrl(content) {
  const c = content.trim();
  if (c === "") return false;
  if (c.startsWith("#")) return true;
  if (/^asset:\/\//i.test(c)) return true;
  if (/^data:image\//i.test(c)) return true;
  if (/^([a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(c)) return false;
  return true;
}
function quoteUrlIfNeeded(content) {
  if (/^["']/.test(content)) return content;
  if (/[\s'"()]/.test(content)) return `"${content.replace(/"/g, '\\"')}"`;
  return content;
}
function formatPart(prop, part, notes, allowOperators = false) {
  const chunks = splitTopLevelWs(part).flatMap(splitChunkOnSlash);
  const out = [];
  for (const chunk of chunks) {
    const formatted = formatChunk(prop, chunk, notes, allowOperators);
    if (formatted === null) return null;
    out.push(formatted);
  }
  if (out.length === 0) return null;
  return out.join(" ");
}
function formatChunk(prop, chunk, notes, allowOperators = false) {
  if (chunk === "/") return "/";
  if (allowOperators && /^[+\-*/]$/.test(chunk)) return chunk;
  if (chunk.startsWith("#")) {
    const hex = normalizeHexColor(chunk);
    if (hex === null) {
      notes.push({ kind: "syntax", detail: `\u975E\u6CD5\u989C\u8272 ${chunk}` });
      return null;
    }
    return hex;
  }
  const fnMatch = /^([a-zA-Z-]+)\((.*)\)$/s.exec(chunk);
  if (fnMatch) return formatFunction(prop, fnMatch[1], fnMatch[2], notes, allowOperators);
  if (NUMBER_TOKEN.test(chunk)) return normalizeNumberToken(chunk);
  if (chunk.startsWith('"') || chunk.startsWith("'")) {
    const q = chunk[0];
    if (chunk.length < 2 || !chunk.endsWith(q)) {
      notes.push({ kind: "syntax", detail: `\u672A\u95ED\u5408\u5B57\u7B26\u4E32 ${chunk}` });
      return null;
    }
    return chunk;
  }
  if (IDENT_TOKEN.test(chunk)) return prop === "font-family" ? chunk : chunk.toLowerCase();
  notes.push({ kind: "syntax", detail: `\u65E0\u6CD5\u8BC6\u522B\u7684\u503C\u7247\u6BB5 ${chunk}` });
  return null;
}
function formatFunction(prop, name, inner, notes, allowOperators = false) {
  const lname = name.toLowerCase();
  if (!CSS_FUNCTIONS.has(lname)) {
    notes.push({ kind: "function", detail: `\u975E\u767D\u540D\u5355\u51FD\u6570 ${name}()` });
    return null;
  }
  if (lname === "url") {
    let content = inner.trim();
    if (content.startsWith('"') && content.endsWith('"') || content.startsWith("'") && content.endsWith("'")) {
      content = content.slice(1, -1);
    }
    if (!isAllowedUrl(content)) {
      notes.push({ kind: "url", detail: `url() \u5F15\u7528\u88AB\u62D2\u7EDD ${content.slice(0, 60)}` });
      return null;
    }
    return `url(${quoteUrlIfNeeded(content)})`;
  }
  if (inner.trim() === "") {
    notes.push({ kind: "syntax", detail: `\u7A7A\u51FD\u6570 ${name}()` });
    return null;
  }
  const ops = allowOperators || lname === "calc";
  const { parts } = splitTopLevel(inner, ",");
  const args = [];
  for (const part of parts) {
    const formatted = formatPart(prop, part, notes, ops);
    if (formatted === null) return null;
    args.push(formatted);
  }
  return `${lname}(${args.join(",")})`;
}
function formatCssValue(prop, raw, notes) {
  let value = raw.trim();
  const important = IMPORTANT_RE.exec(value);
  if (important) {
    notes.push({ kind: "important", detail: `${prop} \u542B !important\uFF0C\u5DF2\u5265\u79BB` });
    value = value.slice(0, important.index).trim();
  }
  if (value === "") return null;
  const { parts } = splitTopLevel(value, ",");
  const formatted = [];
  for (const part of parts) {
    const f = formatPart(prop, part, notes);
    if (f === null) return null;
    formatted.push(f);
  }
  const joined = formatted.join(", ");
  return joined === "" ? null : joined;
}
const NAMED_COLORS = /* @__PURE__ */ new Set([
  "aliceblue",
  "antiquewhite",
  "aqua",
  "aquamarine",
  "azure",
  "beige",
  "bisque",
  "black",
  "blanchedalmond",
  "blue",
  "blueviolet",
  "brown",
  "burlywood",
  "cadetblue",
  "chartreuse",
  "chocolate",
  "coral",
  "cornflowerblue",
  "cornsilk",
  "crimson",
  "cyan",
  "darkblue",
  "darkcyan",
  "darkgoldenrod",
  "darkgray",
  "darkgreen",
  "darkgrey",
  "darkkhaki",
  "darkmagenta",
  "darkolivegreen",
  "darkorange",
  "darkorchid",
  "darkred",
  "darksalmon",
  "darkseagreen",
  "darkslateblue",
  "darkslategray",
  "darkslategrey",
  "darkturquoise",
  "darkviolet",
  "deeppink",
  "deepskyblue",
  "dimgray",
  "dimgrey",
  "dodgerblue",
  "firebrick",
  "floralwhite",
  "forestgreen",
  "fuchsia",
  "gainsboro",
  "ghostwhite",
  "gold",
  "goldenrod",
  "gray",
  "green",
  "greenyellow",
  "grey",
  "honeydew",
  "hotpink",
  "indianred",
  "indigo",
  "ivory",
  "khaki",
  "lavender",
  "lavenderblush",
  "lawngreen",
  "lemonchiffon",
  "lightblue",
  "lightcoral",
  "lightcyan",
  "lightgoldenrodyellow",
  "lightgray",
  "lightgreen",
  "lightgrey",
  "lightpink",
  "lightsalmon",
  "lightseagreen",
  "lightskyblue",
  "lightslategray",
  "lightslategrey",
  "lightsteelblue",
  "lightyellow",
  "lime",
  "limegreen",
  "linen",
  "magenta",
  "maroon",
  "mediumaquamarine",
  "mediumblue",
  "mediumorchid",
  "mediumpurple",
  "mediumseagreen",
  "mediumslateblue",
  "mediumspringgreen",
  "mediumturquoise",
  "mediumvioletred",
  "midnightblue",
  "mintcream",
  "mistyrose",
  "moccasin",
  "navajowhite",
  "navy",
  "oldlace",
  "olive",
  "olivedrab",
  "orange",
  "orangered",
  "orchid",
  "palegoldenrod",
  "palegreen",
  "paleturquoise",
  "palevioletred",
  "papayawhip",
  "peachpuff",
  "peru",
  "pink",
  "plum",
  "powderblue",
  "purple",
  "rebeccapurple",
  "red",
  "rosybrown",
  "royalblue",
  "saddlebrown",
  "salmon",
  "sandybrown",
  "seagreen",
  "seashell",
  "sienna",
  "silver",
  "skyblue",
  "slateblue",
  "slategray",
  "slategrey",
  "snow",
  "springgreen",
  "steelblue",
  "tan",
  "teal",
  "thistle",
  "tomato",
  "turquoise",
  "violet",
  "wheat",
  "white",
  "whitesmoke",
  "yellow",
  "yellowgreen",
  "transparent",
  "currentcolor"
]);
const CSS_WIDE_KEYWORDS = /* @__PURE__ */ new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer"
]);
const COLOR_PROPS = /* @__PURE__ */ new Set([
  "color",
  "background-color",
  "border-color",
  "stop-color"
]);
const NUMBER_UNIT_FULL = /^[+-]?(?:\d+\.?\d*|\.\d+)([a-zA-Z%]+)$/;
const FUNCTION_CHUNK = /^([a-zA-Z-]+)\((.*)\)$/s;
function walkValueTokens(value, cb) {
  for (const part of splitTopLevel(value, ",").parts) {
    for (const chunk of splitTopLevelWs(part).flatMap(splitChunkOnSlash)) {
      if (chunk.startsWith("#") || chunk.startsWith('"') || chunk.startsWith("'")) continue;
      const fn = FUNCTION_CHUNK.exec(chunk);
      if (fn && fn[1].toLowerCase() !== "url") {
        walkValueTokens(fn[2], cb);
        continue;
      }
      cb(chunk);
    }
  }
}
function checkCssValue(prop, value) {
  const violations = [];
  walkValueTokens(value, (chunk) => {
    const m = NUMBER_UNIT_FULL.exec(chunk);
    if (m) {
      const unit = m[1].toLowerCase();
      if (!ALLOWED_UNITS.has(unit)) {
        violations.push({ kind: "unit", detail: `${prop} \u4F7F\u7528\u4E86\u975E\u6CD5\u5355\u4F4D ${unit}` });
      }
      return;
    }
    if (COLOR_PROPS.has(prop) && /^[a-z-]+$/.test(chunk)) {
      if (!NAMED_COLORS.has(chunk) && !CSS_WIDE_KEYWORDS.has(chunk)) {
        violations.push({ kind: "color", detail: `${prop} \u989C\u8272\u503C\u975E\u6CD5\uFF1A${chunk}` });
      }
    }
  });
  return violations;
}
function firstFontFamily(value) {
  const first = splitTopLevel(value, ",").parts[0]?.trim();
  if (!first) return void 0;
  const unquoted = first.replace(/^["']|["']$/g, "");
  return unquoted === "" ? void 0 : unquoted;
}
function collectUrls(value) {
  const out = [];
  for (const part of splitTopLevel(value, ",").parts) {
    for (const chunk of splitTopLevelWs(part).flatMap(splitChunkOnSlash)) {
      const m = /^url\((.*)\)$/s.exec(chunk);
      if (m) out.push(m[1].replace(/^"(.*)"$/s, "$1"));
    }
  }
  return out;
}
export {
  NAMED_COLORS,
  checkCssValue,
  collectUrls,
  dedupeDeclarations,
  firstFontFamily,
  formatCssValue,
  isAllowedUrl,
  parseDeclarations,
  serializeDeclarations,
  sortDeclarations
};
