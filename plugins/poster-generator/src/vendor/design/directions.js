/* Vendored from poster_generator@3519ec1 apps/server/src/ai/design/directions.ts; TS stripped by esbuild. Do not edit by hand. */
import { fnv1a32 } from "./hash.js";
const DIRECTIONS = [
  {
    id: "editorial",
    name: "\u62A5\u520A\u7F16\u8F91",
    intent: "\u50CF\u4E00\u672C\u6709\u7ACB\u573A\u7684\u520A\u7269\u5C01\u9762\uFF1A\u6587\u5B57\u662F\u4E3B\u89D2\uFF0C\u5B57\u53F7\u4E0E\u5206\u680F\u5EFA\u7ACB\u79E9\u5E8F\uFF0C\u514B\u5236\u4F46\u4E0D\u5BE1\u6DE1\u3002",
    keywords: [
      "\u6587\u5B66",
      "\u8BFB\u4E66",
      "\u4E66\u8BC4",
      "\u4E13\u680F",
      "\u89C2\u70B9",
      "\u8BC4\u8BBA",
      "\u957F\u6587",
      "\u6742\u5FD7",
      "\u520A\u7269",
      "\u8BBF\u8C08",
      "\u4EBA\u6587",
      "\u5386\u53F2",
      "\u54F2\u5B66",
      "\u968F\u7B14",
      "\u7279\u7A3F",
      "\u6587\u5316",
      "\u5E72\u8D27",
      "\u76D8\u70B9",
      "\u77E5\u8BC6",
      "\u81EA\u5A92\u4F53"
    ],
    bestFor: "\u4E66\u8BC4\u3001\u4E13\u680F\u3001\u957F\u6587\u3001\u8BBF\u8C08\u3001\u4EBA\u6587\u9009\u9898\u3001\u8BBA\u6587\u9009\u9898\u3001\u6587\u5316\u4E13\u9898",
    palette: {
      paper: "#eceae4",
      ink: "#15171b",
      muted: "#5d6266",
      rule: "#bfbeb8",
      accent: "#1f4fd8",
      accentInk: "#ffffff"
    },
    fonts: { display: "Noto Serif SC", body: "Noto Sans SC", latin: "Playfair Display" },
    composition: [
      "\u5927\u6807\u9898\u8DE8\u680F\uFF0C\u6700\u591A\u4E24\u884C\uFF1B\u6807\u9898\u4E0E\u6B63\u6587\u5171\u7528\u4E00\u6761\u5DE6\u57FA\u7EBF",
      "\u6B63\u6587\u6210\u5217\uFF0C\u680F\u5BBD 18\u201328 \u5B57\uFF1B\u7528\u680F\u8DDD\u800C\u4E0D\u662F\u5361\u7247\u5206\u7EC4",
      "\u9996\u5B57\u4E0B\u6C89\u3001\u5F15\u6587\u3001\u9875\u7801/\u671F\u53F7\u53EA\u5728\u6709\u771F\u5B9E\u4FE1\u606F\u65F6\u4F7F\u7528",
      "\u7EC6\u7EBF\u5206\u9694\u680F\u76EE\uFF1B\u6574\u5F20\u56FE\u53EA\u7528\u4E00\u6761\u4E3B\u8F74\uFF08\u901A\u5E38\u5DE6\u5BF9\u9F50\uFF09"
    ],
    texture: ["\u6781\u8F7B\u7EB8\u7EB9\u6216\u5355\u8272\u566A\u70B9", "\u5355\u8272\u6CB9\u58A8\u611F\uFF0C\u4E0D\u8981\u5F69\u8272\u6E10\u53D8", "\u5927\u9762\u79EF\u7559\u767D 45\u201365%"],
    signatureMoves: ["\u4E00\u4E2A\u8D85\u5927\u5F15\u53F7\u6216\u9996\u5B57", "\u4E00\u6761\u8DE8\u680F\u7EC6\u7EBF", "\u628A\u671F\u53F7/\u680F\u76EE\u505A\u6210\u771F\u5B9E\u4FE1\u606F"],
    doNot: ["\u7C73\u8272\u7EB8 + \u9676\u571F\u7EA2", "\u5370\u7AE0", "\u4E09\u5361\u5E76\u6392", "\u6BCF\u4E2A\u6807\u9898\u4E0A\u65B9\u90FD\u52A0\u7709\u6807"]
  },
  {
    id: "swiss",
    name: "\u745E\u58EB\u7F51\u683C",
    intent: "\u7528\u7F51\u683C\u3001\u5B57\u53F7\u5BF9\u6BD4\u548C\u4E0D\u5BF9\u79F0\u7559\u767D\u5EFA\u7ACB\u79E9\u5E8F\uFF1B\u8BA9\u6570\u5B57\u548C\u7ED3\u6784\u672C\u8EAB\u6210\u4E3A\u89C6\u89C9\u3002",
    keywords: [
      "\u79D1\u6280",
      "\u4EA7\u54C1",
      "\u7CFB\u7EDF",
      "\u5E73\u53F0",
      "\u5DE5\u5177",
      "saas",
      "ai",
      "\u4E92\u8054\u7F51",
      "\u6570\u7801",
      "\u6548\u7387",
      "\u8F6F\u4EF6",
      "\u67B6\u6784",
      "\u53D1\u5E03\u4F1A",
      "\u6570\u636E",
      "\u6307\u6807"
    ],
    bestFor: "\u79D1\u6280\u4EA7\u54C1\u3001\u7CFB\u7EDF/\u5E73\u53F0\u3001\u6548\u7387\u5DE5\u5177\u3001\u53D1\u5E03\u4F1A\u3001\u6570\u636E\u578B\u5185\u5BB9",
    palette: {
      paper: "#f4f4f1",
      ink: "#101114",
      muted: "#64676c",
      rule: "#d2d2cc",
      accent: "#e2231a",
      accentInk: "#ffffff"
    },
    fonts: { display: "Noto Sans SC", body: "Noto Sans SC", latin: "Space Grotesk" },
    composition: [
      "12 \u680F\u7F51\u683C\uFF1B\u6807\u9898\u8DE8 6\u20139 \u680F\uFF0C\u6B63\u6587\u538B\u5230 3\u20135 \u680F",
      "\u8D85\u5927\u6570\u5B57/\u7F16\u53F7\u505A\u951A\u70B9\uFF0C\u4E0E\u6807\u9898\u5F62\u6210 1.5 \u500D\u4EE5\u4E0A\u5B57\u53F7\u5DEE",
      "\u53D1\u4E1D\u7EBF\u5206\u533A\uFF0C\u96F6\u5706\u89D2\uFF1B\u8272\u5757\u53EA\u7528\u6765\u538B\u4F4F\u4E00\u7EC4\u4FE1\u606F",
      "\u975E\u5BF9\u79F0\u6784\u56FE\uFF1A\u4E3B\u89C6\u89C9\u5360 60%\uFF0C\u4FE1\u606F\u7559\u5728\u4E00\u4FA7\u6216\u5E95\u90E8"
    ],
    texture: ["\u7EAF\u8272\u3001\u65E0\u7EB9\u7406", "\u7F51\u683C\u7EBF/\u523B\u5EA6\u7EBF", "\u5927\u9762\u79EF\u767D\uFF0C\u4E0D\u8981\u7EB8\u611F"],
    signatureMoves: ["\u4E00\u4E2A\u8D85\u5927\u6570\u5B57", "\u4E00\u6761\u8D2F\u7A7F\u5168\u5E45\u7684\u57FA\u7EBF", "\u628A\u4FE1\u606F\u6392\u6210\u771F\u6B63\u7684\u8868\u683C"],
    doNot: ["\u5706\u89D2\u5361\u7247", "\u6E10\u53D8/\u5149\u6591", "\u5C45\u4E2D\u5806\u53E0", "\u6240\u6709\u5143\u7D20\u7B49\u6743"]
  },
  {
    id: "dark-signal",
    name: "\u6697\u8272\u4FE1\u53F7",
    intent: "\u6697\u5E95\u6D45\u5B57\uFF0C\u7528\u4E00\u4E2A\u4FE1\u53F7\u8272\u548C\u5C11\u91CF\u5149\u611F\u5236\u9020\u53D1\u5E03/\u60AC\u5FF5/\u591C\u95F4\u6C1B\u56F4\u3002",
    keywords: [
      "\u53D1\u5E03",
      "\u9884\u544A",
      "\u591C\u95F4",
      "\u672A\u6765",
      "\u79D1\u5E7B",
      "\u6E38\u620F",
      "\u7535\u5F71",
      "\u9996\u6620",
      "\u60AC\u5FF5",
      "\u6697\u8272",
      "\u97F3\u4E50\u8282",
      "\u76F4\u64AD",
      "\u5012\u8BA1\u65F6",
      "\u7535\u7ADE",
      "\u8D5B\u535A"
    ],
    bestFor: "\u53D1\u5E03\u4F1A\u3001\u9884\u544A\u3001\u7535\u5F71/\u6E38\u620F\u3001\u591C\u95F4\u6D3B\u52A8\u3001\u79D1\u6280\u60AC\u5FF5\u3001\u5012\u8BA1\u65F6",
    palette: {
      paper: "#121418",
      ink: "#f2efe8",
      muted: "#9aa0aa",
      rule: "#343841",
      accent: "#ffb000",
      accentInk: "#1a1200"
    },
    fonts: { display: "Smiley Sans", body: "Noto Sans SC", latin: "Space Grotesk" },
    composition: [
      "\u6697\u5E95\u5360 80% \u4EE5\u4E0A\uFF1B\u6807\u9898\u538B\u5728\u5149/\u8272\u7684\u8FB9\u7F18\uFF0C\u4E0D\u8981\u5C45\u4E2D\u60AC\u6D6E",
      "\u7EC6\u7EBF\u523B\u5EA6\u3001\u5750\u6807\u3001\u65F6\u95F4\u7801\u5EFA\u7ACB\u201C\u4EEA\u8868\u201D\u611F",
      "\u4E00\u4E2A\u53D1\u5149\u70B9\u6216\u4E00\u6761\u5149\u5E26\uFF1B\u5149\u53EA\u51FA\u73B0\u5728\u4E00\u4E2A\u533A\u57DF",
      "\u4FE1\u606F\u9760\u8FB9\uFF0C\u4E3B\u89C6\u89C9\u533A\u7559\u7A7A\uFF1B\u7528\u5BF9\u89D2\u7EBF\u6216\u7EB5\u5411\u5206\u5272\u5236\u9020\u5F20\u529B"
    ],
    texture: ["\u566A\u70B9/\u626B\u63CF\u7EBF/\u5FAE\u5F31\u5149\u6655", "\u91D1\u5C5E\u6216\u73BB\u7483\u8D28\u611F\uFF08CSS \u6E10\u53D8\uFF09", "\u6DF1\u8272\u53EA\u505A\u5355\u8272\u660E\u5EA6\u53D8\u5316"],
    signatureMoves: ["\u5012\u8BA1\u65F6/\u65F6\u95F4\u7801", "\u4E00\u4E2A\u4FE1\u53F7\u70B9", "\u7EC6\u7EBF\u523B\u5EA6"],
    doNot: ["\u7D2B\u84DD\u6E10\u53D8", "\u591A\u4E2A\u9713\u8679\u8272", "\u5F69\u8272 mesh", "\u53D1\u5149\u5B57\u5230\u5904\u7528"]
  },
  {
    id: "literary",
    name: "\u624B\u5199\u4EBA\u6587",
    intent: "\u7528\u7559\u767D\u3001\u624B\u5199/\u5B8B\u4F53\u548C\u514B\u5236\u7684\u58A8\u8272\uFF0C\u8BA9\u6587\u5B57\u50CF\u4E00\u9875\u624B\u7A3F\u6216\u4E00\u5C01\u4FE1\u3002",
    keywords: [
      "\u8BD7",
      "\u8BD7\u6B4C",
      "\u5B8B\u8BD7",
      "\u5510\u8BD7",
      "\u8BD7\u8BCD",
      "\u53E4\u6587",
      "\u6587\u5B66",
      "\u6563\u6587",
      "\u60C5\u611F",
      "\u6545\u4E8B",
      "\u624B\u5199",
      "\u4E66\u4FE1",
      "\u65E5\u8BB0",
      "\u751F\u6D3B",
      "\u6E29\u67D4",
      "\u6587\u827A",
      "\u6CBB\u6108",
      "\u56DE\u5FC6",
      "\u544A\u522B",
      "\u9605\u8BFB",
      "\u6C11\u8C23"
    ],
    bestFor: "\u8BD7\u6B4C\u3001\u6563\u6587\u3001\u60C5\u611F\u6545\u4E8B\u3001\u9605\u8BFB\u3001\u624B\u4F5C\u3001\u751F\u6D3B\u968F\u7B14\u3001\u6C11\u8C23",
    palette: {
      paper: "#f4f1e9",
      ink: "#232821",
      muted: "#666b61",
      rule: "#d5d0c2",
      accent: "#3f5d4a",
      accentInk: "#f7f4ec"
    },
    fonts: { display: "LXGW WenKai", body: "Noto Serif SC", latin: "Caveat" },
    composition: [
      "\u5927\u7559\u767D 55\u201375%\uFF1B\u5185\u5BB9\u96C6\u4E2D\u5728\u4E00\u6761\u7AD6\u8F74\u6216\u5DE6\u4E0A/\u53F3\u4E0B\u89D2",
      "\u6807\u9898\u53EF\u4EE5\u7AD6\u6392\u3001\u9519\u843D\u6216\u624B\u5199\uFF1B\u6B63\u6587\u4FDD\u6301\u5B89\u9759\u7684\u5C0F\u5B57\u53F7",
      "\u4E00\u6761\u7EC6\u7EBF\u3001\u4E00\u679A\u5C0F\u56FE\u5F62\u6216\u4E00\u4E2A\u58A8\u70B9\u5373\u53EF\uFF0C\u4E0D\u8981\u53E0\u52A0",
      "\u4FE1\u606F\u538B\u5230\u8FB9\u7F18\uFF0C\u50CF\u9875\u8FB9\u6CE8"
    ],
    texture: ["\u7EB8\u7EB9/\u6C34\u6E0D/\u8F7B\u5FAE\u58A8\u6655", "\u5355\u8272\u6216\u53CC\u8272\uFF0C\u4E0D\u8981\u9AD8\u9971\u548C", "\u4F4E\u5BF9\u6BD4\u3001\u67D4\u548C"],
    signatureMoves: ["\u624B\u5199\u6807\u9898", "\u4E00\u53E5\u7AD6\u6392\u5C0F\u5B57", "\u4E00\u679A\u6781\u5C0F\u7684\u58A8\u70B9/\u7EBF"],
    doNot: ["\u5370\u7AE0", "\u7C73\u8272 + \u9676\u571F\u7EA2", "\u7C97\u9ED1\u9634\u5F71", "\u9AD8\u9971\u548C"]
  },
  {
    id: "pop",
    name: "\u9AD8\u9971\u548C\u6CE2\u666E",
    intent: "\u7528\u9AD8\u9971\u548C\u8272\u3001\u7C97\u5B57\u3001\u534A\u8C03\u548C\u9519\u4F4D\u5236\u9020\u6D3B\u52A8\u7684\u80FD\u91CF\uFF1B\u5141\u8BB8\u5435\uFF0C\u4F46\u8981\u5435\u5F97\u6709\u79E9\u5E8F\u3002",
    keywords: [
      "\u6D3B\u52A8",
      "\u4FC3\u9500",
      "\u5927\u4FC3",
      "\u6298\u6263",
      "\u65B0\u54C1",
      "\u6D3E\u5BF9",
      "\u97F3\u4E50",
      "\u6F6E\u6D41",
      "\u8857\u5934",
      "\u6BD4\u8D5B",
      "\u62DB\u52DF",
      "\u5E02\u96C6",
      "\u5C55\u6F14",
      "\u7EFC\u827A",
      "\u5F00\u4E1A",
      "\u5468\u5E74",
      "\u5E86\u5178",
      "\u81EA\u5A92\u4F53"
    ],
    bestFor: "\u6D3B\u52A8\u3001\u4FC3\u9500\u3001\u5F00\u4E1A\u3001\u6D3E\u5BF9\u3001\u5E02\u96C6\u3001\u7EFC\u827A\u3001\u8FD0\u52A8\u8D5B\u4E8B",
    palette: {
      paper: "#ffe600",
      ink: "#101010",
      muted: "#3d3d3d",
      rule: "#101010",
      accent: "#c70032",
      accentInk: "#ffffff",
      support: "#0047ff"
    },
    fonts: { display: "ZCOOL QingKe HuangYou", body: "Noto Sans SC", latin: "Anton" },
    composition: [
      "\u5BF9\u89D2\u7EBF/\u9519\u4F4D\u8272\u5757\uFF1B\u6807\u9898\u53EF\u4EE5\u63CF\u8FB9\u3001\u53E0\u5370\u3001\u91CD\u590D",
      "\u534A\u8C03\u70B9/\u6761\u7EB9/\u8D34\u7EB8\uFF1B\u4FE1\u606F\u5757\u50CF\u6807\u7B7E\u4E00\u6837\u8D34\u5728\u8FB9\u7F18",
      "\u6807\u9898\u5360 30\u201345% \u9AD8\u5EA6\uFF0C\u5B57\u53F7\u62C9\u5230\u6781\u9650",
      "\u5141\u8BB8\u8F7B\u5FAE\u65CB\u8F6C/\u9519\u4F4D\uFF0C\u4F46\u7F51\u683C\u4ECD\u7136\u5B58\u5728"
    ],
    texture: ["\u534A\u8C03\u70B9", "\u5957\u5370\u9519\u4F4D", "\u7C97\u7F51\u70B9/\u590D\u5370\u611F"],
    signatureMoves: ["\u63CF\u8FB9\u5927\u5B57", "\u9519\u4F4D\u8272\u5757", "\u4E00\u4E2A\u5DE8\u5927\u7684\u611F\u53F9\u53F7/\u6570\u5B57"],
    doNot: ["\u6E10\u53D8", "\u67D4\u548C\u9634\u5F71", "\u5927\u91CF\u7559\u767D", "\u7EC6\u7EBF\u6781\u7B80"]
  },
  {
    id: "festive",
    name: "\u8282\u5E86\u7EA2\u91D1",
    intent: "\u6DF1\u7EA2/\u58A8\u5E95\u914D\u91D1\u7EBF\uFF0C\u4E2D\u8F74\u5BF9\u79F0\uFF0C\u4EEA\u5F0F\u611F\u6765\u81EA\u8FB9\u6846\u3001\u5370\u7AE0\u548C\u7559\u767D\u3002",
    keywords: [
      "\u6625\u8282",
      "\u65B0\u5E74",
      "\u5143\u5BB5",
      "\u4E2D\u79CB",
      "\u7AEF\u5348",
      "\u56FD\u5E86",
      "\u8282\u65E5",
      "\u4F20\u7EDF",
      "\u56FD\u6F6E",
      "\u975E\u9057",
      "\u6C11\u4FD7",
      "\u5A5A\u793C",
      "\u56E2\u5706",
      "\u795D\u798F",
      "\u798F\u5B57",
      "\u5E74\u8D27",
      "\u5E99\u4F1A"
    ],
    bestFor: "\u6625\u8282/\u4E2D\u79CB/\u7AEF\u5348\u3001\u56FD\u6F6E\u3001\u975E\u9057\u3001\u5A5A\u793C\u3001\u6C11\u4FD7\u3001\u4F20\u7EDF\u54C1\u724C",
    palette: {
      paper: "#7a1f1f",
      ink: "#f7ead6",
      muted: "#dcb98f",
      rule: "#b8863f",
      accent: "#d4a24c",
      accentInk: "#2a1414"
    },
    fonts: { display: "Ma Shan Zheng", body: "Noto Serif SC" },
    composition: [
      "\u4E2D\u8F74\u5BF9\u79F0\uFF1B\u6807\u9898\u5C45\u4E2D\u6216\u7AD6\u6392\uFF0C\u4FE1\u606F\u5728\u4E0A/\u4E0B\u6536\u675F",
      "\u4E0A\u4E0B\u8FB9\u6846/\u89D2\u9970/\u5706\u5F62\u5F00\u7A97\uFF0C\u9009\u4E00\u4E2A\u4F5C\u4E3A\u4EEA\u5F0F\u88C5\u7F6E",
      "\u5370\u7AE0/\u6708\u4EAE/\u7A97\u82B1\u53EA\u7528\u4E00\u4E2A\uFF0C\u4E0D\u8981\u5806\u53E0",
      "\u7559\u767D 40\u201360%\uFF0C\u8BA9\u91D1\u8272\u7EBF\u6761\u6709\u547C\u5438"
    ],
    texture: ["\u91D1\u7EBF/\u70EB\u91D1\u611F\uFF08CSS \u6E10\u53D8\uFF09", "\u6DF1\u7EA2\u7EB8/\u7EC7\u7269\u7EB9", "\u5C11\u91CF\u5149\u6655"],
    signatureMoves: ["\u4E00\u679A\u5370\u7AE0", "\u4E00\u6761\u91D1\u7EBF\u8FB9\u6846", "\u4E00\u4E2A\u5706\u5F62\u6708/\u7A97"],
    doNot: ["\u5EC9\u4EF7\u91D1\u6E10\u53D8", "\u5F69\u8272\u5149\u6591", "\u5361\u901A\u63D2\u753B", "\u591A\u4E2A\u5370\u7AE0"]
  },
  {
    id: "fresh",
    name: "\u6E05\u65B0\u81EA\u7136",
    intent: "\u6D45\u8272\u3001\u67D4\u548C\u3001\u6709\u673A\u5F62\u72B6\u548C\u81EA\u7136\u8272\uFF0C\u50CF\u4E00\u672C\u751F\u6D3B\u65B9\u5F0F\u6742\u5FD7\u7684\u5185\u9875\u3002",
    keywords: [
      "\u7F8E\u98DF",
      "\u5496\u5561",
      "\u8336",
      "\u65C5\u884C",
      "\u81EA\u7136",
      "\u5065\u5EB7",
      "\u751F\u6D3B\u65B9\u5F0F",
      "\u690D\u7269",
      "\u82B1\u5349",
      "\u9C9C\u82B1",
      "\u5B63\u8282",
      "\u6625\u65E5",
      "\u590F\u65E5",
      "\u4EB2\u5B50",
      "\u5BB6\u5C45",
      "\u745C\u4F3D",
      "\u73AF\u4FDD",
      "\u9732\u8425"
    ],
    bestFor: "\u7F8E\u98DF\u3001\u5496\u5561/\u8336\u3001\u65C5\u884C\u3001\u5065\u5EB7\u3001\u4EB2\u5B50\u3001\u5BB6\u5C45\u3001\u751F\u6D3B\u65B9\u5F0F",
    palette: {
      paper: "#eef3ec",
      ink: "#1f2b24",
      muted: "#5e6f64",
      rule: "#c6d5ca",
      accent: "#27704f",
      accentInk: "#f7fbf7",
      support: "#f2a65a"
    },
    fonts: { display: "ZCOOL XiaoWei", body: "Noto Sans SC", latin: "Inter" },
    composition: [
      "\u6709\u673A\u5F27\u5F62/\u6CE2\u6D6A\u5206\u533A\uFF1B\u4E00\u5757\u67D4\u548C\u8272\u57DF\u538B\u4F4F\u4E3B\u4FE1\u606F",
      "\u6807\u9898\u9760\u5DE6\uFF0C\u4FE1\u606F\u6210\u7EC4\uFF1B\u4E0D\u8981\u628A\u5143\u7D20\u6492\u6EE1\u753B\u5E03",
      "\u5706\u89D2\u53EA\u5728\u8FD9\u91CC\u9002\u5EA6\u4F7F\u7528\uFF0C\u5168\u6587\u6863\u7EDF\u4E00\u4E00\u79CD\u534A\u5F84",
      "\u7559\u767D 50\u201370%\uFF0C\u8BA9\u989C\u8272\u547C\u5438"
    ],
    texture: ["\u6C34\u5F69/\u7EB8\u7EB9/\u67D4\u548C\u566A\u70B9", "\u6D45\u8272\u6E10\u53D8\u53EA\u505A\u540C\u8272\u76F8\u660E\u5EA6\u53D8\u5316", "\u4E0D\u8981\u7167\u7247\u611F"],
    signatureMoves: ["\u4E00\u6761\u53F6\u8109/\u6C34\u6CE2\u7EBF", "\u4E00\u5757\u6709\u673A\u5F62\u72B6\u8272\u57DF", "\u624B\u5199\u5C0F\u6CE8"],
    doNot: ["\u5177\u4F53\u690D\u7269\u63D2\u753B", "\u7167\u7247\u611F\u6E10\u53D8", "\u53EF\u7231\u8D34\u7EB8", "\u9AD8\u9971\u548C"]
  },
  {
    id: "mono",
    name: "\u6781\u7B80\u5355\u8272",
    intent: "\u53EA\u7528\u4E00\u5230\u4E24\u4E2A\u989C\u8272\uFF0C\u628A\u5B57\u4F53\u3001\u7559\u767D\u548C\u4E00\u6761\u7EBF\u505A\u5230\u6781\u81F4\uFF1B\u8BA9\u7248\u9762\u672C\u8EAB\u6210\u4E3A\u4F5C\u54C1\u3002",
    keywords: [
      "\u89C2\u70B9",
      "\u91D1\u53E5",
      "\u5C55\u89C8",
      "\u827A\u672F",
      "\u54C1\u724C",
      "\u5BA3\u8A00",
      "\u6781\u7B80",
      "\u9ED1\u767D",
      "\u6444\u5F71",
      "\u8BBE\u8BA1",
      "\u8BB2\u5EA7",
      "\u6D77\u62A5",
      "\u4E2A\u4EBA",
      "\u4F5C\u54C1\u96C6",
      "\u5EFA\u7B51\u5E08"
    ],
    bestFor: "\u89C2\u70B9\u3001\u91D1\u53E5\u3001\u5C55\u89C8\u3001\u827A\u672F\u3001\u54C1\u724C\u5BA3\u8A00\u3001\u8BB2\u5EA7\u3001\u4F5C\u54C1\u96C6",
    palette: {
      paper: "#f5f5f2",
      ink: "#101010",
      muted: "#666661",
      rule: "#c9c9c3",
      accent: "#d7261e",
      accentInk: "#ffffff"
    },
    fonts: { display: "Noto Sans SC", body: "Noto Sans SC", latin: "Archivo Black" },
    composition: [
      "\u6781\u7AEF\u5B57\u53F7\u5BF9\u6BD4\uFF1A\u8D85\u5927\u6807\u9898 vs \u6781\u5C0F\u6CE8\u91CA",
      "70% \u4EE5\u4E0A\u7559\u767D\uFF1B\u5185\u5BB9\u53EA\u5360\u4E00\u4E2A\u89D2\u6216\u4E00\u6761\u8FB9",
      "\u6807\u9898\u53EF\u65CB\u8F6C/\u7AD6\u6392/\u88C1\u5207\uFF1B\u4E00\u6761\u7EBF\u6216\u4E00\u4E2A\u70B9\u5373\u53EF",
      "\u53EA\u7528\u4E00\u4E2A\u5F3A\u8C03\u8272\uFF0C\u4E14\u9762\u79EF\u4E0D\u8D85\u8FC7 5%"
    ],
    texture: ["\u7EAF\u8272\u65E0\u7EB9\u7406", "\u6781\u8F7B\u7EB8\u5F20\u7EA4\u7EF4", "\u5355\u8272"],
    signatureMoves: ["\u4E00\u4E2A\u5B57\u5360\u6EE1\u534A\u5F20", "\u4E00\u6761\u7EA2\u7EBF", "\u6781\u5C0F\u7684\u4E00\u884C\u6CE8"],
    doNot: ["\u591A\u8272", "\u88C5\u9970\u56FE\u6807", "\u5706\u89D2\u5361\u7247", "\u6E10\u53D8"]
  },
  {
    id: "data",
    name: "\u6570\u636E\u56FE\u8C31",
    intent: "\u628A\u771F\u5B9E\u6570\u636E/\u6D41\u7A0B/\u7ED3\u6784\u53D8\u6210\u4E3B\u89C6\u89C9\uFF1A\u56FE\u8868\u3001\u5750\u6807\u3001\u6807\u6CE8\u3001\u7B49\u5BBD\u6570\u5B57\uFF0C\u50CF\u4E00\u9875\u7814\u7A76\u62A5\u544A\u3002",
    keywords: [
      "\u6570\u636E",
      "\u79D1\u7814",
      "\u5B9E\u9A8C",
      "\u8BBA\u6587",
      "\u5B66\u672F",
      "\u62A5\u544A",
      "\u7EDF\u8BA1",
      "\u5355\u7EC6\u80DE",
      "\u751F\u7269",
      "\u533B\u5B66",
      "\u5DE5\u7A0B",
      "\u7B97\u6CD5",
      "\u6A21\u578B",
      "\u6307\u6807",
      "\u590D\u76D8",
      "\u5206\u6790",
      "\u56FE\u8868",
      "\u7814\u7A76",
      "\u65B9\u6CD5",
      "\u6837\u672C",
      "\u76D8\u70B9"
    ],
    bestFor: "\u79D1\u7814\u3001\u6570\u636E\u62A5\u544A\u3001\u65B9\u6CD5\u7B14\u8BB0\u3001\u5206\u6790\u590D\u76D8\u3001\u5DE5\u7A0B/\u7B97\u6CD5\u3001\u5B66\u672F\u6D77\u62A5",
    palette: {
      paper: "#f7f7f4",
      ink: "#16202a",
      muted: "#5b6874",
      rule: "#cdd5dc",
      accent: "#0b6bcb",
      accentInk: "#ffffff",
      support: "#e8590c"
    },
    fonts: { display: "Noto Sans SC", body: "Noto Sans SC", latin: "Space Grotesk" },
    composition: [
      "\u6807\u9898 + \u4E00\u5F20\u4E3B\u56FE\uFF08\u6563\u70B9/\u67F1/\u7EBF/\u6D41\u7A0B/\u77E9\u9635\uFF09\uFF0C\u56FE\u5360 40\u201360%",
      "\u5750\u6807\u8F74/\u7F51\u683C/\u6807\u6CE8\u7EBF/\u56FE\u4F8B\uFF1B\u6570\u5B57\u7528 tabular-nums \u5BF9\u9F50",
      "\u6CE8\u91CA\u548C\u6765\u6E90\u653E\u8FB9\u7F18\uFF0C\u50CF\u8BBA\u6587\u56FE\u6CE8",
      "\u4E3B\u56FE\u53EA\u8BB2\u4E00\u4E2A\u7ED3\u8BBA\uFF1B\u7B2C\u4E8C\u5F20\u56FE\u5FC5\u987B\u6362\u4E00\u79CD\u56FE\u5F62\u8BED\u8A00"
    ],
    texture: ["\u7EC6\u7F51\u683C/\u5750\u6807\u7EB8", "\u5355\u8272\u6570\u636E\u58A8", "\u8F7B\u5FAE\u7EB8\u611F"],
    signatureMoves: ["\u4E00\u5F20\u771F\u5B9E\u56FE\u8868", "\u4E00\u4E2A\u5173\u952E\u6570\u5B57", "\u4E00\u6761\u6807\u6CE8\u7EBF"],
    doNot: ["\u5047\u56FE\u8868/\u88C5\u9970\u8BA1\u6570\u70B9", "\u5F69\u8679\u8272", "3D \u56FE\u8868", "\u628A\u56FE\u8868\u5F53\u80CC\u666F\u8D34\u56FE"]
  },
  {
    id: "zine",
    name: "\u5B54\u7248\u62FC\u8D34",
    intent: "\u53CC\u8272\u5957\u5370\u3001\u9519\u4F4D\u3001\u624B\u4F5C\u611F\uFF1A\u50CF\u72EC\u7ACB\u6742\u5FD7/\u6F14\u51FA\u6D77\u62A5\uFF0C\u5141\u8BB8\u4E0D\u5B8C\u7F8E\u3002",
    keywords: [
      "\u72EC\u7ACB",
      "\u97F3\u4E50",
      "\u4E50\u961F",
      "\u9752\u5E74",
      "\u6587\u5316",
      "\u5E02\u96C6",
      "\u624B\u4F5C",
      "\u5370\u5237",
      "\u590D\u53E4",
      "\u8857\u5934",
      "\u5730\u4E0B",
      "\u6742\u5FD7",
      "\u827A\u672F",
      "\u6D3E\u5BF9",
      "\u5531\u7247",
      "\u620F\u5267"
    ],
    bestFor: "\u72EC\u7ACB\u97F3\u4E50\u3001\u4E50\u961F\u3001\u620F\u5267\u3001\u9752\u5E74\u6587\u5316\u3001\u5E02\u96C6\u3001\u624B\u4F5C\u3001\u590D\u53E4\u5370\u5237",
    palette: {
      paper: "#f2efe7",
      ink: "#1b1b1b",
      muted: "#5b5b57",
      rule: "#1b1b1b",
      accent: "#c4005c",
      accentInk: "#ffffff",
      support: "#00a6a6"
    },
    fonts: { display: "ZCOOL KuaiLe", body: "Noto Sans SC", latin: "Caveat" },
    composition: [
      "\u53CC\u8272/\u4E09\u8272\u5957\u5370\uFF1B\u5143\u7D20\u8F7B\u5FAE\u65CB\u8F6C/\u9519\u4F4D\uFF0C\u4F46\u4FDD\u7559\u4E00\u6761\u9690\u542B\u7F51\u683C",
      "\u534A\u8C03/\u7F51\u70B9/\u590D\u5370\u9897\u7C92\uFF1B\u4FE1\u606F\u50CF\u526A\u8D34\u4E00\u6837\u5206\u7EC4",
      "\u6807\u9898\u53EF\u4EE5\u624B\u5199/\u53E0\u5370/\u91CD\u590D\uFF1B\u8FB9\u7F18\u53EF\u4EE5\u201C\u88C1\u5207\u201D",
      "\u7559\u767D 35\u201355%\uFF0C\u8BA9\u9519\u4F4D\u6709\u5730\u65B9\u53D1\u751F"
    ],
    texture: ["\u534A\u8C03\u70B9", "\u9519\u7248/\u91CD\u5F71", "\u7EB8\u5F20\u7EA4\u7EF4/\u80F6\u5E26\u75D5"],
    signatureMoves: ["\u9519\u4F4D\u6807\u9898", "\u534A\u8C03\u56FE\u5F62", "\u624B\u5199\u6279\u6CE8"],
    doNot: ["\u50CF\u7D20\u7EA7\u7CBE\u51C6", "\u6E10\u53D8", "\u4EAE\u9762/\u73BB\u7483", "\u4F01\u4E1A\u611F"]
  }
];
const DIRECTION_BY_ID = new Map(
  DIRECTIONS.map((d) => [d.id, d])
);
const DIRECTIONS_VERSION = 1;
const DIRECTIONS_HASH = fnv1a32(JSON.stringify(DIRECTIONS));
function directionSeed(input) {
  return `${input.theme}|${input.style ?? ""}|${input.purpose ?? ""}|${input.sizePreset ?? ""}`;
}
function hashIndex(seed, length) {
  return parseInt(fnv1a32(seed), 16) % length;
}
const NEGATION = "(?:\u4E0D\u8981|\u522B\u7528|\u4E0D\u8981\u7528|\u907F\u514D|\u62D2\u7EDD|\u4E0D\u559C\u6B22|\u6392\u9664)";
const NEGATION_TOKENS = (() => {
  const map = /* @__PURE__ */ new Map();
  for (const direction of DIRECTIONS) {
    for (const token of [
      direction.id,
      direction.name,
      ...direction.keywords.filter((keyword) => keyword.length >= 2)
    ]) {
      const key = token.toLowerCase();
      const set = map.get(key) ?? /* @__PURE__ */ new Set();
      set.add(direction.id);
      map.set(key, set);
    }
  }
  return [...map.entries()].map(([token, ids]) => ({ token, ids: [...ids] })).sort((a, b) => b.token.length - a.token.length);
})();
const NEGATION_TOKEN_IDS = new Map(NEGATION_TOKENS.map((item) => [item.token, item.ids]));
const NEGATION_RE = new RegExp(
  `${NEGATION}\\s*(${NEGATION_TOKENS.map((item) => escapeRegExp(item.token)).join("|")})`,
  "gi"
);
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function tokenMatches(text, token) {
  if (!/^[a-z0-9-]+$/.test(token)) return text.includes(token);
  return new RegExp(`(^|[^a-z0-9])${escapeRegExp(token)}([^a-z0-9]|$)`, "i").test(text);
}
function parseStyle(input) {
  const styleText = (input.style ?? "").trim().toLowerCase();
  const excluded = /* @__PURE__ */ new Set();
  const removals = [];
  for (const match of styleText.matchAll(NEGATION_RE)) {
    if (match.index === void 0) continue;
    if (styleText.slice(Math.max(0, match.index - 1), match.index) === "\u8981") continue;
    const token = match[1].toLowerCase();
    for (const id of NEGATION_TOKEN_IDS.get(token) ?? []) excluded.add(id);
    removals.push({ start: match.index, end: match.index + match[0].length });
  }
  let style = styleText;
  for (const range of removals.sort((a, b) => b.start - a.start)) {
    style = `${style.slice(0, range.start)} ${style.slice(range.end)}`;
  }
  const pool = excluded.size >= DIRECTIONS.length ? DIRECTIONS : DIRECTIONS.filter((direction) => !excluded.has(direction.id));
  return { style, pool };
}
function directionCandidates(input) {
  return parseStyle(input).pool;
}
function resolveDirection(input) {
  const { style, pool } = parseStyle(input);
  if (style.trim()) {
    const named = pool.flatMap((direction) => [
      { direction, token: direction.name },
      { direction, token: direction.id }
    ]).filter(({ token }) => tokenMatches(style, token.toLowerCase())).sort((a, b) => b.token.length - a.token.length);
    if (named.length > 0) {
      const longest = named[0].token.length;
      const top = named.filter((item) => item.token.length === longest);
      if (top.length === 1) return top[0].direction;
      return top[hashIndex(directionSeed(input), top.length)].direction;
    }
    const styleMatches = pool.map((direction) => ({
      direction,
      score: direction.keywords.filter(
        (keyword) => tokenMatches(style, keyword.toLowerCase())
      ).length
    })).filter((item) => item.score > 0);
    if (styleMatches.length > 0) {
      const max = Math.max(...styleMatches.map((item) => item.score));
      const top = styleMatches.filter((item) => item.score === max);
      if (top.length === 1) return top[0].direction;
      return top[hashIndex(directionSeed(input), top.length)].direction;
    }
  }
  const fields = [
    { text: (input.purpose ?? "").trim().toLowerCase(), weight: 2 },
    { text: input.theme.trim().toLowerCase(), weight: 3 }
  ];
  let best = [];
  for (const direction of pool) {
    let score = 0;
    for (const keyword of direction.keywords) {
      const kw = keyword.toLowerCase();
      for (const field of fields) {
        if (field.text && tokenMatches(field.text, kw)) score += field.weight;
      }
    }
    if (score > 0) best.push({ direction, score });
  }
  if (best.length > 0) {
    const max = Math.max(...best.map((b) => b.score));
    best = best.filter((b) => b.score === max);
    if (best.length === 1) return best[0].direction;
    return best[hashIndex(directionSeed(input), best.length)].direction;
  }
  return pool[hashIndex(directionSeed(input), pool.length)];
}
function directionBrief(direction, alternatives = DIRECTIONS) {
  const p = direction.palette;
  const palette = [
    `paper ${p.paper}`,
    `ink ${p.ink}`,
    `muted ${p.muted}`,
    `rule ${p.rule}`,
    `accent ${p.accent}`,
    `accent-ink ${p.accentInk}`,
    ...p.support ? [`support ${p.support}\uFF08\u4EC5\u8F85\u52A9\u56FE\u5F62/\u56FE\u8868\u7B2C\u4E8C\u5E8F\u5217\uFF0C\u4E0D\u4F5C\u6B63\u6587\uFF09`] : []
  ].join(" / ");
  const fonts = [
    `\u6807\u9898 "${direction.fonts.display}"`,
    `\u6B63\u6587 "${direction.fonts.body}"`,
    ...direction.fonts.latin ? [`\u62C9\u4E01/\u6570\u5B57 "${direction.fonts.latin}"\uFF08\u4EC5\u82F1\u6587\u6570\u5B57\uFF1B\u542B\u4E2D\u6587\u65F6\u5FC5\u987B\u52A0\u4E2D\u6587 fallback\uFF09`] : []
  ].join("\uFF1B");
  const others = alternatives.filter((item) => item.id !== direction.id);
  const alternativesLine = others.length > 0 ? `
- \u5982\u679C\u5185\u5BB9\u660E\u663E\u66F4\u9002\u5408\u522B\u7684\u65B9\u5411\uFF0C\u53EF\u6539\u5230\uFF1A${others.map((item) => item.name).join(" / ")}\uFF08\u6309\u5185\u5BB9\u5224\u65AD\uFF0C\u4E0D\u8981\u968F\u673A\u6362\uFF09\u3002` : "";
  return `## \u672C\u6B21\u5EFA\u8BAE\u65B9\u5411\uFF1A${direction.name}\uFF08${direction.id}\uFF09

\u8FD9\u662F\u5EFA\u8BAE\u8D77\u70B9\uFF0C\u4E0D\u662F\u51B3\u8BAE\u3002\u5148\u6309\u5B83\u5EFA\u7ACB\u4E00\u5957\u5B8C\u6574\u3001\u53EF\u6267\u884C\u7684\u89C6\u89C9\u7CFB\u7EDF\uFF1B\u5982\u679C\u5185\u5BB9\u6216\u7528\u6237\u8981\u6C42\u660E\u663E\u66F4\u9002\u5408\u53E6\u4E00\u4E2A\u65B9\u5411\uFF0C\u53EF\u4EE5\u6539\uFF0C\u4F46\u4E0D\u8981\u65E0\u7406\u7531\u9000\u56DE\u9ED8\u8BA4\u5957\u8DEF\uFF08\u7C73\u8272\u7EB8 + \u9676\u571F\u7EA2 + \u7EC6\u7EBF + \u8D85\u5927\u5DE6\u6807\u9898\uFF09\u3002
- \u610F\u56FE\uFF1A${direction.intent}
- \u8272\u677F\uFF1A${palette}
- \u5B57\u4F53\uFF1A${fonts}
- \u6784\u56FE\uFF1A${direction.composition.join("\uFF1B")}
- \u6750\u8D28/\u56FE\u5F62\uFF1A${direction.texture.join("\uFF1B")}
- \u7B7E\u540D\u52A8\u4F5C\uFF1A${direction.signatureMoves.join("\uFF1B")}
- \u9002\u5408\uFF1A${direction.bestFor}
- \u9ED8\u8BA4\u4E0D\u8981\uFF1A${direction.doNot.join("\uFF1B")}${alternativesLine}`;
}
export {
  DIRECTIONS,
  DIRECTIONS_HASH,
  DIRECTIONS_VERSION,
  DIRECTION_BY_ID,
  directionBrief,
  directionCandidates,
  directionSeed,
  resolveDirection
};
