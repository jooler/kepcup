import { links, oss } from './links';
import type { Copy } from './types';

export const en = {
  locale: 'en',
  htmlLang: 'en',
  ogLocale: 'en_US',
  metaTitle: 'KepCup — Digital employees, your digital subordinates',
  metaDescription:
    'KepCup is an open-source desktop app for building your own digital employees — digital subordinates you can hand work to: busy? create one to share the load. Drowning in busywork? Let one take it over. Too much junk mail? Let one sort it first. Data stays local and every model provider is yours to choose. Open source, plus open thinking — OpenMind.',
  nav: {
    skip: 'Skip to content',
    docs: 'Docs',
    enterprise: 'Enterprise',
    github: 'GitHub',
    download: 'Download',
    langName: '中文',
    primary: 'Primary',
  },
  hero: {
    eyebrow: 'Open source · OpenMind · Fully local',
    title: "Feeling like your brain isn't enough? KepCup digital employees can help.",
    titleLines: ["Feeling like your brain isn't enough?", 'KepCup digital employees can help.'],
    lede: 'KepCup is an open-source desktop app that gives you a team of digital employees — digital subordinates that take work off your plate like real teammates: they reply, get it done, and report back. Overloaded? Hand some work to them. Buried in busywork? Delegate it. Too many junk emails? Let them sort it first. Your data stays on your machine, and the models are yours to choose.',
    primary: 'Download KepCup',
    secondary: 'View on GitHub',
    note: 'GPL-3.0 · macOS / Windows / Linux · No account',
    imageAlt:
      'The KepCup desktop app: a Bot list on the left, a conversation with the Steward and a running task in the middle, and a Bot profile on the right.',
  },
  scenarios: {
    eyebrow: 'Use cases',
    title: 'Things you can hand to a digital employee',
    lede: 'From inbox triage to project delivery, delegate the repetitive, tedious, and watchful work to your digital subordinates — they follow your rules, and results come back to the conversation for you to decide.',
    items: [
      {
        title: 'Inbox and junk mail triage',
        body: 'It goes through your inbox first: sorts, summarizes, flags suspicious mail, and leaves the important decisions to you.',
      },
      {
        title: 'Meeting notes',
        body: 'Hand it a recording or rough notes; it turns them into decisions, action items, and owners.',
      },
      {
        title: 'Schedules and follow-ups',
        body: 'Give it something to watch; it reminds you on time and keeps following up on open items.',
      },
      {
        title: 'Weekly reports and updates',
        body: 'It gathers material from delivered items and project progress, and drafts the weekly update.',
      },
      {
        title: 'Research and organizing',
        body: 'It searches docs, wikis, and mail, then turns scattered information into a summary or checklist you can use.',
      },
      {
        title: 'First-pass customer replies and leads',
        body: 'It drafts replies and summarizes common questions and lead details for you to confirm before anything is sent.',
      },
      {
        title: 'Code and document chores',
        body: 'Scripts, config edits, doc cleanups, batch file work — hand the small stuff over.',
      },
      {
        title: 'Project teams',
        body: 'Set up a project around a goal and let digital employees take turns on it, with progress and handoffs tracked.',
      },
    ],
  },
  compare: {
    title: 'How digital employees differ from mainstream Personal Agents',
    lede: 'Everyone wants AI to “get things done”, but the category makes trade-offs in form, memory, data ownership, and extensibility. A neutral overview based on public information.',
    disclaimer:
      'Comparison is compiled from publicly available product information (as of December 2026) as a category overview only; features, platforms, and pricing are subject to each product’s official documentation. Products not listed are not being compared.',
    headers: {
      dimension: 'Dimension',
      kepcup: 'KepCup digital employees',
      assistants: 'Conversational AI assistants (ChatGPT / Claude / Gemini, etc.)',
      cloudAgents: 'Cloud-hosted agents (Grok Bot, etc.)',
    },
    rows: [
      {
        dimension: 'Form',
        kepcup: 'Digital employees you can trust with work: a multi-Bot team with separate reply and task loops — takes the job, does it, reports back.',
        assistants: 'Primarily conversational Q&A, increasingly adding task execution and agent features; form varies by vendor.',
        cloudAgents: 'Personal agents hosted in the vendor’s cloud, typically subscription-based.',
      },
      {
        dimension: 'Long-term memory and personal context',
        kepcup: 'Long-term Bot memory plus self-maintained wikis; context injected on demand, conversations can grow forever.',
        assistants: 'Many now offer cross-session memory; scope and controls vary by product.',
        cloudAgents: 'Memory and context live in the vendor’s cloud under your account.',
      },
      {
        dimension: 'Local data, privacy, self-hosting',
        kepcup: 'Data in an encrypted local database; models connect directly to providers you choose; self-hosted Enterprise edition for teams.',
        assistants: 'Cloud services with vendor-hosted data; enterprise options vary by vendor.',
        cloudAgents: 'Mostly run and stored on the vendor side; self-hosting generally not offered.',
      },
      {
        dimension: 'Tool connections and execution',
        kepcup: 'Connectors, MCP / ACP, mail and skills; workbench items dispatch on schedule with tracked delivery; sandbox and per-path approval.',
        assistants: 'Connectors, plugins, and some code execution; availability varies by product and plan.',
        cloudAgents: 'Connect common tools and run tasks in the cloud; scope depends on each product.',
      },
      {
        dimension: 'Open source and extensibility',
        kepcup: 'GPL-3.0 open source; design docs and 92 decision records published (OpenMind); bring your own model provider.',
        assistants: 'Proprietary commercial products; extensions depend on official plugins or APIs.',
        cloudAgents: 'Proprietary commercial products; extensions depend on official capabilities.',
      },
      {
        dimension: 'Platforms / mobile',
        kepcup: 'macOS / Windows / Linux desktop; Enterprise edition supports browser (PWA) and multi-device access.',
        assistants: 'Web, desktop, and mobile coverage varies by product; generally broad.',
        cloudAgents: 'Based on the clients each product officially supports.',
      },
      {
        dimension: 'Positioning',
        kepcup: 'Local-first for individuals; self-hosted Enterprise edition for teams.',
        assistants: 'Mainly for individuals, with separate enterprise offerings.',
        cloudAgents: 'Mainly for individuals on a subscription basis.',
      },
    ],
  },
  loopBand: {
    title: 'Bots behave like people',
    body: 'Hand a task to a human teammate: they reply “Got it, on it”, then do the work, then come back and report. KepCup splits that into two independent loops — one talks, one works.',
    points: [
      {
        title: 'Reply loop',
        body: 'Second-level responses; read-only, for talking and dispatching.',
      },
      {
        title: 'Task loop',
        body: 'Real execution; tools and files stay inside the task, and tasks run in parallel.',
      },
      { title: 'The settle', body: 'Results return to the conversation, delivered by the Bot.' },
    ],
    caption:
      'Context is injected on demand — only the newest messages and the few most relevant ones. Conversations can grow forever.',
    imageAlt:
      'A KepCup conversation: the Bot replies first, dispatches a task, and reports the result back into the conversation.',
  },
  crew: {
    title: 'A team, each in its role',
    lede: 'Create Bots, give them permissions and a working directory; project teams collaborate, the workbench oversees.',
    cards: [
      {
        title: 'Project teams, not group chat',
        body: 'A lead who routes, a shared wiki, a circuit breaker — Bots hand work to each other around a goal.',
        image: 'team',
        imageAlt:
          'The KepCup project page: project goal, lead and member permissions, the working directory, and scheduled tasks.',
      },
      {
        title: 'Workbench',
        body: 'Items dispatch on schedule with delivery tracked; memos stay fleeting until you promote one.',
        image: 'bench',
        imageAlt: 'The KepCup workbench: memos on the left, items assigned to Bots on the right.',
      },
      {
        title: 'Memory and wiki',
        body: 'A Bot remembers who you are and what it promised; its wiki is its brain — docs, audio, and video all belong in it.',
        image: 'wiki',
        imageAlt: 'A KepCup Bot’s wiki tab: the knowledge base the Bot maintains itself.',
      },
      {
        title: 'Connections and extensions',
        body: 'Connect Notion, Linear, Cloudflare, and friends; skills, MCP, and mail on demand.',
        image: 'extensions',
        imageAlt: 'The Extension Center’s connections tab: one-click app authorization for Bots.',
      },
    ],
  },
  localBand: {
    title: 'Fully local. Your models.',
    body: 'Conversations, memory, wikis, and skills live in an encrypted database on your machine; model calls go straight to the providers you configured. KepCup never sees or stores them.',
    points: [
      {
        title: 'Any provider',
        body: 'OpenAI-compatible, Ollama, Chinese vendors; every Bot can override.',
      },
      {
        title: 'Subscriptions work',
        body: 'Claude Code, Codex, and friends join over ACP; credentials never touch KepCup.',
      },
      {
        title: 'You draw the lines',
        body: 'Sandboxed execution, per-path approval, dangerous commands blocked by default.',
      },
    ],
    chips: [
      'OpenAI-compatible',
      'Ollama',
      'Alibaba Bailian',
      'Volcano Ark',
      'Claude Code',
      'Codex',
      'Cursor',
      'MCP',
      'ACP',
    ],
  },
  openMind: {
    kicker: 'OpenMind',
    title: 'Open thinking, not just open code',
    paragraphs: [
      `In the AI era, code can be rebuilt; thinking is hard to copy. KepCup publishes [40+ design documents and 92 numbered decision records](${links.docs}) next to the GPL-3.0 code — readable, quotable, rebuildable.`,
      'OpenMind supplements open source; it does not replace it — open source is the foundation, OpenMind is the thinking opened on top of it.',
    ],
    cta: 'Read the design docs',
  },
  download: {
    title: 'Download KepCup',
    lede: 'Installers are published on GitHub Releases. Install and go; the app updates itself.',
    platforms: [
      { name: 'macOS', sub: 'Apple Silicon · Intel', href: links.releases },
      { name: 'Windows', sub: 'x64 · arm64', href: links.releases },
      { name: 'Linux', sub: 'AppImage · deb', href: links.releases },
    ],
    more: { name: 'Source and license', sub: 'GPL-3.0 · GitHub', href: links.github },
  },
  faq: {
    title: 'FAQs',
    items: [
      {
        q: 'Is KepCup a cloud service?',
        a: 'No. A desktop app whose core service runs locally — close the window and the Bots keep working. None of our servers take part, and there is no account.',
      },
      {
        q: 'Is my data uploaded anywhere?',
        a: 'No. Everything lives in an encrypted database under ~/.kepcup/, with the master key in the system keychain. Model calls go straight to the providers you configured.',
      },
      {
        q: 'Which models can I use?',
        a: 'Any OpenAI-compatible endpoint, Ollama local models, or Chinese vendors — with multimodal capabilities configurable per vendor. KepCup is free; model usage is billed by your provider.',
      },
      {
        q: 'How is this different from Grok Bot or Muse?',
        a: 'It is the local-first take on the same job: they host the team in their cloud, KepCup runs it on your machine. An independent implementation — inspiration credited in the footer.',
      },
      {
        q: 'Is there a team or enterprise edition?',
        a: 'Yes. KepCup Enterprise is a team server deployed on your own infrastructure, with shared digital employees and project collaboration. See the Enterprise page.',
      },
      {
        q: 'Can a Bot mess with my computer?',
        a: 'Not by default: commands run in a sandbox, file access is granted per path, dangerous commands are blocked, and approvals can be revoked anytime.',
      },
    ],
  },
  cta: {
    title: 'Meet your first digital employee',
    lede: 'The Steward walks you through building the initial team.',
    primary: 'Download free',
    secondary: 'Read the docs',
  },
  thanks: {
    body: `Thanks to [Grok Bot](https://x.ai/bot) (xAI / Cursor product line) for product inspiration — KepCup is an independent implementation, not an official derivative or affiliate; ideas were also informed by [Rakazo](${links.rakazo}), [OpenMuse](${links.openmuse}), and [OpenDots](${links.opendots}). Marks and names belong to their owners.`,
    ossNote: 'Open-source dependencies:',
    names: oss,
  },
  footer: {
    product: 'Resources',
    community: 'Community',
    legal: 'Legal',
    enterprise: 'Enterprise',
    docs: 'Docs',
    releases: 'Releases',
    source: 'Source',
    help: 'Get help with KepCup',
    issues: 'Issues',
    discussions: 'Discussions',
    privacy: 'Privacy',
    terms: 'Terms',
    license: 'GPL-3.0',
    rights: '© 2026 kepcup-app',
    navLabel: 'Footer',
  },
  privacy: {
    title: 'Privacy',
    updated: 'Updated 26 December 2026',
    paragraphs: [
      'This is the privacy policy for KepCup — the website at kepcup.app and the KepCup desktop app, including the version distributed through the Microsoft Store. KepCup is published by InkCop, the publisher name shown on the Store. The short version: the app runs on your machine, your conversations stay there, model calls go to the providers you configure, and the only content the app sends to KepCup is a report you explicitly submit with the thumbs-down reaction, described under “AI content reports” below. Other requests the app makes — update checks, plugin and connector catalogs, and OAuth client metadata — are ordinary HTTPS downloads that carry connection data such as your IP address, not your conversations.',
      'The website at kepcup.app is a static site. It does not create accounts, and there is nothing to sign in to. These pages contain no first-party analytics script. Cloudflare serves the files and processes connection data, including IP addresses, to deliver the site; their policy is the [Cloudflare privacy policy](' +
        links.cloudflarePrivacy +
        ').',
      'Desktop app data stays on your machine. Conversations, Bot profiles, memories, wikis, skills, and settings live in an encrypted database under ~/.kepcup/, with the master key in your system keychain. Local emoji reactions on messages and the local queue of pending reports are kept in that same encrypted database. There is no KepCup account; clearing the app’s data on your machine deletes these local copies. Uninstalling the app does not necessarily remove this directory, so clear the data first if you want it erased.',
      'What the app can access on your device. KepCup reads only the files and folders you explicitly grant, and only when a Bot uses a tool you approved. Voice input uses the microphone, and the sensor preview uses the camera, only while you are using those features. Local commands and tools run with the permissions you grant; their output stays on your machine unless you choose to include it in a model request or a report. KepCup does not scan your disk or use device identifiers for advertising or tracking.',
      'Browser extension (KepCup Real Browser Bridge). The optional “real browser” driver requires the companion browser extension, installed from the Microsoft Edge Add-ons store. Once enabled and paired, the extension uses chrome.debugger only in the controlled tabs you hand to a Bot (and the tab you pick when you choose “Use current tab”), and blocks requests to private network addresses as decided by the desktop app; it does not read the contents of your other tabs. The pairing token is stored only in the extension’s chrome.storage.local and on your machine in the desktop app. All communication between the extension and the desktop app goes only to the local relay on 127.0.0.1 and is never uploaded to any server; the extension collects no analytics or usage data. You can disconnect and clear the pairing at any time from the extension popup, or disable or remove the extension from your browser’s extension manager.',
      `Model calls go directly from the app to the AI providers you configure; API keys are stored locally, encrypted, and KepCup never sees or stores that traffic. What those providers receive, and their own privacy practices, are governed by the terms you accept with them. If you sign in to a third-party account to connect a provider or tool, that service receives the sign-in request and the permissions you approve; its privacy policy applies. Product behavior is described in the [repository docs](${links.docs}).`,
      'Microsoft Store version. If you install KepCup from the Microsoft Store, the Store delivers updates; the Store version does not run its own update check and does not contact GitHub or our update mirrors. Microsoft’s own handling of Store data is governed by the Microsoft Privacy Statement, not this policy.',
      `The app sends no crash reports, usage statistics, or analytics. Direct-download versions check for new versions: an update check is an ordinary download of a small manifest from [GitHub Releases](${links.releases}) or our read-only mirrors (updates.kepcup.com and an Aliyun OSS mirror), which involves the standard connection data — such as your IP address — that any download involves. The Microsoft Store version does not perform this check.`,
      'The app also contacts KepCup-operated endpoints: plugin and connector catalogs at dl.kepcup.com, OAuth client metadata at kepcup.com/oauth, and the AI content reporting endpoint at reports.kepcup.com. These are ordinary HTTPS requests that may include your IP address, user agent, and the requested resource; they do not include your conversations, files, or API keys.',
      'AI content reports. Bot messages in the app can be reacted to with emoji. Every reaction except the thumbs-down is stored only on your machine and is never uploaded or synced. The thumbs-down on a Bot message is a report of inappropriate AI-generated content: clicking it queues the report on your machine, and the app then sends it, in the background, to https://reports.kepcup.com — a reporting endpoint operated by KepCup on Cloudflare. Clicking the thumbs-down is itself your consent to send that one report; messages you do not report are never sent, and no separate confirmation dialog is shown. Before a report is sent, clicking the thumbs-down again withdraws it; a report that has already been sent cannot be withdrawn by you, but you can request its deletion as described in this policy. Reports are sent at most one per minute, and identical repeat reports from the same installation are discarded automatically within deduplication windows.',
      'What a report contains: the reported message’s text (or card JSON), up to four preceding messages and the quoted message it replies to, the Bot’s name and a trimmed persona profile (at most 8 KB), the Bot’s model configuration and the provider, model, and token usage actually used to produce the reply, the names and call counts of tools it used (not their output), attachment metadata (file name, type, and size — never the files themselves), and the app version, platform, and language.',
      'What a report never contains: API keys or other credentials (known API keys found in text are replaced with [REDACTED] before sending), full system prompts, full tool outputs, memory entries, attachment contents, or your team server’s address. All text is cleaned and truncated to fixed size limits before it leaves the app, and a report is capped at 128 KB in total.',
      'How reports are used: to evaluate and improve the safety of AI-generated content in KepCup — for example prompt, filter, or model adjustments — and to operate the reporting channel required by Microsoft Store policy 11.16, including taking appropriate action on what is reported. Reports are not used for advertising and are not shared with third parties; Cloudflare handles the data as our infrastructure provider.',
      'Storage and retention: reports are transmitted over HTTPS and stored in a Cloudflare D1 database with encryption at rest; access is limited to the developer. Each report is deleted automatically 365 days after it was received by a daily cleanup job. The server never stores your raw IP address — it keeps only an HMAC-SHA256 hash of it, used solely for rate limiting. Server logs contain report identifiers and statuses, not message content, client identifiers, or IP addresses.',
      `Deleting reports: ask us, or clear your local data. Email [kepcup-app@kepcup.app](${links.email}) to request deletion, and we remove every report tied to your installation’s client identifier. Clearing the app’s data on your machine immediately deletes your local copies (the pending queue and reactions); the server-side copy can only be removed via the email request.`,
      'Team servers. If you connect the app to a self-hosted KepCup team server, the account, conversations, and files you choose to sync are sent to and stored on that server. The server is operated by your team, not by KepCup, and its operator’s privacy policy applies. When you report a message from such a conversation, the report is forwarded by that team server software to the same reporting endpoint, and the source is recorded only as a one-way hash of the server — never its address.',
      `Your rights. Depending on where you live, you may have the right to access, correct, delete, restrict, or object to the processing of your personal data, to data portability, and to withdraw consent. Your local app data is under your control and can be exported or deleted in the app or by clearing its data. For reports, email us at [kepcup-app@kepcup.app](${links.email}) and we will help. You may also complain to your local data-protection authority.`,
      'Children. KepCup is a general-purpose productivity tool and is not directed to children under 13 (or the minimum age in your country). We do not knowingly collect personal information from children. If you believe a child has submitted a report, contact us and we will delete it.',
      'International processing. Our infrastructure providers, including Cloudflare, may process data in countries other than yours. Where required, we rely on appropriate safeguards for those transfers.',
      'Changes to this policy. We may update this policy as the app changes. The date at the top shows the latest version; material changes will be posted on this page.',
      `Downloads offered on this site go to [GitHub Releases](${links.releases}); GitHub’s own privacy policy applies there.`,
      'kepcup.com is a separate hostname. It hosts OAuth client metadata at kepcup.com/oauth, connector files at dl.kepcup.com, a plugin registry at registry.kepcup.com, and the reporting endpoint at reports.kepcup.com. The marketing site and this policy are served from kepcup.app.',
      `Questions, privacy requests, or report-deletion requests: [kepcup-app@kepcup.app](${links.email}) or [GitHub issues](${links.issues}).`,
    ],
  },
  terms: {
    title: 'Terms',
    updated: 'Updated 27 November 2026',
    paragraphs: [
      `The KepCup desktop app and this repository are licensed under [GPL-3.0](${links.license}). The text of this website lives in the same repository.`,
      'This site does not offer an account, a subscription, or a hosted team. Downloads are the installers published on GitHub Releases, provided as-is under that license.',
      'AI-generated content. The app produces dynamic content with live generative AI models in response to your inputs. Such content may be inaccurate, incomplete, or inappropriate, and it does not represent the views of KepCup; verify it before relying on it. Your use of generated content must also comply with the terms of the model providers you configure.',
      'Reporting inappropriate content. Bot messages carry a thumbs-down reaction that reports inappropriate AI-generated content to the developer (the message context menu has a report item as well). We review reported content and take appropriate action on it — for example prompt, filter, or model adjustments — as required by Microsoft Store policy 11.16.',
      'Consent to report. Clicking the thumbs-down is an explicit instruction to send that one report to the developer as described in the [Privacy Policy](/privacy/): by clicking it, you consent to that submission. Nothing is sent until you click, and reactions other than the thumbs-down stay on your machine. Before a report is sent, clicking the thumbs-down again withdraws it; a report that has already been sent cannot be withdrawn by you, but you can request its deletion via the channels in the [Privacy Policy](/privacy/).',
      'Names of other products on this site belong to their owners. Mention is not endorsement, sponsorship, or affiliation.',
      `Questions: [kepcup-app@kepcup.app](${links.email}).`,
    ],
  },
  notFound: {
    title: 'Page not found',
    body: 'That address is not on kepcup.app.',
    home: 'Back to KepCup',
  },
  enterprise: {
    metaTitle: 'KepCup Enterprise — Self-hosted digital employees for teams',
    metaDescription:
      'KepCup Enterprise (Team Server) runs on your own infrastructure: the same open-source engine, shared digital employees and collaborative projects for multiple members, with self-hosting, an independent admin console, and per-seat licensing.',
    hero: {
      eyebrow: 'KepCup Enterprise · Team Server',
      title: 'Run your team of digital employees\non your own server',
      lede: 'KepCup Enterprise is a self-hosted collaboration platform for team digital employees: deploy it on your own infrastructure and multiple members share one server-side brain, digital employees, projects, wikis, and files. Members just open a browser, and your data stays in your hands.',
      primary: 'Contact for a demo',
      secondary: 'Explore the desktop edition',
      note: 'Separate commercial component · Per-seat licensing · Self-hosted',
    },
    compare: {
      title: 'Desktop edition vs. Enterprise',
      lede: 'One core engine, two forms: a personal digital employee on your own computer, or a shared, self-hosted collaboration platform for a team.',
      cards: [
        {
          name: 'Desktop edition',
          tag: 'Open source · Local-first',
          points: [
            'Single-user desktop app; data lives in an encrypted local database.',
            'Build a team of Bots on your own machine, running locally against models you choose.',
            'For individuals handling daily work and personal workflows.',
          ],
        },
        {
          name: 'KepCup Enterprise',
          tag: 'Self-hosted · Multi-member',
          points: [
            'A pure Node long-running service on your own server, no Electron required.',
            'Shared digital employees for multiple members; collaborative projects (files / wiki / boards / tasks) stay on the server and sync directly.',
            'An independent admin console for members, permissions, and usage.',
            'Full functionality in a browser (PWA); the desktop client merges with local capabilities when connected.',
          ],
        },
      ],
    },
    capabilities: {
      title: 'Core capabilities',
      lede: 'Enterprise reuses the same open-source @kepcup/core engine as desktop; the team layer handles members, permissions, collaboration, and governance.',
      groups: [
        {
          title: 'Shared engine',
          body: 'The same open-source engine as desktop: Bots, tools, memory, wikis, boards, tasks, channels, and approvals are all reused.',
          points: [
            'One server-side brain, many members; core capabilities evolve with the open-source edition',
            'The personal edition path is unchanged; team semantics live in the team layer',
          ],
        },
        {
          title: 'Members and permissions',
          body: 'Admins create member accounts with no self-registration; member and admin identities live in separate, isolated domains.',
          points: [
            'Forced password change on first login, immediate sign-out across devices when disabled, per-IP login rate limiting',
            'Default-deny method policy and Bot visibility (all / restricted / private) bound access',
            'Members can create private or public digital employees, controlled by admin groups and quotas',
            'Profiles are scoped per member and memory retrieval is filtered by audience, so private chat memory stays private',
          ],
        },
        {
          title: 'Collaborative projects',
          body: 'Project teams live on the server; members and digital employees push the same goal forward directly, with no clone-and-sync.',
          points: [
            'Each project has a human project owner and a Bot execution owner',
            'Resolution cards are version-bound and trigger execution only after all in-scope members sign off',
            'Members and Bots can direct-message; contacts and project teams share one directory',
          ],
        },
        {
          title: 'Deployment and data ownership',
          body: 'Runs on your own server, with data and execution inside your own infrastructure.',
          points: [
            'Self-contained build / tar.gz / Docker Compose deployment',
            'SQLite or PostgreSQL (with migrations, full-text search, and pgvector)',
            'A first-run /init setup wizard; one port serves member web, admin console, and APIs',
            'The desktop client merges with local capabilities when connected and stays personal when not',
          ],
        },
        {
          title: 'Admin console',
          body: 'A standalone console with its own admin accounts, fully separate from member accounts and bindable to specific sources.',
          points: [
            'Manage members, Bots, work roots, groups, and quotas',
            'Extension center: marketplace, installed, and settings, bound to digital employees',
            'Usage reports: direct-chat usage per member, project usage split among in-scope members',
            'No entry to read members’ private chats; Bots do not take part in administration',
          ],
        },
      ],
    },
    deploy: {
      title: 'Deployment',
      lede: 'Choose what fits your infrastructure and operations.',
      steps: [
        {
          title: 'Prepare the build',
          body: 'Use the self-contained deployment directory or a release tar.gz, or start with Docker Compose.',
        },
        {
          title: 'Run the service',
          body: 'A pure Node long-running service on port 8643 by default; containers or hosts without a system keystore can use a file keystore.',
        },
        {
          title: 'Initialize',
          body: 'Open the /init setup wizard on first start, choose the data directory (SQLite or PostgreSQL), and create the admin.',
        },
        {
          title: 'Connect members',
          body: 'Members sign in from a browser (PWA) with full functionality; desktop clients can also connect to the same team server.',
        },
      ],
      note: 'KepCup Cloud, our managed cloud offering, is still on the roadmap; Enterprise is currently self-hosted.',
    },
    scenarios: {
      title: 'Where it fits',
      lede: 'For teams that want digital employee capabilities inside their own infrastructure.',
      items: [
        {
          title: 'Shared team digital employees',
          body: 'Multiple members share Bots on the server, and can also create private or public digital employees shared by role and permission.',
        },
        {
          title: 'Knowledge and file collaboration',
          body: 'Project files, wikis, boards, and tasks live on the server; work happens around project teams with trackable history and handoffs.',
        },
        {
          title: 'Central permissions and usage',
          body: 'Admins manage member accounts, Bot visibility, tool policy, and usage allocation in one place.',
        },
      ],
    },
    cta: {
      title: 'Talk to us about KepCup Enterprise',
      lede: 'Contact us for a demo or to discuss the right deployment for your team.',
      primary: 'Contact for a demo',
      secondary: 'Explore the desktop edition',
    },
  },
  consult: {
    title: 'Contact for a demo',
    lede: 'Leave your contact details and we will get back to you to arrange a KepCup Enterprise demo and discuss deployment.',
    nameLabel: 'How should we address you',
    namePlaceholder: 'Name or preferred form of address, e.g. Alex Chen',
    nameHint: 'Up to 10 characters. Mr./Ms. is optional.',
    salutationLabel: 'Title (optional)',
    salutationMr: 'Mr.',
    salutationMs: 'Ms.',
    contactLabel: 'Contact',
    contactTypeLabel: 'Contact method',
    contactTypes: {
      phone: 'Phone',
      email: 'Email',
      wechat: 'WeChat',
      qq: 'QQ',
    },
    contactPlaceholder: {
      phone: 'e.g. 13800138000',
      email: 'e.g. name@company.com',
      wechat: 'WeChat ID',
      qq: 'QQ number',
    },
    messageLabel: 'Additional message',
    messageOptional: 'Optional',
    messagePlaceholder: 'What you would like to know, team size, or deployment environment (optional)',
    submit: 'Submit inquiry',
    submitting: 'Submitting…',
    cancel: 'Cancel',
    close: 'Close',
    successTitle: 'Inquiry submitted',
    successBody: 'We have received your inquiry and will contact you using the details you provided.',
    successClose: 'Done',
    privacyNote: 'Your details are used only to contact you about a demo.',
    errors: {
      nameRequired: 'Please enter how we should address you',
      nameTooLong: 'Name must be 10 characters or fewer',
      contactType: 'Please choose a contact method',
      contactValueRequired: 'Please enter your contact details',
      contactValueInvalid: 'That contact detail does not look right; please check and try again',
      messageTooLong: 'Additional message must be 2000 characters or fewer',
      network: 'Network connection failed. Please try again later.',
      generic: 'Submission failed. Please try again later.',
      rateLimited: 'Too many submissions. Please try again later.',
    },
  },
} satisfies Copy;
