import { links, oss } from './links';
import type { Copy } from './types';

export const zh = {
  locale: 'zh',
  htmlLang: 'zh-CN',
  ogLocale: 'zh_CN',
  metaTitle: 'KepCup — 数字员工，你的数字下属',
  metaDescription:
    'KepCup 是本地运行的开源数字员工应用：忙不过来就建个数字员工分担，琐碎事务交给它代劳，垃圾邮件先让它梳理。数据完全留在本机，大模型供应商完全自定义。开源，再加上开放的思考——OpenMind。',
  nav: {
    skip: '跳到正文',
    docs: '文档',
    enterprise: '企业版',
    github: 'GitHub',
    download: '下载',
    langName: 'English',
    primary: '主导航',
  },
  hero: {
    eyebrow: '开源 · OpenMind · 完全本地运行',
    title: '感觉脑子不够用？“卡卡”数字员工能帮你？',
    titleLines: ['感觉脑子不够用？', '“卡卡”数字员工能帮你？'],
    lede: 'KepCup 是一款开源桌面应用：为你创建一支数字员工团队——它们是你的数字下属，像真人同事一样接活、干活、汇报。忙不过来，就让它们分担；琐碎事务，交给它们代劳；垃圾邮件，让它们先替你梳理。数据留在你自己的机器上，模型由你指定。',
    primary: '下载 KepCup',
    secondary: '在 GitHub 查看',
    note: 'GPL-3.0 · macOS / Windows / Linux · 无需注册',
    imageAlt:
      'KepCup 桌面应用：左侧是 Bot 列表，中间是与管家的对话和进行中的任务，右侧是 Bot 详情页。',
  },
  scenarios: {
    eyebrow: '使用场景',
    title: '这些事，都可以交给数字员工',
    lede: '从收件箱到项目交付，把重复、琐碎、需要盯的事交给你的数字下属——它们照你的规矩办事，结果回到对话里由你拍板。',
    items: [
      {
        title: '收件箱与垃圾邮件先行梳理',
        body: '先替你过一遍收件箱：分类、提炼要点、标记可疑邮件，重要的再交给你决定。',
      },
      {
        title: '会议纪要整理',
        body: '把会议录音或零散记录交给它，整理成结论、待办与负责人。',
      },
      {
        title: '日程与提醒跟进',
        body: '安排好的事交给它盯着，到点提醒，未完成的事项持续跟进。',
      },
      {
        title: '周报与汇报汇总',
        body: '从事项交付与项目进展中汇总素材，整理成周报或汇报初稿。',
      },
      {
        title: '资料检索与整理',
        body: '在文档、Wiki 与邮件里翻找信息，整理成可直接使用的摘要或清单。',
      },
      {
        title: '客服与线索初步回复',
        body: '先起草回复、归纳常见问题与线索要点，经你确认后再发出。',
      },
      {
        title: '代码与文档杂活',
        body: '写脚本、改配置、整理文档、批量处理文件这些琐事交给它。',
      },
      {
        title: '项目组分工协作',
        body: '围绕一个目标建项目组，让数字员工分工接力，进度与交付可追踪。',
      },
    ],
  },
  compare: {
    title: '数字员工，和主流 Personal Agent 有什么不同',
    lede: '同样是「把事交给 AI」，品类之间在形态、记忆、数据归属和可扩展性上各有取舍。这里按公开资料做一张中立的品类速览。',
    disclaimer:
      '对比信息基于各产品公开资料整理（截至 2026 年 12 月），仅作品类概览；具体功能、平台与定价以各产品官方为准，未列出的产品不代表比较。',
    headers: {
      dimension: '维度',
      kepcup: 'KepCup 数字员工',
      assistants: '对话式 AI 助手（ChatGPT / Claude / Gemini 等）',
      cloudAgents: '云端托管 Agent（Grok Bot 等）',
    },
    rows: [
      {
        dimension: '形态',
        kepcup: '可托付任务的数字员工：多 Bot 团队，回复与执行分离，接活、干活、回来汇报。',
        assistants: '以对话问答为主，逐步加入任务执行与代理能力，形态因厂商而异。',
        cloudAgents: '托管在厂商云端的个人 Agent / 数字员工，通常以订阅方式使用。',
      },
      {
        dimension: '长期记忆与个人上下文',
        kepcup: 'Bot 长期记忆加自维护 Wiki；上下文按需注入，对话可无限长。',
        assistants: '多数已提供跨会话记忆，范围与开关依各产品而定。',
        cloudAgents: '记忆与上下文保存在厂商云端，随账号使用。',
      },
      {
        dimension: '本地数据与隐私 / 可自托管',
        kepcup: '数据保存在本机加密数据库；模型直连自选供应商；团队场景可自托管企业版。',
        assistants: '云端服务，数据由厂商托管；企业方案依各厂商提供。',
        cloudAgents: '主要运行与存储在厂商侧，通常不支持自托管。',
      },
      {
        dimension: '连接工具与执行待办',
        kepcup: '连接器、MCP / ACP、邮件与技能；工作台事项定时派发、交付可追踪；沙箱与按路径授权。',
        assistants: '支持连接器、插件与部分代码执行，能力因产品与套餐而异。',
        cloudAgents: '可连接常用工具并在云端执行任务，具体范围以各产品为准。',
      },
      {
        dimension: '开源与可扩展',
        kepcup: 'GPL-3.0 开源；设计文档与 92 条决策记录公开（OpenMind）；模型供应商可自选。',
        assistants: '闭源商业产品，扩展依赖官方插件或接口。',
        cloudAgents: '闭源商业产品，扩展依赖官方能力。',
      },
      {
        dimension: '多平台 / 移动端',
        kepcup: 'macOS / Windows / Linux 桌面端；企业版支持浏览器（PWA）与多设备接入。',
        assistants: 'Web、桌面与移动端覆盖因产品而异，整体较完整。',
        cloudAgents: '以各产品官方支持的端为准。',
      },
      {
        dimension: '定位',
        kepcup: '个人本地优先；团队使用自托管企业版。',
        assistants: '以个人用户为主，另有企业版方案。',
        cloudAgents: '以个人用户为主，按订阅使用。',
      },
    ],
  },
  loopBand: {
    title: 'Bot 的行为逻辑，参考真人',
    body: '把事交给真人同事的样子：先回一句「收到，我去办」，然后开工，做完回来汇报。KepCup 把这套逻辑拆成两个独立的 Loop——沟通的只管沟通，干活的专心干活。',
    points: [
      { title: '回复 Loop', body: '秒级回话，只读不写，专职沟通与调度。' },
      { title: '任务 Loop', body: '真正执行，工具与文件留在任务内部，可并行。' },
      { title: '结算汇报', body: '结果回到对话，由 Bot 向你交付。' },
    ],
    caption: '上下文按需注入：只带最新几条与最相关的历史——对话可以无限长。',
    imageAlt: 'KepCup 对话界面：Bot 先回复一句，再派出任务，任务完成后在对话里汇报结果。',
  },
  crew: {
    title: '一支团队，各司其职',
    lede: '创建 Bot，给它们权限与工作目录；项目组负责协作，工作台负责统筹。',
    cards: [
      {
        title: '项目组，而不是群聊',
        body: '负责人分派、共享 wiki、协作熔断——Bot 围绕目标接力，不是闲聊。',
        image: 'team',
        imageAlt: 'KepCup 项目详情页：项目目标、负责人与成员权限、工作目录和定时任务。',
      },
      {
        title: '工作台',
        body: '事项可定时派发、交付可追踪；备忘先记下，随时转成事项。',
        image: 'bench',
        imageAlt: 'KepCup 工作台：左边是备忘闪念，右边是派给 Bot 的事项。',
      },
      {
        title: '记忆与 Wiki',
        body: 'Bot 记得你是谁、答应过什么；Wiki 是它的大脑，文档、音视频皆可入库。',
        image: 'wiki',
        imageAlt: 'KepCup Bot 详情页的 Wiki 标签：这个 Bot 自己维护的知识库目录。',
      },
      {
        title: '连接与扩展',
        body: '连接 Notion、Linear、Cloudflare 等常用应用；技能、MCP、邮件按需取用。',
        image: 'extensions',
        imageAlt: 'KepCup 扩展中心的连接页签：常用应用一键授权给 Bot。',
      },
    ],
  },
  localBand: {
    title: '完全本地运行，模型你说了算',
    body: '对话、记忆、Wiki、技能全部保存在本机加密数据库；模型调用直达你配置的供应商，KepCup 不经手、不存储。',
    points: [
      { title: '任意供应商', body: 'OpenAI 兼容、Ollama、国内厂商；每个 Bot 可单独覆盖。' },
      { title: '订阅也能用', body: 'Claude Code、Codex 等经 ACP 接入；凭据不经 KepCup 之手。' },
      { title: '边界你来定', body: '沙箱执行、按路径授权、危险命令默认拦截。' },
    ],
    chips: [
      'OpenAI 兼容',
      'Ollama',
      '阿里云百炼',
      '火山方舟',
      'Claude Code',
      'Codex',
      'Cursor',
      'MCP',
      'ACP',
    ],
  },
  openMind: {
    kicker: 'OpenMind',
    title: '开放思维，不止开放代码',
    paragraphs: [
      `AI 时代，代码可以被重建，思考难以复制。KepCup 把 [40 余篇设计文档与 92 条编号决策记录](${links.docs})和 GPL-3.0 代码放在一起公开——可读、可引用、可重建。`,
      'OpenMind 补充开源，而不是取代开源——开源是根基，OpenMind 是开放在根基之上的思考。',
    ],
    cta: '阅读设计文档',
  },
  download: {
    title: '下载 KepCup',
    lede: '安装包发布在 GitHub Releases，装好即用，应用内可自动更新。',
    platforms: [
      { name: 'macOS', sub: 'Apple Silicon · Intel', href: links.releases },
      { name: 'Windows', sub: 'x64 · arm64', href: links.releases },
      { name: 'Linux', sub: 'AppImage · deb', href: links.releases },
    ],
    more: { name: '源码与许可', sub: 'GPL-3.0 · GitHub', href: links.github },
  },
  faq: {
    title: '常见问题',
    items: [
      {
        q: 'KepCup 是云服务吗？',
        a: '不是。桌面应用，核心服务在本机常驻——关掉窗口 Bot 仍在工作；没有我们的服务器参与，也无需注册账号。',
      },
      {
        q: '我的数据会被上传吗？',
        a: '不会。数据保存在本机 ~/.kepcup/ 的加密数据库，主密钥在系统钥匙串；模型调用直达你配置的供应商。',
      },
      {
        q: '可以用什么模型？',
        a: '任意 OpenAI 兼容接口、Ollama 本地模型或国内厂商，多模态能力可按厂商分别配置。KepCup 免费开源，模型费用按你的供应商账单结算。',
      },
      {
        q: '和 Grok Bot、Muse 有什么区别？',
        a: '同一件事的本地优先版本：它们托管在云端，KepCup 跑在你自己的机器上。独立实现，灵感致谢见页脚。',
      },
      {
        q: 'KepCup 有团队或企业版吗？',
        a: '有。KepCup 企业版是部署在企业自有服务器上的团队服务器，多成员共享数字员工与协作项目，详见企业版页面。',
      },
      {
        q: 'Bot 会乱动我的电脑吗？',
        a: '默认不会：命令在沙箱执行、文件按路径授权、危险命令默认拦截，授权可随时撤销。',
      },
    ],
  },
  cta: {
    title: '创建你的第一位数字员工',
    lede: '管家会带你完成初始团队搭建。',
    primary: '免费下载',
    secondary: '阅读文档',
  },
  thanks: {
    body: `感谢 [Grok Bot](https://x.ai/bot)（xAI / Cursor 产品线）的产品灵感——KepCup 是独立实现，不是官方衍生或附属产品；想法上亦参考过 [Rakazo](${links.rakazo})、[OpenMuse](${links.openmuse}) 与 [OpenDots](${links.opendots})。标志与名称属于各自权利人。`,
    ossNote: '开源依赖：',
    names: oss,
  },
  footer: {
    product: '资源',
    community: '参与',
    legal: '法律',
    enterprise: '企业版',
    docs: '文档',
    releases: 'Releases',
    source: '源码',
    help: '获取 KepCup 帮助',
    issues: 'Issues',
    discussions: '讨论',
    privacy: '隐私',
    terms: '条款',
    license: 'GPL-3.0',
    rights: '© 2026 kepcup-app',
    navLabel: '页脚',
  },
  privacy: {
    title: '隐私',
    updated: '更新于 2026-12-26',
    paragraphs: [
      '这是 KepCup 的隐私政策，覆盖 kepcup.app 网站与 KepCup 桌面应用（包括通过 Microsoft Store 分发的版本）。KepCup 的商店发布者是 InkCop（Microsoft Store 上显示的发布者名称）。简版：应用在你自己的电脑上运行，对话留在本机，模型调用发往你配置的供应商；应用发给 KepCup 的唯一内容，是你用 👎 明确提交的那条举报，见下方「AI 内容举报」。应用发出的其他请求——检查更新、插件与连接器目录、OAuth 客户端元数据——都是普通的 HTTPS 下载，只带 IP 地址等连接数据，不包含你的对话。',
      'kepcup.app 网站是静态站点，不创建账号，也没有可以登录的地方；页面不含第一方统计脚本。文件由 Cloudflare 提供，他们会处理连接数据（包括 IP 地址）来把网站送到你这里，政策见 [Cloudflare 隐私政策](' +
        links.cloudflarePrivacy +
        ')。',
      '桌面应用的数据留在你的机器上：对话、Bot 画像、记忆、Wiki、技能与设置都保存在 ~/.kepcup/ 下的加密数据库，主密钥在系统钥匙串；消息上的本机 emoji 表情与待发送的举报队列也保存在同一个加密库里。KepCup 没有账号体系；在本机清空应用数据即删除这些本地副本。卸载应用不一定会删除这个目录，如果想彻底清除，请先在应用内清空数据或手动删除该目录。',
      '应用会访问你设备上的哪些内容。KepCup 只读取你明确授权的文件和文件夹，且只在你批准的 Bot 工具使用它们时读取。语音输入会使用麦克风，传感器预览会使用摄像头，且仅在你使用这些功能时启用。本地命令与工具按你授予的权限运行；它们的输出留在本机，除非你选择把它放进模型请求或举报。KepCup 不会扫描你的磁盘，也不会把设备标识用于广告或追踪。',
      '浏览器扩展（KepCup 真实浏览器桥接）。可选的「真实浏览器」驱动需要你从 Microsoft Edge 加载项商店安装配套的浏览器扩展。启用并配对后，扩展用 chrome.debugger 只在你交给 Bot 的受控标签页（以及你主动点「改用当前标签页」时选中的那个标签页）里执行操作，并按桌面端的判定拦截发往内网地址的请求；不读取你其他标签页的内容。配对令牌只保存在扩展的 chrome.storage.local 与桌面端本机；扩展与桌面端之间的全部通信只发往本机 127.0.0.1 的本地中继，不上传到任何服务器；扩展不收集统计或使用数据。你可以随时在扩展弹窗里断开并清除配对，或在浏览器的扩展管理页停用、卸载扩展。',
      `模型调用从应用直达你配置的 AI 供应商；API Key 保存在本机（加密存储），KepCup 不经手、不存储这部分流量。供应商收到什么、他们如何处理，由你接受的那家供应商条款决定。如果你通过第三方账号登录来连接某个供应商或工具，该服务会收到登录请求和你批准的权限，适用其隐私政策。产品行为写在[仓库文档](${links.docs})里。`,
      'Microsoft Store 版本。如果你从 Microsoft Store 安装 KepCup，更新由商店负责；商店版本不会自行检查更新，也不会联系 GitHub 或我们的更新镜像。微软对商店自身数据的处理适用 Microsoft 隐私声明，而不是本政策。',
      '应用不发送崩溃报告、使用统计或任何分析数据。直接下载的版本会检查新版本：检查更新就是从 [GitHub Releases](' +
        links.releases +
        ') 或我们的只读镜像（updates.kepcup.com 与阿里云 OSS 镜像）下载一个小清单文件，涉及的网络数据与任何下载一样——例如你的 IP 地址。商店版本不做这项检查。',
      '应用还会联系 KepCup 运营的端点：dl.kepcup.com 的插件与连接器目录、kepcup.com/oauth 的 OAuth 客户端元数据，以及 reports.kepcup.com 的 AI 内容举报端点。这些都是普通的 HTTPS 请求，可能包含你的 IP 地址、User-Agent 和所请求的资源；不包含你的对话、文件或 API Key。',
      'AI 内容举报。应用里的 Bot 消息可以添加 emoji 表情：除 👎 之外的所有表情只存在本机，不上传、不同步。Bot 消息上的 👎 是「举报不当 AI 生成内容」：点击后举报先在本机排队，再由应用在后台发送到 https://reports.kepcup.com——这是 KepCup 运营、架设在 Cloudflare 上的举报接收端点。点击 👎 本身即视为你同意发送这一条举报；你不点击的消息永远不会被发送，应用也不会再弹二次确认框。发送前可再次点击 👎 撤回该条举报；已发送的举报无法由用户撤回，可按本政策申请删除。举报后台最多每分钟发送一条，同一安装对相同内容的重复举报会在去重窗口内被自动丢弃。',
      '一条举报包含：被举报消息的正文（或卡片 JSON）、之前最多四条上下文消息与被引用的原文、Bot 名称与裁剪后的人设画像（不超过 8 KB）、该 Bot 的模型配置以及实际使用的供应商/模型/token 用量、用到的工具名称与调用次数（不含工具输出）、附件元数据（文件名、类型、大小——不含附件内容），以及应用版本、平台与语言。',
      '一条举报绝不包含：API Key 或其他凭据（正文里识别出的已知 API Key 在发送前会被替换为 [REDACTED]）、完整系统提示词、工具输出全文、记忆条目、附件内容、你的团队服务器地址。所有文本在离开应用前都会清洗并按固定大小截断，整份举报总量不超过 128 KB。',
      '举报的用途：评估并改进 KepCup AI 生成内容的安全性——例如提示词、过滤或模型调整——以及运营 Microsoft Store 政策 11.16 要求的举报渠道，包括对举报内容采取适当行动。举报不用于广告，也不与第三方共享；Cloudflare 作为基础设施提供方处理这些数据。',
      '存储与保留：举报通过 HTTPS 传输，保存在 Cloudflare D1 数据库中（静态加密），仅开发者可访问；每日定时任务自动删除收到超过 365 天的举报。服务器永不保存你的原始 IP 地址——只保存它的 HMAC-SHA256 摘要，仅用于限流。服务端日志只记举报标识与状态，不含消息正文、客户端标识或 IP 地址。',
      `删除举报：两个渠道。发邮件到 [kepcup-app@kepcup.app](${links.email}) 提出删除请求，我们会删除与你的安装客户端标识关联的全部举报；在本机清空应用数据会立即删除你的本地副本（待发队列与表情），服务器上的副本只能通过邮件请求删除。`,
      '团队服务器。如果你把应用连接到自托管的 KepCup 团队服务器，你选择同步的账号、对话与文件会发送到并保存在该服务器上。服务器由你的团队运营，不是 KepCup；适用其运营方的隐私政策。当你举报该会话中的消息时，举报由该团队服务器软件转发到同一个举报端点，来源只记录为该服务器的单向哈希——绝不包含其地址。',
      `你的权利。根据你所在地区的法律，你可能有权访问、更正、删除、限制或反对处理你的个人数据，有权数据可携带，也有权撤回同意。本机应用数据由你控制，可以在应用内导出或删除，也可以清空应用数据。举报数据请发邮件到 [kepcup-app@kepcup.app](${links.email})，我们会协助处理。你也可以向当地数据保护机构投诉。`,
      '儿童。KepCup 是通用效率工具，不面向 13 岁以下儿童（或你所在国家/地区规定的最低年龄）。我们不会有意收集儿童的个人信息。如果你认为儿童提交了举报，请联系我们，我们会删除。',
      '国际处理。我们的基础设施提供方（包括 Cloudflare）可能在你所在国家/地区以外处理数据。在法律要求时，我们会为这些传输采用适当的保障措施。',
      '政策变更。随着应用变化，我们可能更新本政策。页面顶部的日期是最新版本；重大变更会在本页公布。',
      `本站提供的下载指向 [GitHub Releases](${links.releases})，适用 GitHub 自己的隐私政策。`,
      'kepcup.com 是另一个主机名：它托管 kepcup.com/oauth 的 OAuth 客户端元数据、dl.kepcup.com 的连接器文件、registry.kepcup.com 的插件注册表，以及 reports.kepcup.com 的举报端点。营销站点与本政策由 kepcup.app 提供。',
      `疑问、隐私请求或举报删除请求：[kepcup-app@kepcup.app](${links.email}) 或 [GitHub Issues](${links.issues})。`,
    ],
  },
  terms: {
    title: '条款',
    updated: '更新于 2026-11-27',
    paragraphs: [
      `KepCup 桌面应用和本仓库以 [GPL-3.0](${links.license}) 许可。本网站的文字在同一个仓库里。`,
      '本站不提供账号、订阅或托管团队。下载的是发布在 GitHub Releases 上的安装包，按该许可原样提供。',
      'AI 生成内容。应用根据你的输入，用实时生成式 AI 模型动态产生内容。此类内容可能不准确、不完整或不合适，不代表 KepCup 的观点；请在核实后再依赖它。使用生成内容时，你也应遵守所配置模型供应商的条款。',
      '举报不当内容。Bot 消息带有 👎 表情入口，可将不当 AI 生成内容举报给开发者（消息右键菜单中也有「举报」项）。我们会审查被举报的内容并采取相应行动——例如提示词、过滤或模型调整——这是 Microsoft Store 政策 11.16 的要求。',
      '举报即同意。点击 👎 即是明确指示按[隐私政策](/zh/privacy/)所述向开发者发送这一条举报：点击即视为同意该次提交。你不点击就不会发送任何内容；除 👎 之外的表情只保存在你的机器上。发送前可再次点击 👎 撤回该条举报；已发送的举报无法由用户撤回，可按[隐私政策](/zh/privacy/)申请删除。',
      '本站提到的其他产品名称属于各自权利人。提及不等于背书、赞助或隶属。',
      `联系：[kepcup-app@kepcup.app](${links.email})。`,
    ],
  },
  notFound: {
    title: '找不到页面',
    body: 'kepcup.app 上没有这个地址。',
    home: '回到 KepCup',
  },
  enterprise: {
    metaTitle: 'KepCup 企业版 — 自托管的团队数字员工平台',
    metaDescription:
      'KepCup 企业版（团队服务器）部署在企业自有服务器上：复用同一份开源引擎，多成员共享数字员工与协作项目，支持自托管、独立管理台与按席位授权。',
    hero: {
      eyebrow: 'KepCup 企业版 · 团队服务器',
      title: '把数字员工团队\n部署在你们自己的服务器上',
      lede: 'KepCup 企业版是一套自托管的团队数字员工协作平台：部署在企业自有服务器上，多位成员共用同一个服务端大脑，共享数字员工、项目、Wiki 与文件；浏览器打开即可使用，数据始终握在自己手里。',
      primary: '联系获取演示',
      secondary: '了解个人版',
      note: '独立商业组件 · 按席位授权 · 自托管部署',
    },
    compare: {
      title: '个人桌面版与企业版',
      lede: '同一套核心引擎，两种形态：一个是装在自己电脑上的个人数字员工，一个是团队共享的自托管协作平台。',
      cards: [
        {
          name: '个人桌面版',
          tag: '开源 · 本地优先',
          points: [
            '单用户本地桌面应用，数据保存在本机加密数据库。',
            '在自己的电脑上创建 Bot 团队，本地运行、直连自选模型。',
            '适合个人处理日常事务、接入个人工作流。',
          ],
        },
        {
          name: 'KepCup 企业版',
          tag: '自托管 · 多成员',
          points: [
            '部署在企业自有服务器上的纯 Node 常驻服务，无需 Electron。',
            '多成员共享数字员工，协作项目（文件 / Wiki / 看板 / 任务）驻留服务端，多端直连。',
            '独立管理员管理台，统一管理成员、权限与用量。',
            '浏览器（PWA）即可全功能使用；桌面客户端连接后与本地能力融合。',
          ],
        },
      ],
    },
    capabilities: {
      title: '核心能力',
      lede: '企业版复用与桌面版同一份开源 @kepcup/core 引擎，团队层负责成员、权限、协作与治理。',
      groups: [
        {
          title: '引擎复用',
          body: '与桌面版同一份开源引擎，Bot、工具、记忆、Wiki、看板、任务、通道与审批能力全部复用。',
          points: [
            '单服务端大脑、多成员接入，核心能力随开源版一起演进',
            '个人版路径零改动，团队语义集中在团队层',
          ],
        },
        {
          title: '成员与权限',
          body: '管理员创建成员账号，无自助注册；成员域与管理员域两套身份体系相互隔离。',
          points: [
            '首次登录强制改密，禁用成员即时踢出全部会话，按 IP 限制登录频率',
            '默认拒绝的方法策略与 Bot 可见性（全员 / 受限 / 私有）控制访问边界',
            '成员可自建私有或公共数字员工，由管理员通过分组与配额控制',
            '画像按成员分域，记忆检索按受众过滤，私聊记忆不会跨成员混用',
          ],
        },
        {
          title: '协作项目',
          body: '项目组托管在服务端，成员与数字员工围绕同一目标直接推进，不做「克隆到本地再同步」。',
          points: [
            '项目组设真人项目负责人与 Bot 执行负责人',
            '决议卡绑定版本，在册成员全员签署通过后才触发执行',
            'Bot 与成员可直聊，联系人与项目组统一在通讯录中',
          ],
        },
        {
          title: '部署与数据自持',
          body: '部署在企业自己的服务器上，数据与执行都在自己的基础设施内。',
          points: [
            '自包含产物 / tar.gz / Docker Compose 部署',
            'SQLite 或 PostgreSQL（支持迁移、全文检索与 pgvector 向量检索）',
            '首次启动提供 /init 安装向导，单端口同源托管成员 Web、管理台与 API',
            '桌面客户端配置团队服务器后与本地能力融合，未连接时保持个人版体验',
          ],
        },
        {
          title: '管理台',
          body: '独立的管理台与管理员账号体系，与成员账号零重叠，可按来源限制访问。',
          points: [
            '成员、Bot、工作根与分组配额管理',
            '扩展中心：插件市场、已安装与设置，并绑定到数字员工',
            '用量报表：直聊消耗按成员计，项目组消耗按在册成员均摊',
            '管理台不提供读取成员私聊的入口，Bot 不参与管理',
          ],
        },
      ],
    },
    deploy: {
      title: '部署方式',
      lede: '按团队自己的基础设施与运维习惯选择。',
      steps: [
        {
          title: '准备产物',
          body: '自包含部署目录或 release tar.gz，也可使用 Docker Compose 启动。',
        },
        {
          title: '运行服务',
          body: '纯 Node 常驻服务，默认端口 8643；容器或无系统钥匙串环境可使用 file keystore。',
        },
        {
          title: '初始化',
          body: '首次启动打开 /init 安装向导，选择数据目录（SQLite 或 PostgreSQL），创建管理员。',
        },
        {
          title: '成员接入',
          body: '成员浏览器登录即用（PWA），桌面客户端也可配置连接到同一个团队服务器。',
        },
      ],
      note: 'KepCup Cloud 官方云托管服务仍在规划中；当前企业版采用自托管部署。',
    },
    scenarios: {
      title: '适用场景',
      lede: '适合希望把数字员工能力留在自己基础设施内的团队。',
      items: [
        {
          title: '团队共享数字员工',
          body: '多位成员共用服务端上的 Bot，也可各自创建私有或公共数字员工，按能力与权限共享。',
        },
        {
          title: '知识与文件协作',
          body: '项目文件、Wiki、看板与任务托管在服务端，围绕项目组协作，历史与交付可追踪。',
        },
        {
          title: '统一权限与用量管理',
          body: '管理员统一管理成员账号、Bot 可见范围、工具策略与用量分摊。',
        },
      ],
    },
    cta: {
      title: '了解 KepCup 企业版',
      lede: '联系我们获取演示，或讨论适合你们团队的部署方式。',
      primary: '联系获取演示',
      secondary: '了解个人版',
    },
  },
  consult: {
    title: '联系获取演示',
    lede: '留下联系方式，我们会尽快与你联系，聊聊 KepCup 企业版的演示与部署。',
    nameLabel: '怎么称呼',
    namePlaceholder: '填写称呼或姓名，如：张三',
    nameHint: '最多 10 个字。称谓选填，也可以不选。',
    salutationLabel: '称谓（选填）',
    salutationMr: '先生',
    salutationMs: '女士',
    contactLabel: '联系方式',
    contactTypeLabel: '联系方式类型',
    contactTypes: {
      phone: '手机',
      email: '邮箱',
      wechat: '微信',
      qq: 'QQ 号',
    },
    contactPlaceholder: {
      phone: '例如 13800138000',
      email: '例如 name@company.com',
      wechat: '微信号',
      qq: 'QQ 号',
    },
    messageLabel: '附加消息',
    messageOptional: '选填',
    messagePlaceholder: '想了解的内容、团队规模或部署环境（选填）',
    submit: '提交咨询',
    submitting: '提交中…',
    cancel: '取消',
    close: '关闭',
    successTitle: '提交成功',
    successBody: '已收到你的咨询，我们会通过你留下的联系方式尽快与你联系。',
    successClose: '好的',
    privacyNote: '你填写的信息仅用于联系与演示沟通。',
    errors: {
      nameRequired: '请填写称呼',
      nameTooLong: '称呼最多 10 个字',
      contactType: '请选择联系方式类型',
      contactValueRequired: '请填写联系方式',
      contactValueInvalid: '联系方式格式不正确，请检查后重试',
      messageTooLong: '附加消息不能超过 2000 字',
      network: '网络连接失败，请稍后重试',
      generic: '提交失败，请稍后重试',
      rateLimited: '提交过于频繁，请稍后再试',
    },
  },
} satisfies Copy;
