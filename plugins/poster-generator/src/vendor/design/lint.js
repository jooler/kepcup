/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/lint.ts; TS stripped by esbuild. Do not edit by hand. */
import { findStage, getAttr, parseDeclarations, parseDocument } from "../html-doc/index.js";
import { composite, contrastRatio, isOpaque, parseCssColor } from "./lint/contrast.js";
import {
  extractColors,
  gradientStops,
  hasColorGlowStop,
  isAiTasteGradient,
  isPureBlackWhite,
  rgbKey,
  splitTopLevel,
  splitValueTokens
} from "./lint/palette.js";
import { containsEmoji, textStats } from "./lint/typography.js";
import {
  elementBox,
  estimateTextHeight,
  isCardLike,
  rectsOverlap
} from "./lint/layout.js";
import { findSizeBudget } from "./size-guide.js";
const LINT_ERROR_CODES = /* @__PURE__ */ new Set(["contrast-low", "safe-area", "font-not-allowed"]);
const SAFE_EPS = 0.5;
const SAFE_RATIO = 0.04;
function gradientValue(el) {
  const decls = parseDeclarations(getAttr(el, "style") ?? "");
  const bg = decls.filter((d) => ["background", "background-image"].includes(d.prop.toLowerCase())).map((d) => d.value).join(",");
  return /-gradient\(/i.test(bg) ? bg : null;
}
function solidBackground(el) {
  const decls = parseDeclarations(getAttr(el, "style") ?? "");
  const hasImageLayer = decls.some((d) => {
    const prop = d.prop.toLowerCase();
    if (prop === "background-image") return d.value.trim().toLowerCase() !== "none";
    if (prop === "background") return /-gradient\(|url\(/i.test(d.value);
    return false;
  });
  if (hasImageLayer) return "gradient";
  const bgDecl = decls.find((d) => d.prop.toLowerCase() === "background-color");
  const color = bgDecl ? parseCssColor(bgDecl.value) : void 0;
  if (color) return color;
  const shorthand = decls.filter((d) => d.prop.toLowerCase() === "background").map((d) => d.value).join(",");
  if (/-gradient\(/i.test(shorthand) || /url\(/i.test(shorthand)) return "gradient";
  for (const t of splitValueTokens(shorthand)) {
    const c = parseCssColor(t);
    if (c) return c;
  }
  return null;
}
function opacityOf(el) {
  const decl = parseDeclarations(getAttr(el, "style") ?? "").find((d) => d.prop.toLowerCase() === "opacity");
  const v = decl ? parseFloat(decl.value) : NaN;
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}
function stageSize(root, fallbackW, fallbackH) {
  const stage = findStage(root);
  if (!stage) return { w: fallbackW, h: fallbackH };
  const w = parseInt(getAttr(stage, "data-width") ?? "", 10);
  const h = parseInt(getAttr(stage, "data-height") ?? "", 10);
  return {
    w: Number.isFinite(w) && w > 0 ? w : fallbackW,
    h: Number.isFinite(h) && h > 0 ? h : fallbackH
  };
}
function svgColors(el) {
  const out = [];
  if (el.tagName.toLowerCase() !== "svg" && !el.attributes.some((a) => a.key === "viewBox")) return out;
  const visit = (node) => {
    if (node.type !== "element") return;
    for (const key of ["fill", "stroke", "stop-color"]) {
      const v = getAttr(node, key);
      if (v) {
        const c = parseCssColor(v);
        if (c) out.push(c);
      }
    }
    node.children.forEach(visit);
  };
  el.children.forEach(visit);
  return out;
}
function contrastIssue(ctx, stats) {
  const large = stats.sizePx !== void 0 && (stats.sizePx >= 24 || stats.sizePx >= 18.66 && stats.weight >= 700);
  const need = large ? 3 : 4.5;
  const elLabel = (c) => getAttr(c.el, "data-name") ?? getAttr(c.el, "data-el-id") ?? "\u5143\u7D20";
  let fg = null;
  let fgTransparent = false;
  let fgProd = 1;
  const layers = [];
  let gradientBg = false;
  let sealed = false;
  let node = ctx;
  while (node) {
    const op = opacityOf(node.el);
    for (let i = 0; i < layers.length; i++) layers[i].a *= op;
    fgProd *= op;
    if (!fg) {
      const decl = parseDeclarations(getAttr(node.el, "style") ?? "").find(
        (d) => d.prop.toLowerCase() === "color"
      );
      if (decl) {
        const c = parseCssColor(decl.value);
        if (c && c.a > 0.05) fg = c;
        else fgTransparent = true;
      }
    }
    const bg = sealed ? null : solidBackground(node.el);
    if (bg === "gradient") {
      gradientBg = true;
      break;
    }
    if (bg) {
      layers.push({ ...bg, a: bg.a * op });
      if (isOpaque(layers[layers.length - 1])) sealed = true;
    }
    node = node.parent;
  }
  if (gradientBg) {
    return {
      code: "contrast-unverified",
      severity: "warning",
      message: `${elLabel(ctx)} \u6240\u5728\u80CC\u666F\u542B\u6E10\u53D8/\u56FE\u50CF\u5C42\uFF0C\u9759\u6001\u65E0\u6CD5\u5224\u5B9A\u5BF9\u6BD4\u5EA6\uFF1A\u8BF7\u786E\u8BA4\u6587\u5B57\u4E0E\u5176\u5B9E\u9645\u843D\u70B9\u80CC\u666F \u2265${need}:1`,
      elId: stats.elId
    };
  }
  if (fgTransparent) {
    return {
      code: "contrast-unverified",
      severity: "warning",
      message: `${elLabel(ctx)} \u6587\u5B57\u8FD1\u5168\u900F\u660E\uFF08\u6E10\u53D8\u5B57/\u88C5\u7F6E\u5B57\uFF09\uFF0C\u9759\u6001\u65E0\u6CD5\u5224\u5B9A\u53EF\u8BFB\u6027`,
      elId: stats.elId
    };
  }
  if (!fg) fg = { r: 0, g: 0, b: 0, a: 1 };
  let bgEff = { r: 255, g: 255, b: 255, a: 1 };
  for (const layer of layers) bgEff = composite(layer, bgEff);
  const fgEff = { ...fg, a: fg.a * fgProd };
  const visible = composite(fgEff, bgEff);
  const ratio = contrastRatio(visible, bgEff);
  if (ratio < need - 0.05) {
    return {
      code: "contrast-low",
      severity: "error",
      message: `${elLabel(ctx)} \u6587\u5B57\u4E0E\u80CC\u666F\u5BF9\u6BD4\u5EA6 ${ratio.toFixed(2)}:1\uFF0C\u4F4E\u4E8E${large ? "\u5927\u5B57 3" : "\u6B63\u6587 4.5"}:1\uFF1A\u8BF7\u8C03\u6DF1/\u8C03\u6D45\u6587\u5B57\u8272\u6216\u80CC\u666F\u8272`,
      elId: stats.elId
    };
  }
  return null;
}
function lintPoster(root, opts) {
  const issues = [];
  const { w, h } = stageSize(root, opts.width, opts.height);
  const safeX = w * SAFE_RATIO;
  const safeY = h * SAFE_RATIO;
  const nodes = [];
  let order = 0;
  const visit = (node, parent) => {
    if (node.type !== "element") return;
    const ctx = { el: node, parent, index: order++ };
    nodes.push(ctx);
    node.children.forEach((c) => visit(c, ctx));
  };
  root.children.forEach((c) => visit(c));
  const stageEl = findStage(root);
  const annotated = nodes.filter((n) => getAttr(n.el, "data-el-type") !== void 0);
  const textNodes = annotated.filter((n) => getAttr(n.el, "data-el-type") === "text");
  const stats = textNodes.map((ctx) => ({ ctx, s: textStats(ctx.el) }));
  for (const { ctx, s } of stats) {
    const box = elementBox(ctx.el, w, h);
    const edges = [];
    if (box.left !== void 0 && box.left < safeX - SAFE_EPS) {
      edges.push(`\u8DDD\u5DE6\u8FB9\u7F18 ${Math.round(box.left)}px < \u5B89\u5168\u533A ${Math.round(safeX)}px`);
    }
    if (box.top !== void 0 && box.top < safeY - SAFE_EPS) {
      edges.push(`\u8DDD\u4E0A\u8FB9\u7F18 ${Math.round(box.top)}px < \u5B89\u5168\u533A ${Math.round(safeY)}px`);
    }
    if (box.left !== void 0 && box.width !== void 0 && box.left + box.width > w - safeX + SAFE_EPS) {
      edges.push(`\u53F3\u7F18 ${Math.round(box.left + box.width)}px \u8D85\u51FA\u53F3\u4FA7\u5B89\u5168\u533A\uFF08\u753B\u5E03 ${w}px\uFF0C\u987B \u2264${Math.round(w - safeX)}px\uFF09`);
    }
    if (edges.length > 0) {
      issues.push({
        code: "safe-area",
        severity: "error",
        message: `${getAttr(ctx.el, "data-name") ?? "\u6587\u5B57\u5143\u7D20"}\uFF08${s.elId}\uFF09${edges.join("\uFF1B")}\u2014\u2014\u8BF7\u79FB\u52A8\u6216\u6536\u7A84\u5230\u5B89\u5168\u533A\u5185\uFF08\u88C5\u9970\u53EF\u51FA\u8840\uFF09`,
        elId: s.elId
      });
    }
  }
  for (const { ctx, s } of stats) {
    const issue = contrastIssue(ctx, s);
    if (issue) issues.push(issue);
  }
  for (const { ctx, s } of stats) {
    const box = elementBox(ctx.el, w, h);
    if (box.left === void 0 || box.top === void 0 || box.width === void 0) continue;
    const height = estimateTextHeight(s, box);
    if (height === void 0) continue;
    const textRect = { left: box.left, top: box.top, width: box.width, height };
    for (const other of nodes) {
      if (other.index <= ctx.index) continue;
      let p = other.parent;
      let insideText = false;
      while (p) {
        if (p.el === ctx.el) {
          insideText = true;
          break;
        }
        p = p.parent;
      }
      if (insideText) continue;
      const oBox = elementBox(other.el, w, h);
      if (oBox.left === void 0 || oBox.top === void 0 || oBox.width === void 0 || !oBox.heightExplicit) continue;
      const bg = solidBackground(other.el);
      if (!bg || bg === "gradient" || bg.a < 0.5) continue;
      if (rectsOverlap(textRect, { left: oBox.left, top: oBox.top, width: oBox.width, height: oBox.height })) {
        issues.push({
          code: "text-covered",
          severity: "warning",
          message: `${getAttr(ctx.el, "data-name") ?? "\u6587\u5B57"}\uFF08${s.elId}\uFF09\u7591\u4F3C\u88AB ${getAttr(other.el, "data-name") ?? getAttr(other.el, "data-el-id")}\uFF08\u4E0D\u900F\u660E\u80CC\u666F\uFF09\u906E\u6321\uFF1A\u8BF7\u8C03\u5C42\u5E8F\uFF08DOM \u524D\u540E\uFF09\u6216\u79FB\u5F00`,
          elId: s.elId
        });
        break;
      }
    }
  }
  if (opts.fontWhitelist) {
    const wl = opts.fontWhitelist.map((f) => f.toLowerCase());
    for (const { s } of stats) {
      if (s.family && !wl.includes(s.family.toLowerCase())) {
        issues.push({
          code: "font-not-allowed",
          severity: "error",
          message: `\u5B57\u4F53\u300C${s.family}\u300D\u4E0D\u5728\u767D\u540D\u5355\uFF08${opts.fontWhitelist.join("\u3001")}\uFF09\uFF1A\u8BF7\u6539\u7528\u767D\u540D\u5355\u5B57\u4F53`,
          elId: s.elId
        });
      }
    }
  }
  const families = new Set(stats.map((x) => x.s.family).filter(Boolean));
  if (families.size > 2) {
    issues.push({
      code: "too-many-families",
      severity: "warning",
      message: `\u5B57\u65CF ${families.size} \u4E2A\uFF08${[...families].join("\u3001")}\uFF09\u8D85\u8FC7 2 \u4E2A\uFF1A\u8BF7\u6536\u655B\u5230 \u22642 \u65CF`
    });
  }
  const weights = new Set(stats.map((x) => x.s.weight));
  if (weights.size > 3) {
    issues.push({
      code: "too-many-weights",
      severity: "warning",
      message: `\u5B57\u91CD ${weights.size} \u6863\uFF08${[...weights].join("/")}\uFF09\u8D85\u8FC7 3 \u6863\uFF1A\u8BF7\u6536\u655B\u5230 \u22643 \u6863`
    });
  }
  const sizes = new Set(
    stats.map((x) => x.s.sizePx).filter((x) => x !== void 0)
  );
  if (sizes.size > 3) {
    issues.push({
      code: "too-many-sizes",
      severity: "warning",
      message: `\u5B57\u53F7\u5C42\u7EA7 ${sizes.size} \u7EA7\uFF08${[...sizes].sort((a, b) => a - b).join("/")}px\uFF09\u8D85\u8FC7 3 \u7EA7\uFF1A\u8BF7\u6536\u655B\u5230 \u22643 \u7EA7`
    });
  }
  for (const { s } of stats) {
    if (s.sizePx !== void 0 && s.sizePx <= 18 && s.spacingPx !== void 0 && s.spacingPx > 0.05 * s.sizePx) {
      issues.push({
        code: "tracked-small",
        severity: "warning",
        message: `${s.elId ?? "\u5C0F\u5B57"}\uFF08${s.sizePx}px\uFF0C\u5B57\u8DDD ${s.spacingPx}px \u2248 ${(s.spacingPx / s.sizePx).toFixed(2)}em\uFF09\u5B57\u8DDD\u62C9\u5F00\u7684\u5C0F\u6807\u7B7E\u662F AI \u5473\u7279\u5F81\uFF1A\u5B57\u8DDD\u8BF7 \u2264${(0.05 * s.sizePx).toFixed(2)}px`,
        elId: s.elId
      });
    }
  }
  const colorKeys = /* @__PURE__ */ new Map();
  const gradientEls = [];
  for (const { el } of nodes) {
    const decls = parseDeclarations(getAttr(el, "style") ?? "");
    for (const d of decls) {
      const prop = d.prop.toLowerCase();
      const interesting = prop === "color" || prop === "background" || prop === "background-color" || prop === "background-image" || prop.startsWith("border") || prop === "box-shadow" || prop === "text-shadow" || prop === "-webkit-text-stroke";
      if (!interesting) continue;
      for (const c of extractColors(d.value)) {
        colorKeys.set(rgbKey(c), (colorKeys.get(rgbKey(c)) ?? 0) + 1);
      }
    }
    for (const c of svgColors(el)) colorKeys.set(rgbKey(c), (colorKeys.get(rgbKey(c)) ?? 0) + 1);
    const gv = gradientValue(el);
    if (gv) gradientEls.push({ ctx: nodes.find((n) => n.el === el), value: gv });
  }
  if (colorKeys.size > 8) {
    issues.push({
      code: "too-many-colors",
      severity: "warning",
      message: `\u552F\u4E00\u989C\u8272 ${colorKeys.size} \u4E2A\u8D85\u8FC7 8 \u4E2A\uFF1A\u8BF7\u6536\u655B\u5230\u4E00\u7EC4 5\u20137 \u8272\u677F`
    });
  }
  if (opts.palette) {
    const allowed = new Set(opts.palette.map((c) => parseCssColor(c)).filter(Boolean).map((c) => rgbKey(c)));
    const drift = [...colorKeys.keys()].filter((k) => !allowed.has(k));
    if (drift.length > 0) {
      issues.push({
        code: "palette-drift",
        severity: "warning",
        message: `${drift.length} \u4E2A\u989C\u8272\u4E0D\u5728\u7ED9\u5B9A\u8272\u677F\u5185\uFF1A\u8BF7\u53EA\u4F7F\u7528\u8272\u677F\u8272\u6216\u5176\u900F\u660E\u5EA6\u53D8\u4F53`
      });
    }
  }
  for (const ctx of nodes) {
    const isStage = ctx.el === stageEl;
    if (!isStage && getAttr(ctx.el, "data-el-type") === void 0) continue;
    const bg = solidBackground(ctx.el);
    if (!bg || bg === "gradient" || !isPureBlackWhite(bg)) continue;
    const box = elementBox(ctx.el, w, h);
    const area = box.width !== void 0 && box.height !== void 0 ? box.width * box.height : 0;
    if (isStage || area >= 0.2 * w * h) {
      issues.push({
        code: "pure-black-white",
        severity: "warning",
        message: `${isStage ? "\u753B\u5E03" : getAttr(ctx.el, "data-el-id")} \u5927\u9762\u79EF\u5E95\u8272\u4E3A\u7EAF${rgbKey(bg) === "0,0,0" ? "\u9ED1 #000000" : "\u767D #ffffff"}\uFF1A\u5EFA\u8BAE\u6539\u7528\u5E26\u8272\u76F8\u7684\u6DF1\u6D45\u8272\uFF08\u5982 #17181c / #f7f4ee\uFF09`,
        elId: getAttr(ctx.el, "data-el-id")
      });
    }
  }
  for (const { ctx, value } of gradientEls) {
    const grads = gradientStops(value);
    if (grads.some((g) => isAiTasteGradient(g))) {
      issues.push({
        code: "purple-blue-gradient",
        severity: "warning",
        message: `${getAttr(ctx.el, "data-name") ?? getAttr(ctx.el, "data-el-id")} \u542B\u7D2B\u84DD/\u7D2B\u7C89/\u9752\u6697\u6E10\u53D8\uFF08AI \u5473\u9ED8\u8BA4\u62D2\u7EDD\uFF1B\u7528\u6237\u660E\u786E\u8981\u6C42\u53EF\u653E\u884C\uFF0C\u4F46\u4FDD\u8BC1\u6587\u5B57\u53EF\u8BFB\uFF09`,
        elId: getAttr(ctx.el, "data-el-id")
      });
    }
    const hasBlur = parseDeclarations(getAttr(ctx.el, "style") ?? "").some(
      (d) => (d.prop.toLowerCase() === "filter" || d.prop.toLowerCase() === "backdrop-filter") && /blur\(/i.test(d.value)
    );
    if (hasBlur && grads.some((g) => hasColorGlowStop(g))) {
      issues.push({
        code: "glow-wash",
        severity: "warning",
        message: `${getAttr(ctx.el, "data-name") ?? getAttr(ctx.el, "data-el-id")} \u7591\u4F3C\u5F69\u8272\u5149\u6591\uFF08blur + \u5F84\u5411\u5F69\u8272\u6E10\u9690\uFF09\uFF1A\u9ED8\u8BA4\u62D2\u7EDD\uFF0C\u4FDD\u7559\u4E00\u4E2A\u89C6\u89C9\u88C5\u7F6E\u5373\u53EF`,
        elId: getAttr(ctx.el, "data-el-id")
      });
    }
  }
  for (const { el } of nodes) {
    const decls = parseDeclarations(getAttr(el, "style") ?? "");
    for (const prop of ["box-shadow", "text-shadow"]) {
      const d = decls.find((x) => x.prop.toLowerCase() === prop);
      if (!d) continue;
      for (const layer of splitTopLevel(d.value, ",")) {
        const numbers = layer.replace(/(#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([^)]*\))/gi, " ");
        const nums = numbers.match(/-?[\d.]+(?:px)?/g) ?? [];
        const dx = parseFloat(nums[0] ?? "999");
        const dy = parseFloat(nums[1] ?? "999");
        const colored = (layer.match(/(#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([^)]*\))/gi) ?? []).map((t) => parseCssColor(t)).some((c) => c && c.a > 0.05 && !isPureBlackWhite(c));
        if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1 && colored) {
          issues.push({
            code: "glow-wash",
            severity: "warning",
            message: `${getAttr(el, "data-name") ?? getAttr(el, "data-el-id")} \u7684 ${prop} \u4E3A\u96F6\u504F\u79FB\u5F69\u8272\u53D1\u5149\uFF08AI \u5473\u5149\u6548\uFF09\uFF1A\u8BF7\u53BB\u6389\u6216\u6539\u7528\u5E38\u89C4\u6295\u5F71`,
            elId: getAttr(el, "data-el-id")
          });
          break;
        }
      }
    }
  }
  const cardNodes = annotated.filter(
    (ctx) => ctx.el !== stageEl && getAttr(ctx.el, "data-el-type") !== "text" && isCardLike(ctx.el, w, h)
  );
  for (const child of cardNodes) {
    let p = child.parent;
    let nested = false;
    while (p) {
      if (cardNodes.some((c) => c.el === p.el)) {
        nested = true;
        break;
      }
      p = p.parent;
    }
    if (nested) {
      issues.push({
        code: "card-in-card",
        severity: "warning",
        message: `${getAttr(child.el, "data-name") ?? getAttr(child.el, "data-el-id")} \u662F\u5361\u7247\u5957\u5361\u7247\uFF08\u5916\u5C42\u5BB9\u5668\u5DF2\u6709\u80CC\u666F/\u8FB9\u6846\uFF09\uFF1A\u6D77\u62A5\u4E0D\u8981\u7F51\u9875\u5F0F\u5361\u7247\u5D4C\u5957`,
        elId: getAttr(child.el, "data-el-id")
      });
    }
  }
  const budget = findSizeBudget(w, h);
  if (budget) {
    const total = stats.reduce((sum, x) => sum + x.s.text.replace(/\s/g, "").length, 0);
    if (total > budget.maxChars) {
      issues.push({
        code: "text-budget",
        severity: "warning",
        message: `\u5168\u6587\u6863 ${total} \u5B57\u8D85\u8FC7\u8BE5\u5C3A\u5BF8\u9884\u7B97 ${budget.maxChars} \u5B57\uFF1A\u8BF7\u5220\u51CF\u5230\u8BFB\u8005\u884C\u52A8\u9700\u8981\u7684\u4FE1\u606F`
      });
    }
  }
  if (!opts.allowEmoji) {
    for (const { s } of stats) {
      if (containsEmoji(s.text)) {
        issues.push({
          code: "emoji-icon",
          severity: "warning",
          message: `${s.elId ?? "\u6587\u672C"} \u542B emoji\uFF1A\u672C\u573A\u666F\u4E0D\u7528 emoji \u5F53\u56FE\u6807\uFF0C\u8BF7\u6539\u7528\u51E0\u4F55/SVG \u8868\u8FBE`,
          elId: s.elId
        });
      }
    }
  }
  return issues;
}
function lintPosterHtml(html, opts) {
  try {
    return lintPoster(parseDocument(html), opts);
  } catch {
    return [
      {
        code: "lint-parse-failed",
        severity: "warning",
        message: "\u6587\u6863\u65E0\u6CD5\u89E3\u6790\uFF0C\u8BBE\u8BA1 lint \u8DF3\u8FC7"
      }
    ];
  }
}
export {
  LINT_ERROR_CODES,
  lintPoster,
  lintPosterHtml
};
