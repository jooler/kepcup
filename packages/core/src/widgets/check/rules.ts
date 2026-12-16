import {
  BOT_WIDGET_HTML_MAX_BYTES,
  MICRO_APP_CAPABILITY_IDS,
  type WidgetCheckIssue,
} from '@kepcup/shared';

/**
 * 组件检查器的规则注册表（设计 32 §11.8；UX 改版修订：运行时为「完整 WebApp 档」）。
 * 规则、制作 loop 的「沙箱雷区清单」提示词（{@link sandboxPitfallsPrompt}）与卡片上的
 * 「已知问题」文案都从这里生成——改一处三处同步，提示与检查不会漂移（单测锁住：提示词
 * 必须提到每一条规则 id）。
 *
 * 运行档位（修订）：组件跑在 `sandbox="allow-scripts allow-same-origin allow-forms
 * allow-modals"` 的独占 iframe 里——联网（fetch / WebSocket / CDN 外链）、浏览器存储
 * （localStorage 等）、表单事件、confirm / alert 都可用；仍然没有的是弹窗（window.open）、
 * 页面导航与下载。组件仍是单文件分发：相对路径资源不存在。S2 预览宿主**离线**（防未经
 * 确认的代码出网）：联网请求在预览里必然失败，归到 {@link previewOfflineNetworkRuleId}，
 * 不算组件缺陷。
 *
 * 级别与阻断（设计 32 §11.6）：S0 / S1 的 error 全部是阻断项；S2 里未捕获异常 / 未处理的
 * 拒绝 / 页面空白 / 预览超时是阻断项，`console.error` 与 `csp.violation` 是不阻断的 error。
 */
export interface WidgetCheckRule {
  /** 规则 id（如 `sandbox.storage`）。 */
  id: string;
  level: 'error' | 'warning';
  stage: 'S0' | 'S1' | 'S2';
  /** 阻断项：存在即不可交付。 */
  blocking: boolean;
  /** 简短标题（给模型）。 */
  title: string;
  /** 怎么改（给模型，具体到 `kepcup.*` 替代写法）。 */
  hint: string;
  /** 卡片「已知问题」里给用户看的一句话；空串 = 不上卡（只关乎制作过程的规则）。 */
  userText: string;
}

const HTML_MAX_MB = Math.round((BOT_WIDGET_HTML_MAX_BYTES / 1024 / 1024) * 10) / 10;

/** 闭合能力枚举的人话清单（spec 单一事实来源派生，不手抄第二份）。 */
const CAPABILITY_LIST = MICRO_APP_CAPABILITY_IDS.join(' / ');

/**
 * S2 预览宿主离线导致的联网失败问题条目（{@link previewOfflineNetworkMessage} 命中的
 * 预览 findings 会被归到这里，不算组件缺陷）。
 */
export const PREVIEW_OFFLINE_NETWORK_RULE_ID = 'preview.offline-network';

/**
 * 预览 findings 是否「离线导致的联网失败」（防未审查代码出网，预览宿主走死代理离线运行）：
 * 组件发起的 fetch / XHR / WebSocket 在预览里必然失败，这类报错不是缺陷。
 *
 * 判定按 Chromium 的实际报错形态：fetch 的 "Failed to fetch"、网络栈的 `net::ERR_*`
 * （死代理下连接建立失败家族）、WebSocket 连接失败句式与 XHR 的 NetworkError——不按
 * 「消息里出现过 websocket / error 字样」宽松匹配，避免把带这些词的真实运行错误误降级。
 */
export function previewOfflineNetworkMessage(message: string): boolean {
  return (
    /failed to fetch/i.test(message) ||
    /\bnetworkerror\b/i.test(message) ||
    /net::ERR_(PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION_RESET|CONNECTION_REFUSED|CONNECTION_CLOSED|CONNECTION_TIMED_OUT|EMPTY_RESPONSE|TIMED_OUT|ADDRESS_UNREACHABLE)/i.test(
      message,
    ) ||
    /websocket connection (to|closed before)[^]*?failed/i.test(message)
  );
}

/**
 * 预览里「外链资源加载失败」的 findings（探针把元素加载失败记成 console.error「资源加载失败：
 * <tag> url」）：url 是 http(s) 时是离线的必然产物（正式运行时可加载），不算组件缺陷；
 * 相对路径的加载失败是真实缺陷（S0 的 sandbox.external-resource 已经阻断），照常上报。
 */
