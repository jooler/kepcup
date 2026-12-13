/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/size-guide.ts; TS stripped by esbuild. Do not edit by hand. */
const SIZE_BUDGETS = [
  {
    preset: "wechat-cover",
    width: 900,
    height: 383,
    titlePx: [48, 72],
    subtitlePx: [18, 24],
    bodyPx: [14, 18],
    maxTextBlocks: 3,
    maxChars: 40,
    safeXPx: 36,
    safeYPx: 15
  },
  {
    preset: "xhs-note",
    width: 1242,
    height: 1660,
    titlePx: [72, 120],
    subtitlePx: [26, 36],
    bodyPx: [22, 30],
    maxTextBlocks: 6,
    maxChars: 180,
    safeXPx: 50,
    safeYPx: 66
  },
  {
    preset: "xhs-vertical",
    width: 1080,
    height: 1440,
    titlePx: [64, 108],
    subtitlePx: [24, 32],
    bodyPx: [20, 28],
    maxTextBlocks: 5,
    maxChars: 140,
    safeXPx: 43,
    safeYPx: 58
  },
  {
    preset: "square-1080",
    width: 1080,
    height: 1080,
    titlePx: [64, 108],
    subtitlePx: [24, 32],
    bodyPx: [20, 28],
    maxTextBlocks: 4,
    maxChars: 100,
    safeXPx: 43,
    safeYPx: 43
  },
  {
    preset: "video-cover",
    width: 1920,
    height: 1080,
    titlePx: [96, 160],
    subtitlePx: [32, 44],
    bodyPx: [24, 32],
    maxTextBlocks: 4,
    maxChars: 80,
    safeXPx: 77,
    safeYPx: 43
  },
  {
    preset: "classic-4-3",
    width: 1200,
    height: 900,
    titlePx: [72, 120],
    subtitlePx: [28, 38],
    bodyPx: [22, 30],
    maxTextBlocks: 4,
    maxChars: 100,
    safeXPx: 48,
    safeYPx: 36
  }
];
function findSizeBudget(width, height) {
  return SIZE_BUDGETS.find((b) => b.width === width && b.height === height);
}
function sizeBrief(width, height) {
  const b = findSizeBudget(width, height);
  if (!b) {
    return `## \u5C3A\u5BF8\u9884\u7B97
- \u975E\u6807\u51C6\u5C3A\u5BF8 ${width}\xD7${height}px\uFF1A\u6B63\u6587\u8DDD\u5DE6\u53F3\u8FB9\u7F18 \u2265${Math.round(width * 0.04)}px\u3001\u8DDD\u4E0A\u8FB9\u7F18 \u2265${Math.round(height * 0.04)}px\uFF1B\u5B57\u53F7\u4E0E\u5B57\u6570\u81EA\u884C\u6309\u753B\u5E03\u6BD4\u4F8B\u514B\u5236\u5B89\u6392`;
  }
  return `## \u5C3A\u5BF8\u9884\u7B97\uFF08\u672C\u5355 ${b.width}\xD7${b.height} = ${b.preset}\uFF09
- \u5B57\u53F7\u8D77\u70B9\uFF1A\u6807\u9898 ${b.titlePx[0]}\u2013${b.titlePx[1]}px\uFF1B\u526F\u6807\u9898 ${b.subtitlePx[0]}\u2013${b.subtitlePx[1]}px\uFF1B\u6B63\u6587 ${b.bodyPx[0]}\u2013${b.bodyPx[1]}px\uFF08\u6587\u6848\u957F\u53EF\u964D\u4E00\u6863\uFF0C\u4F46\u4E0D\u4F4E\u4E8E\u53EF\u8BFB\u4E0B\u9650\uFF09
- \u6587\u672C\u5757 \u2264${b.maxTextBlocks} \u4E2A\uFF1B\u5168\u6587\u6863\u603B\u5B57\u6570 \u2264${b.maxChars} \u5B57
- \u5B89\u5168\u533A\uFF1A\u6B63\u6587\u8DDD\u5DE6\u53F3\u8FB9\u7F18 \u2265${b.safeXPx}px\u3001\u8DDD\u4E0A\u8FB9\u7F18 \u2265${b.safeYPx}px\uFF08\u786C\u89C4\u5219\uFF0C\u88C5\u9970\u53EF\u51FA\u8840\uFF09
- \u884C\u9AD8\uFF1A\u6807\u9898 1.05\u20131.25\uFF0C\u6B63\u6587 1.5\u20131.7`;
}
export {
  SIZE_BUDGETS,
  findSizeBudget,
  sizeBrief
};