export function previewOfflineResourceLoadMessage(message: string): boolean {
  return /^资源加载失败：/.test(message) && /https?:\/\//i.test(message);
}

export const WIDGET_CHECK_RULES: readonly WidgetCheckRule[] = [
  // --- S0 静态 -------------------------------------------------------------------
  {
    id: 'html.missing',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: '缺少 index.html',
    hint: '在草稿目录写出完整的 index.html（单文件：HTML + 内联 <style> + 内联 <script>）。',
    userText: '组件源码缺失',
  },
  {
    id: 'html.size',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: 'HTML 超出体积上限',
    hint: `单文件不能超过 ${HTML_MAX_MB} MB：删掉重复的样式与示例数据，图片改用 CSS 或内联 SVG。`,
    userText: '组件体积超出上限',
  },
  {
    id: 'html.truncated',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: 'HTML 不完整（疑似输出被截断）',
    hint: '补全缺失的结尾（未闭合的 <script> / <style> / 注释、</body>、</html>）。文件很长时用 edit 分段补写，不要整份重写。',
    userText: '组件源码不完整',
  },
  {
    id: 'html.doctype',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '缺少 <!DOCTYPE html>',
    hint: '第一行写 <!DOCTYPE html>，否则页面进入怪异模式（quirks mode），盒模型与 CSS 表现异常。',
    userText: '页面排版可能异常',
  },
  {
    id: 'sandbox.external-resource',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: '引用了相对路径资源（单文件分发，加载不到）',
    hint:
      '组件按单文件分发：只有 index.html 自己，相对路径（./x.js、css/a.png、/assets/…）都不存在；' +
      'http(s) 外链资源（CDN 脚本、Google Fonts、图片）可以正常加载。把本地资源改内联，' +
      '或改用 https:// 外链；图标用内联 SVG 或 data: URL。',
    userText: '部分资源（脚本、样式或图片）路径不存在',
  },
  {
    id: 'sandbox.storage',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '使用了 document.cookie（非 http 源仍抛 SecurityError）',
    hint:
      'localStorage / sessionStorage / indexedDB 在组件源下可用；cookie 不可用。跨打开的持久化优先用 ' +
      'await kepcup.storage.get(key) / set(key, value)（值可为任意 JSON）——S2 预览还能用 fixtures.storage 注入初始数据，' +
      '便于验收。',
    userText: '部分存储能力（cookie）不可用',
  },
  {
    id: 'sandbox.form-submit',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '表单默认提交会尝试页面导航（被宿主拦下）',
    hint:
      "submit 事件与 onsubmit / addEventListener('submit') 处理函数照常触发——在里面 event.preventDefault() 后自行处理输入即可。" +
      '没有 preventDefault 的默认提交、form.submit()、requestSubmit() 都会尝试把页面导航走，被宿主的导航守卫拦下（表现为点击后无反应）。',
    userText: '表单默认提交没有反应',
  },
  {
    id: 'sandbox.submit-button',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: 'submit 类型的按钮（表单没有 submit 处理函数）',
    hint:
      '点 submit 按钮会触发默认提交 = 尝试页面导航，被宿主拦下。给表单加 submit 监听并在里面 preventDefault 处理，' +
      '或按钮写 type="button" 在 click 里处理。',
    userText: '表单提交没有反应',
  },
  {
    id: 'sandbox.popup',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: '打开新窗口（沙箱不允许）',
    hint: '沙箱没有弹窗权限：window.open() 返回 null，target="_blank" 的链接点了没反应。外部链接改用 kepcup.openLink("https://…")（宿主请用户确认后在浏览器打开）。',
    userText: '打开外部链接无反应',
  },
  {
    id: 'sandbox.top-nav',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: '页面导航（宿主拦截）',
    hint:
      '宿主拦截组件框架的一切导航：改写 location / location.href / top.location、location.assign / replace / reload() 都无效或抛错。' +
      '页内切换视图用显示 / 隐藏元素（可配合 location.hash）；外部网址用 kepcup.openLink(url)。',
    userText: '页面跳转无反应',
  },
  {
    id: 'sandbox.link-navigation',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '普通链接（点击会被拦下）',
    hint: '点 <a href="https://…"> 这类链接会被宿主的导航守卫拦下，什么也不发生。外链改成按钮 + kepcup.openLink(url)；页内跳转用 href="#锚点"。',
    userText: '部分链接点击无反应',
  },
  {
    id: 'sandbox.download',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '下载链接（沙箱里无效）',
    hint: 'a[download] 在沙箱里静默无效。需要导出时把内容显示在页内（如可全选的 <textarea>），提示用户复制。',
    userText: '下载 / 导出功能不可用',
  },
  {
    id: 'sandbox.clipboard',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '使用了 navigator.clipboard（被拒）',
    hint: 'navigator.clipboard 在沙箱里被拒（NotAllowedError）。把文本放进页内可选中的 <textarea>，提示用户手动复制。',
    userText: '复制到剪贴板不可用',
  },
  {
    id: 'theme.media-query',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '用 prefers-color-scheme 跟随系统主题',
    hint:
      '应用主题可能与系统不同。用 [data-theme="dark"] 选择器与宿主的 CSS 变量（var(--kc-bg, #fff)、--kc-fg、--kc-muted、' +
      '--kc-border、--kc-accent、--kc-danger，写好备用值），或 await kepcup.theme() 取当前主题。',
    userText: '深浅色可能与应用主题不一致',
  },
  {
    id: 'query.invalid',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: 'queries.json 未通过校验',
    hint:
      'queries.json 必须是 [{"name": "…", "sql": "select …"}] 数组；SQL 只读、只能引用视图 widget_kv / conversation_messages、' +
      '不能带库名前缀，参数用 :名字 占位。按报错修改对应的查询。',
    userText: '数据查询配置有误',
  },
  {
    id: 'query.unknown-name',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: '调用了未声明的查询',
    hint: '在 queries.json 里声明同名的查询模板（{"name", "sql"}），或改成已声明的名字。',
    userText: '部分数据查询无法执行',
  },
  {
    id: 'acceptance.invalid',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: 'acceptance.json 格式不合格',
    hint:
      '按验收点 schema 改写：[{"id", "desc", "must", "steps": [{"click": 选择器} | {"fill": 选择器, "value": "…"} | …], ' +
      '"expect": [{"selector": 选择器, "textContains": "…"} | …]}]。不合格时预览只跑乱点冒烟。',
    userText: '',
  },
  {
    id: 'fixtures.invalid',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: 'fixtures.json 格式不合格',
    hint: 'fixtures.json 必须是 {"storage": {键: 值}, "queries": {查询名: [行对象, …]}}；不合格时预览按空数据运行。',
    userText: '',
  },

  // --- S1 JavaScript ---------------------------------------------------------------
  {
    id: 'js.syntax',
    level: 'error',
    stage: 'S1',
    blocking: true,
    title: '脚本语法错误',
    hint: '按报错位置修正语法；输出被截断时补全剩余代码。经典 <script> 顶层不能用 await——放进 async 函数里再调用。',
    userText: '脚本有语法错误，组件无法运行',
  },
  {
    id: 'js.handler-syntax',
    level: 'error',
    stage: 'S1',
    blocking: true,
    title: 'on* 属性里的代码有语法错误',
    hint: 'on* 属性里是函数体：只写简单调用（如 onclick="addRow()"），复杂逻辑放进 <script> 里的函数；属性里的引号要与外层不同。',
    userText: '部分按钮点击后报错',
  },
  {
    id: 'js.handler-undefined',
    level: 'error',
    stage: 'S1',
    blocking: true,
    title: '内联事件处理器找不到函数',
    hint:
      'onclick 等内联处理器只能看到全局函数：写在 DOMContentLoaded / load 回调里或 type="module" 脚本里的函数它看不到。' +
      '推荐在脚本里用 addEventListener 绑定事件；或把函数移到经典 <script> 的顶层；或 window.函数名 = 函数名。',
    userText: '部分按钮点击后没有反应',
  },
  {
    id: 'js.undefined-name',
    level: 'error',
    stage: 'S1',
    blocking: true,
    title: '使用了未定义的名字',
    hint:
      '先声明再用，检查拼写。需要第三方库时用 <script src="https://cdn…"> 引入（运行时可联网）；' +
      '注意 S2 预览环境离线，预览里这些脚本加载不到，别让初始渲染依赖它们。',
    userText: '脚本引用了不存在的变量或函数',
  },
  {
    id: 'js.redeclare',
    level: 'error',
    stage: 'S1',
    blocking: true,
    title: '多个脚本之间重复声明',
    hint:
      '多个经典 <script> 共享全局词法作用域：同名 let / const / class（或与另一段的 var / function 同名）会让后一段整段抛 SyntaxError、' +
      '一行都不执行；let / const 也不能用 window、document、location、top 这类名字。合并成一个 <script>、改名，或把代码包进函数。',
    userText: '部分脚本无法运行',
  },
  {
    id: 'dom.id-missing',
    level: 'error',
    stage: 'S1',
    blocking: true,
    title: '按 id 取元素，但页面里没有这个 id',
    hint: '在 HTML 里加上这个 id 的元素，或改正 getElementById / querySelector 里的拼写（拿到 null 后再访问属性会抛 TypeError）。',
    userText: '部分界面元素找不到，相关功能会报错',
  },
  {
    id: 'dom.duplicate-id',
    level: 'warning',
    stage: 'S1',
    blocking: false,
    title: '重复的 id',
    hint: 'id 必须唯一：getElementById 只会拿到第一个。重复的元素改用 class。',
    userText: '部分元素可能不响应操作',
  },
  {
    id: 'kepcup.not-awaited',
    level: 'warning',
    stage: 'S1',
    blocking: false,
    title: 'kepcup 调用的结果没有 await 就被使用',
    hint:
      'kepcup.storage.* 与 kepcup.query 返回 Promise：在 async 函数里 await（或 .then）之后再用结果，' +
      '否则拿到的是 Promise 对象而不是数据。并发多个调用用 await Promise.all([...])。',
    userText: '部分数据可能显示不正确',
  },

  // --- S2 预览（P3b 执行；这里先登记，提示词里作为运行时预期） ----------------------
  {
    id: 'runtime.error',
    level: 'error',
    stage: 'S2',
    blocking: true,
    title: '运行时未捕获的异常',
    hint: '按报错与行号修正；注意空数据、元素不存在、JSON 解析失败、kepcup 调用被拒（有 code）等边界。',
    userText: '运行时会报错',
  },
  {
    id: 'runtime.rejection',
    level: 'error',
    stage: 'S2',
    blocking: true,
    title: '未处理的 Promise 拒绝',
    hint: '给 kepcup.* 调用加 try / catch（配合 await）或 .catch，失败时在页内显示原因（error.code 区分限流、配额、过期）。',
    userText: '部分操作失败时没有处理',
  },
  {
    id: 'console.error',
    level: 'error',
    stage: 'S2',
    blocking: false,
    title: '运行中有 console.error 输出',
    hint: '找到输出错误的代码路径并修正根因；不要只删掉 console.error。',
    userText: '运行中有错误输出',
  },
  {
    id: 'console.warn',
    level: 'warning',
    stage: 'S2',
    blocking: false,
    title: '运行中有 console.warn 输出',
    hint: '确认警告是否意味着功能异常；调试输出交付前删掉。',
    userText: '',
  },
  {
    id: 'csp.violation',
    level: 'error',
    stage: 'S2',
    blocking: false,
    title: '被安全策略（CSP）拦截',
    hint: '响应头不再限制资源与网络，正常不会出现 CSP 违规；出现了说明触到了沙箱本身（如同源 flag 丢失），按报错内容排查。',
    userText: '部分资源被安全策略拦截',
  },
  {
    id: 'render.blank',
    level: 'error',
    stage: 'S2',
    blocking: true,
    title: '页面空白',
    hint: '加载后没有任何可见内容：检查脚本是否报错、初始渲染是否在等数据（数据为空也要显示空状态与操作入口）。',
    userText: '页面空白',
  },
  {
    id: 'render.overflow-x',
    level: 'warning',
    stage: 'S2',
    blocking: false,
    title: '窄屏横向溢出',
    hint: '360px 宽下内容超出：用弹性布局、max-width: 100%、overflow-wrap: anywhere；宽表格外包一层 overflow-x: auto 的容器。',
    userText: '窄屏下内容横向溢出',
  },
  {
    id: 'render.bad-text',
    level: 'warning',
    stage: 'S2',
    blocking: false,
    title: '页面上出现 NaN / undefined / [object Object] / null',
    hint: '数字先校验再计算（空输入按 0 或提示），对象取字段后再显示，空值显示占位文字。',
    userText: '部分数值显示异常（如 NaN）',
  },
  {
    id: 'preview.timeout',
    level: 'error',
    stage: 'S2',
    blocking: true,
    title: '预览超时（疑似死循环）',
    hint: '检查 while / for 循环的退出条件、递归终止条件，以及加载期间的长时间同步计算。',
    userText: '组件会卡死',
  },
  {
    id: PREVIEW_OFFLINE_NETWORK_RULE_ID,
    level: 'warning',
    stage: 'S2',
    blocking: false,
    title: '预览环境离线，组件的联网请求失败',
    hint:
      'S2 预览宿主不联网（在用户确认前运行草稿代码，不能给出网通道）：Failed to fetch / net::ERR_* 这类失败是预期的，' +
      '正式运行时可正常联网。依赖外部数据的功能请改用 fixtures（kepcup.storage 初始数据 / kepcup.query 查询模板）' +
      '或在代码里容错（加载失败时显示空状态与重试），验收点不要依赖真实网络。',
    userText: '',
  },
  // --- 微应用（D112，设计 55 §11 / §3.3）------------------------------------------
  // P0 注册规则与提示词（与 spec 的错误 hint 同源）；草稿带 micro-app.json 时由 P3 的
  // 多文件制作流程触发扫描。P0 的制作 loop 仍是单文件组件，这些规则暂不命中。
  {
    id: 'app.manifest-invalid',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: 'micro-app.json 清单不合法',
    hint:
      '按报错点名的字段修清单：spec 必须是 kepcup-micro-app/1；permissions 只能用闭合枚举里的能力 id' +
      `（${CAPABILITY_LIST}），未知项会被拒绝；net.mode=allowlist 必须给域名数组。` +
      '清单变化（权限 / 网络档位）= 新版本，用户需要重新确认。',
    userText: '微应用清单不合法',
  },
  {
    id: 'app.net-open-default',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '保留默认联网但未写联网用途',
    hint:
      '默认 net.mode=open（可联网）。保留 open 就要在 spec.md 写清楚联网用途（如「调用公开词典 API」）' +
      '与失败降级（断网时界面仍可用）；不需要联网就主动收紧为 none 或 allowlist——确认卡会如实展示网络范围。',
    userText: '',
  },
  {
    id: 'app.permission-undeclared',
    level: 'error',
    stage: 'S1',
    blocking: true,
    title: '代码调用了清单未声明的能力',
    hint:
      '把用到的能力补进 micro-app.json 的 permissions（能力面扩大会触发用户重新确认），或改掉这处调用；' +
      '调用前先 await kepcup.app.ready() 看 capabilities，按返回值降级，不要靠错误码试探。',
    userText: '微应用调用了未声明的能力',
  },
  {
    id: 'app.sdk-deprecated',
    level: 'warning',
    stage: 'S1',
    blocking: false,
    title: '使用了 SDK 里已标记废弃的方法',
    hint: '按报告点名的位置换成替代方法（deprecated 方法的替代写法见 references/errors.md）。',
    userText: '',
  },
  // --- P3（55 §11）：多文件制作流程触发的扫描 ----------------------------------------
  {
    id: 'app.bundle-invalid',
    level: 'error',
    stage: 'S0',
    blocking: true,
    title: '微应用包内文件不合法',
    hint:
      '按报错点名的文件修：路径必须是安全的相对路径（不以 / 开头、不含 .. 与反斜杠）；' +
      '单文件 ≤1MB、包总量 ≤8MB（含入口 HTML）、至多 64 个文件。图片压缩 / 删未引用资产，' +
      'index.html 永远是入口本体，不要重复放进包文件。',
    userText: '微应用包不合法',
  },
  {
    id: 'app.permission-overbroad',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '声明了从未调用的能力',
    hint:
      '能力面越小用户确认越快：从 micro-app.json 的 permissions 删掉没用到的能力（storage.kv 除外' +
      '——预置数据合理），或在代码里补上调用。权限扩大要用户重新确认，别把「可能用到」也声明进去。',
    userText: '',
  },
  {
    id: 'app.fallback-missing',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '声明了宿主能力但没有键盘回退',
    hint:
      '环境可能没有你声明的能力（麦克风被拒 / 缺模型配置 / 旧版本宿主）：页面上要有 <input> 或 ' +
      '<textarea> 的键盘路径，能力调用失败的 catch 里切过去。渐进增强是通用验收，不只语音。',
    userText: '',
  },
  {
    id: 'app.cost-estimate-missing',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: 'spec.md 没有写每轮对话成本估算',
    hint:
      '用了 ai.chat 就要在 spec.md 写一行「每轮约 N token」的量级估算（回复长度 × 轮数）：' +
      '用量计入编写本微应用的员工，用户在确认卡与管理页都能看到；写了才好让人判断值不值。',
    userText: '',
  },
  {
    id: 'app.capability-unavailable',
    level: 'warning',
    stage: 'S0',
    blocking: false,
    title: '宿主当前缺某项能力的配置',
    hint:
      '按报错点名的能力去设置页补配置（模型 / ASR / TTS 各有深链）；代码里按 kepcup.app.ready() ' +
      '返回的 capabilities 降级（这条不阻断交付，但用户打开就会遇到不可用）。',
    userText: '',
  },
];

const RULES_BY_ID = new Map(WIDGET_CHECK_RULES.map((rule) => [rule.id, rule]));

/** 按 id 取规则；未知 id 抛错（规则 id 是代码常量，写错是 bug）。 */
export function widgetCheckRule(id: string): WidgetCheckRule {
  const rule = RULES_BY_ID.get(id);
  if (rule === undefined) throw new Error(`unknown widget check rule: ${id}`);
  return rule;
}

/** 单条问题文本的上限：报错原文（如超长的 SQL 报错）不能挤掉其他条目。 */
const ISSUE_MESSAGE_MAX_CHARS = 300;

/**
 * 按规则生成一条问题。`level` 可降级（`js.undefined-name` 未被调用时是 warning）；
 * 阻断与否由规则决定，且只有 error 级才可能阻断。
 */
export function ruleIssue(
  id: string,
  input: {
    message: string;
    line?: number;
    col?: number;
    level?: 'error' | 'warning';
    file?: WidgetCheckIssue['file'];
    trigger?: string;
    viewport?: string;
  },
): WidgetCheckIssue {
  const rule = widgetCheckRule(id);
  const level = input.level ?? rule.level;
  const message =
    input.message.length > ISSUE_MESSAGE_MAX_CHARS
      ? `${input.message.slice(0, ISSUE_MESSAGE_MAX_CHARS - 1)}…`
      : input.message;
  const issue: WidgetCheckIssue = {
    rule: id,
    level,
    stage: rule.stage,
    blocking: rule.blocking && level === 'error',
    file: input.file ?? 'index.html',
    message,
    hint: rule.hint,
  };
  if (input.line !== undefined) issue.line = input.line;
  if (input.col !== undefined) issue.col = input.col;
  if (input.trigger !== undefined) issue.trigger = input.trigger;
  if (input.viewport !== undefined) issue.viewport = input.viewport;
  return issue;
}

const LEVEL_LABEL = { error: '错误', warning: '警告' } as const;

/**
 * 制作 loop 系统提示里的「沙箱雷区清单」（设计 32 §11.7）：由注册表生成，S0 / S1 规则逐条列出
 * （宿主检查器会机器执行），S2 规则作为「真实运行时的预期」列出。
 */
export function sandboxPitfallsPrompt(): string {
  const section = (stage: WidgetCheckRule['stage']): string =>
    WIDGET_CHECK_RULES.filter((rule) => rule.stage === stage)
      .map((rule) => {
        const level = rule.blocking ? `${LEVEL_LABEL[rule.level]}·阻断` : LEVEL_LABEL[rule.level];
        return `- [${rule.id}]（${level}）${rule.title}：${rule.hint}`;
      })
      .join('\n');
  return [
    '## 沙箱雷区清单（检查器规则）',
    '',
    '组件跑在 sandbox="allow-scripts allow-same-origin allow-forms allow-modals" 的独占 iframe 里（完整 WebApp 档）：' +
      '可以联网（fetch / WebSocket / https 外链资源）、可以用 localStorage / indexedDB、表单事件与 confirm / alert 可用；' +
      '没有的：弹窗（window.open）、页面导航、下载。组件按单文件分发——相对路径资源不存在，本地资源改内联或用 https:// 外链。' +
      '注意 S2 预览宿主不联网（防未经确认的代码出网）：联网请求在预览里必然失败（preview.offline-network，不算缺陷），' +
      '依赖外部数据的验收点请改用 fixtures 或容错展示。宿主的检查器按下面的规则机器检查每一版草稿，报告格式是' +
      '「[规则id] 第 L 行:C 列 — 问题 — 怎么改」。标「阻断」的必须修好才能交付；警告不阻断交付，但会作为已知问题告诉用户。',
    '',
    '### 静态检查（S0：HTML 结构、沙箱禁区、查询声明）',
    section('S0'),
    '',
    '### 脚本检查（S1：语法与作用域）',
    section('S1'),
    '',
    '### 运行预览（S2：在真实浏览器里加载、乱点、执行验收点时的预期）',
    section('S2'),
  ].join('\n');
}
