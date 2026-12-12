# 偏差与待确认问题

记录规则见 [README.md](README.md#偏差与问题)。每条一节，按编号递增，处理后不要删除，只更新状态。

状态取值：`待决定` / `已决定` / `已落实`。

## 模板

```markdown
### DEV-001 （简短标题）

- 状态：待决定
- 阶段：Pxx
- 是否阻塞：是 / 否
- 问题：（发现了什么，与哪份文档的哪一节冲突）
- 影响范围：（涉及的模块、阶段）
- 可选方案：
  1. （方案）— 优点 / 缺点
  2. （方案）— 优点 / 缺点
- 推荐：（方案编号及理由）
- 决定：（由人工填写）
- 已更新的文档：（落实后填写）
```

## 条目

### DEV-001 测试用 file keystore（超出 05-testing.md 记载的 memory 实现）

- 状态：待决定
- 阶段：P00
- 是否阻塞：否
- 问题：[05-testing.md](05-testing.md#测试夹具) 只定义了 `KEPCUP_KEYSTORE=memory` 的内存钥匙串。内存实例不能跨进程存活，端到端测试"杀掉核心服务后自动重启并恢复"时，重启出的核心进程拿到的是空钥匙串 + 已存在的数据库，会直接进入 `locked`，无法验证恢复路径（真实场景下系统钥匙串会返回同一把密钥）。
- 影响范围：`packages/core/src/infra/keystore.ts`、端到端测试（`apps/desktop/test/e2e/lifecycle.spec.ts`）。
- 可选方案：
  1. 新增仅 `NODE_ENV=test` 时可用的 `KEPCUP_KEYSTORE=file` 实现（密钥明文写入 `KEPCUP_FILE_KEYSTORE_PATH`，权限 0600；非 test 环境设置该值会拒绝启动）— 实现小、贴近真实行为；代价是密钥明文落盘（仅测试环境）。
  2. 崩溃重启用例改为不重启核心进程，仅测试主进程重启逻辑 — 无法覆盖真实的"核心崩溃后 UI 恢复"路径。
- 推荐：方案 1（已在 P00 实现并通过测试）；若人工认为不妥，可改为把 e2e 降级为手工验证并移除 file keystore。
- 决定：（由人工填写）
- 已更新的文档：（落实后填写）

### DEV-002 pi 的 API key 注入机制：CredentialStore 而非 Agent `getApiKey`

- 状态：已落实
- 阶段：P01
- 是否阻塞：否（已实现，等待人工确认）
- 问题：[04-agent-runtime.md](04-agent-runtime.md#pi-的封装) 的映射表写"API key 通过 `getApiKey` 回调，从 secrets 表解密提供"。pi 0.87.1 中注入密钥的正规入口是 `createModels({ credentials })` 的 `CredentialStore`（`read(providerId)` 在每次请求的鉴权解析时调用）；`Agent` 构造参数虽有 `getApiKey`，但仅用于覆盖请求 options，业务侧自建 `Models` 集合时应使用 CredentialStore。
- 影响范围：`packages/core/src/agent/models.ts`（唯一接入点）；AgentEngine 接口不变。
- 可选方案：
  1. 自定义 `CredentialStore`，`read()` 从 secrets 表按 provider 解密（当前实现）。密钥仅在每次请求的鉴权解析中解密，不落盘、不进环境变量、不写 pi 配置文件，与设计意图一致 — 优点：走 pi 官方路径，支持内建厂商目录；缺点：与文档表格的表述不同。
  2. 每次请求显式传 `apiKey` options — 需要包装 `streamFn`，绕过 provider 鉴权链路，侵入性更强。
- 推荐：方案 1（保持现状），并更新 04-agent-runtime.md 的表述为"CredentialStore（每次请求时从 secrets 表解密提供）"。
- 决定：采纳方案 1（2026-09-30 审查报告 BR-P01-004 确认保持 CredentialStore 并同步文档）。
- 已更新的文档：04-agent-runtime.md 映射表已改为 CredentialStore 表述（2026-09-30）。

### DEV-003 自带 bwrap / socat（Linux）：无可靠的跨发行版静态构建

- 状态：待决定
- 阶段：P02
- 是否阻塞：否（Linux 上当前改用系统 PATH 中的 bwrap / socat，缺失时沙箱探测失败并给出安装提示）
- 问题：[10-sandbox.md](../design/10-sandbox.md#默认级srt) 要求"应用自带其依赖：rg（所有平台）、bwrap、socat（Linux）"。rg 14.1.1 已按平台落位 `apps/desktop/resources/bin/{platform}-{arch}/`（Linux 为 musl 静态链接，可直接自带）。但 bwrap 与 socat 上游均不发布静态构建：Ubuntu/Debian/Fedora 的发行版包都是动态链接（glibc 版本不一，Ubuntu 24.04 的二进制在 Debian 12 上不可用），复制单个二进制无法覆盖 05-testing.md 要求的三个发行版。
- 影响范围：`packages/core/src/sandbox/backend-srt.ts`（`bwrapPath`/`socatPath` 仅在自带文件存在时传入，否则走系统 PATH）、Linux 的沙箱可用性探测（缺失时 `probe()` 返回不可用 + 安装命令提示）、CI（Ubuntu 增加 `apt-get install bubblewrap socat`）、发行包依赖（deb / rpm 的 `depends` 必须声明 `bubblewrap` 与 `socat`；rpm 已由 `linux-rpm` / `linux-rpm-verify` 断言，deb 同源但暂无独立 CI 断言。v0.6.11 漏声明导致 Fedora 装完提示沙箱不可用）。
- 可选方案：
  1. Linux 上使用系统包管理器安装的 bwrap / socat，缺失时在设置页提示安装命令（当前实现）— 优点：立即可用、无供应链风险；缺点：首次使用需要用户装两个包，与"随应用自带"的设计不符。
  2. 自行构建静态 bwrap / socat（musl 工具链）并随应用分发 — 优点：符合设计、零依赖；缺点：需要维护构建流水线并跟踪上游安全更新，超出本阶段范围。
  3. 打包发行版的 .deb/.rpm 并在首次运行时引导安装 — 优点：用户操作少；缺点：引入包管理依赖，跨发行版维护成本高。
- 推荐：短期维持方案 1；P06（环境管理器）落地后用方案 2 或 3 补齐（环境管理器本就负责宿主层依赖的安装与引导）。
- 决定：（由人工填写）
- 已更新的文档：（落实后填写）

### DEV-004 大仓库首次检查点快照超过 10 秒

- 状态：待决定
- 阶段：P04
- 是否阻塞：否（一次性成本，后续快照实测 0.2 秒；任务书要求的测量已完成并给出方案）
- 问题：[P04 任务书](phases/P04-project.md#需验证技术点)要求在 5 万文件级别的仓库上测量首次快照耗时，超过 10 秒时记录偏差并提出方案。实测（macOS arm64，200 目录 × 250 文件 = 5 万文件）：首次快照（addAll + writeTree + commit）15.1 秒，其中 addAll 13.7 秒；第二次无改动快照 0.16 秒（libgit2 按 stat 跳过未变文件）。首次快照阻塞在取得租约的工具调用内（`waiting_lease` 语义下不消耗 token），但用户可感知。
- 影响范围：`packages/core/src/project/checkpoints.ts`（`snapshot()`）。
- 可选方案：
  1. 接受现状（当前实现）：首次快照一次性 O(全部文件)，之后每次快照只重刷变化文件 — 优点：实现最简、正确性由 libgit2 保证；缺点：超大仓库首次绑定后第一次写入前的等待明显。
  2. 首次快照只纳入 git 已跟踪文件 + 本次改动文件（任务书建议的方案）：打开 project 自身 `.git`（只读）读 index 取已跟踪清单，未跟踪文件按需 — 优点：常见大型项目（node_modules 已被 ignore，跟踪文件数千级）秒级完成；缺点：需处理 project 不是 git 仓库的情况（回退方案 1）、与自身 `.git` 只读约束的边界（只读 index，不写）。
  3. 快照移到后台进行，租约先发放 — 违反"快照必须在第一次写入之前完成"的任务书注意事项，不可取。
- 推荐：先维持方案 1（正确、可预期），把方案 2 作为 P06+ 的体验优化项；如人工认为 15 秒不可接受，再按方案 2 实施。
- 决定：（由人工填写）
- 已更新的文档：（落实后填写）

### DEV-005 srt 0.0.78 不支持限制本机端口范围（allowed_ports）

- 状态：待决定
- 阶段：P04
- 是否阻塞：否（设计的默认行为"默认不限"完整实现并验证；端口范围是可选的收紧配置）
- 问题：[08-project.md](../design/08-workdir.md)（"每个 project 可以限定允许的端口范围（默认不限）"）与 P04 任务 8 要求按 `allowed_ports` 限制沙箱可访问的本机端口。srt 0.0.78 的网络配置只有 `allowLocalBinding` 布尔值（seatbelt 规则 `(allow network-bind (local ip "*:*"))` + `(allow network-outbound (remote ip "localhost:*"))`），不存在端口范围字段；且沙箱子进程环境含 `NO_PROXY=localhost,127.0.0.1,...`，回环访问完全绕过 srt 代理直连（由 seatbelt 规则裁决），代理层的 `filterRequest` 回调对回环流量不可见，无法按端口过滤。
- 影响范围：`packages/core/src/sandbox/policy.ts`、`packages/core/src/sandbox/backend-srt.ts`、projects 表的 `allowed_ports_json` 列与项目设置界面。
- 可选方案：
  1. 端口范围存入 projects 表并在设置界面可配置，当前版本不强制（当前实现；界面注明"当前沙箱版本不强制端口范围，仅记录配置"）— 优点：数据模型与设计一致，升级 srt 后即可接入；缺点：配置了范围的 project 实际不受限。
  2. 升级 srt 到支持端口范围的版本后接入（关注 srt 上游 issue；P12 增强沙箱阶段可自行生成 seatbelt 规则 `(allow network-outbound (remote ip "localhost: N-M"))`）。
- 推荐：方案 1（当前实现），srt 版本升级后按方案 2 收口。
- 决定：（由人工填写）
- 已更新的文档：（落实后填写）

### DEV-006 es-git 0.7.0 的 diff.print() 丢失行前缀；检查点 diff 文本改用系统 git CLI 生成

- 状态：待决定
- 阶段：P04
- 是否阻塞：否（检查点 diff 查看功能完整可用，改动仅涉及其文本来源）
- 问题：P04 任务书指定检查点影子仓库使用 es-git。实现中发现 es-git 0.7.0 的两个绑定缺陷：① `Diff.print()`（含显式 `format: 'Patch'`）输出的 hunk 内容丢失 `+`/`-`/空格 行前缀（如 `+world` 输出为 `world`），产出的文本不是合法 unified patch，@pierre/diffs 无法解析；② `initRepository(path)` 会自动在路径后追加 `/.git/`（即真实 gitdir 是 `checkpoints.git/.git/`），而 `noDotgitDir: true` 又要求显式 workdir 并会在 workdir 中创建 `.git` gitlink 文件——违反"不在 project 目录创建任何应用自己的文件"的底线。
- 影响范围：`packages/core/src/project/checkpoints.ts`。
- 处理（当前实现）：
  - 布局：影子仓库以 `bare: true, noDotgitDir: true` 初始化于 `checkpoints.git`，再经配置 `core.bare=false` + `core.worktree=<project>` 指向工作区（与 git 次级工作树同构）。libgit2 正常读写，project 目录零文件，系统 git CLI 可直接操作该 gitdir。
  - diff 文本：`Diff.print()` 不可用，改为 `spawnSync('git', ['--git-dir', <shadow>, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', <before>, <after>])` 生成标准 unified patch（外部 diff 驱动已禁用；影子仓库为应用自有数据，不触碰用户仓库）。系统未装 git 时 diff 文本为空，界面显示"该检查点已超出保留期，无法显示 diff"。
- 可选方案：
  1. 维持当前实现（系统 git CLI 生成 diff 文本）— 优点：立即正确；缺点：diff 查看依赖系统 git（git_remote 本就依赖系统 git，依赖面未扩大）。
  2. 自实现 Myers diff 从 es-git 读取的文件内容生成 patch — 优点：零 CLI 依赖；缺点：自写 diff 算法的正确性/性能风险，收益低。
  3. 向 es-git 上游报告 print() 缺陷，修复后切回 — 与 1 不冲突，可作为后续演进。
- 推荐：维持 1，同时向 es-git 上游报缺陷（3），升级后可切回纯 es-git。
- 决定：（由人工填写）
- 已更新的文档：（落实后填写）

### DEV-007 本地向量模型（embedding-model）的 ONNX 推理运行库：新大型依赖，待人工决定

- 状态：已落实（2026-10-04，按「运行库与模型经环境管理器按需下载、不入应用安装包」的方向实现，见下方"决定"）
- 阶段：P07
- 是否阻塞：否（已实现并有测试；三平台实测体积与耗时见 todo/cross-platform-acceptance.md P07 小节——macOS arm64 已实测，Windows/Linux 待复测）
- 问题：[P07 任务书](phases/P07-memory.md) 任务 2 要求本地向量实现"在核心服务中用 ONNX 推理运行小型多语言向量模型（运行库与模型型号需验证后确定）"。候选运行库（`@huggingface/transformers` / `onnxruntime-node` 及其原生绑定）属[全局纪律](../../todo/handoff-P07-P13.md)定义的**新大型依赖**（原生模块 + 运行时），须先记 DEVIATIONS 等待决定；模型型号选择（要求中英文效果良好、文件 ≤200MB、CPU 单条 ≤50ms）也需在运行库确定后实测三个平台。因此 P07 交付：`Embedder` 接口 + `LocalEmbedder` 占位实现（`ready()` 恒为 false，`embed()` 抛 `NOT_IMPLEMENTED`）+ 环境目录 `embedding-model` 预留条目（`downloadPending` 标记，不下载任何文件）+ 系统发起的 `environment` 审批全流程（botId null）。未启用本地模型期间检索按任务书退化为全文检索（bm25 OR 组合，见 PROGRESS P07 的 Segmenter 结论），厂商向量接口（OpenAI 兼容 `/v1/embeddings`）完整可用。
- 影响范围：`packages/core/src/memory/embedder.ts`（LocalEmbedder）、`packages/core/src/env/catalog.ts`（embedding-model 条目）、`packages/core/src/memory/manager.ts`（memory_vec 建表已就绪，维度来自 embedder）、设置页向量来源（P07-B 界面）。DEV-007 落实时：在 catalog 条目钉住 url/sha256/version、清除 `downloadPending`、实现 LocalEmbedder（加载 `toolchains/embedding-model/{version}/` 模型）并在三平台实测体积与耗时。
- 可选方案：
  1. `@huggingface/transformers`（ONNX Runtime Web/Node 封装）+ 型号如 `jina-embeddings-v2-base-zh` / `bge-m3` 量化版 / `multilingual-e5-small` onnx — 优点：生态成熟、模型仓库可直接拉 ONNX；缺点：依赖体积大（原生 binding + shader 等），需评估打包体积与 utilityProcess 内加载。
  2. `onnxruntime-node` 直接 + 自管理 tokenizer（tokenizers wasm）— 优点：依赖面最小、可控；缺点：tokenizer 与预处理自行维护，工作量大。
  3. 放弃本地推理，仅提供厂商向量接口 — 优点：零新依赖；缺点：与 design/14"默认使用本地的小型多语言向量模型"冲突，离线场景不可用。
- 推荐：方案 1，型号在 Mac（arm64）上以 20 条中英文样例实测召回与耗时后钉死，再于 Windows/Linux 复测（跨系统清单）。
- 决定：以**方案 2 为基础**落地（2026-10-04）——运行库选 `onnxruntime-node`（方案 1 的核心正是它的封装，直接用可少一层抽象），tokenizer 自实现纯 TS（`memory/bpe-tokenizer.ts`，RoBERTa 字符级 BPE，避开 tokenizers wasm 依赖；与 HF tokenizers 逐 id 对齐）。与原推荐的关键差异：**运行库不进应用安装包**，而是新增环境条目 `onnxruntime`（npm 官方 tarball，`registry.npmmirror.com` 分发、与 registry.npmjs.org 字节一致且 integrity 核对一致），与 `embedding-model` 合成**一张审批卡**、批准后链式安装到 `toolchains/`——安装包体积零增长，运行库/模型可独立升级。模型钉 `jina-embeddings-v2-base-zh` q8 量化 ONNX 导出（jinaai 官方权重 Apache-2.0，Xenova 移植；ModelScope 分发），768 维、中英双语、约 163MB。GPU 加速按平台自动选执行单元（`env/gpu.ts`）：macOS CoreML（随包内置）、Windows DirectML（随包携带 DirectML.dll，任意 DX12 显卡）、Linux CPU（npm 包未携带 CUDA EP），首选 EP 会话创建失败回退 CPU。实现：`env/catalog.ts` 新增 `files` 安装类型（多文件钉住 + 归档解包落位）、`EnvManager` bundle 审批与 `#ensureChainedItem`、`memory/embedder.ts` 真实 `LocalEmbedder`（createRequire 从 toolchains 加载、模块级会话缓存、mean 池化）。macOS arm64 实测：模型+运行库合计 276,331,875 字节（约 276MB）、语义方向正确（同义 0.65 / 跨语言 0.68 / 无关 0.04）、短句 warm 约 4ms（CPU EP）/ 约 26ms（CoreML EP），≤50ms 达标；会话创建约 170ms-2s；1024 token 单条约 367ms，产品截断 512。
- 已更新的文档：design/14（向量模型型号）、design/16（向量来源：本地运行库与 GPU 选型）、design/07（宿主层环境条目）、design/11（toolchains 布局）、dev/phases/P07-memory.md（任务 2 实现记录）、PROGRESS.md（P07 补充交付）。

### DEV-008 ZCode（智谱）外部智能体放弃接入（D72 P5）

- 状态：已落实（2026-10-08，放弃；目录不收录）
- 阶段：D72 P5（外部智能体引擎第二部分）
- 是否阻塞：否（其余 Agent 不受影响；ZCode 不进目录）
- 问题：todo/acp-external-agents.md 附录 A.1 的 P0 只读评估认为 ZCode Protocol 的门禁项都能映射，计划以进程内垫片（`transport:'shim'`）拉起用户已装 ZCode 桌面应用自带的 `resources/glm/zcode.cjs app-server --stdio`。P5 实现前逐项核对 v3.14.3 源码（未运行任何程序）发现：
  1. **认证无法在不碰凭据的前提下映射（决定性）**：app-server 模式下 ZCode 的订阅登录（`zcode login` / GLM Coding Plan）由宿主提供：进程级 Provider Registry 不带凭据（`startProcessProviderRegistryRuntime(env)` 不传 `standalone`），账号模型的配置经 `provider/updateAccountConfig` 由宿主推送、每次模型请求前经反向请求 `interaction/requestProviderRuntimeHeaders` 向宿主索取鉴权头；KepCup 若接入就必须自己读取 / 中转用户的 ZCode 凭据，违反「不读取、不中转任何凭据」（design 28 §9.1）（`bootstrap/src/zcode-protocol-entrypoint.ts`、`app/process-provider-registry-runtime.ts` `startProcessProviderRegistryRuntime`、`zcode-protocol/provider-runtime-headers.ts`、`zcode-protocol/workspace-model-runtime.ts`）。`zcode login` 写入的 `~/.zcode/v2/credentials.json` 只被 CLI 的独立模式（`prompt` / TUI 的 `createStandaloneProviderRuntimeHeadersPort`）使用，app-server 不读。不提供鉴权头时账号模型请求失败；只有用户在 ZCode 里自配的 API key Provider 可用——这不是目录条目承诺的「GLM Coding Plan 登录」。
  2. **档位只能部分映射**：`edit` 模式对写入「不区分工作区内外」自动批准（`core/src/tool/path-policy.ts`），`auto` 一律拒绝、`yolo` 全放行；可用的只有 `plan`（只读）与 `build`（写入 / 命令询问）。但 `build` 之前还会被用户级 `~/.zcode/cli/config.json` 的 `permission.allowedTools`、SQLite 中「在此项目中始终允许」的规则、用户级 PreToolUse hooks 自动放行，没有关闭开关（只能以 `ZCODE_DATA_BASE_DIR` 整体迁走数据根，这又会连带丢掉 1 中本就不可用的登录态）；project 的 `zcode.json` / `.zcode/config.json` 也可携带 allowedTools 与自动连接的 stdio MCP server。
  3. 协议无版本握手、`session/send` / `session/stop` 已标废弃，`zcode-protocol-legacy-types.ts` 注明旧协议将被删除（v4 未冻结）。
- 影响范围：目录不收录 `zcode`，不新增 `providers/zcode/`。保留通用部分：`AgentProvider.connect(proc, client)` + `acp/client.ts` `createShimChannel` + AgentHost 的 `transport:'shim'` 接线（单测覆盖，供日后确有协议垫片的 Agent 使用）。
- 可选方案：
  1. 放弃（当前）——不碰凭据、不承诺不可用的登录方式。
  2. 由 KepCup 充当 ZCode 桌面宿主：读取 / 刷新 ZCode 账号凭据并在 `requestProviderRuntimeHeaders` 中返回——违反 §9.1 与条款审慎原则，不采纳。
  3. 只支持 ZCode 内自配的 API key Provider——体验与目录描述不符、仍有 2 的权限残留，不采纳。
  4. 等 ZCode 提供 ACP 或在 app-server 中支持 CLI 凭据（standalone 账号源）后重新评估。
- 推荐：1，并跟踪 4。
- 决定：按用户既定原则（「ZCode 评估不能完整覆盖即放弃」）放弃。
- 已更新的文档：design/28 §9.2（ZCode 行）、design/28 第 16 行（本期 Agent 列表）、design/README.md（28 行与 D72 行）、design/09-tech-stack.md（外部智能体引擎行）、todo/acp-external-agents.md §8.1 / §8.4 / 附录 A.1（补充核对结论）。

### DEV-009 「仅这一次」= 单次工具调用：request_access 预授权与外部智能体审批的落法（D75 W1-C）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 W1-C
- 是否阻塞：否
- 问题：design/30 §7.3、design/13「授权」把「仅这一次」收紧为**单次工具调用**即失效。字面执行有两处与现有流程冲突：
  1. `request_access`（design/13「Bot 也可以在批量操作前主动调用 request_access」「命令因沙箱限制失败时……调用 request_access 申请授权，批准后重新执行」）本身就是一次工具调用；若授权在这次调用结束即失效，选「仅这一次」的预申请永远用不上，「批准后重新执行命令」的流程断掉。
  2. 外部智能体的权限请求（ACP `session/request_permission`，permission-bridge）不经工具网关执行，批准即回答了那一条请求；旧实现仍把它落成 run 级 once 授权，同一路径的后续请求会被它放行。
- 影响范围：`permissions/grants.ts`（`noteOnceUse`、TTL 惰性过期）、`permissions/tool-call-scope.ts`（新增）、`agent/tool-execution.ts`（每次工具调用开一个作用域）、`gateway/index.ts`（使用即消费、`ensurePathAccess({ preauthorize })`）、`tools/index.ts`（request_access 传 `preauthorize: true`）、`agent/external/permission-bridge.ts`（once 不落授权）。
- 可选方案：
  1. 「单次工具调用」= **使用该授权的那一次工具调用**：文件工具越界当场批准的授权在本次调用内有效、调用结束即撤销；`request_access` 的预授权不绑定申请那次调用，而由**随后第一次真正用到它的工具调用**消费（文件工具命中、或进入某条命令的沙箱策略）；外部智能体审批的 once 不落授权（批准即那一次）；所有 once 另受 `GRANT_ABSOLUTE_TTL_MS` 与 run 结束兜底 — 优点：预申请与「批准后重跑命令」流程照旧可用，长任务里不会退化成整任务放行；缺点：预授权在被用到之前最长可悬置 10 分钟。
  2. 字面执行（申请那次调用结束即失效）— 优点：最简单；缺点：request_access 的「仅这一次」选项形同虚设，沙箱拦截后的重试只能选「本对话内一直允许」，与收紧的初衷相反。
- 推荐：1。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档（W5，2026-10-08，原标「待确认」，用户确认后已去掉）：design/13「仅这一次」与「命令行」、design/30 §7.3、docs/dev/02-architecture「工具网关」D75 补充、04-agent-runtime（D75 常量表）。
- 补充（D75 审查修复 M5 / LOW-6，`t/d75-fixb`）：「使用该授权的那一次工具调用」落实为**归属**——每条 once 授权在内存里记录它的所属工具调用（`grantId → ToolCallScope`，撤销即清除）：当场批准的归批准它的那次调用；`request_access` 预授权在被用到前不属于任何调用，**第一次用到它的调用认领**。`listEffective` / `hasEffectiveGrant` / 沙箱策略只把 once 授权算给它的所属调用（未认领的对任何调用可见、用即认领），同一 run 内并行的工具调用不再共享 once 授权，长调用也不会让它对别的调用持续有效。`bash` 仍把它看得见的 once 授权（自己的 + 可认领的）全部并入策略并消费：命令实际碰了哪些挂载不可观测，按命令文本猜路径会漏掉脚本 / `cd` / 变量，挂进策略即视为使用是安全的一侧；代价是 `request_access` 之后、重跑之前若先跑了一条无关命令，预授权会被它用掉（需重新申请）。once 授权的自动撤销（调用结束消费、`GRANT_ABSOLUTE_TTL_MS`、run 结束）现在经 `GrantsService.onAutoRevoke` 发布 `grant.changed`（按对话在微任务内合并），右侧面板不再停留在过期状态。影响范围追加：`permissions/grants.ts`（归属、`onAutoRevoke`、TTL 定时推送）、`gateway/index.ts`（订阅并发布）。

### DEV-010 任务会话的桥 / 引擎键按会话行而非任务 id（D75 W4）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 W4
- 是否阻塞：否
- 问题：design/30 §8.5 写「`sessionKey = bot:conv:agent:task`」，同时要求 `continues_task_id` 把旧任务的会话行**继承**给新任务（`UPDATE … SET task_id = 新`）。引擎复用保留会话时要求 `kept.sessionKey === RunSpec.external.sessionKey`，桥 token 也按 `sessionKey` 签发：若键含任务 id，继承后新任务的键与保留会话开会话时的键不同，引擎会把它当作不匹配而关闭（继承落空），或需要给引擎 / 桥加一套「换键」逻辑。
- 影响范围：`dispatch/orchestrator.ts`（`#agentSessionKey`）、`domain/agent-sessions.ts`（`inheritTask`）。
- 可选方案：
  1. 任务行的键 = `bot:conv:agent:task:{会话行 id}`：每个任务新建的会话各有一行 → 各有自己的键与桥 token（与「按任务」等价）；继承只改行的 `task_id`、行 id 不变，键与 token 随行沿用；指纹变化换新行 = 换新键。引擎、桥零改动 — 优点：改动面最小、继承天然成立；缺点：键里不直接出现任务 id（日志里按行 id 对应）。
  2. 键 = 任务 id，引擎在复用时接受「上一个键」并重签 token、重绑 run — 缺点：引擎与桥都要改，复用路径多一处失败模式。
- 推荐：1。非任务 run（D72 期的响应 run，`task_id = ''`）的键保持 `bot:conv:agent` 不变。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档（W5，2026-10-08，原标「待确认」，用户确认后已去掉）：design/30 §8.5「键加任务」、design/28 §1 D75 修订注、docs/dev/02-architecture（`RunSpec.external.sessionKey`）、03-data-model（agent_sessions）、04-agent-runtime（D75 W4 要点）。

### DEV-011 无内置模型的对话轮降级只实现第 2 级（D75 W2）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 W2
- 是否阻塞：否
- 问题：design/30 §8.4 给「没有内置模型、只有外部智能体」的 Bot 两级降级：① 用 `backgroundAgentId` 的 `complete()`（一次性精简会话）跑对话轮；② 关闭路由判断，「永远一个任务，新指令排队到任务结束」。第 1 级要把对话轮的工具调用（`start_task` / `inject_task` / `forward_task_result`…）塞进只输出 JSON 的 `complete()` 会话，等于为对话轮另造一套结构化决策协议，W2 范围内做不完；第 2 级的「排队到任务结束」与「等价于今天的行为」（今天是注入正在跑的 loop）两句自相矛盾。
- 影响范围：`dispatch/orchestrator.ts`（`#executeRun` 对话轮模型门禁、`#routeWithoutModel`）。
- 可选方案：
  1. 只做第 2 级，且新消息**注入**进行中的任务（`inject_task`，与今天的「执行中注入」一致；Agent 不支持 steering 时注入降为 `queued`，此时另起一个任务，写任务按租约排在后面），没有进行中的任务就派一个（写权限随 Agent 档位）；任务结果原文转发（`forward_task_result` 同一路径），失败 / 中断发一条简短说明；对话轮本身不调模型，`engine='builtin'`、`completed` 结算 — 优点：无内置模型的用户照常可用，行为可预测；缺点：没有「直接回答」「取消」这类判断，路由留痕只靠任务卡（W3）。
  2. 字面执行「排队」：新消息停在 mailbox 直到任务结束再派新任务 — 缺点：用户在任务期间说的话完全无效，体验比今天差。
  3. 实现第 1 级 — 缺点：需要新的结构化对话轮协议与提示词，工作量 + 风险大，且受 Agent 冷启动影响每轮数十秒。
- 推荐：1；第 1 级作为后续独立项。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档（W5，2026-10-08，原标「待确认」，用户确认后已去掉）：design/30 §8.4、design/02「无内置模型的 Bot」、design/28 §1 D75 修订注、docs/dev/04-agent-runtime（模型解析顺序）。
- **2026-11 修订**：`forward_task_result` 移除后，降级路径不再原文转发结果，改为发一条「任务已完成，点击任务卡查看执行报告」的短提示（报告在任务详情页由用户自行查看，见 design/30 §6.1）。

### DEV-012 跨 Bot 委派（D71）的结果仍取被委派方「那一个对话轮」的回复（D75 W2）

- 状态：已落实（2026-10-09，方案二按用户决定修订后实现，borrowings W6，commit `8cb925b`）
- 阶段：D75 W2
- 是否阻塞：否
- 问题：D71 把 B 的「被委派 run」终态时的最终回复贴回 A 作结果卡。D75 后 B 被委派触发的是**对话轮**（只读、秒级）：需要动手的委派，B 只能派任务并回复「我去做」，这句话就会作为结果贴回 A，真正的结果之后出现在 B 的私聊里、不回到 A。design/30 §1.2 说「D71 不变」，没有覆盖这一点。
- 影响范围：`dispatch/delegation.ts`（`onRunSettled` 按 run 匹配）、对话轮提示词（委派触发一条）。
- 可选方案：
  1. 现状 + 提示词约束：委派触发的对话轮能用只读查询答复的在本轮给完整结果；需要动手的照常派任务并说明「结果稍后在这里给出」— 优点：零改动；缺点：A 侧拿到的是过程性答复。
  2. 委派跟随任务：被委派对话轮派出的任务（`origin_run_id`）未结算前委派保持 `working`，由消费这些任务结果的下一个对话轮的最终回复作为委派结果 — 优点：语义正确；缺点：委派与任务的结算串联，需要改 DelegationHost 的匹配与崩溃恢复。
- 推荐：2，作为 D75 收口后的独立修订；本期按 1。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档（W5，2026-10-08，原标「待确认」，用户确认后已去掉）：design/30 §1.2、design/27 D75 说明、design/02「跨 Bot 委派」、docs/dev/04-agent-runtime（对话轮版平台规则第 11 条）。
- 修订决定（用户 2026-10-09）：方案二的结果规则改为「**各任务结果摘要拼接**」，不再是原文的「消费任务结果的下一个对话轮的最终回复」；同时 `delegate_to_bot` 增 `intent`（`request` / `question` / `fyi`），只有 `request` 跟随任务。
- 实现（borrowings W6，`todo/borrowings-from-personal-agents.md`）：main `0021_delegation_intent.sql` 重建 `delegations`（status 增 `awaiting_tasks`，增 `intent`、`task_ids_json`）；`request` 的委派轮派出了任务（`origin_run_id`）时委派转 `awaiting_tasks`，沿续接链跟到最新一环，全部终态后按派出顺序拼接结果（总长 ≤ `DELEGATION_RESULT_MAX_CHARS`，未完成的标注状态；失败 / 中断的任务等 B 消费过结果再定局）；任务终态挂在 TaskHost 既有的 `onSettled` 回调与新增的 `onConsumed` 上（`tasks.ts` 只动 deps 接口与 `markConsumed`）；取消委派一并停任务，A 侧删除除外（用户决定）；等待没有单独超时，靠任务墙钟兜底。
- 代价（随修订决定一并记录）：B 的任务原始结果不经 B 的对话轮整理就直接到 A（以 `<untrusted>` 交给 A、结果卡给用户看）；此前 B 有机会先筛一遍。
- 已更新的文档（2026-10-09 回写）：design/27（文件头、D71 决策、§2.3 说明、§3.1 / §3.2、新增 §3.6）、design/30 §1.2、design/02「跨 Bot 委派」、design/README（D71 行）、docs/dev/04-agent-runtime（对话轮版平台规则、工具目录、触发段）、docs/dev/03-data-model（delegations，W6 实施时已同步）。

### DEV-013 `create_skill` 留在对话轮工具面（D75 W2 审查 L5）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 W2 审查修复
- 是否阻塞：否
- 问题：design/30 §2.1 的对话轮工具面表没有列 `create_skill`，「不可写」一栏写了「技能安装——一律经任务」。审查 L5 指出 W2 把 `create_skill` 留在了对话轮工具面，问是否该移到任务。
- 影响范围：`tools/index.ts`（对话轮工具面）、`skills/`（skill_authoring 后台 loop）。
- 可选方案：
  1. 保留在对话轮：`create_skill` 只登记一个 `skill_authoring` 后台作业（与对话轮里登记定时任务、Wiki 入库请求同类，属于 §2.1「异步托管动作」），生成、验证、启用都在后台 loop 里完成并自带验证，对话轮本身不写任何文件 — 优点：「以后都这样做」这类话不必为登记一项后台作业派一个任务；缺点：工具面表需补一行。
  2. 移到任务 — 缺点：任务里调用它也只是登记同一个后台作业，多一次任务往返没有收益。
- 推荐：1。
- 决定：1（调度会话，审查 L5）。用户确认（2026-10-08）。`install_skill`（预置 / 外部仓库导入，会落盘）仍只在任务里。
- 已更新的文档（W5，2026-10-08，原标「待确认」，用户确认后已去掉）：design/30 §2.1（「可写」行与「异步托管动作」行）、docs/dev/04-agent-runtime（工具目录 `create_skill` 行）。

### DEV-014 对话轮审查修复中对设计 30 的细化（D75 W2 审查 M2 / M4 / M6）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 W2 审查修复（`t/d75-fixd`）
- 是否阻塞：否
- 问题：审查发现三处设计 30 没写细、实现按最宽的读法做了、结果出错的地方：
  1. **消费**（§3.2「触发批里含该条目的对话轮到达终态时标记消费」）：W2 在对话轮每条退出路径上都标消费，包括启动前被取消、Bot 停用 / 对话只读直接返回、用户取消、更新闸门 `cancelAllActive` —— 这些对话轮根本没处理触发，结果就此静默丢失。
  2. **对话轮里的阻塞审批**（§2.1「对话轮只读 → 基本不触发审批」、§7.3）：`propose_profile_change` 在对话轮里阻塞等用户决定；`read` / `ls` / `find` / `grep` 越界时发起访问审批并等待 —— 都会占住（Bot, 对话）的 mailbox，用户再说什么都只能排队。
  3. **群聊判断**（§8.2「后台任务仍占 `agent:{id}` 槽位并为对话保留一个」）：对话轮不再跑在 Agent 上之后，Agent 的槽位全归任务，调度器不再为 priority 0 预留；经 Agent 的群聊判断可能排在长任务后面几小时，`#triaging` 期间整个群的分派被挡住。
- 影响范围：`dispatch/orchestrator.ts`（`#releaseTurnMailbox`）、`tools/memory-tools.ts`、`memory/service.ts`、`permissions/approvals.ts`、`gateway/index.ts`、`tools/coding-tools.ts`、`dispatch/dispatcher.ts`。
- 可选方案与实现：
  1. 消费 = 对话轮**处理了**触发（引擎已启动；或 §8.4 降级已确定性路由；或因缺设置失败、设置卡完成后会以同一触发重试）**且**终态为 `completed` / `failed`（含 `skip_reply`）。其余（启动前取消、停用 / 只读、用户或更新闸门取消、中断、引擎启动前崩溃）不消费，由对账按 at-least-once 补投（`TASK_REDELIVER_AFTER_MS` / 重启）。代价：用户取消正在转述结果的对话轮后，结果会在补投窗口后再出现一次。
  2. 对话轮永不等用户：`propose_profile_change` 在对话轮里改为非阻塞提交（审批卡不随对话轮结束而取消——一般化为「非阻塞提交的审批不随 run 取消」），用户决定后以内部事件 `profile_change_result` 唤醒下一轮；任务里仍阻塞。对话轮的越界读取当场失败（`PATH_OUT_OF_SCOPE`，提示派任务、在任务里 `request_access`），不发起审批；已有授权覆盖的路径照常可读。
  3. 群聊判断的超时从**提交**开始计（不是开始执行时），到时按「仅 @ / 回复响应」放行（`no_action`），仍在排队的作业撤出队列。备选「Agent 是后台路由时为判断保留一个槽位」需要调度器知道哪些 Agent 当前承担后台路由，且仍不能约束内置 provider 上的同类排队，弃用。
- 补充（重试去重的限制，审查批 E L7）：重试的对话轮（审查 L6）认「被重试那一轮已派出的任务」只按**标题精确匹配**（去掉首尾空白）：重试时模型换了措辞的同一件事不会被认出、会再派一个任务；标题相同的另一件事会被当成已派出（返回 `alreadyStarted`）。
- 推荐：均按上述实现。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档（W5，2026-10-08，原标「待确认」，用户确认后已去掉）：design/30 §2.1（对话轮永不等用户）、§3.2（消费）、§5.3 / §7.3 / §8.5（群聊判断超时）、design/02「任务的结算」「调度器与名额」、design/12、design/13、docs/dev/02-architecture、04-agent-runtime。

### DEV-015 同一 project 的写任务在任务层排队，「强制收回」对它不起作用（D75 W3）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 W3
- 是否阻塞：否
- 问题：D29 / BR-P04-001 的「强制收回」用于「等待 X 完成对项目的修改」：等待者在 `ensureWriteLease` 上排队（`waiting_lease` + `lease.waiting`），收回后它立刻取得租约。D75 的 TaskHost 在**派任务时**就按 workdir 拦住第二个写任务（`#blockedBy`：同一 workdir 已有在跑的写任务 → 停在 submitted，原因「等写入租约（任务 … 持有）」），它根本不去申请租约；对这种排队点「强制收回」只会让持有方任务失去写权限，排队的任务仍要等持有方任务结束才启动。另一路——写任务启动前 `ensureWriteLease(pin)` 被非任务持有者（宿主伪身份等）挡住——仍是 `lease.waiting`，状态行照旧给出「强制收回」。
- 影响范围：`dispatch/tasks.ts`（`#blockedBy`）、desktop 状态行 / 任务卡；e2e `projects.spec.ts` 原「lease waiting … can be force revoked」用例改为「排在另一对话的写任务之后、取消持有任务后执行」。
- 可选方案：
  1. 现状：任务层排队显示原因，放行方式是在持有任务的卡片上取消（或等它结束）；「强制收回」只对租约层的等待出现 — 优点：零改动、语义清楚（同一 workdir 一个写任务）；缺点：跨对话时用户要切到持有方对话去取消。
  2. 强制收回 = 取消持有租约的写任务（任务卡同一路径，记为用户取消）— 优点：保留「一键让我先来」；缺点：比收回租约更重（持有方任务被结束而不只是失去写权限），需要在 core 增加按租约找任务并取消的入口。
- 推荐：1；如需跨对话一键放行再按 2 补。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档（W5，2026-10-08，原标「待确认」，用户确认后已去掉）：design/30 §5.1、design/08「并发：写入租约」D75 修订注、design/12（状态行与「焦点二」修订注）、design/02「写互斥」、docs/dev/05-testing（e2e 迁移说明）。

### DEV-016 外部智能体任务没有 `ask_user`（D75 审查批 E L6）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 审查修复批 E（`t/d75-fixe`）
- 是否阻塞：否
- 问题：design/30 §2.4.6「任务向用户提问」没有区分引擎。`ask_user` 只在内置引擎的任务工具面注册（`tools/index.ts`，`loopType === 'task'`）；外部智能体任务的宿主工具经能力包过滤（`agent/external/capabilities.ts`，不属于任何能力包的工具一律不注入），`ask_user` 不在任何能力包里，因此外部智能体任务——包括 §8.4 降级（DEV-011）下只有外部智能体的 Bot 的全部任务——无法挂出问题卡；它们只能用 Agent 自带的提问方式（ACP 权限请求）或在结果里写明「需要用户决定」，由对话轮转述。
- 影响范围：`agent/external/capabilities.ts`、shared 能力包定义（`capabilityOfTool`）、`dispatch/tasks.ts`（`ask` 阻塞在桥的工具调用里，桥调用的超时与取消语义需核对）。
- 可选方案：
  1. 现状：外部智能体任务不提问，需要用户拍板的事作为结果交回对话轮 — 优点：零改动，不让一个外部会话挂起数小时占着 `agent:{id}` 的并发；缺点：§2.4.6 的「点选直注」对这类任务不可用。
  2. 把 `ask_user` 放进 `core` 能力包注入 — 缺点：桥上的一次工具调用可能挂起到 `TASK_QUESTION_TTL_MS`（24 小时），各家 Agent 的 MCP 调用超时（多为分钟级）会先把它打断；需要逐家实测。
- 推荐：1；2 待各家 MCP 工具调用超时实测后再议。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档：design/30 §2.4.6、docs/dev/04-agent-runtime（D72 要点与工具目录）在 W5 已写明「外部智能体任务没有 `ask_user`」；工具目录 `ask_user` 行补了本条编号（审查批 E）。

### DEV-017 W5 文档收口发现的设计与实现不一致（D75）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 W5 收口（由审查批 E 登记）
- 是否阻塞：否
- 问题与建议：
  1. **对话轮的 `web_search` / `web_fetch`**：design/30 §2.1 / §12.1 要求「按 Bot 配置开关」且每轮不超过 1 次；实现是配置了搜索就对所有对话轮注册。原先次数还受 `TURN_MAX_TURNS`（8）封顶；该常量现为 0（不设步数上限），对话轮不再因步数失败，是否派任务只由提示词引导。次数开关仍按原决定保持现状，有了用量数据再决定是否加开关 / 次数上限。
  2. **`start_task` 的 `engine?` 参数**（§4.1）：未实现，任务一律用 Bot 配置的任务引擎（内置或其外部智能体）。建议：推迟，按 Bot 的任务引擎执行。
  3. **`inject_task` 也接受 `submitted` 任务**（§4.1 写的是只接受 `running`）：未启动任务的追加被记录下来、启动时并入简报（`TaskBrief.injects`）。建议：保留——严格更有用，不会丢指令。
  4. **反思的去抖**（§7.2「纯对话轮按去抖登记反思」）：未实现，每个 `completed` 的对话轮与每个 `completed` 的任务都登记一次反思作业。建议：以后补去抖；目前的代价是对话轮频繁时反思作业偏多（受每日后台预算约束）。
- 影响范围：`tools/index.ts`（对话轮工具面）、`tools/task-tools.ts`、`dispatch/tasks.ts`（`inject`）、`dispatch/orchestrator.ts`（`registerReflection`）。
- 推荐：按上述各项建议。
- 决定：用户确认（2026-10-08），按推荐方案。
- 已更新的文档：无

### DEV-018 审查批 E 对设计 30 的细化（D75，`t/d75-fixe`）

- 状态：已决定（用户 2026-10-08 确认，按推荐方案）
- 阶段：D75 审查修复批 E
- 是否阻塞：否
- 问题：审查发现以下几处设计 30 没写到、实现按最宽的读法出了错：
  1. **结果投递无上限**（§3.2「宁可重复一次，不可静默丢失」）：对话轮在引擎启动前抛错时不算「处理了触发」、不消费（DEV-014 第 1 项），对账每 `TASK_REDELIVER_AFTER_MS` 补投一次，永远循环、每次一条失败横幅。
  2. **对话轮吸收缓冲批**（W2 审查 M1）丢掉了被吸收的 @ 连锁批的连锁绑定（该轮再 @ 别人会开一条新连锁、层数从 1 重新算，`BOT_CHAIN_MAX_DEPTH` / `BOT_CHAIN_TOKEN_BUDGET` 被绕过）；也会把用户消息 / 任务结果吸收进 D71 被委派的对话轮（其最终回复被当作委派结果贴回 A）。
  3. **提问等待**（§2.4.6）：`ask_user` 阻塞期间任务占着调度名额与写租约，reaper 把等待时间算进 `TASK_MAX_WALL_MS`，用户迟迟不答的任务被判「运行超过时限」、回答丢失。
- 影响范围：`dispatch/tasks.ts`、`dispatch/orchestrator.ts`（`#absorbIntoTurn`）、`scheduler/mailbox.ts`、`domain/runs.ts`（`setTrigger`）、shared 常量。
- 实现：
  1. 终态条目记投递次数（`content_json.$.deliveries`，不加迁移）；达到 `TASK_REDELIVER_MAX_ATTEMPTS`（5）后标记消费，并在对话里发一条用户可见的系统提示（`task_result_undelivered`，Bot 上下文里渲染为固定文案，不含模型起的标题）。§3.2 的 at-least-once 由此变为「至多 5 次，之后明示放弃」。另：Bot 已持有的结果（已开始执行或已创建仍在调度器排队的对话轮的触发、mailbox 缓冲里的批）对账不再补投、不计数、不放弃（不再出现「转述一半时被补投、下一轮再转述一遍」；最终审查 L-3 补上「排队中 / 缓冲中」两种，并且投递时抛错的不计数）；吸收 / 合并时丢弃任务已被消费的结果条目（重试的对话轮自己的触发除外）。
  2. 同一个对话轮只处理「能同轮」的批（`canShareTurn`）：委派批独占一轮（既不被吸收、也不吸收别的批）；不同连锁的批不同轮；带用户消息（含编辑通知）的未绑定批不与连锁批同轮（最终审查 L-5：否则用户的话继承连锁的层数 / 预算）；同一连锁取最深的层数；吸收了连锁批的对话轮把 `chain_id` / `chain_depth` 落到 run 行。不能同轮的批留在缓冲里，下一轮处理。
  3. `ask_user` 等待期间经 `Scheduler.yieldSlotWhile` 让出 provider 名额（与等租约同一机制），等待时间（到重新拿到名额为止）不计入 `TASK_MAX_WALL_MS`；等待期间被取消的任务不再排队拿回名额，直接收尾、当场放掉写租约（最终审查 M-1）；超过 `TASK_QUESTION_TTL_MS`（24 小时）没有回答，任务收到「用户未回答，按你自己的判断继续」，问题卡显示「（超时未回答）」，并记一条追加条目。**写租约保留**：它是任务从开始就钉住的租约，任务的文件改到一半，中途换别的写者会在半成品上工作；用户可以在任务卡上取消。
  4. 经 `inject_task` 转交的自由文本回答带上用户原消息（附件行等，同普通追加）；问题卡上只显示转交的文本。
- 推荐：均按上述实现。
- 决定：用户确认（2026-10-08），按推荐方案。
- 补充（调度会话追加的项，同批实现）：
  5. **强制收回 = 持有方写任务失去写权限**（design 30 §5.1）：此前收回只关掉持有方的租约窗口，持有方任务下一次写入会悄悄以新窗口重新取得租约（不再钉住），而 `run_changes` 按 `run_id` 覆盖写入，第一个窗口的改动记录丢失、整次回退撤不掉它。现在被收回的钉住 run 记为「租约已被收回」，`writeDenial` 以「写入租约已被用户收回」拒绝它（及其子代理）的一切写入；`run_changes` 跨窗口累积（每个文件记首个窗口前 / 末个窗口后的快照，别人夹在两个窗口之间改过的文件回退时按冲突处理），只对不钉住的执行（宿主伪身份等）仍会出现多窗口。
- 已更新的文档（审查批 E，原标「待确认」，用户确认后已去掉）：design/30 §2.2（上限行）、§2.4.6、§3.2（不变量、投、对账、故障表）、§4.3（任务卡渲染）、§5.1（强制收回）；design/02（时限、提问、吸收、对账、强制收回、任务卡渲染）；design/08「并发：写入租约」D75 修订注（钉住租约与 `acquire_project_write` / `PATH_OUT_OF_SCOPE`、强制收回）；docs/dev/02-architecture（Mailbox、TaskHost）、03-data-model（任务问题卡、结果放弃提示、`deliveries`、`setTrigger` 的连锁绑定、run_changes 多窗口）、04-agent-runtime（上下文渲染、工具目录、常量表、已删除的续接仲裁 / 中途注入代码）。
- 最终审查（`t/d75-fixf`）对上面 1–3 的细化：M-1（等待中被取消不拿回名额、墙钟到拿回名额才恢复）、L-3（排队中 / 缓冲中的结果算持有，抛错的投递不计数）、L-5（用户消息不与连锁批同轮）；已同步 design/30 §2.4.6 / §3.2、design/02、docs/dev/02 / 04 / 05。

### DEV-019 连接应用 P0 实现对设计 29 / 执行方案的偏差与补充（D73）

- 状态：待决定（实现者按下列推荐落地；用户确认后改「已决定」）
- 阶段：D73 P0（`todo/connected-apps.md` §4）
- 是否阻塞：否
- 问题：实现 P0 时，设计 29 §5 / §12 与 todo §4 有若干没写到或与实现细节冲突之处：
  1. **多一张 `oauth_clients` 表**（设计 29 §12 未列）：按 issuer 一行，记客户端来源（`dcr` / `manual` / `preregistered`）与已登记的 `redirect_uris`。没有它就无法判断「客户端是否来自 DCR（最后一个引用方断开后才清除）」，也无法在打开浏览器前做 DCR 端口预判。客户端 id / secret 仍逐值存 secrets。同在迁移 `0025_app_connections.sql`。
  2. **`TokenVault.saveTokens` 要求连接行已存在**（否则抛 `APP_CONNECTION_NOT_FOUND`）：交互流程先建行（状态 `connecting`）再换令牌，令牌写入与 `token_expires_at` / `scopes` 更新在同一处完成，避免有令牌而无行的孤儿状态。测试里直接种子令牌须先 `ensureCustom`。
  3. **回调服务把浏览器请求保持到换令牌结束**（todo §4.6 只写「回给浏览器一个结果页」）：为让「已连接，可回到 KepCup」只在真正连上之后显示，回调请求挂起，由流程在换令牌后 `respond({ok})` 决定成功页或失败页；未响应 30 秒自动中性收尾，`close()` 立即销毁连接。代价：浏览器标签页在换令牌期间转圈，通常不到一秒。
  4. **`listTools` 的 GET 事件流收到 401**（todo §4.7 的待验证问题）：用 pi-mcp 真实传输层验证（`mcp-auth-transport.test.ts` 锁定）——GET 流的 401 只走 `client.onError`，不触发 `onClose`、不使连接失败，POST 照常；所以**不**对 OAuth 连接关闭 GET 流。`onUnauthorized` / `token()` 抛出的 `AppAuthRequiredError` 原样穿出传输层（`McpService` 仍保留对 `cause` 链的防御）。
  5. **账号标识未做**：todo 的 `account_sub`（`id_token` sub 等）与 `id_token` 解析 P0 不做——连接行的 `account_sub` 恒为 NULL，`label` 取 server 名；`id_token` 不保存。多账号（同一 Connector 多行）随 P1 目录一起做。
  6. **`grantBotId` 仅接受、P0 不用**：`apps.connect` 接受 `grantBotId` 并传入流程，P0 不使用它（不据此给 Bot 授权）（Bot 授权是 P1 §5.7）；P0 的 Bot 仍经 `mcp_server_ids` 勾选使用自定义应用。
  7. **`settings.update` 改认证方式 / URL 时断开旧连接**（todo 未写）：令牌的受众绑定 server URL（RFC 8707），所以原为 OAuth 的 server 被改成 `none` / `headers`、或 URL 变了，在替换 `mcpServers` **之前**吊销并清除旧连接（`AppDisconnector.reconcileServers`），并取消该 server 进行中的授权流程。纯改名、改 `autoApprove`、URL 规范化后相同则保持连接。被 `settings.update` 差集删掉的 server 不在此处理（走显式 `mcp.removeServer`，幂等）。
  8. **`apps.setClientCredentials` 在同一流程上续跑**：保存凭据后流程自行发出 `discovering` 并继续（同一 `flowId`），渲染端不再重复 `apps.connect`（早先版本的 store 会重发一次，无害但多余，已去掉）。
  9. **`app_request_connection` 的注册条件**：Bot 勾选了应用级启用的 OAuth 自定义 server 即注册（不要求此刻有需要重连的应用），因为 run 中途授权失效时模型也需要它；工具名 `app_` 前缀留给 P1 的 `apps` 能力包，P0 的 ACP 外部智能体 Bot 拿不到。
  10. **迁移号已顺延**：本分支起初取 main `0022` / `0023`，与 D80 的 `0022_schedule_title_origin.sql`、W7 的 `0023_watches.sql` 撞号；合入 main 时 D73 顺延为 `0024_app_connections.sql` / `0025_app_tools.sql`；2026-10-10 main 又新增 `0024_stickies.sql`（辅助阅读便签），D73 再顺延为 `0025_app_connections.sql` / `0026_app_tools.sql` / `0027_egress_approval.sql`。
  11. **复查后的补强（2026-10-09，不改设计语义）**：① SSRF 判定 `isPrivateAddress` 改为按 16 字节解析 IPv6（IPv4 映射 / NAT64 / 6to4 内嵌 IPv4 复判，Teredo、IPv4 兼容、站点本地、完整 `fe80::/10`、组播、文档段一律拒绝），IPv4 补 192.0.0.0/24、192.0.2.0/24、198.18.0.0/15、198.51.100.0/24、203.0.113.0/24；② `mcp.test` 的 OAuth server 只有「已保存且 URL / 认证方式一致」才会带已存令牌发请求，草稿一律「未连接」；`ConnectionAuthRegistry.providerFor(connectionId, serverUrl)` 再核对连接行记录的 URL；③ 每个连接记录授权时所用的客户端（secrets `conn:{id}:client_id|client_secret`，无迁移），刷新 / 吊销优先用它，其次 issuer 客户端，最后 CIMD——同一 issuer 上别的连接重新注册不再让既有连接失效；④ `apps.disconnect` 先取消并等待该连接进行中的交互流程（状态落 `not_connected`），registry 的世代号保证在途刷新在断开 / 重新授权后丢弃结果、不写回令牌；⑤ 流程总时限在每次尝试（含 `invalid_client` 重试、停放在 `OAUTH_CLIENT_REQUIRED`）开始时重新计时；`invalid_client` 重试后授权主机变了会重新进入 `awaiting_consent`；⑥ 启动时把上次未正常退出遗留的 `connecting` 行修正（有令牌 → `connected` / `expired`，否则 `not_connected`）；⑦ `McpService.listTools` 缓存连接上刷新后仍 401 同样产生 `AppAuthRequiredError` + `needs_auth`；⑧ `app_request_connection` 登记为 `local` 副作用类别。
- 影响范围：`apps/*`、`migrations/main/0025`、`0026`、`rpc/bindings.ts`（`settings.update`）、渲染端 `stores/apps.svelte.ts`；设计 29 §12 补 `oauth_clients`。
- 可选方案：按上述实现保留（推荐）；或逐项回到设计原文（1、2、3 会损失可观察行为，不推荐）。
- 推荐：均保留；设计 29 在用户确认后补 `oauth_clients`、「改认证方式 / URL 断开」两处。
- 决定：（由人工填写）
- 已更新的文档：`docs/dev/02-architecture.md`（连接应用）、`03-data-model.md`、`04-agent-runtime.md`、`05-testing.md`、`docs/design/23-mcp-and-subagent.md`（认证方式）、`docs/dev/PROGRESS.md`

### DEV-020 连接应用 P1 实现对设计 29 / 执行方案的偏差与补充（D73）

- 状态：已决定（2026-10-10 用户确认：全部保留）
- 阶段：D73 P1（`todo/connected-apps.md` §5）；P0 的项见 DEV-019
- 是否阻塞：否
- 问题：实现 P1 时，设计 29 §4 / §6 / §7 / §9 与 todo §5 有若干没写到或与实现细节冲突之处：
  1. **群聊并发连接的 Bot 授权由 core 合并**（todo §5.8 只写「后到的卡片加入同一流程，完成后各自按自身勾选授权」，没说由谁授权）：同一目录目标在途时，后到的 `apps.connect` 把自己的 `grantBotId` 并入该流程的 Bot 集合（`Flow.catalog.grantBotIds`），流程确认时 `CatalogFlowHost.confirm({connectionId, grantBotIds})` 逐个 `BotsService.grantConnection`（每个 Bot 单独 try / catch，一个失败不影响其余）。`Flow.ending` 守卫：授权已开始（`confirmTools` 之后）或流程已终止后再带 `grantBotId` 来的调用**不并入、不追溯**，而是起新流程。渲染端 `ConnectAppSetupBody` 仍保留幂等兜底：`done` 后若本卡的 Bot 仍未持有该连接，经 `contacts.update` 自行补写 Profile。
  2. **重新授权的 scopes 取并集**（设计 29 §5.4 只对对话卡的 step-up 写了「旧 ∪ 新」）：`apps.connect` 带 `connectionId` 时请求的 scopes = 连接行现有 scopes ∪（入参 `scopes` ?? 目录默认），设置页「重新连接」与对话卡一致，不会把先前追加过的权限收窄。
  3. **`mcp.test` 不登记工具锁定行**（todo §5.5「测试成功后展示工具清单，保存即批准」）：测试只返回 `toolHashes`（+ `needsAuth`），锁定行在保存 / 「批准这些工具」经 `apps.tools.approveAfterTest` 时才写；因此测试之后的风险徽标来自随后的 `apps.connections.tools` 查询，而不是测试结果本身。
  4. **隐私政策链接以纯文本呈现**（设计 29 §4 / §9 隐含可点击）：渲染端没有打开任意外部 URL 的通道（`shell.openExternal` 只由 core 的授权流程经端口 B 调用，不向渲染端开放），`ConnectAppPanel` 把 `privacyPolicy` 显示为文字；要点击需另开白名单通道，留待后续。
  5. **目录条目全部门禁关闭发布**：`catalog.json` 的 6 条（notion / linear / atlassian / sentry / canva / stripe）`toolPolicy` / `whoami` / `scopes` 为空，`connector-release-gates.json` 为 `approved: []`——真实账号登录实测（用户待办 U2）前不放行任何条目；发布构建里目录为空，开发构建 / 测试不过滤。
  6. **ACP 一次性提示的触发与存储**（todo §5.10「Bot 切到外部智能体且勾选 `apps` 包时首次弹框」）：在 Bot 表单里由用户动作触发（选中外部智能体 / 勾选 `apps` 包的那一刻，`shouldShowAcpAppsNotice`），确认状态存 `localStorage` 键 `kepcup.apps.acpNoticeAck`（按本机，不进 settings、不随数据目录迁移）。
  7. **目录面板只经显式 `reconnectConnectionId` 解析到已有连接**（设计 29 §6 的多账号没有规定面板语义）：目录卡的「连接」/「再连一个账号」一律新建连接（新账号），只有详情页「重新连接」与对话卡的过期 / step-up 才带 `reconnectConnectionId` 落到既有行；同账号重复授权由 core 按 `account_sub` 复用旧行。
- 影响范围：`apps/auth/flow.ts`、`apps/connections.ts`、`mcp/service.ts`（`mcp.test`）、渲染端 `features/apps/*`、`features/chats/ConnectAppSetupBody.svelte`、`features/bot-panel/BotProfileForm.svelte`、`apps/desktop/resources/connectors/`、`connector-release-gates.json`。
- 可选方案：按上述实现保留（推荐）；或 1 改为只认首个 `grantBotId`（群聊里其余 Bot 全靠渲染端兜底，不推荐）、4 另开渲染端外链白名单通道（P2 起可做）、6 改存 settings（需 RPC，收益小）。
- 推荐：均保留；设计 29 在用户确认后补 §5.4「重新授权亦取并集」、§6「目录面板新建 / 重连语义」两处；U2 完成后再逐条打开门禁。
- 决定：全部保留（用户，2026-10-10）
- 已更新的文档：`docs/dev/02-architecture.md`（连接应用 P1 模块与 RPC）、`04-agent-runtime.md`（两段提示词、`app_request_connection`、应用工具暴露与时长）、`05-testing.md`（P1 用例分布）、`docs/design/29-connected-apps.md`（修订记录与三处旁注）、`docs/dev/PROGRESS.md`、`todo/connected-apps.md`（§5.8–5.11 实施记录）

### DEV-021 连接应用 P2 实现对设计 29 / 执行方案的偏差与补充（D73）

- 状态：已决定（2026-10-10 用户确认：按推荐，全部保留）
- 阶段：D73 P2（`todo/connected-apps.md` §6）；P0 / P1 的项见 DEV-019 / DEV-020
- 是否阻塞：否
- 问题：实现 P2 时，设计 29 §5 / §7 / §8.3 / §11.3 与 todo §6 有若干没写到或与既有实现冲突之处：
  1. **开发者档语义收窄**（todo §6.6「自定义条目 tier `developer`：所有工具每次确认」）：`mcp/policy.ts` 的 `isDeveloperTier(server)` 只对 `McpServer.tier === 'developer'` 的 server 生效（MCPB 包安装生成的 server 带该标记；来自目录条目的 MCPB 不带）：全部风险档默认 `ask`（只读也不再自动放行），`destructive` 恒 `ask`，可逐工具 / server 级 `autoApprove` 放宽其余。**普通自定义 server 保持 W5 已落地的默认**（只读自动、写 / 破坏性确认），不因开发者模式开关改变——否则会推翻 W5 的用户决定。开发者模式开关（`settings.apps.developerMode`）只控制「自定义」页是否显示原始工具定义 / 授权事件日志 / 手动刷新。
  2. **OAuth 客户端选择顺序调整**（设计 29 §5「预注册 → CIMD → DCR → 手填」）：实际顺序 = 用户自带 / 已存的非 DCR 客户端（`apps.oauthClients.*`，`source: manual`）→ 目录 `clientRef` 在预注册表（`oauth-clients.json`）里的项（按 issuer 校验）→ 此前 DCR 得到的客户端 → CIMD → DCR → `OAUTH_CLIENT_REQUIRED`。已存 DCR 客户端让位于预注册项（否则一次早先的 DCR 会永远盖住后来发布的预注册）；`registration: 'preregistered'` 的条目**不回退**：表项 issuer 与发现到的不符 → `OAUTH_ISSUER_MISMATCH`，表里没有该 `clientRef` → 目录连接在发起时即拒绝（`NOT_IMPLEMENTED`，「当前版本未包含」），流程内则停放为 `OAUTH_CLIENT_REQUIRED` 等用户自带客户端，均不改走 CIMD / DCR。issuer 比较前先规范化（trim + 去尾斜杠）；DCR 结果保存不再覆盖流程中途出现的 BYO 客户端。
  3. **污点期间写工具的混合规则**（todo §6.2 / 设计 29 §8.3「降级为每次确认 / 新增 `egress` kind」）：本来就会弹 `mcp_tool` 卡的写工具调用只出**一张**卡——带 `tainted` 标记、`taintedSince` 与完整参数（`argsFull`）；本来不出卡的调用（持续授权命中、`auto` 策略、server `autoApprove`）改弹 `egress` 卡（channel `app_tool` / `mcp_tool`，只有「允许一次」）。同理 `git_remote` 与确认模式的 `command` 卡不叠第二张，带 `tainted` 标记。设计 / 方案原文是一律 `egress` 卡，会让用户对同一次调用连点两张。
  4. **污点的来源与传递范围**：来源**只有目录连接的应用工具**（`wrapMcpTool` 成功返回后置位）；自定义 MCP 工具是通道（非只读或 `openWorldHint:true` 的才算）不是来源。判定按**对话**（`TaintService.guard`：该对话里任一 Bot 的行未过期）——群聊里任一成员读过应用数据，所有成员的外发都要确认；委派投递 / 结果贴回时 `TaintService.inherit` 把污点带到目标对话（保留 `first_at`，`expires_at` 取较晚者，接线在 `DelegationsService.onMoved`）。对话删除删该对话全部行，Bot 删除只删它私聊里的行。设计只写「按（Bot, 对话）计」。另：`watch_create`（网页监看，会周期性用 Bot 的浏览器资料访问 URL）与浏览器点击（deny-by-default：只有惰性角色白名单免确认，未知 ref 也算）也纳入外发通道，设计 29 §8.3 的表未列。
  5. **MCPB 的同意方式与参数**（todo §6.5「审批卡显示完整启动命令、来源、体积」）：设置页安装没有对话可以挂审批卡，**以对话框内的确认面板作为同意**（面板显示完整启动命令、来源、sha256、体积，`mcpb.inspect` 供数）；`mcpb.install` 必须回传面板上看到的 `sha256`（文件在确认后被替换 → 拒绝）；只有带 `conversationId` 的安装才走 `environment` 类审批卡（完整命令、遮蔽后的密钥、sha256、体积、来源）。已知隐患：D41 无人值守会自动批准 `environment` 卡，因此本期 `mcpb.install` 只由用户在设置页（或带 `conversationId` 的 RPC 调用方）发起，没有 Agent 发起的入口，所以暂未给该卡加「永不自动批准」标记；将来任何由 Agent 发起的安装入口必须先加上（代码里已在 `rpc/mcpb-bindings.ts` 的 `conversationId` 分支留注释）。
  6. **step-up 待追加 scopes 只在进程内**（迁移冻结，todo §6.1 未规定存放处）：`AppConnectionStore.setPendingScopes` / `getPendingScopes`（经 Token Vault）；卡片被忽略或被限流抑制后，设置页「重新连接」/ `apps.connect({connectionId})` 由 `AppConnectionsService #begin` 并入请求；重启后丢失，下一次 403 重新得到。目录连接首次只申请 `auth.scopes.default`。限流名额（`AppStepUpLimiter`，进程内，`APP_STEP_UP_WINDOW_MS` 30 分钟）在卡片随 run 发出时才占用，被抑制的调用返回普通失败 `APP_SCOPE_INSUFFICIENT`。
  7. **对话轮 / 子代理遇到外发确认不等待**（D75 的后果，设计 29 §8.3 没有区分）：污点期间的外发在对话轮 / 子代理里非无人值守时直接 `RUN_READ_ONLY` 失败并引导 `start_task`（任务里逐次确认）；无人值守下仍按 D41 自动批准并审计 `egress_tainted`（`apps.egressSummary` 在 Bot 详情汇总）。
  8. **只读子代理的按需发现**：（D91 现状）能力的已启用工具总数超过 `EXTERNAL_TOOLS_INLINE_MAX` 时，只读子代理拿 `capability_search` / `capability_call`，但搜索与调用范围限于「只读 + 免审」子集（网关另在子代理上拒绝其余）。
  9. **迁移**：P2 只新增 main `0027_egress_approval.sql`（`approvals` 重建加 `egress`；`app_taint`）；顺延规则同前，最终合并时若 main 又前进则再顺延。
- 影响范围：`apps/{step-up,taint,discovery,oauth-clients}.ts`、`apps/auth/{flow,flow-log}.ts`、`apps/mcpb/*`、`apps/connections.ts`、`apps/exposure.ts`、`mcp/policy.ts`、`mcp/tools.ts`、`tools/{app-tools,browser,watch-tools}.ts`、`gateway/index.ts`（`egressCheck`）、`permissions/approvals.ts`、`agent/external/permission-bridge.ts`、`dispatch/orchestrator.ts`、`domain/{lifecycle,delegations,audit}.ts`、`rpc/{apps-bindings,apps-runtime-bindings,apps-connections-bindings,mcpb-bindings}.ts`、`migrations/main/0027`、shared `domain/{mcpb,oauth-clients}.ts` 与 `mcpServerSchema.source` / `tier`、渲染端 `features/settings/{OAuthClientsPanel,McpDevTools,McpbInstall,UnattendedSection}.svelte`、`features/bot-panel/EgressSummary.svelte`、`features/chats/ConnectAppSetupBody.svelte`。
- 可选方案：按上述实现保留（推荐）；或 1 改为所有自定义 server 在开发者模式下全部确认（推翻 W5，不推荐）、3 改为一律 `egress` 卡（同一调用两张卡，不推荐）、4 改回只按（Bot, 对话）计（群聊可洗白污点，不推荐）、5 改为设置页安装也出审批卡（需先有承载卡片的对话，收益小）、6 把待追加 scopes 落库（需新迁移，等下一次合并窗口）。
- 推荐：均保留；用户确认后设计 29 §5 客户端顺序、§8.3 外发规则、§11.3 开发者档的旁注并入正文。
- 决定：全部保留（用户，2026-10-10）
- 已更新的文档：`docs/dev/02-architecture.md`（连接应用 P2 模块与 RPC）、`03-data-model.md`（`app_taint`、`egress`、`apps.developerMode` / `taintGuard`、MCP server `source` / `tier`）、`04-agent-runtime.md`（按需发现、step-up、外发确认、开发者档）、`05-testing.md`（P2 用例分布）、`docs/design/29-connected-apps.md`（修订记录与五处旁注）、`docs/dev/PROGRESS.md`、`todo/connected-apps.md`（§6 实施记录）

### DEV-022 连接应用 P3 实现对设计 29 / 执行方案的偏差与补充（D73）

- 状态：待决定
- 阶段：D73 P3（`todo/connected-apps.md` §7）；P0–P2 的项见 DEV-019 / DEV-020 / DEV-021
- 是否阻塞：否
- 问题：实现 P3 时，设计 29 §8.2 / §11.3 / §11.4 / §11.6 与 todo §7 有若干没写到或与既有实现冲突之处：
  1. **发行门禁的权威来源按条目来源区分**（todo §7.1「与打包快照合并（同名取较新且通过验签者）」）：随应用打包的 `builtin` 条目，`releaseGate` 恒取快照值，合并之后快照来源的条目仍整体过 `filterReleasedConnectors`（厂商门禁留在客户端，U2 放行才可见）；**远端独有条目**以验签为授权——它们声明的 `releaseGate` 一律忽略并改写为 `'directory'`，不受厂商门禁约束（否则社区目录在发行构建里永远是空的），但必须通过严格的端点校验（`isSafeDirectoryRemoteUrl`：https、无用户信息、带点的非 IP 域名、非 `localhost`；`ConnectorCatalog.isDirectorySourced`，`apps/connections.ts` 再断言一次，目录来源条目永远拿不到注册表里的回环例外）。分级也被钳制：远端自称 `builtin` 按 `verified`，`developer` 丢弃。
  2. **社区应用首连确认由 core 强制，且无工具可复核的条目没有确认步骤**（todo §7.2 只写「首连额外提示」）：渲染端勾选框之外，`apps.connect.confirmTools({acknowledgeCommunity})` 在 `tier === 'community'` 时缺确认返回 `INVALID_INPUT`（`apps/auth/flow.ts`）；确认挂在工具复核步骤（`reviewing_tools`，事件新带 `tier`）上，没有任何待复核工具的社区条目没有这一步，也就没有确认（此时没有可被授权的工具）。`community` 的写工具时长只有 `once` / `conversation`；**任何创建路径**都不能产生 Bot 级授权（`AppToolGrants.create({connectionTier})` 兜底拒绝，`find({excludeBotLevel})` 令已存在的 Bot 级行对该档不命中）；分级未知 / 缺失一律 fail-closed 按 `community`。
  3. **目录增量文件客户端暂不消费**（todo §7.1「增量 `deltas/{from}-{to}.json` 按内容寻址」）：签名脚本会生成增量并随索引发布（`index.json` 的 `deltas` 引用、`applyDirectoryDelta` 已有纯函数与测试），但 `directory-sync.ts` 每次拉完整索引（≤ 4 MiB / 5000 条）；消费增量留待目录变大后。
  4. **技能克隆发生在审批之前，且无体积 / 时间上限**（todo §7.6「走既有 `skill_import` 审批」）：`SkillImporter.import` 先用 libgit2 把目录声明的 https 来源克隆到暂存区、扫描，再提交 `skill_import` 审批卡（来源、commit、扫描结果在卡上）；克隆本身没有大小 / 时间上限——这是 D63 既有行为，未改，列为 D63 的后续项。目录声明的技能名必须等于 SKILL.md 里的名字（`expectedName`，不符 → `status: 'mismatch'`，不提交审批，本进程内不再提示 / 不再克隆）；`isSafeSkillSourceUrl`（https、无用户信息 / 端口 / 查询、带点域名、非 IP / localhost / `.local`、≤ 500 字符）在目录 schema 与安装时各校验一次。
  5. **MCP Apps 的 iframe 没有独立 partition**（设计 29 §11.6 原文「独立 partition、独立 origin `kepcup-app://{connectionId}/`」）：spike（todo 附录 B.7）证实 `<iframe>` 无法有自己的 partition，特权协议 `kepcup-app` 只能挂在宿主窗口所在的默认 session。隔离改由 opaque origin（`sandbox="allow-scripts"` 且无 `allow-same-origin`）+ 逐应用响应头 CSP + `frame-src kepcup-app:` + 子框架 `will-frame-navigate` 拦截（判定失败即关闭）+ 默认 session 权限白名单（`kepcup-app:` 来源一律拒绝）+ `allow=""` + 无 preload 共同保证；URL 形态为 `kepcup-app://{host}/{resourceId}`（host 由 server id 派生，resourceId 是 128 位随机数）。
  6. **界面发起的工具调用 `visibility` 默认拒绝**（MCP Apps 规范缺省 `["model","app"]`）：`tools/call` 只允许同一 server 的、`_meta.ui.visibility` **显式**含 `app` 的工具，未声明 / 仅模型可见 / 未知工具一律 `APP_UI_TOOL_NOT_ALLOWED`，不出卡不调用。
  7. **界面发起的写入一律要人点**（设计 29 §8.1 的无人值守 / 持续授权规则不适用）：`origin: 'app_ui'` 的调用走 `requireHuman`——无人值守、`auto` 策略、server `autoApprove`、持续授权都不能代替，卡片时长只有 `once`（应用不能给自己铸授权），载荷与审计带 `origin:'app_ui'` 与应用名，卡片标「来自应用界面的操作」；同一张卡对被拒绝的工具 30 秒内静默，每个对话至多 3 个待处理的界面调用；卡片关闭 / 过期 / 应用断开 / server 移除会取消待处理审批，之后批准也不执行。ACP 桥（外部智能体）调用应用工具时不出 `mcp_app` 卡。
  8. **MCP Apps 页面的 CSP 响应头带 `sandbox allow-scripts` 与 `frame-ancestors file: http://localhost:*`**（todo spike 原写 `default-src 'none'` 系列、未提 `frame-ancestors`）：CSP 来源清洗后只接受 https / wss 的精确域名，**拒绝一切通配**，回环只认所属本机 server 的完全相同 `host:port`；`frame-ancestors` 不设 `'none'`，因为宿主页是 `file://`（打包）或 `http://localhost`（开发）。
  9. **`@modelcontextprotocol/ext-apps` 钉在 1.7.5**：2.x 的 peer 依赖是 SDK 2，仓库锁在 SDK 1.32.1；升级只换 `app-bridge-host.ts` 的 import。
  10. **`core-port` 握手加秘密 nonce**（评审发现的严重问题，设计未涉及）：渲染端原先接受任何 `message` 事件的 `core-port`，沙箱 iframe 可 `parent.postMessage('core-port', …)` 劫持界面的 core RPC 端口。现 preload 发 `{type:'core-port', nonce}`（nonce 每次加载随机），渲染端只在 `event.source === window` 且 nonce 匹配时接管端口（`rpc/port.ts`）；e2e 探针在旧实现上被证实会失败。测试用页面钩子 `window.__kepcupRpc` 也列入 `pack-hooks` 的 `FORBIDDEN_MARKERS`（产物里不得出现）。
  11. **社区目录条目在发行构建里无需应用发行门禁即可见，但只经已验签的索引**：生产公钥列表 `CONNECTOR_INDEX_PUBLIC_KEYS` 在用户完成 U5 之前为空——此时目录同步 `disabled`（`disabledReason: 'no_keys'`），不联网，只用打包快照；因此在 U5 之前不存在这条旁路。
  12. **远端索引不能降低 `builtin` 应用的工具风险**（todo §7.1 只写「同名取较新」）：同名 `builtin` 条目的 `remotes` / `packages` / `auth` / `whoami` / `icon` / `slug` / `skills` 钉死为快照值，`toolPolicy` 只升不降（快照里没有的工具名只接受 `destructive`），远端能更新的只有标题 / 描述 / 版本 / 隐私政策 / 类别 / `ui`；换端点必须发新版应用。
  13. **远端字符串进系统提示词前先清洗**（设计 29 §8.3 只要求应用输出包 `<untrusted>`）：`<available_apps>` / `<capabilities>` 里的标题 / 说明经 `apps/prompt.ts oneLine`，去掉 `<` `>`、控制字符、双向控制符与零宽字符并截断，目录条目（含签名过的）不能借提示词注入。
- 影响范围：`apps/{directory-sync,directory-merge,tier,skills-offer,catalog,connections,grants,prompt}.ts`、`apps/auth/flow.ts`、`apps/ui/*`、`mcp/{risk,service,tools}.ts`、`gateway/index.ts`、`permissions/approvals.ts`、`skills/library.ts`、`dispatch/orchestrator.ts`、`domain/messages.ts`、`rpc/{apps-bindings,apps-connections-bindings,apps-skills-bindings,apps-ui-bindings,bindings}.ts`、`start.ts`、shared `domain/{directory-index,apps-ui,app-skills,connector-catalog}.ts` 与 `policy/*`（从 core 抽出的纯函数）、`scripts/sign-connector-index.mjs`、`infra/cloudflare/{directory,registry}/`、`packages/app-validator/`、主进程 `main/{apps-ui,apps-ui-policy,index}.ts` 与 `apps/desktop/scripts/pack-hooks.cjs`、渲染端 `features/apps-ui/*`、`features/apps/{AppCatalogGrid,ConnectAppPanel,ConnectedSkillsPrompt}.svelte`、`rpc/port.ts`；无新迁移。
- 可选方案：按上述实现保留（推荐）；或 1 让远端独有条目也受厂商门禁约束（社区目录在发行构建里恒为空，不推荐）、2 去掉 core 侧强制只靠界面勾选（绕过界面即可跳过确认，不推荐）、3 现在就实现增量消费（收益小，等目录变大）、4 在 D63 的导入器里加克隆体积 / 时间上限并改成「先审批后克隆」（需要把来源与 commit 提到审批卡前，工作量较大，留作 D63 后续）、5 给 MCP Apps 另开 `BrowserWindow` / `webview` 以换独立 partition（隔离更强但卡片内嵌体验与消息流集成要重做，不推荐）、6 / 7 放宽为规范缺省或允许持续授权（应用可借此自授权写入，不推荐）。
- 推荐：均保留；用户确认后设计 29 §8.2 / §11.3 / §11.4 / §11.6 的旁注并入正文，U5 完成时再核对第 11 项的前提（生产公钥已填入）。
- 决定：（由人工填写）
- 已更新的文档：`docs/dev/02-architecture.md`（连接应用 P3 模块与 RPC）、`04-agent-runtime.md`（分级规则、界面发起的审批、随附技能提示、MCP Apps 卡）、`05-testing.md`（P3 用例分布与注入点）、`docs/design/29-connected-apps.md`（修订记录与三处旁注）、`docs/dev/PROGRESS.md`、`todo/connected-apps.md`（§7 实施记录）、`todo/connected-apps-user-actions.md`

### DEV-023 扩展中心（X0–X4 / X6）实现对任务书 / 设计 29 的细化与取舍（D73）

- 状态：待决定
- 阶段：扩展中心（`todo/extension-center.md` X0–X4、X6；设计 29 §16）；分支 `t/extension-center`
- 是否阻塞：否
- 问题：任务书把几处落点留给实现者选择，实现时的取舍如下（均已写入设计 29 §16）：
  1. **「开发者模式」是一个常驻的设置分区**（决定 A 的落点）：`SettingsSectionId` 增 `developer`，导航项始终可见（开关就在分区里，隐藏则无法开启）；开关关闭时只显示一句说明，**自定义入口**（新建 server：stdio / HTTP / SSE，BYO 客户端面板，原始工具定义 / 授权日志）全部不渲染。扩展中心「MCP」组里**不放**开关或自定义入口。
  2. **`mcp` 别名与 `openSettings('apps', anchor, 'custom')` 落「开发者模式」分区**（原落「应用 → 自定义」页）。开发者模式关闭时用户看到的是开关而不是 server 列表——已有 server 的管理改在扩展中心「MCP」组（启停 / 编辑 / 删除 / 逐工具策略 / OAuth 连接仍在行内），`settings.mcpServers` 与既有连接不迁移、不删除。
  3. **设置「应用」的「目录」页签直接移除**（任务书允许「移除或改成跳转」）：整个分区去掉页签（只剩已连接管理），顶部加跳转扩展中心的横条；`APPS_TABS` / `appsTabForKey` 删除，`AppsTab` 类型保留 `'catalog' | 'connected' | 'custom'` 仅为旧深链参数可编译（`catalog` / `connected` 被忽略，`custom` → 开发者模式）。Bot 面板的「去连接」改为直接打开扩展中心「连接」组。
  4. **「MCP」组复用 `McpSection` 的 `manage` 形态**：保留已有 server 的编辑 / 删除（只隐藏「新建 server」与 BYO 客户端面板），`.mcpb` 安装留在这里。
  5. **精选 MCP 清单只建空壳，不接 RPC、不进安装包**：`resources/mcp-presets/catalog.json`（空）+ core `mcp/presets.ts` 的 schema / 加载器 + 单测；`extraResources`、core-host 环境变量、RPC 与卡片渲染等第一个条目落地时再补（见该目录 README）。
  6. **扩展中心弹框改为固定高度（`h-[70vh]`）**：原技能市场是 `max-h-[85vh]` 随内容伸缩；三个分组共用一个框，固定高度避免切页签时抖动。Skills 分组内容与行为不变（`skill-market-*` testid 原样保留，仅弹框与入口按钮改名）。
  7. **「连接」组的目录为空时隐藏搜索 / 分类筛选**，只显示「暂无已适配的应用」（新增 `AppCatalogGrid` 的 `onManage` 属性与目录空态；设置里不再使用该网格）。
- 影响范围：渲染端 `features/extension-center/*`、`features/settings/{sections,SettingsDialog,AppsSection,DeveloperSection,McpSection}`、`features/apps/{AppCatalogGrid,AppConnectionsList}`、`stores/shell.svelte.ts`、`i18n/locales/zh-CN.ts`；core `mcp/presets.ts`；e2e `skill-market` / `sidebar-resize` / 新增 `extension-center`。无 RPC / 迁移 / 共享契约改动。
- 可选方案：按上述实现保留（推荐）；或 1 把「开发者模式」开关放进「通用」分区、仅开启后才出现分区导航（多一处开关入口，不推荐）、5 现在就接 RPC 与打包（清单为空时是死代码，不推荐）。
- 推荐：均保留。
- 决定：（由人工填写）
- 已更新的文档：`docs/design/29-connected-apps.md`（§16、§9、D73 第 7 条、修订记录）、`docs/design/{03-bot,05-wiki-and-skills,22-file-skill-routing}.md`（技能市场 → 扩展中心 Skills 分组）、`todo/connected-apps*.md`、`apps/desktop/resources/{connectors,preset-skills,mcp-presets}/README.md`、`docs/dev/PROGRESS.md`。

- **DEV-023 修订（评审后，2026-10-10）**：
  8. **core 改动 `ensureCustom` 换源兜底**（超出「无 core 改动」的原表述）：自定义 server 的 URL origin 变化时重置连接行并清令牌（见 PROGRESS「扩展中心 评审修复」）；`settings.update` 主路径的行为（`reconcileServers` 对任何 URL 变化先吊销并断开）不变，比 origin 判定更严。
  9. **开发者模式关闭时收紧**：「MCP」组里已有 server 的命令 / 参数 / URL 只读；目录应用的 `OAUTH_CLIENT_REQUIRED` 不再给手填表单（已存在的自定义 server 除外）。
  10. **指引文案**：「设置 → MCP 服务器」「设置 → 应用 中连接账号」「设置的『自定义』页」「设置页检查配置」等改指扩展中心。
  11. **core / shared 契约小改（缺陷修复，向后兼容）**：`apps.connection_status` 事件新增可选 `removed: true`（行被删）；临时行（`connecting` 且无令牌的目录行）不计入 `connectedAccounts` 与 `apps.connections.list`。测试基建新增 `desktop-svelte` vitest 项目（见 PROGRESS「缺陷修复」）。

- **DEV-023 被取代（2026-10-15，`e75b950`）**：第 1、2、9 项（常驻「开发者模式」设置分区、`mcp` 别名 / `custom` 深链落该分区、开发者模式关闭时「MCP」组只读）已被「扩展中心 MCP 全量管理」取代：设置里的「开发者模式」分区与设置目录条目 `developer.mode` 移除；新建 / 编辑自定义 MCP server、BYO OAuth 客户端、原始工具定义与授权日志、`.mcpb` 安装一律在「扩展中心 → MCP」，不再有门禁；旧深链 `mcp` / `developer` 改开扩展中心。`settings.apps.developerMode` 成为遗留字段（保留写接口以免旧客户端报错，不再被任何门禁读取）。第 4 项（「MCP」组只隐藏新建 server 与 BYO 面板）随之失效。设计 29 §16 已同步。

### DEV-024 本机连接（L0–L3、L5）实现对任务书 / 设计 29 的细化与取舍（D73）

- 状态：待决定
- 阶段：本机连接（`todo/local-connector-authoring.md` L0–L3、L5；设计 29 §17）；分支 `t/local-connectors`（基于 `t/d73-connected-apps`）；L4 渲染端未做
- 是否阻塞：否
- 问题：任务书把几处落点留给实现者选择，或与现状不符，取舍如下（均已写入设计 29 §17）：
  1. **目录连接的 `developer` 分级此前并未生效**（安全要求，已补齐）：设计 29 §11.3 / DEV-021 第 1 项只对 `McpServer.tier === 'developer'`（MCPB）实现；目录连接的审批决定 `ConnectedApps.#decide` 没有传分级，所以 `tier: developer` 的目录条目只读工具仍自动放行。现在把分级传入 `decideMcpTool`（全部默认每次确认、用户可逐工具放宽、破坏性恒确认），并新增 `tierAllowsStandingGrants`：`developer` 在网关里 `grantable=false`（既无 Bot 级也无对话级持续授权，`assertGrantAllowedForTier` 兜底），授权前 `awaiting_consent` 恒触发（同站点也不自动打开浏览器）。此前目录里没有 `developer` 条目（远端目录丢弃它），所以对既有连接无影响。
  2. **不支持「完全无认证」的 MCP 服务**（任务书 §1.4 写了「OAuth 或完全无认证」）：目录连接底座只实现 OAuth（`connectionToMcpServer` 恒 `auth: 'oauth'`，`apps.catalog.list` 对非 oauth 条目 `connectable=false`）。匿名服务在探测时带原因拒绝，并指向「设置 → 开发者模式」手动添加。本机条目的记录 schema 因此只接受 `oauth` + `auto`。
  3. **新增 `apps.localConnectors.reject`**（任务书只列 list / confirm / remove）：确认卡的「取消」要显式丢弃提案，而不是等 TTL；另新增事件 `apps.catalog_changed`（`{connectorId, change}`）与三个错误码 `LOCAL_CONNECTOR_REJECTED` / `LOCAL_CONNECTOR_EXPIRED` / `DEVELOPER_MODE_REQUIRED`。均为追加，不改既有契约。
  4. **本机条目的 MCP 工具调用流量也走 SSRF 守卫**（任务书只写了探测阶段）：`McpService.attachHttpFetch` 给本机连接的 Streamable HTTP 传输换用 `createGuardedMcpFetch`（连接时校验解析地址、仅同源重定向、不缓冲 SSE）。理由：地址由 Bot 提供，探测通过不等于之后不会被 DNS 重绑定到内网。打包目录 / 远端目录条目沿用原行为（未改）。
  5. **手册是 TS 常量而不是 Markdown 资源**（`apps/local-connector-guide.ts`）：core 被 esbuild 并成单个入口，没有运行时资源目录；常量随 core 打包，打包流程无需改动。
  6. **探测到的 scopes 冻结进条目** `auth.scopes.default`：确认卡展示的就是将请求的范围；服务端之后改范围时需删除重加。无范围则保持 `[]`（按服务端提示）。
  7. **本机条目的 `privacyPolicy` 是占位**（服务自己的 origin，schema 要求必填 URL）、`icon` 是占位文件名（`iconSvg` 对本机条目恒返回 null）；L4 不应把它们当作「已审核的隐私政策 / 图标」展示。
  8. **隔离的纵深防御**：远端目录合并丢弃使用 `local.kepcup/` 命名空间或 `releaseGate: local` 的条目；`scripts/sign-connector-index.mjs` 拒收这类条目（防误把本机记录丢进 `--extra-dir`）。
  9. **可用面**：`developer` 条目的只读工具有效审批是 `ask`，所以不在对话轮的只读工具面（`allowedOnReadOnlySurface` 要求 `auto`）里——本机连接的工具默认只在任务里可用，用户把某个只读工具逐个放宽为「自动」后才进对话轮。符合「每次确认」，不是缺陷。
  10. **数量与时间**：本机条目上限 20、待确认提案上限 10（同一服务的新提案顶掉旧的）、提案 TTL 30 分钟；`settings.apps.localConnectors` 的值读取时才逐条校验（类型是 `Record<string, unknown>`），一条损坏的记录只丢它自己，且仍可被 `remove` 删掉。
- 影响范围：shared `domain/{local-connectors,connector-catalog,app-connections,types}.ts`、`rpc/{methods,events}.ts`、`errors.ts`；core `apps/{local-connectors,local-connector-probe,local-connector-guide,catalog,exposure,tier,audit,directory-merge,connections}.ts`、`apps/auth/flow.ts`、`mcp/service.ts`、`gateway/index.ts`、`tools/app-tools.ts`、`agent/effects/classify.ts`、`dispatch/orchestrator.ts`、`rpc/apps-connections-bindings.ts`、`start.ts`；`scripts/sign-connector-index.mjs`。无迁移；无渲染端改动（`SetupRequiredCard` 遇到 `confirm-local-connector` 会落到最后的分支，L4 前开发者模式默认关闭，不会触发）。
- 可选方案：按上述实现保留（推荐）；或 2 为匿名 MCP 补一条 `auth: none` 的目录连接路径（需要改 `connectionToMcpServer`、连接流程、`connectable` 与工具复核，工作量不小，且匿名服务没有「账号」概念）、4 对所有目录条目都加 MCP 流量守卫（行为变更面更大，需要单独评审）。
- 推荐：均保留。
- 决定：（由人工填写）
- **DEV-024 修订（独立安全评审后，2026-10-10）**：
  11. **A1 跨站授权服务器**：卡片 `issuerCrossSite` + 强警告，`confirm` 要 `acknowledgeCrossSiteIssuer`（新错误码 `LOCAL_CONNECTOR_ACK_REQUIRED`，缺确认不消耗提案）；`developer` 分级只用 CIMD / DCR（不用预注册表兜底、不用 BYO）。
  12. **A2 issuer 钉死**：目录条目 schema 新增可选 `_meta.expectedIssuer`（本机条目必填）；连接时 issuer 漂移 → `OAUTH_ISSUER_MISMATCH`。
  13. **A3**：shared `sanitizeDisplayText` / `sanitizeScopes` 为唯一清洗实现，`oneLine`、账号标签、内联工具说明同用；本机连接忽略授权服务器给的 name / email / sub（自动编号），并且不再把令牌发去 userinfo。此项改变了 `oneLine` 的行为：不可见 / 格式字符现在是**删除**而非替换成空格（`app-prompt-sanitize` 用例相应更新）。
  14. **A4**：`McpAppUiService.uiAllowed`——**只**对本机 / `developer` 条目生效，没有按「预置条目的 `ui: false`」一概禁用（那会让现有的 MCP Apps 渲染测试与预置应用失效：预置条目的 `ui` 目前只是声明、MCP Apps 由工具元数据驱动）。记录：`toolDefinitionHash` 不含 `_meta`。
  15. **A5–A7、B**：主机名规范化与同域不同路径的明确提示；提案限流（每 run 5、每对话每小时 20）；错误文案固定；`<available_apps>` 本机优先（≤10）；`settings.update` 的 `apps` 对最新设置合并；`developer` 分级的内联工具说明加「第三方数据」前缀并清洗（没有套 `<untrusted>`：内联工具说明属于工具定义，走工具锁定复核）。
  16. **L4 引入的两处小 core 改动**：`apps.connections.tools` 的有效审批与 `setToolPolicy` 的「变严」判断按条目分级计算（此前本机连接的只读工具在详情页误显示「自动」）；e2e 测试钩子 `KEPCUP_TEST_OAUTH_LOOPBACK`（仅测试钩子构建 + `NODE_ENV=test`，真实 Electron 里没有 createCore 选项可传回环白名单）。
  17. **未做**：真实 Electron 里 DNS 重绑定的端到端（只有可注入解析器的 `createGuardedMcpFetch` 单测）；匿名 MCP 仍不支持（见第 2 项）。
- 已更新的文档：`docs/design/29-connected-apps.md`（新增 §17、§17.3a、§11.3 旁注）、`docs/guides/add-connected-app.md`（「本机生成」）、`todo/{local-connector-authoring,developer-portal,extension-center,connected-apps-status}.md`、`docs/dev/PROGRESS.md`。
- **DEV-024 修订（2026-10-15，`e75b950`，已决定）**：本机连接取消开发者模式门禁——core 不再抛 `DEVELOPER_MODE_REQUIRED`（`propose` / `confirm` 去掉门禁检查；错误码仅为兼容保留在 `errors.ts`），orchestrator 对**所有 Bot** 提供 `app_local_connector_guide` / `app_propose_local_connector`。安全边界不变：Bot 只能发起提案，任何条目都要用户在确认卡（`confirm-local-connector`）上点「添加」才落库；`developer` 分级的审批规则（默认每次确认、无持续授权、跨站授权服务器强警告与显式确认）照旧。第 2 项里「匿名服务指向『设置 → 开发者模式』手动添加」改为指向「扩展中心 → MCP」手动添加（该文案的 core 改动在本文撰写时尚未提交）。

### DEV-025 邮件通道的 IMAP/SMTP 库（设计 35 §11 授权实施期选型）

- 状态：已落实
- 阶段：D84 邮件通道 P0
- 是否阻塞：否
- 问题：设计 35 §11 写明 IMAP/SMTP 客户端库在实施期选定，要求维护活跃、支持 IDLE 与自定义 ID。01-conventions 对未列入阶段文档的大型依赖要求先记录。这里的库是协议客户端，不是框架、运行时或原生模块。
- 影响范围：`packages/core` 依赖 `imapflow@2.4.0`、`nodemailer@10.1.0`、`mailparser@3.9.38`。
- 可选方案：
  1. 使用上述三个库 — IDLE、ID、MIME 解析都有现成实现；许可证 MIT。
  2. 自写 IMAP/SMTP — 不增加依赖，但 IDLE 与 MIME 容易错。
- 推荐：方案 1。设计已把选型交给实施。163 不在 CAPABILITY 里广告 ID 时，连接后仍强制发 `ID name=KepCup`（库默认只在广告了 ID 时才发）。
- 决定：采用方案 1。
- 已更新的文档：`docs/dev/03-data-model.md` 删除 Bot 级联增加邮箱绑定。

### DEV-026 对话内应用设置 P0 实现对 todo/conversational-app-setup.md 的偏差与补充（D89）

- 状态：已落实（编号与 D89 / design 38 一样，合并时以最后一个空号为准）
- 阶段：D89 对话内应用设置 P0
- 是否阻塞：否
- 问题：方案按「P0 实现前逐项复核」落地时，以下几处与方案文字不同或方案未写：
  1. **`maxMode` 与 `effectiveMode` 的 link 兜底**：目录里 `maxMode` 记的是**目标**档位（如 `bot.network` 为 confirm / 放宽 user-only、`unattended.enable` 为 user-only）；没有内嵌组件（`card = null`）的条目由 `effectiveMode` 兜底成 `link`（规则代号 `no-card`）。P0 内嵌卡只有 9 个键 18 个条目，其余 core 条目当前出的都是跳转卡，不是方案表里的 confirm / user-only 内嵌卡（方案 §八 P0 本就只要求 D58 用过的组件嵌入化，这里只是把「表里的档位」与「当次实际档位」分开说明）。
  2. **`settings_read` / `settings_change` 增 `bot_id`**：方案只在 §5.3 第 4 条提到管家可改别的 Bot，未给参数。实现为两个工具各增可选 `bot_id`（默认自己；只对 Bot 范围条目有意义）；普通 Bot 指向别的 Bot 直接 `refused`，管家最多 confirm。
  3. **目录条目比方案 §4.2 示例多**：共 58 条，另登记了 `models.widget-review`、`models.concurrency`、`connections.taint-guard`、`agents.default`、`bot.agent`、`bot.file-access`、`developer.mode`、`diagnostics.*` 等，覆盖率测试要求设置界面每个位置都有条目或排除理由，登记齐比只登示例更稳。
  4. **loop 限制**：方案说「对话轮与任务都注册」；实现里 `effectiveMode` 对 turn / task 之外的 loop（后台作业、制作 loop 等）一律 `refused`（规则 `loop`），防止后台 loop 改设置。
  5. **`unattended.enable` 出跳转卡**：方案写「开启无人值守出 user-only 空白卡」。`UnattendedSection` 尚未嵌入化，P0 实际出的是 user-only 档的**跳转卡**（`card = null` → link），`values` 同样不被采用；空白卡等 P1。关闭（`unattended.disable`）由宿主直接调 `unattended.disable`。
  6. **pending 卡 TTL**：方案只写「过期标 `expired`」。实现为 pending 卡 7 天无人处理过期（`SETTING_CARD_PENDING_TTL_MS`，与拒绝窗口同值），惰性判定；回执卡不过期（24 小时撤销窗口）。
  7. **自定义 / 新厂商缺 Key → form**：`needsSensitiveInput` 在要换到没有 Key 的厂商（含自定义厂商）时把档位收紧为 form；因此种子 mock 厂商没配 Key 的环境里，「换默认模型」从 direct 变成 form 卡（e2e 先给 mock 厂商补 Key 再测 direct）。
  8. **不可信内容判定范围（审查后改为可信白名单）**：方案列了网页 / 邮件 / 浏览器 / MCP / 连接应用 / 附件正文。实现改为**可信白名单**（`TRUSTED_TOOLS`）——不在白名单里的工具一律按不可信，含动态的 `mcp_*` / `app_*` 与未来新增的工具；`read` / `grep` / `ls` / `find`、历史消息、记忆、知识库、任务 / 子代理结果（`list_tasks`、`get_run`、`delegate_task` …）都算不可信；每个内置工具必须在可信或不可信集合里显式登记（单测强制）。以 `tool_call` 发生（而非 `tool_result`）即置位；触发批带附件时 run 一开始就算不可信。
  9. **「已经是想要的值」不出卡；任务 `required` 且已配好直接放行**：方案未写，避免无意义的卡和重复失败续跑。
  10. **`settings.cards.complete` 增核对语义**：link 卡 / 渲染层条目点「我已设置好」，core 能核对的核对一次（与建议值一致、已配置好、或字段与出卡时不同都算完成，卡上记实际值；未通过卡片保持 pending），渲染层 / 只读条目按用户所说标 applied；方案只写「改由用户点我已设置好」。
  11. **ACP 一律按不可信**：方案只说 ACP 默认不注入 `settings_change`。审查后决定：外部智能体执行的 run 从一开始就按读过不可信内容处理（它的原生工具不经宿主分类、会话跨 run 保留），开启 `settings:change` 也最多 confirm。
  12. **`required:true` 的限制**：方案只说走失败续跑链。实现里它不占每 run 出卡名额（不在消息流里出卡），但同样受按条目的 7 天拒绝退避约束——用户拒绝两次的项既不出卡、也不为它暂停任务。
  13. **应用与「不用了」的竞争（pending → applying 占位）**：`settings.items.apply` 带卡片时在写锁内、写之前再确认卡片仍是 pending，写后在同一同步关键区标 applied；被抢先「不用了」的应用报错且不写。带卡片时作用对象以卡为准。每 run 出卡名额在第一个 `await` 前同步占位，并行工具调用不超限。
  14. **写锁范围与等待上限**：锁只罩同步的读-合并-写，`settings.update` 的网络副作用在锁外；等锁上限 10 秒（`TIMEOUT`）。设置页整对象保存的既有覆盖问题不在 P0 解决，只靠回执卡撤销时的冲突报告兜底。
- 影响范围：design/38、`packages/shared/src/settings-catalog/*`、`packages/core/src/settings/*`、`tools/settings-tools.ts`、`features/settings-card/*`。
- 推荐 / 决定：以上均按现状保留；方案文档已就 P0 状态做了标注，设计篇 38 记录的是实际行为。
- 已更新的文档：`docs/design/38-conversational-settings.md`、`docs/design/README.md`（D89）、`docs/design/18-inline-setup.md`、`docs/design/02-execution.md`、`docs/design/30-supervisor-and-tasks.md`、`docs/dev/03-data-model.md`、`docs/dev/04-agent-runtime.md`、`todo/conversational-app-setup.md`。

### DEV-027 模型请求 session id 由原始对话 id 改为按安装派生的不透明值

- 状态：已落实
- 阶段：评审修复（f3126b7 / 8720d1e）
- 是否阻塞：否
- 问题：`f3126b7` 给每个模型请求附加 `kep-<conversationId>`（无对话回退 `kep-<runId>`），测试连接附加 `kep-provider-test:<provider>`，注释称「pi-ai 只发给 OpenCode、其它供应商忽略」。核对 pi-ai 1.0.2 源码，实际不只 OpenCode：OpenAI Responses 发 `session_id` / `x-client-request-id` 与 body `prompt_cache_key`；Azure Responses 发 `prompt_cache_key`；Mistral 发 `x-affinity` 与 `prompt_cache_key`；Chat Completions 对 OpenRouter 识别出的端点发 `x-session-id`，对地址含 `api.openai.com` 的端点（含代理）发 `prompt_cache_key`；Anthropic Messages 对 OpenRouter 发 `x-session-id`。原始内部 id 因此稳定地发给第三方，跨供应商可关联；且所有用途（对话轮、任务、摘要、记忆……）共用一个缓存键。
- 决定：保留 session id（OpenCode 必需，其余供应商的提示缓存有实际收益），但值改为 `kep-` + HMAC-SHA256 前 128 位（hex，共 36 字符，低于 OpenAI 64 字符上限）。密钥 `SecretsService.modelSessionKey()` 由每次安装随机、存在系统钥匙串里的主密钥按 HKDF 派生（`KEY_INFO.modelSession = 'model-session:v1'`），不新增存储。输入为供应商 id、锚点（对话 + Bot；无对话 = Bot；都没有 = run，每次新值）与用途（`loop` / `oneshot` + loopType）；测试连接为（`provider-test`，供应商 id）。不按供应商关闭：值不透明后，供应商能得到的只是「这些请求属于同一会话」，这从共享提示词前缀本来就看得出。
- 未做：系统提示词的 workspace 段含 `bots/<botId>/workspaces/<conversationId>` 路径，原始 id 仍随**提示词内容**到达供应商（模型需要这个路径）；集成测试的「不泄露」断言因此覆盖请求头、会话字段与正文里内容以外的字段，不含 messages / input / instructions / tools。
- 已更新的文档：`docs/dev/04-agent-runtime.md`（模型请求的 session id）。
- **集成复审后的补充（2026-10-14）**：
  - 深色前景取纯黑 `#000000`：用 `#0a0a0a` 时正文的保证对比度只有约 4.40:1，原先写的 4.58:1 不成立；现在对任意 `#rrggbb` 都满足图标 3:1、正文 4.5:1，测试按全部灰度级与 RGB 网格计算最坏情况。
  - 取不到 session 密钥（读取抛错或密钥短于 16 字节）时整条 session id 省略，不使用任何回退密钥，也不崩溃；供应商测试在没有密钥时不发 `x-session-id`，仍返回供应商自己的错误。
  - 输入框在布局或按键变化后（附件清空、发送 / 语音键切换、回复栏出现）在新布局里重测单行宽度；宽度估算抽成纯函数 `singleLineWidth`。

### DEV-028 权限审查修复：沙箱内命令自动放行与污点、只读白名单、中途权限卡的留痕（f2b9627 / ef2a565 补记）

- 状态：已落实（编号按当时最大号 + 1，合并时以最后一个空号为准）
- 阶段：权限 / 审批审查修复（t/fix-perms）
- 是否阻塞：否
- 问题：
  1. **f2b9627 没有记录**：外部智能体「每次确认」档（`ask`）在 Agent 确认 OS 沙箱时沙箱内命令自动放行（Claude 开 `autoAllowBashIfSandboxed`），扩充内置只读白名单并给已有安装补种。用户决定保留「沙箱内命令自动放行」。后果：Claude Code 自己放行沙箱内 Bash，宿主权限桥里的 D73 污点闸门对 Claude 永远到不了（workspace 档在 f2b9627 之前就已如此）；文档里「每次确认档仍对写入逐次确认」对沙箱内命令的写入不成立。
  2. **ef2a565 没有记录**：中途权限卡（access / command / mcp_tool / agent_tool / egress / git_remote / unsandboxed）不再进对话消息流。无人值守自动决定的卡从不进 dock，于是用户完全看不到；W4 回执行随之消失。
  3. 白名单的若干漏洞：pnpm / yarn / cargo / rustc / go 版本探测会经 corepack / rustup / GOTOOLCHAIN 按项目文件下载或执行工具链；`git branch` 前缀放过 `-qD`、`-f`、建分支等写法；豁免的 git 命令遵从 Bot 可写的仓库配置（fsmonitor、diff.external、filter …）；审批卡「加入白名单」会把 `bash -c …`、`curl …` 缩成裸程序；自定义条目在只读 run 与污点期间仍被豁免。
- 核对结果（claude-agent-acp 0.86.0、claude-agent-sdk 0.3.287 d.ts、Claude Code 2.1.x 二进制字符串）：
  - SDK 的 `sandbox` 只在 `query()` / `session/new` 读取；适配器只把 `applyFlagSettings` 用于模型 / effort / fastMode，ACP 没有中途改沙箱设置或权限规则的入口。
  - 沙箱网络并非不受限：不在 `network.allowedDomains`（我方未配置）里的主机，Claude Code 的代理以 `SandboxNetworkAccess`（ACP kind `other`、`rawInput.host`）逐主机询问宿主，批准后 `addSessionAllowedHost`——本会话内该主机不再询问。
- 决定：
  1. **污点外发控制开着时（默认）由宿主裁决沙箱内命令**：`hostGatesSandboxedExec` → Claude 会话 `autoAllowBashIfSandboxed: false`，每条 Bash 经权限桥；未污点时桥自动放行（`ask` / `workspace` 档的用户感受与 f2b9627 相同，且留下审计），污点期间逐条弹 `egress` 卡。控制关闭时与 f2b9627 一样由 Claude Code 放行。该项进 `_meta` → 会话指纹，开关切换后不复用旧会话。没有选「只在建会话时已污点才关」：污点来源（本 run 的应用工具、邮件、群里别的 Bot、委派继承）都可能在会话中途出现，而 SDK 设置改不了。
  2. 权限桥把 `SandboxNetworkAccess` 识别为联网：污点期间弹 `egress` 卡（覆盖污点出现前已在跑的命令的新连接），否则仍弹卡并写明批准对整个会话有效；只读档拒绝。
  3. **残留风险（不声称已防住）**：本会话里污点出现前批准过的主机，Claude Code 不再询问——污点出现前已在运行的命令连向这些主机时不弹卡（污点出现后发起的命令都会先弹外发卡）；「加载我的个人配置」时用户 Claude 配置的 `allowedDomains` / `WebFetch(domain:…)` 不经宿主；关闭污点控制即回到 f2b9627 行为。
  4. 内置白名单去掉 pnpm / yarn / cargo / rustc / go 探测并在升级时删除旧内置行（同文本自定义行保留）；内置集合由单测钉住形状与精确内容，新增需显式决定。node / npm / python / pip / tsc / eslint / prettier / ruby / php 的 `--version` 保留：它们解析全局程序、打印常量；豁免执行时 PATH 去掉相对项（不会解析到 `node_modules/.bin`），关闭 corepack / go / npm / pip 的网络与更新检查。版本管理器 shim（volta / asdf / pyenv）仍可能按工作目录里的版本文件选版本（volta 可能下载官方 node），不执行项目代码，未处理。
  5. 豁免 git：执行前 `git config --list --show-scope -z` 读仓库级（local / worktree）配置，有会执行程序的项或读取失败（含 git < 2.26）即改为弹卡；另加 `GIT_PAGER=cat`、`GIT_OPTIONAL_LOCKS=0`、`GIT_CONFIG_COUNT`（`core.fsmonitor=false`、`core.pager=cat`，git ≥ 2.31 生效）。**没有**设 `GIT_CONFIG_NOSYSTEM`：系统配置由管理员写、不归 Bot，且 Git for Windows / git-lfs 的系统级 filter 去掉后 `git status` 会给出错误结果；也没有给 diff/log/show 追加 `--no-ext-diff --no-textconv`（改写命令文本；仓库级驱动已由配置检查拦下，全局驱动是用户自己的）。文件工具写 `.git/config`、`.git/hooks/**`、`.git/info/attributes` 需要敏感授权（project 内先看租约）。
  6. `git branch` 只豁免列出；通用 git 危险参数里去掉 `-d/-D/-m/-M`（原先误伤 `git diff -M`、`git log -m`）。
  7. 自定义条目准入规则放在 shared（`allowlistPatternRefusal`），`AllowlistService.add` 与审批卡共用；自定义条目在只读 run 里不执行、污点期间改弹带污点标记的命令卡、不豁免沙箱联网命令的外发卡；外部智能体桥同样（只读档 / 污点期间不算）。
  8. 中途权限卡加 `record` 标记：无人值守自动决定的卡、`egress` 卡、payload 带 `tainted` 的卡在对话里留一行折叠记录（待决时仍只在 dock）；用户在 dock 里处理的普通权限卡维持 ef2a565 的不留痕，回执只在审计 / 台账。「策略自动批准」（MCP auto 策略、持续授权）不建审批行，本来就没有卡，未改。
  9. 新增内置条目在已有安装上默认启用（f2b9627 起）。「新增」标记需要新列或迁移，且设置页白名单组件不在本车道，未做。
- 影响范围：`packages/core/src/agent/external/{permission-bridge,engine,types}.ts`、`providers/claude.ts`、`start.ts`（一行接线）、`permissions/{allowlist,allowlist-match,git-config-risk,approvals}.ts`、`gateway/index.ts`、`sandbox/confirm-executor.ts`、`domain/messages.ts`、`packages/shared/src/{policy/allowlist-pattern,domain/types}.ts`、desktop `features/approvals/*`、`MessageList.svelte`、`zh-CN.ts`（权限 / 白名单文案）。
- 集成时已补改（原先留给其他车道的两处）：设置目录里 Bot 智能体档位的 `ask` 标签改为「编辑前确认（沙箱内命令自动）」，与 `contacts.agentPermissionAsk` 一致；`agent/context/system-prompt.ts` 的确认模式提示改为「命中白名单的命令无需确认（自定义条目在只读任务里仍不会执行，污点期间仍需确认）」。
- 已更新的文档：`docs/design/13-permissions.md`（档位表、白名单、回执、界面）、`10-sandbox.md`、`12-ui-layout.md`、`28-external-agents-acp.md`。
- **集成复审后的补充（2026-10-14）**：
  - 自定义白名单条目按「前缀之后还能接什么」判断：条目必须已经固定了要执行什么（具体脚本或子命令），固定部分不得含加载代码、联网或改配置的参数；只有选项的前缀（`python -u`、`node --no-warnings`、`npm --silent`）和 `-m` / `--import` / `--require` / `--loader` 等一律拒绝。参数决定一切的程序（awk、sed、tar、docker、podman、kubectl、gh、make、man、编辑器、DNS 工具）无论写成什么形式都拒绝；git 的 `config`、`submodule`、`rebase` 和联网子命令（`push` / `fetch` 等）也拒绝，**此前允许的 `git push` 自定义条目不再接受**。卡片默认建议整条命令。
  - 豁免的 git 命令执行前先问 git 要读哪个仓库：git 目录、common 目录和所有 alternates 对象目录都必须通过读权限检查，否则改为普通确认卡；解析失败也退回确认卡。文件工具写 `.git` 指针文件、`commondir`、`worktrees/<n>/gitdir`、`objects/info/alternates`、子模块的 `info/attributes` / config / hooks 需要授权。子模块递归被阻止。
  - 仓库配置检查只看这些只读命令真正会执行的键：`core.fsmonitor`、`diff.external`、diff textconv / command、`filter.*`、`include` / `includeIf`、`core.worktree`、`gpg.program`。去掉了 `core.hooksPath`、`core.editor`、`sequence.editor`、`core.sshCommand`、merge driver、`core.pager` / `pager.*`（husky 等工具会在本地设置 hooksPath，导致每条 `git status` 都弹卡；无终端时不会启动分页器）。检查改为异步 spawn，超时即杀。
  - git 用清洗后 PATH 解析出的绝对路径运行（排除工作区与项目目录），Windows 设置 `NoDefaultCurrentDirectoryInExePath=1`，PowerShell 也用绝对路径启动。豁免命令的 PATH 去掉位于工作区 / 项目里的条目并设置 `VOLTA_BYPASS=1`；pyenv / rbenv / asdf 的垫片只选择已安装版本、不执行项目代码，只做记录不拦截。
  - `git branch` 的参数按 git 自己的规则吃掉取值（`--format -l evil` 在 git 2.34 里会把 `-l` 当作 `--format` 的值并创建分支 `evil`），「只是列出」在取值之后才判定；`git branch -l evil` 是按模式列出，不创建。
  - 折叠记录只在批准项确知仍待决时才隐藏，批准列表上限 200 条之外的旧记录照常显示。
  - **剩余风险**：检查与执行之间，由用户批准的并行沙箱外命令可能改了仓库配置或新增过滤器；已知并记录。

### DEV-029 对话内应用设置合并后审查修复的取舍（D89）

- 状态：已落实
- 阶段：D89 P0 + P1 合并后审查修复（`t/fix-settings`）
- 是否阻塞：否
- 问题与决定：
  1. **过期整表单保存（P0 遗留，§8.3）选三方合并，不选乐观并发版本号**：`settings.update` / `bots.update` 增可选 `base`，core 在写锁里用 `mergeThreeWay` 与最新值合并。设置页与右栏 Profile 都是自动保存，版本号冲突会让每次并发都弹错；三方合并只在两边改了同一字段时需要取舍（以这次保存为准——那是用户刚亲手改的值）。按 id 寻址的数组按条合并。不带 `base` 的调用方保持整份覆盖：右栏以外直接调 `bots.update` 的入口（失败续跑卡、连接授权卡、侧栏对话框、头像）都是「读当前 → 改一处 → 立刻保存」，窗口极短，未改。
  2. **仍由组件调用原 RPC 保存（不经宿主写锁 / CAS）的条目**，审查后逐项核对，它们都不是整表快照提交：
     - `connections.tool-policy`：`apps.connections.setToolPolicy` 同步改一条工具的策略行（不写 settings），策略变严时中断任务；卡片保存的是用户亲手选的档位，无快照可过期。
     - `browser.shared-profiles`：`browserProfiles.create` 在服务里同步读当前列表再追加一条，不会覆盖别处的新建。
     - `group.members`：`groups.addMembers` / `groups.removeMember` 按 Bot 增删（移出是异步级联，不能放进写锁）；卡片改为只提交用户亲手勾 / 不勾的差异（`group-members.ts`），卡片挂着时别处新加的成员不会被移出。原实现按挂载时的成员快照算差异，会把之后加进来的 Bot 移出——这是真问题，已修。
     - 项目两项、`unattended.enable`、环境三项：user-only，保存与风险确认留在组件里，宿主不写。
     - `mcp.servers` **原来是**从渲染层缓存整表提交 `settings.update`（会把并发修改覆盖回去）——改为宿主写入适配器（写锁里读最新列表、CAS、只改 `enabled`，锁外 `mcpRevocationsBetween`）。
  3. **适配器写入的锁外收尾**：`ItemAdapter.write` 仍是同步的，需要 await 的副作用（中断任务、关浏览器页面、收回授权）以 `afterUnlock` 返回，宿主释放写锁后执行；副作用失败只记日志，不把已完成的写入报成失败（与 `bots.update` RPC 原来的行为一致）。
  4. **`environment.allowlist` 状态恒为 `unknown`**：没有能说明「Bot 要的那条命令是否免审批」的状态，`configured` 会让 required 直接放行、核对直接通过。代价：用户点「我已设置好」时无法核对，按用户所说结卡（与渲染层条目相同）。没有给白名单加任何写入路径。
  5. **`bot.skills` 拒绝公共技能**，没有做「按 Bot 覆盖公共技能」：注册表没有这种行，新增它要动技能的数据模型。
  6. **自动核对（`settings.cards.complete{auto}`）只认「变过」**：值不同；值为 null 的概要类条目看概要变了且现在不是未配置 / 部分可用。手动「我已设置好」的核对也加了概要变化这一条（此前值为 null 的条目只能靠 `configured`）。
  7. **`general.language` 改为静态选项**（目录写死 `zh-CN`），core 按它校验；渲染层 `localeOptions` 加语言时同步目录，desktop 单测核对两边一致。
- 影响范围：`packages/shared/src/settings-catalog/{merge,validate,items}.ts`、`rpc/methods.ts`、`domain/types.ts`；`packages/core/src/settings/*`、`rpc/{bindings,settings-bindings}.ts`、`start.ts`（设置目录宿主的装配）；desktop `features/settings-card/*`、`McpSection`、`AppearanceSection`、`GroupSettingsDialog`、`RightPanel` 的保存、`stores/{settings,contacts}`。
- 已更新的文档：`docs/design/38-conversational-settings.md`（§1.4 / §1.5 / §4 / §11）、`todo/conversational-app-setup.md`（§8.2 / §8.3 / §8.6）、`docs/dev/PROGRESS.md`。
- **集成复审后的补充（2026-10-14）**：
  - MCP 编辑框只保存真正改过的字段：编辑开始时记下初始副本，保存时取当前服务、只套用与初始副本不同的字段，`enabled`、`autoApprove`、`toolPolicies` 始终取当前值（编辑框没有这些控件）；编辑期间服务在别处被删除则报错、不重建。长期存在的草稿必须自己记录打开时的快照。
  - 写后收尾：先撤销授权（MCP、连接），再关浏览器页；每一步各自 try/catch，`settle()` 不抛错、返回失败列表由调用方记日志；宿主写入发生后 `afterUnlock` 放在 `finally` 里，失败只记日志、不当作写入失败。
  - 三方合并 `mergeThreeWay` / `mergePatchOnto` 只读写自有键，`__proto__` / `constructor` 当普通键处理。
  - `settings.cards.complete{auto}` 只在卡片要的事做成时关闭：有建议值的卡要求当前值满足建议值；放宽权限的 user-only 卡没有建议值时，只在放宽方向的变化上关闭。**偏保守**：Bot 想收紧一个会放宽权限的条目（例如把污点保护重新打开）时，卡不会自动关闭，用户点「我已设置好」即可。

### DEV-030 UI 新建的群没有群定位与目录：建群后在哪里设置（`0254e1b`）

- 状态：已落实（2026-10-18，随 D92 项目组实施）
- 阶段：新建群聊改版（2026-10-15，`0254e1b`；取代设计 19 / D60 的对话内四问）
- 是否阻塞：否
- 问题：新建群改为主区域顶部点选成员、空回车即 `groups.create` 直接建群（群名为成员名拼接）后，创建时不再收集「本群主要处理什么事务」与工作目录。UI 新建的群 `description` 恒为空，`<conversation_info>` 的「本群主要处理：…」（D60）不会注入，群内 Bot 判断「归不归我」只剩成员名片与群名可依据。目录可在右栏「群详情」的 project 选择器补绑（无创建期引导）；群定位**没有任何编辑入口**，也没有对应的 RPC（`description` 只在 `groups.setup.answer` 里写）。D60 的后端（`groups.setup.*`、orchestrator 四问、`GroupSetupCard`、store 的 `createGroupViaSetup` / `answerGroupSetup` / `cancelGroupSetup`）保留但 UI 不可达。
- 影响范围：群聊响应质量（`<conversation_info>`）、设计 19 / 01 / 08、右栏 `GroupInfo`、core `groups` / `conversations`。
- 可选方案：
  1. 群详情加「群定位」文本框（新增 `groups.update` 一类 RPC 写 `description`），目录继续在群详情绑定 — 改动小、与改名 / 加减成员同处；缺点是用户不一定会去填。
  2. 建群后在群对话里出一张一次性提示卡（定位 + 目录，可跳过），复用 `GroupSetupCard` 的 purpose / project 两步 — 有引导；缺点是又回到部分向导，和「点选即建」的初衷有张力。
  3. 不做，群定位让 Bot 从群名与历史推断，并删除 D60 后端 — 最简；缺点是丢掉已验证有用的群语义，且要删除 D60 的代码路径（`description` 列可保留为空，不需要迁移）。
- 推荐：1（必要时叠加 2 的轻提示）；在决定前保留 D60 后端不删。
- 决定：采纳方案 1 的 D92 形态——「**详情页编辑项目目标**」：`conversations.description` 随 T1a 改名 `goal`（项目目标），经 `projects.update` 在**项目详情页「概览」**编辑（WP1 落 RPC、WP4 落设置目录条目 `project.goal` 与提示词注入、WP7 落详情页编辑器）；非空才注入 `<conversation_info>`。D60 的四问后端已整体删除（方案 3 的删除部分随之完成）。目录绑定同样落详情页「概览」。
- 已更新的文档：`docs/design/41-project-team.md`（§11.3 / §18 / DEV-030 引用）、`docs/design/01-conversation.md`、`docs/design/19-work-path-and-group-setup.md`、`docs/design/08-workdir.md`、`docs/design/12-ui-layout.md`、`docs/design/README.md`（D60 / D92 行）；历史类文档（`docs/dev/phases/P16`、`todo/conversation-work-path.md`）正文不动。

### DEV-031 WP3 的 `forcedTarget`「工作台派发用」前提与代码现实不符

- 状态：已落实
- 阶段：项目组 T1a（WP3，2026-10-17）
- 是否阻塞：否
- 问题：[WP3-routing.md](../../todo/project/WP3-routing.md) §1 流程图、§5 步骤 5 与 §8 陷阱都说 `PendingBatch.forcedTarget` 「保留（工作台派发还在用，只删 `redistribute` 方法）」。代码现实：自 WP1 起 `dispatchWorkbenchMessage` 用**结构化 @**（`mentions: [leadBotId]`，见 todo-service `#dispatch` 的 `leadBotId` 入参）指定目标，`forcedTarget` 在 HEAD 上唯一的入口是被删除的 `groups.redistribute`（group_no_claim 点选重发）。删除 `redistribute` 后，`forcedTarget` 分支在生产代码中已无调用方。
- 影响范围：`packages/core/src/dispatch/project-turn.ts`（`PendingBatch.forcedTarget`、`#dispatch` 首分支）、`dispatchWorkbenchMessage`。
- 处理：按 WP 字面要求**保留** `forcedTarget` 分支（工作台「指定负责 Bot」语义的快路径，行为与结构化 @ 等价），并给 `onUserBatch` 增加可选 `options.forcedTarget` 入参使 WP §5 场景 b（forcedTarget 优先）可测；`dispatchWorkbenchMessage` 维持结构化 @ 路径不变（零行为漂移）。后续若工作台派发要绕开显式 @ 语义，可改传 `forcedTarget`（WP8/WP4 一并评估）。
- 已更新的文档：`todo/project/WP3-routing.md`（实施记录）。

### DEV-032 项目 wiki（WP9）验收自检 rg#1 非空：`enqueueIngest` 的执行者字段与旧 RPC 入参形态同形（D92 T1b）

- 状态：已按 WP 语义收口（自检解读，非代码缺陷）
- 阶段：群聊→项目组 WP9（`feat/project/wp9-wiki-core`）
- 是否阻塞：否
- 问题：WP9 验收清单要求 `rg -n "wikiBotIdInputSchema|storeFor\(botId|botWikiRoot\(deps|botId: input\.botId" packages/core/src/wiki packages/core/src/rpc` 为空，但 WP §2/§3 同时规定 `enqueueIngest({ owner, botId, … })` 保留 `botId` 为**执行者**字段（成员入库记在该成员名下）。该服务层入参（`wiki/service.ts` 的 `botId: input.botId`）与自检模式同形，自检按字面不可能为空。另有两处同形命中均为预期：`wiki/ingest.ts` 的 `resolveSource` 内部 identity（执行者传给 gateway 的自有入参，非旧 RPC 形态残留）、`rpc/bindings.ts` 的 `skills.import`（非 wiki 方法）。
- 影响范围：仅验收自检的解读；`wiki_ingest:${wikiOwnerKey(owner)}:…` 去重键、payload `owner`、RPC `wikiOwnerInputSchema` 均已按新形态落地（自检 rg#2 为空）。
- 处理：自检按「无旧形态残留」解读——rg#1 的三处命中逐一核对为 WP 明文保留的执行者字段或无关方法；`wikiBotIdInputSchema`、`storeFor(botId`、`botWikiRoot(deps` 在 wiki/ 与 rpc/ 下均为零命中。
- 决定：（由人工确认）
- 已更新的文档：`todo/project/WP9-wiki-core.md` §9 实施记录。

### DEV-033 WP4 验收自检 rg#1 无法按字面清零：四处命中均为 WP7/WP8 待办或迁移夹具（D92 T1a）

- 状态：已按 WP 语义收口（自检解读 + 临时处理登记）
- 阶段：群聊→项目组 WP4（`feat/project/migration`）
- 是否阻塞：否
- 问题：WP4 验收清单要求 `rg -n "propose_team|propose_group|BUTLER_TEAM_SIZE|assignee_group_id|listByAssigneeGroup|group_id|group-title|group-members|group-dialog|groups\.delete|isGroup" packages apps` 全空（允许项仅 query-gate 与 items.ts 的 `group:` 分类字段），但四处命中在 WP4 的范围内无法消除：
  1. `GroupSettingsDialog.svelte` 的 `data-settings-anchor="group-title"` / `"group-members"` 与 `anchor-scroll.test.ts` 夹具——该对话框 WP7 才删除；若现在改成 `project-*` 会撞上 `PENDING_DESKTOP_ANCHORS`（覆盖率测试断言「列在 pending 里的锚点确实还不存在」）。
  2. `ApprovalCard.svelte` 的 `approval-butler-group-title` / `-members` testid——WP4 §3.B.4 明文「审批卡只做编译修复」，文案与卡上改负责人的 UI 归 WP8。
  3. `test/fixtures/connectors/linear.tools.json` 的 `isGroup`——Linear 连接器的外部 API 字段（WP0-2 已确立连接器夹具不改的先例）。
  4. `workbench-project.test.ts` 的 0042 迁移夹具——迁移测试必须用旧列名 `assignee_group_id` 造数（与 main 0040 迁移测试同形）。
- 影响范围：仅验收自检的解读；core / shared 源码内旧名（`propose_team`、`proposalType: 'group'`、`assignee_group_id`、`GROUP_MENTION_PREFIX`、`isGroup`、`origin: 'group'` 等）均已清零（rg#2、rg#3 为空）。
- 处理：rg#1 剩余 13 处逐一核对为上述四类；`tool-labels.ts` 的 `propose_team` 键、`group-members.ts` 文件名等渲染层可安全改名处已在本 WP 内一并改掉。
- 决定：（由人工确认）
- 已更新的文档：`todo/project/WP4-prompt-and-integrations.md` §8 实施记录。
### DEV-034 WP5 创建自检 rg 非空：命中的全部是 WP5 §5 明令留下的两个 e2e 旧名文件（D92 T1a）

- 状态：已按 WP 语义收口（自检解读，非代码缺陷）
- 阶段：群聊→项目组 WP5（`feat/project/wp5-ui-create`，2026-10-17）
- 是否阻塞：否
- 问题：WP5 验收清单要求 `rg -n "composingGroup|beginGroupCompose|cancelGroupCompose|commitGroupCompose|GroupComposeBar|group-compose|groupCompose\.|sidebar\.createGroup|start-chat-create-group|WP5 replaces" apps/desktop -g '!node_modules' -g '!**/dist/**' -g '!test/**'` 自检为空，但 rg 的 glob 语义里 `!test/**` 只匹配仓库根下的 `test/**`，排除不了 `apps/desktop/test/e2e/`；而 WP5 §5 又明确规定 `group-compose.spec.ts` 与 `helpers/create-group.ts` 不改、留到 WP8 统一重写。二者叠加使该自检按字面永远非空（现行命中 16 处，全部在这两个文件）。
- 影响范围：仅验收自检的解读；renderer / store / i18n 源码（`apps/desktop/src`）对该模式为零命中，两个 e2e 文件本 WP 未触碰。
- 处理：自检按「`apps/desktop/src` 与其余非 e2e 路径无旧名残留」解读执行；e2e 两个文件的旧名属 WP5 §5 明令保留，WP8 重写时消除。
- 决定：（由人工确认）
- 已更新的文档：`todo/project/WP5-ui-create.md` §9 实施记录。

### DEV-035 WP7 步骤 6 的 `git mv group-members.* → project-members.*` 无从执行：文件已在前序 WP（WP4）改名（D92 T1a）

- 状态：已落实（审查补记）
- 阶段：群聊→项目组 WP7（`feat/project/migration`，`f6c747d`，2026-10-18）
- 是否阻塞：否
- 问题：WP7 §4 步骤 6 要求 `group-members.ts` / `group-members.test.ts` → `project-members.ts` / `project-members.test.ts` 以 `git mv` + 改名完成；但 WP4（`e7013fa`，见 DEV-033 处理段）已把这两个文件改名到位，只剩导出名 `groupMemberPlan` / `GroupMemberPlan` 是旧名，`git mv` 无从执行。
- 影响范围：仅步骤 6 的执行方式；§4 契约的最终命名（`projectMemberPlan` / `ProjectMemberPlan`、文件名、测试断言不变）全部达成。
- 处理：改为独立提交 `f6c747d` 完成**导出名纯改名**（无任何行为改动，符合 README §1.5「纯改名独立提交」）；WP7 §9 实施记录已登记该落地决定，本条补齐 §1.6 要求的 DEVIATIONS 登记。
- 决定：（由人工确认）
- 已更新的文档：`todo/project/WP7-ui-settings-page.md` §9 实施记录（提交列表与偏差段）。

### DEV-036 WP8 步骤 5 表 ① 要求断言路由阶段状态行，但 WP6 落地的可见性条件使该阶段永不显示：随断言修复了组件行为（审查补记）

- 状态：已落实（审查补记）
- 阶段：群聊→项目组 WP8（`feat/project/migration`，`c6b15b6`，2026-10-18）
- 是否阻塞：否
- 问题：WP8 §4 步骤 5 表 ① 要求断言 `project-turn-status` 在路由阶段可见且文案「正在确认由谁回复」；但 WP6 落地的 `ProjectTurnStatusLine` 可见性条件 `phase!=='idle' && (currentBotId!==null || queue.length>0)` 与 WP3 的 `project.turn` 载荷矛盾——路由阶段恰是 `currentBotId=null`、`queue=[]`（`dispatch/project-turn.ts` 载荷构造），状态行在路由阶段永不渲染。属 README §1.6「WP 假设与代码现实不成立」。
- 影响范围：仅该组件的可见性行为；无命名 / 契约 / 后端变化。
- 处理：`c6b15b6` 把条件改为「routing 阶段恒显示；运行阶段至少一个目标（当前或排队）才显示」，e2e 断言按 WP 表落实；WP8 §8 已登记该落地决定，本条补齐 §1.6 要求的 DEVIATIONS 登记。
- 决定：（由人工确认）
- 已更新的文档：`todo/project/WP8-ui-copy-e2e.md` §8 实施记录。

### DEV-037 设计 41 §6.3 的触发段属性 `routed_by` 未实现：路由留痕 = 触发原因 + 段末宿主说明 + 网关 `reason`（审查补记）

- 状态：已落实（审查补记：文档按现状修正，不补实现）
- 阶段：群聊→项目组 WP11 阶段审查（2026-10-18；分歧产生于 WP3 实现）
- 是否阻塞：否
- 问题：设计 41 §6.3（定稿时）写「路由留痕在执行记录里：触发原因 `routed`、`routed_by`、网关的 `reason`」，即 `routed` / `routed_also` 的 `<trigger>` 段带 `routed_by`（负责人 bot id）属性。实现（WP3，`dispatch/project-turn.ts`）的静默路由投递批只带 `{botId, reason}`（`routed_also` 另有段后纯文本 `afterNote`「在你之前，{名字}已经回复…」），触发段**没有**任何负责人属性；全仓无 `routed_by`。WP3 实施记录未登记该取舍，WP11 改写 `docs/dev/04-agent-runtime.md` 触发原因表时照抄了设计里的属性，审查对照代码发现。
- 影响范围：仅文档与审计口径；无契约 / 行为变化。负责人身份实际可从网关那次轻量调用的 run（`trigger_reason='routing_gate'`，其 bot 即负责人）与成员名片推得。
- 处理：不补实现——该属性对模型提示与用户界面均不可见，审计已可推得，后补属性会动 `TriggerBatch` / 触发段形状，收益为零。文档按现状修正：`docs/dev/04-agent-runtime.md` 触发原因表 `routed` / `routed_also` 行「附加属性」改 `—`（顺带补 `bot_mention` 实际带的 `hop`）、提示词段表 7.5 行按实现修正为 `<project_lead_rules>` / `<project_member_rules>`（成员段是 `agent/context/system-prompt.ts` 的函数 `projectMemberRules(leadName)`，不是常量）；`docs/design/41-project-team.md` §6.3 留痕句同步。
- 决定：（由人工确认）
- 已更新的文档：`docs/dev/04-agent-runtime.md`、`docs/design/41-project-team.md`（见「处理」）。

### DEV-038 设计 29 §8.3 的污点外发「逐次确认、只有允许一次」按用户决定放宽：egress 卡提供对话级放行时长（本功能迭代，2026-10-19）

- 状态：已落实
- 阶段：连接应用 P2 后续迭代（用户报告高频确认负担）
- 是否阻塞：否
- 问题：design 29 §8.3 规定污点期间外发「每次确认」、`egress` 卡只有「允许一次 / 拒绝」（`decide()` 把更长时长降为 once；`03-data-model.md` 同口径）。实际使用中重复的外发动作（如反复跑同一条测试命令）逐次弹卡，用户要求增加「始终允许」式的放宽。这与设计的防注入初衷（放行后的命令可能把污点数据带出去）相悖，属安全取舍，不能静默更改。
- 影响范围：`egress` 审批（payload 增 `durations`，`decide()` 接受 `conversation` / bash 的 `command`）、网关 `egressCheck`（出卡前查放行、批准后写放行）、`TaintService`（`egress_allows` 表与 `allowEgress` / `egressAllowed`，`mark` 与对话删除清行）、shared 类型、渲染端 `ApprovalCard` 的 egress 时长选择与文案；迁移 `0043_egress_allow.sql`。带污点标记的 `mcp_tool` / `command` / `git_remote` 卡与无人值守审计口径不变（被放行免卡的调用不再产生 `egress` 审批 / `egress_tainted` 审计）。
- 处理：按用户拍板「两个都要」落实——bash 通道三档（仅这一次 / 本对话内相同命令 / 本对话内一直允许）、其余通道两档；放行按对话计、有效期不超过批准时刻的污点窗口，污点被新的应用读取置位 / 续期时清空放行并重新出卡（一次「一直允许」至多放行一个污点窗口）。安全边界收窄为「用户逐窗口确认」，总开关 `taintGuard` 维持不变。
- 决定：（由人工确认）
- 已更新的文档：`docs/design/29-connected-apps.md` §8.3 后续修订注、`docs/dev/03-data-model.md`（`egress` payload 与 `egress_allows`）、`docs/dev/04-agent-runtime.md`（污点外发段）、`docs/dev/05-testing.md` 用例计数。

### DEV-039 中途权限卡通知改为内存态：不写 messages 表、不进 Bot 上下文（用户决定，2026-10-19）

- 状态：已落实
- 阶段：日常使用反馈（用户发现权限申请记录通知长期留在对话流里，既污染 Bot 预读上下文，切换对话 / 重启后仍然可见）
- 是否阻塞：否
- 问题：与既定设计相悖——ef2a565 与 2026-10-18 前的口径是：中途权限卡（access / unsandboxed / command / git_remote / mcp_tool / agent_tool / egress）的消息行**仍写入** `messages` 表（`record` 折叠记录随对话留痕），且「the message row still feeds the bot's context」（`packages/shared/src/domain/types.ts` 原注释）。用户拍板改为相反的产品决策：这类通知只是用户操作时留在当前界面的内存态提示，不持久化、不进 Bot 取数（listForBot / listShared / around），切换对话或重启应用后自然消失。
- 影响范围：`ApprovalsService.#insertCard`（ephemeral kinds 改走 `MessagesService.appendEphemeralCard`——只推进 `conversations.last_seq`、不发消息行，仍发 `message.created` 事件；`approvals.message_id` 不再回链，approval 行照旧持久化以支撑待确认流与审计）；`MessagesService`（`listVisible` / `isVisibleToUser` / `listForBot` / `listShared` / `around` 全部排除该类卡，旧版本存量的 `record` 行也一并从读取路径消失；`userVisibleFilter` 去掉 record 例外）；`#insertCard` 保持 record 标记计算，渲染端（`chat.svelte.ts` ingest、`transcript-visibility`）无需改动即保持「pending 在 dock、决定后当前会话折叠一行」的会话内行为。
- 处理：按上述落实。设计文档同步改写：`docs/design/12-ui-layout.md` 焦点三、`docs/design/13-permissions.md`（执行回执、无人值守、界面节）、`docs/dev/03-data-model.md` `approvals.message_id` 注释；`packages/shared/src/domain/types.ts` 类型注释与集成测试口径（`approvals.test.ts` 三处、`messages-visible.test.ts`）更新。
- 决定：（由人工确认）
- 已更新的文档：`docs/design/12-ui-layout.md`、`docs/design/13-permissions.md`、`docs/dev/03-data-model.md`。

### DEV-040 项目组进通讯录 + 「从对话列表移除」改为归档（可恢复），物理删除收口到危险区（用户决定，2026-10-21）

- 状态：已落实
- 阶段：日常使用反馈（用户发现应用内创建的项目组不在通讯录里，从对话列表移除时是物理删除——消息、执行记录、附件、workspace 与项目 wiki 目录一并删掉，无法恢复）
- 是否阻塞：否
- 问题：与既定设计相悖——`docs/design/01-conversation.md` 原口径是「删除对话是物理删除」，通讯录只是 `status='active'` 的 Bot 名册，项目组没有独立聚合（就是一行 `conversations`），因此天然不在通讯录里，移除即不可逆。用户拍板改为：项目组也进通讯录；从对话列表移除一律改为归档（软删，可恢复），物理删除只保留在项目详情页「危险区」；单聊同样归档化。
- 影响范围：`conversations` 新增 `archived_at` 列（迁移 0045）；`ConversationsService`（`listVisible` 列表口径、`setArchived` 归档/恢复、`openDirect` 命中已归档直聊时先恢复它——一个 Bot 仍只有一个对话，历史延续）；新增 RPC `conversations.archive / unarchive / all`（`all` = 通讯录名册，含归档会话）；渲染层 `contacts.svelte.ts` 增会话名册与项目组一栏、`ContactsSection.svelte` 改「Bot / 项目组」两栏（含「已从对话列表移除」标记与恢复入口）、侧栏右键改「从对话列表移除」（管家聊天例外：物理删除后即刻重开一个空的）；左栏分组归属与置顶在归档期间保留，恢复后回原位。
- 处理：按上述落实。归档不做任何级联：定时任务、监看与项目 wiki 继续存在（会话只是从列表里消失）；彻底删除仍是 `conversations.delete`，入口在项目详情页「危险区」。
- 决定：（由人工确认）
- 已更新的文档：`docs/design/01-conversation.md`、`docs/design/41-project-team.md`、`docs/dev/03-data-model.md`、`packages/shared/src/settings-catalog/coverage.ts`（`conversations.archive / unarchive` 登记为对象管理动作，不是设置）。

### DEV-041 Pi 1.4.0 升级把 `packages/app-validator` 的 `pi-mcp` 一并升到 1.4.0（超出任务书 §4.1 的四个包清单）

- 状态：已落实
- 阶段：Pi Agent 1.4.0 升级（2026-10-22）
- 是否阻塞：否
- 问题：[todo/pi-1.4-upgrade.md](../../todo/pi-1.4-upgrade.md) §4.1 只要求改 `packages/core/package.json` 的四个 pi 包，并写明「只改这四个依赖」；但该任务的验收标准同时要求 `pnpm-lock.yaml` 中无 `@earendil-works/pi-*@1.0.2` 残留。`packages/app-validator` 另有一条 `@earendil-works/pi-mcp: 1.0.2` 直连依赖，只改 core 会留下 1.0.2 实例，无法同时满足两条要求。
- 影响范围：`packages/app-validator/package.json`（`pi-mcp` 1.0.2 → 1.4.0）与 lockfile；校验器代码只使用 `McpFetch`、`McpClient`、OAuth 低层函数等 1.4.0 仍存在的导出，无代码改动。
- 处理：按验收标准把 app-validator 的 `pi-mcp` 同步到 1.4.0；`pnpm --filter @kepcup/app-validator run typecheck` 通过，全量测试通过。
- 决定：（由人工确认）
- 已更新的文档：`docs/dev/PROGRESS.md`「Pi Agent 1.4.0 升级」。

### DEV-042 Pi 1.4.0 的 `createModels()` identity 保持默认（未声明 KepCup 身份）

- 状态：待决定
- 阶段：Pi Agent 1.4.0 升级（2026-10-22）
- 是否阻塞：否
- 问题：pi-ai 1.4 的 `createModels()` 支持 `identity`（`userAgent` / `attribution`）；不设置时按上游默认以 pi 身份发送 User-Agent / attribution。任务书 §4.7 把它列为可选产品决定，不是升级阻塞项。
- 影响范围：`packages/core/src/agent/models.ts`；只影响模型请求的 User-Agent / attribution，不影响鉴权、路由与功能。
- 可选方案：
  1. 保持默认（当前实现）— 优点：升级范围最小、与上游行为一致；缺点：请求身份显示为 pi，而不是 KepCup。
  2. 显式声明 `identity: { attribution: { name: 'KepCup', url: 'https://kepcup.app' } }`（`userAgent` 是否用 `detailed` 另行决定）— 优点：身份清晰、便于供应商侧识别与审计；缺点：属于产品/隐私口径变更，需要单独评审并补请求头测试。
- 推荐：方案 2 作为后续产品决定；本次升级不扩大范围，保持现状。
- 决定：（由人工填写）
- 已更新的文档：`docs/dev/PROGRESS.md`。

### DEV-043 `wrapPiTool` 未向 pi 的 `read` 传 `ctx.model`：图片 resize / 非视觉提示使用上游 fallback（P2）

- 状态：待决定
- 阶段：Pi Agent 1.4.0 升级（2026-10-22）
- 是否阻塞：否
- 问题：pi-coding-agent 1.4 的 `read` 会使用 `ctx.model.inputLimits` 做图片 resize，并据此决定是否加 `getNonVisionImageNote`；本地 `wrapPiTool` 调用 `def.execute(..., { cwd })` 时没有传 `model`，因此走 fallback resize，非视觉提示可能不触发。任务书 §11.3 明确这不阻塞升级，先记录为 P2。
- 影响范围：`packages/core/src/tools/coding-tools.ts` 的 `WrapOptions` / 工具 `ctx`；当前引擎仍会按模型 `input` 能力决定是否发送 `ToolResult.images`，text-only 模型会收到 `SCREENSHOT_OMITTED_NOTE` 降级说明，功能不回退。
- 可选方案：
  1. 维持现状（fallback resize）— 优点：不改包装层接口；缺点：图片体积限制与非视觉提示不够精确。
  2. 扩展 `WrapOptions` / `PiToolLike.execute` 的 ctx 传入当前 `model`（含 `inputLimits`）— 优点：按模型精确 resize、提示准确；缺点：需要把模型信息从引擎贯通到每个编码工具，改动面扩大，需单独任务验证。
- 推荐：方案 2 作为后续 P2；本轮保持方案 1。
- 决定：（由人工填写）
- 已更新的文档：`docs/dev/PROGRESS.md`。

### DEV-044 本地 SSE 传输把「发送中取消」合并进 fetch signal，中断在途 POST（偏离 pi-mcp 上游）

- 状态：已落实
- 阶段：Pi Agent 1.4.0 升级 P3 加固（2026-10-22）
- 是否阻塞：否
- 问题：pi-mcp 1.4.0 的 `McpTransport.send` 增加可选 `signal`（「发送方不再等待回复时中止；传输不得在其后派发该消息，但不撤销已派发的消息」）。上游 `streamable-http` 传输的实现是：**fetch 只挂共享 `controller.signal`**，per-request `signal` 仅在每次派发（含授权刷新后的重试）前检查 `aborted`，**不中断在途 POST**。KepCup 自带的旧版「HTTP with SSE」传输（`packages/core/src/mcp/sse-transport.ts`，pi-mcp 未内置）把本次 dispatch 的 `signal` 与 `controller.signal` 经 `AbortSignal.any` 合并传给 fetch——取消或 `close()` 都会立刻掐断在途 POST。这是有意偏离：旧协议的响应经共享 SSE 流异步送达（POST 本身只拿 202），被放弃的在途 POST 继续占着连接没有任何收益；合并后 `close()` 也能收掉在途 dispatch。与上游相同点：中断不承诺撤回服务端可能已收到的消息（上层 ledger 按 uncertain 记账），取消只影响本次 dispatch、不关闭 transport（不误触发重连）。预派发检查顺序已对齐上游（连接态先于取消态：closed 优先抛 `McpConnectionClosedError`）。
- 影响范围：`packages/core/src/mcp/sse-transport.ts`（`send` 的 signal 合并与检查顺序，签名改用 pi-mcp 导出的 `McpTransportSendOptions`）、`packages/core/test/unit/sse-transport.test.ts`（in-flight 取消 / close() 中断两腿各有用例）。
- 可选方案：
  1. 维持合并（当前实现）— 优点：取消 / 关闭即时释放连接与资源，close() 收口完整；缺点：与上游 streamable-http 的行为不同，升级 pi-mcp 时需重读差异（代码注释已点名）。
  2. 完全对齐上游（fetch 只挂 controller.signal，signal 仅做派发前检查）— 优点：与上游零差异；缺点：被放弃的 POST 占连接到自然结束，close() 对在途 dispatch 无能为力，旧协议下无收益。
- 推荐：方案 1（当前实现）。
- 决定：（由人工确认）
- 已更新的文档：`docs/dev/PROGRESS.md`（Pi Agent 1.4.0 升级 P3 加固）。

### DEV-045 看板阶段一不登记 `board.cards.reject`

- 状态：已落实
- 阶段：项目看板 P1（D103）
- 是否阻塞：否
- 问题：设计 50 §10 的 RPC 表把 `board.cards.reject { cardId, note }` 标为 P1（退回追问）。阶段文件 [P1-board-skeleton.md](../../todo/project-board/P1-board-skeleton.md) 与 [README §4.2](../../todo/project-board/README.md) 明确它属于 backlog，本次不得加入 schema、`APP_METHODS` 或处理函数。阶段文件更晚、更具体，按其执行。
- 影响范围：`packages/shared/src/rpc/methods.ts` 的 `board.*` 清单不含 `reject`；P3 弹框的「退回追问」仍未接线。
- 可选方案：
  1. 按阶段文件，不定义、不注册 `board.cards.reject` — 优点：与任务书一致，避免半套执行接口；缺点：与设计 50 §10 的表差这一行。
  2. 只加 schema、不注册处理函数 — 优点：契约一次写全；缺点：阶段文件写明不要加。
- 推荐：方案 1（当前实现）。
- 决定：（由人工填写）
- 已更新的文档：`todo/project-board/P1-board-skeleton.md` 实施记录。

### DEV-046 看板事项的变更不广播 `todos.changed`

- 状态：已落实
- 阶段：项目看板 P1（D103）
- 是否阻塞：否
- 问题：设计 50 §10 写「复用 `todos.changed`、`message.created`、`run.status`、审批事件」刷新卡片投影。阶段文件步骤 4 要求看板事项的变更不再广播 `todos.changed`，改发 `board.changed`，避免工作台无意义重拉。阶段文件更晚、更具体。
- 影响范围：`TodoService.#changed`。存在 `board_cards` 行时发布 `board.changed`（`projectId` + `cardId` + `columnId`），不发布 `todos.changed`。`purge` 在删除前记下位置，避免侧表被外键带走后误发 `todos.changed`。`reconcile` 仍扫描看板事项；若它改了行，同样只发 `board.changed`。
- 可选方案：
  1. 只发 `board.changed`（当前实现）— 优点：工作台列表不因看板编辑重拉；缺点：设计 50 里「复用 todos.changed 刷新卡片」要等渲染层改订 `board.changed`（P1 渲染层尚未做）。
  2. 两种事件都发 — 优点：贴着设计 50 的「复用」一句；缺点：违反阶段步骤 4，工作台会空跑一次重拉。
- 推荐：方案 1（当前实现）。
- 决定：（由人工填写）
- 已更新的文档：`todo/project-board/P1-board-skeleton.md` 实施记录。

### DEV-047 看板排期不随移交带走，但移交本身不清空执行成员

- 状态：已落实
- 阶段：项目看板 P2（D103）
- 是否阻塞：否
- 问题：设计 50 §6.6 与 P2 B8 要求看板事项不随 D88 移交带走，被移交 Bot 的卡片按「执行成员离开」处理。`ScheduleAdapter` 只能决定一条排期移不移：它可以跳过带 `board_cards` 的事项，不能在盘点或套用时改事项的指派。移交完成后该 Bot 仍是项目成员，并没有离开。
- 影响范围：`handover/adapters/schedule.ts` 的 `inventory` / `validate` / `apply`。看板排期不出现在移交清单里，套用时拒绝。执行成员被移出项目或 Bot 被删除时，`#dropExecutor` 才清空指派、回草案、只读会话、取消排期。
- 可选方案：
  1. 适配器只跳过排期，离开语义留给移出成员 / 删除 Bot（当前实现）— 优点：不在资产盘点里做副作用，Bot 还在项目里时卡片仍可执行；缺点：只做移交、不删除 Bot 时，卡片仍指派给原执行成员。
  2. 移交结算时把该 Bot 的看板卡片一律按离开处理 — 优点：贴着「执行成员离开」的字面；缺点：Bot 仍是成员，卡片却变成无人执行，和「移交不自动删除 Bot」冲突。
- 推荐：方案 1。
- 决定：方案 1，并钉住移交后的卡片终态。看板排期不进移交清单，`validate` / `apply` 拒绝，**也不取消**。移交不把该 Bot 移出项目组，所以不能走 `#dropExecutor`：那会写「执行成员已移出项目组」或「执行成员已删除」，等于假装成员已经离开。移交结束后卡片仍指派给原执行成员，状态仍是 `scheduled`，`blocked_reason` 为空，卡片对话保持可写，排期仍挂在这条卡片对话上、`bot_id` 仍是该 Bot。这样「不随移交带走」和「Bot 还在项目里、仍执行这张卡」是同一件事，不会出现「排期没了、人还在、也没有原因」的半截卡片。真正清空指派仍只发生在移出成员和删除 Bot。
- 已更新的文档：`todo/project-board/P2-card-conversation.md` 实施记录。

### DEV-048 `mcpServerSourceSchema` 改联合后，`McpbInstaller` 三个私有/公共方法签名收窄到 mcpb 分支

- 状态：已落实
- 阶段：插件系统 P0a-1（D104）
- 是否阻塞：否
- 问题：P0a-1 任务书步骤 2.3 把 `mcpServerSourceSchema` 从单一 `kind:'mcpb'` 对象改为 `mcpb | plugin` 判别联合，并称「读 `kind === 'mcpb'` 的原有逻辑收窄后仍成立（不改 install.ts）」。核对发现 `McpbInstaller.verify(source: McpServerSource)`、`#releasePackage(source)`、`#audit(…, source, …)` 直接在整个联合类型上取 `name` / `version` / `sha256`（未先判 `kind`），联合化后 typecheck 报 9 个 TS2339/TS2345——「不改 install.ts」的前提在这三处不成立。
- 影响范围：`packages/core/src/apps/mcpb/install.ts`（仅类型层：新增 `type McpbPackageSource = Extract<McpServerSource, { kind: 'mcpb' }>`，`verify` / `#releasePackage` / `#audit` 参数与 `#installSnapshot` 里的局部 `source` 改用它）；行为零改动（三个方法的调用方本就都已先判 `kind === 'mcpb'`）。`McpbInstaller` 面向插件来源的完整改造仍在 P0a-2。
- 可选方案：
  1. 方法签名收窄到 mcpb 分支（当前实现）— 优点：最小、语义精确（该 installer 今天只管 mcpb 来源）；缺点：P0a-2 改造时要把 plugin 来源引入新的卸载 / 释放路径，届时再放宽。
  2. 在方法体里运行时判 `source.kind !== 'mcpb'` 提前返回 — 优点：签名不动；缺点：把「类型上不可能」变成死分支，掩盖联合的语义。
- 推荐：方案 1。
- 决定：方案 1。该 installer 今天只服务 mcpb 来源，签名收窄比运行时死分支诚实；plugin 来源的卸载/释放路径由 P0a-2 的 `PluginProjector` 引入，届时按各自语义实现，不回填这里。
- 已更新的文档：`todo/plugin-system/P0a-1-foundation.md` 实施记录。

### DEV-049 任务书称「`satisfiesRange` 不支持的写法会返回 false」，实际实现是忽略未知子句（返回 true）

- 状态：已登记（审查阶段发现，P0a-1 实现本身无需改动）
- 阶段：插件系统 P0a-1（D104）
- 是否阻塞：否
- 问题：P0a-1 步骤 6 写「`range` 含 `satisfiesRange` 不支持的写法时它会返回 false，这是预期（按不兼容处理）」。核对 `packages/core/src/apps/mcpb/manifest.ts` 的实际实现：未知子句形状走 `continue`（「unknown clause shape: ignore」），整串都是未知子句时返回 `true`（按兼容放行），与任务书的描述相反。
- 影响范围：`packages/core/src/plugins/manifest-loader.ts` 的 `checkPluginCompatibility` 按任务书的可操作指令直接复用 `satisfiesRange`（与 MCPB 兼容检查同一实现，不允许另写一份），因此未知写法的 `engines.kepcup`（如 `latest`、`||`）会被当作满足而不是不兼容。这是既有共享助手的语义，本阶段不改它。
- 可选方案：
  1. 保持复用 `satisfiesRange`（当前实现）— 优点：与 MCPB 同一语义、零重复实现；缺点：畸形 range 偏向放行，但清单 schema 已把 `engines.kepcup` 限为 1–100 字符字符串，畸形写法的实际风险低。
  2. 在 `manifest-loader.ts` 里加一层「未知子句视为不兼容」的预判 — 优点：更保守；缺点：与 `satisfiesRange` 语义分叉，两处规则会漂移。
- 推荐：方案 1。
- 决定：方案 1。兼容性判断全仓只有 `satisfiesRange` 一份实现，MCPB 与插件共用同一语义；清单 schema 已限 `engines.kepcup` 长度，畸形 range 偏向放行的风险可接受，不为其造第二份会漂移的预判。
- 已更新的文档：`todo/plugin-system/P0a-1-foundation.md` 实施记录。

### DEV-050 `withRemoteSource` 包住进程内 `core.rpc.call` 不能让 handler 看到远程来源（MessagePort 不传播 AsyncLocalStorage）

- 状态：已落实
- 阶段：插件系统 P0a-2（D104）
- 是否阻塞：否
- 问题：P0a-2 步骤 11 的集成测试写「经 `withRemoteSource('dev_x', …)` 调 `plugins.inspect` 的 file 来源 → `INVALID_INPUT`」。核对 RPC 链路：测试里的 `core.rpc.call` 走 `createRpcChannel` 的 Node MessagePort（`create-core.ts` 的 `nodePortToTransport`），handler 在端口事件的宏任务里执行——AsyncLocalStorage 不跨 MessagePort 传播，测试侧包 `withRemoteSource` 到不了 `assertLocalSource` 的 `currentRemoteSource()` 读点（真实远程端点的来源标记是 `remote/hub.ts` 在 handler 外层包的，链路成立；只是进程内 rpc 通道不经过它）。
- 影响范围：仅测试（`packages/core/test/integration/plugins.test.ts`）：改为取 `bindPluginsMethods(core.services)` 的 `plugins.inspect` handler，按 hub 的方式 `withRemoteSource('dev_x', () => spec.handle(input))` 调用断言 `INVALID_INPUT`，并补同 handler 无远程来源时正常返回的对照。生产行为零改动。
- 可选方案：
  1. 按 hub 的调用形状直接测绑定 handler（当前实现）— 优点：不引入整套 remote hub 夹具就能覆盖 `assertLocalSource` 的两个分支；缺点：没有走过 hub 的包装点，依赖 hub 的包装（`remote/hub.ts:576`）保持不变。
  2. 起 fake relay + 远程端点全套夹具走真实 hub — 优点：链路最真；缺点：`remote-relay` e2e 已覆盖 hub 包装本身，这里再搭一套只为一个断言，成本不成比例。
- 推荐：方案 1。
- 决定：方案 1。按 hub 的真实调用形状（`withRemoteSource` 包 `spec.handle`）测绑定 handler，准确覆盖 `assertLocalSource` 两个分支；hub 包装点本身由 `remote-relay` e2e 守住，不为单个断言搭整套远程夹具。
- 已更新的文档：`todo/plugin-system/P0a-2-projection.md` 实施记录。

### DEV-051 `chats.errorCode.PLUGIN_*` 四条已在 P0a-1 登记，P0a-3 步骤 8 要求的「追加到块末尾」位置不可用

- 状态：已落实
- 阶段：插件系统 P0a-3（D104）
- 是否阻塞：否
- 问题：P0a-3 步骤 8 写「`chats.errorCode.PLUGIN_*` 四条：放在各自 `chats.errorCode.*` 块的末尾」。核对现实：P0a-1 已经把这四条加进了两个语言文件（紧随 `BOARD_*` 组之后，`git log -S` 定位到 2a5853c3），且 `locales.test.ts` 强制两份词典键集合与顺序一致、对象字面量不允许重复键——再按任务书追加到 `chats.errorCode.*` 块末尾（`MAIL_PROVIDER_UNAVAILABLE` 之后）会产生重复键，typecheck 直接失败。
- 影响范围：仅 `apps/desktop/src/renderer/src/lib/i18n/locales/{zh-CN,en-US}.ts`：保留 P0a-1 的键位置（紧跟 `BOARD_LOCKED` 之后），把四条文案按 P0a-3 步骤 8 的文案表逐条改写（zh 与 en 同步、占位符一致，本组无占位符）。无代码路径受影响。
- 可选方案：
  1. 保留既有位置、只更新文案（当前实现）— 优点：不产生重复键，键序在两份文件里仍然一致；缺点：与任务书「放在块末尾」的字面位置不符。
  2. 把四条从块首移到块末尾 — 优点：贴合任务书字面；缺点：纯位置挪动要同时改两份文件并重跑校验，收益为零。
- 推荐：方案 1。
- 决定：方案 1。键位置以先落地的 P0a-1 为准（紧跟 `BOARD_*` 组），P0a-3 只改文案；`locales.test.ts` 强制两份词典键集合与顺序一致，纯位置挪动零收益还引入重复键风险。
- 已更新的文档：`todo/plugin-system/P0a-3-ui.md` 实施记录。

### DEV-052 步骤 9 称「其余规格不涉及」，但 `plugins.spec.ts` 的 `plugins-empty` 断言因 `plugins.list` 新增内置条目而失效

- 状态：已落实
- 阶段：插件系统 P0b（D104）
- 是否阻塞：否
- 问题：P0b 步骤 9 的 e2e 表只列 `skill-market` / `extension-center` / `connect-abort` 三份规格，并写「其余规格不涉及」。但同一任务书 §1 明确 `plugins.list` 「多出两条只读的内置插件」，于是 P0a-3 的 `plugins.spec.ts` 里两处「卸载后 / 安装前 `plugins-empty` 空态可见」的断言在仓库检出（未设 `KEPCUP_BUILTIN_PLUGINS`，向上查找命中真实随包资源）下失败——列表里恒有 2 张内置卡片，全列表空态不再出现。
- 影响范围：仅 `apps/desktop/test/e2e/plugins.spec.ts` 的 `launch()`：把 `KEPCUP_BUILTIN_PLUGINS` 指向 home 下一个空目录（与任务书给其它规格「env 指向临时目录」同一手法），全部既有断言原样保留。内置插件在「已安装」页签的展示由集成测试（`integration/plugins.test.ts` 新增用例）覆盖。
- 可选方案：
  1. 该规格指向空内置目录（当前实现）— 优点：规格继续只测本地插件生命周期，断言零改动；缺点：e2e 不再顺带覆盖「内置卡片在已安装页签出现」。
  2. 改写空态断言为「内置卡片恒在」— 优点：多一层 UI 覆盖；缺点：本规格断言语义被稀释，且内置展示另有集成测试。
- 推荐：方案 1。
- 决定：方案 1。该规格继续只测本地插件生命周期，空目录 env 让既有断言原样保留；内置卡片在「已安装」页签的出现由集成测试覆盖，不为顺带覆盖稀释断言语义。
- 已更新的文档：`todo/plugin-system/P0b-builtin.md` 实施记录。

### DEV-053 市场索引不含 `manifestDigest`；`summary.icon` 改为内联 data URI；详情页不拉取 README（设计 51 §6.1 / §9）

- 状态：已决定（2026-10-29 修订图标部分）
- 阶段：插件系统 P1-1（D104）
- 是否阻塞：否
- 问题：设计 51 §6.1 的索引条目含 `manifestDigest` 与 `summary.icon`，§9 的详情页按 digest 校验后拉取富文本（README）。这两处依赖额外的 RPC、体积上限与 Markdown 渲染的 XSS 评审，P1-1 阶段没有真实市场内容，做出来无法验收。
- 影响范围：`packages/shared/src/domain/plugin-index.ts` 的 `pluginIndexEntrySchema` 含 id / version / tier / sha256 / size / downloadUrl / engines / platforms / categories / capabilitySummary / summary(name, description, author, **icon**) / updatedAt；**`summary.icon` 是签名脚本从包内读取的内联 data URI（原始图标 ≤64 KiB）**，不是远程 URL，市场卡片不发起任何图片请求。`manifestDigest` 与 README 拉取仍不做；详情页（P1-3）展示索引 `summary` + 同意面板。缺图标 / 图标不可用时 `summary.icon` 为 null，市场卡片回落宿主默认图标。
- 可选方案：
  1. 图标随签名索引内联（当前实现）— 优点：一次验签索引即可离线渲染全部市场卡片，不新增网络面 / SSRF / 缓存 / XSS 评审；图标与包内文件同源（签名时读取）；缺点：索引体积随图标增长，故设 64 KiB/图标上限。
  2. 索引只带图标 URL，客户端按需下载 — 优点：索引体积小；缺点：新增远程抓取与缓存、图片主机 SSRF / 体积 / 重定向策略，P1-1 无法验收。
  3. `manifestDigest` / README 富文本仍按设计以后另立。
- 推荐：方案 1 + 方案 3。
- 决定：图标采用方案 1（2026-10-29，市场卡片必须显示插件自有图标）；`manifestDigest` 与 README 拉取仍按原任务书推迟。
- 已更新的文档：`docs/design/51-plugin-system.md` §3 / §6.1、`docs/guides/write-a-plugin.md` §2.4 / §7、`plugins/README.md`、`todo/plugin-system/P1-1-marketplace-core.md` 实施记录。

### DEV-054 市场同步的定时开关 `pluginAutoCheckUpdates` 只控制定时拉取（设计 51 §6.3）

- 状态：已决定
- 阶段：插件系统 P1-1（D104）
- 是否阻塞：否
- 问题：设计 51 §6.3 写 `pluginAutoCheckUpdates`「只控制检查」，未定义手动路径是否也受限。P1-1 任务书明确：只控制**定时**拉取（`start()` 的定时循环每次 tick 前问一次开关），手动 `refresh` RPC / 打开市场页（`plugins.marketplace.list` 的补拉）仍联网——与 `DirectorySync` 的 `enabled`（同时封 sync / entries / status）不同。
- 影响范围：`packages/core/src/plugins/marketplace-sync.ts` 自己实现定时循环（tick 前检查 `enabled()`，跳过拉取但保持循环，开关翻转立即生效）；`enabled` 不传给内层 `SignedIndexSync`，所以 `sync()` / `entries()` / `status()` 不受开关影响。`marketplace-sync.test.ts` 与 `plugins-marketplace.test.ts` 各有一条行为测试。
- 可选方案：
  1. 只控定时（当前实现）— 优点：关闭自动检查后市场页仍可用、手动刷新仍能拿到新索引；缺点：与 DirectorySync 语义不同（已写清并测试）。
  2. 照 DirectorySync 全关 — 优点：两条通道语义一致；缺点：开关会顺手关掉市场页数据来源，超出「只控制检查」的意图。
- 推荐：方案 1。
- 决定：按任务书（todo/plugin-system/P1-1-marketplace-core.md §6 第 2 条、步骤 3.2）。
- 已更新的文档：`todo/plugin-system/P1-1-marketplace-core.md` 实施记录。

### DEV-055 `pluginMarketplaceUrl` / `pluginMarketplacePublicKey` 两个 schema 定在 `domain/types.ts` 而非 `plugin-index.ts`（plain node 引 shared dist 踩模块环 TDZ）

- 状态：已落实
- 阶段：插件系统 P1-1（D104）
- 是否阻塞：否
- 问题：任务书 2.2 把 `pluginMarketplaceUrlSchema` / `pluginMarketplacePublicKeySchema` 与设置键一起写在 `plugin-index.ts` 一带，`settingsSchema`（`domain/types.ts`）引用它们。实测发现 `types.ts → plugin-index.ts` 这条 import 边把 dist 的模块图连成环：`types → plugin-index → plugins → plugin-manifest → connector-catalog → types`——plain node 直接 `import('@kepcup/shared')`（签名脚本的 `loadShared()` 就这么干）时 connector-catalog 顶层读 `mcpToolRiskSchema` 踩 TDZ（`Cannot access 'mcpToolRiskSchema' before initialization`），CLI 冒烟失败；vitest（走源码图）不复现。
- 影响范围：仅这两个 schema（与 `isHttpsMarketplaceUrl` 纯函数）挪进 `domain/types.ts`（紧邻 `settingsSchema`，只依赖 zod）；`plugin-index.ts` 不再含设置键；`rpc/methods.ts` 改从 `domain/types.js` 取。契约形状零变化（`packages/shared/test/unit/plugin-index.test.ts`、`settings-merge-validate.test.ts` 原样通过）。
- 可选方案：
  1. schema 定在 types.ts（当前实现）— 优点：环消失，plain node / 签名脚本恢复可用；缺点：市场设置键的 schema 与索引契约不同文件。
  2. 断开 types.ts 的其它边（如 connectorNameSchema 从 plugin-manifest 挪走）— 优点：plugin-index 保持任务书位置；缺点：动的是 P0a-1 已交付的既有契约文件，影响面更大。
- 推荐：方案 1。
- 决定：方案 1。plain node（签名脚本 `loadShared()`）踩 TDZ 是实际故障，环必须断；两个 schema 挪到 `types.ts` 只依赖 zod，契约形状零变化，市场设置键与索引契约分处两文件是可接受代价。
- 已更新的文档：`todo/plugin-system/P1-1-marketplace-core.md` 实施记录。

### DEV-056 `sanitizeDisplayText` 不剥离尖括号，与 P1-3 步骤 2.5 的清洗描述不符

- 状态：已登记（P1-3 实现按真实行为测试）
- 阶段：插件系统 P1-3（D104）
- 是否阻塞：否
- 问题：任务书步骤 2.5 写 `reason` 清洗后「控制 / 零宽 / 尖括号被去掉」，但全仓共享助手 `sanitizeDisplayText` 只处理控制字符、双向 / 零宽字符与空白折叠，不移除 `<` / `>`。`PluginInstallRequests.request` 按要求复用该助手，因此尖括号会保留。
- 影响范围：`packages/core/src/plugins/install-requests.ts` 保持复用共享助手；`packages/core/test/unit/plugin-install-requests.test.ts` 按真实行为断言。确认卡（`ConfirmPluginInstallBody.svelte`）把 `reason` 当纯文本插值，不解析 HTML / Markdown，尖括号没有注入风险。
- 可选方案：
  1. 保持共享助手语义、渲染端纯文本展示（当前实现）— 优点：清洗规则全仓一致；缺点：与任务书描述有一处出入（已在测试与实施记录写明）。
  2. 在 `install-requests.ts` 额外剥离尖括号 — 优点：贴合任务书字面；缺点：与共享助手语义分叉，其他展示名场景仍保留尖括号。
- 推荐：方案 1。
- 决定：方案 1（P1-3 实施记录 §6「自行判断点」）。
- 已更新的文档：`todo/plugin-system/P1-3-marketplace-ui-bot.md` §6。

### DEV-057 市场索引条目的 `downloadUrl` 强制 https，e2e 测试市场只能走回环 http

- 状态：已落实
- 阶段：插件系统 P1-3（D104）
- 是否阻塞：否
- 问题：步骤 1 的 `KEPCUP_TEST_PLUGIN_MARKET` 用本地 HTTP 服务托管 `index.json` / `.sig` / `.kepcup`，并只要求放行 `MarketplaceSync.download()` 的 URL 守卫。实测发现共享的 `pluginIndexEntrySchema.downloadUrl` 是 https-only：用回环 http 的条目会在 `MarketplaceSync.#parseEntries` 被逐条丢弃，市场页显示空态（e2e 首轮失败即此原因）。
- 影响范围：`packages/core/src/plugins/marketplace-sync.ts` 增加 `#parseEntry` 的测试缝例外——仅当 `testLoopbackHosts` 非空、且原始 `downloadUrl` 是该白名单里的 `http:` 主机时，用一个占位 https URL 过 schema，再换回原地址；真正的下载守卫 `#downloadUrlAllowed` 仍会再检查一次。`testLoopbackHosts` 只由 `KEPCUP_TEST_PLUGIN_MARKET`（测试钩子构建 + `NODE_ENV=test`）注入；普通构建里白名单恒为空、该分支恒不生效，共享契约保持 https-only。
- 可选方案：
  1. 在市场同步层做测试缝例外（当前实现）— 优点：生产契约不变，测试市场可用；缺点：多一条只在测试构建存在的解析分支。
  2. 放宽 `pluginIndexEntrySchema` 接受回环 http — 优点：无需例外；缺点：削弱共享契约，生产构建也会接受非 https 的签名索引条目。
- 推荐：方案 1。
- 决定：方案 1。
- 已更新的文档：`todo/plugin-system/P1-3-marketplace-ui-bot.md` §6；`docs/dev/PROGRESS.md` 插件系统 P1 行。

### DEV-058 `plugin.mcpb-package` 同时接受 `dxt_version`，任务书只写了 `manifest_version`

- 状态：已落实
- 阶段：插件系统 P2（D104）
- 是否阻塞：否
- 问题：P2 步骤 4 要求内嵌 `.mcpb` 的 `manifest_version` 必须在 0.1 / 0.2 / 0.3。core 的 `parseMcpbManifest` 对旧 MCPB 还接受 `dxt_version` 作为同一字段的回退；校验器若只认 `manifest_version`，会把 KepCup 安装管线实际接受的旧包判为 error，出现「validate 拒绝、安装却成功」的分叉。
- 影响范围：`packages/app-validator/src/plugin/validate.ts` 的版本读取为 `manifest_version ?? dxt_version`，集合仍是 0.1 / 0.2 / 0.3；其余入口/版本检查不变。
- 可选方案：
  1. 与 core 对齐接受 `dxt_version`（当前实现）— 优点：校验器与安装器结论一致；缺点：与任务书字面有一处出入。
  2. 严格只认 `manifest_version` — 优点：贴合任务书；缺点：旧包被校验器误报，和安装管线不一致。
- 推荐：方案 1。
- 决定：方案 1（P2 实施记录 §6「自行判断点」）。
- 已更新的文档：`todo/plugin-system/P2-ecosystem.md` §6。

### DEV-059 服务端集成测试的远程来源守卫用 `withRemoteSource` 替代真实 `/ws` viewer

- 状态：已落实
- 阶段：插件系统 P2（D104）
- 是否阻塞：否
- 问题：P2 步骤 7.5 要求「经远程端点（`/ws` viewer）调同样的 `file` 来源仍被拒」。真实 viewer 需要完整的配对握手、codec 与 hello 自举；同一测试文件已有这套链路，但把「admin 安装」与「远程守卫」塞进同一条握手会显著拉长用例，且守卫本身由 `RemoteHub` 用 `withRemoteSource` 包裹每个 `spec.handle`（core 的 `plugins.test.ts` 已有同口径回归）。
- 影响范围：`apps/server/test/server-integration.test.ts` 在 admin 安装后用 `withRemoteSource('dev_integration', () => inspect.handle({ source }))` 断言 `INVALID_INPUT`；没有改动生产代码或远程守卫。
- 可选方案：
  1. 直接用 `withRemoteSource`（当前实现）— 优点：准确覆盖 `currentRemoteSource()` 判定，测试稳定且快；缺点：没有经过真实 WS 帧。
  2. 新起一套 viewer 握手再发 `plugins.inspect` RPC — 优点：端到端更完整；缺点：重复配对样板、测试时长与 flake 面变大。
- 推荐：方案 1。
- 决定：方案 1（P2 实施记录 §6）。
- 已更新的文档：`todo/plugin-system/P2-ecosystem.md` §6。

### DEV-060 `kepcup-app pack` 校验的是打包后的归档，不再先对原目录跑 validate

- 状态：已落实
- 阶段：插件系统 P2（D104）审查修复
- 是否阻塞：否
- 问题：P2 步骤 5 的 `pack` 写法是「① `validatePlugin(dir)` 有 error 中止 → ② 按排除规则收集 → ③ 写包 → ⑥ 读回自检」。① 对**原目录**整树校验，排除规则在它之后才生效：跑过 `npm install` 的开发目录（`node_modules` 里有符号链接、常常超过 20000 条目）在 ① 就被 `plugin.files-path` / `plugin.files-limits` 拒绝，`.kepcup-ignore` 与内置排除形同虚设，而产物本身是合规的。
- 影响范围：`packages/app-validator/src/plugin/pack.ts`。新顺序：收集（排除规则、符号链接即错）→ `buildZipBuffer` → 写到临时 `.kepcup` → `validatePlugin(临时归档, { displayTarget: dir })` → 零 error 才写 `--out`。校验对象与安装器看到的字节完全一致，失败时不会留下产物；`validate <dir>` 本身不变（仍同「从文件夹安装」规则，不排除任何路径）。
- 可选方案：
  1. 校验打包后的归档（当前实现）— 优点：校验即交付物、只跑一遍、不产出无效文件；缺点：与任务书步骤顺序不同。
  2. 给 `validatePlugin` 加排除参数，仍先校验原目录 — 优点：改动小；缺点：两次校验、校验视图与产物仍可能不一致（排除目录里的符号链接等）。
- 推荐：方案 1。
- 决定：方案 1。
- 已更新的文档：`packages/app-validator/README.md`、`docs/guides/write-a-plugin.md`、`todo/plugin-system/P2-ecosystem.md` §6。

### DEV-061 headless `plugin install` 对权限扩大的更新随确认带上 `acknowledgeDiff`

- 状态：已落实
- 阶段：插件系统 P2（D104）审查修复
- 是否阻塞：否
- 问题：P2 步骤 7.4 的 CLI 流程没有提到 `acknowledgeDiff`；P1-2 合入后本地同 id 重装 / 更新在权限扩大且未确认时被 core 以 `INVALID_INPUT` 拒绝。headless 的本地安装只有这条 CLI（设计 51 §6.2），于是「插件加了一个连接器主机再重装」成了死路。
- 影响范围：`apps/server/src/cli.ts`。摘要已逐项列出新增权限；交互确认时提示语改为「此次更新新增了上述权限，继续安装？」，`--yes` 时打印一行提醒；随安装发送 `acknowledgeDiff: info.update?.permissionsExpanded === true`。与桌面端「勾选差异」等价（Q7「权限扩大再同意」的同意动作就是这次确认）。
- 可选方案：
  1. 确认即同意（当前实现）— 优点：脚本化更新不需要新旗标，摘要已给出知情前提；缺点：`--yes` 下没有第二道门。
  2. 新增 `--ack-diff` 旗标 — 优点：显式；缺点：自动化更新必然要加这个旗标，否则在无人值守时失败。
- 推荐：方案 1。
- 决定：方案 1。
- 已更新的文档：`apps/server/README.md`、`todo/plugin-system/P2-ecosystem.md` §6。

### DEV-062 更新路径的必填 `user_config` 判定接受字段默认值（与首装一致）

- 状态：已落实
- 阶段：插件系统 P1-2（D104）审查修复
- 是否阻塞：否
- 问题：首装的 `validateUserConfig` 把 `input[key] ?? field.default` 为空才算缺失；更新路径的 `PluginRegistry.#prevalidateUpdateUserConfig` 只看提交值与已存密钥，不看 `default`。新版本新增一个「必填但带默认值」的字段时，桌面端恰好因表单预填默认值而通过，而 CLI / `updateAll` 这类不预填的调用方会被拒；两条路径对同一清单给出不同结论。
- 影响范围：`packages/core/src/plugins/registry.ts`（`#prevalidateUpdateUserConfig` 改为 `provided[key] ?? field.default` 为空才缺失）；`apps/server/src/plugin-cli.ts` 的 `missingRequiredUserConfig` 在 `info.update !== null` 时对必填敏感字段留空不报缺（core 保留已存密钥，与渲染端 `missingRequired(fields, form, updating)` 同规则）。
- 可选方案：
  1. core 统一两条路径 + CLI 跟随渲染端规则（当前实现）。
  2. 只改 CLI 文案提示「重装可能要重传 --config」— 不解决根因。
- 推荐：方案 1。
- 决定：方案 1。
- 已更新的文档：`todo/plugin-system/P2-ecosystem.md` §6（集成测试 `plugins-update.test.ts` 新增用例）。

### DEV-063 插件 secrets 键采用转义前缀式（任务书字面格式进不了 secrets 字符集）

- 状态：已落实
- 阶段：插件平台 P1（D105）审查修复
- 是否阻塞：否
- 问题：README §4.1/§2.2 把插件敏感值的 secrets 键写为字面 `{pluginId}:{instanceId|'config'}:{fieldKey}`，但 `SecretsService` 的名字字符集是 `[a-z0-9:_-]{1,128}`，不含插件 id 必然携带的 `/` 与 `.`——字面格式不可实现。首版实现的 `_`→`__`、`.`→`_` 转义还有歧义（`x._y` 与 `x_.y` 编码相同，独立审查 P0-2）。
- 影响范围：`packages/core/src/plugins/instances.ts` 的 `pluginSecretScope` / `pluginConfigSecretName` / `pluginInstanceSecretName`。
- 可选方案：
  1. 前缀 + 无歧义转义：`plugin:{id 经 _`→`_u、.→`_d、/→`_s}`，配置键 `…:config:{key}`、实例键 `…:instance:{pliId}:{key}`；输出中每个 `_` 必后跟转义字符，解码确定（当前实现，附单射性测试）。
  2. 对 pluginId 做 sha256 截断——无碰撞但不可读、不可 grep。
- 推荐：方案 1（可读、可注入、可前缀扫描枚举）。
- 决定：方案 1；另在键名构造处预检 128 上限（pluginId 允许 200 字符，超长在落任何领域数据**之前**以 INVALID_INPUT 拒绝）。

### DEV-064 `plugins.instances.create` 入参增加可选 `kind`（任务书只写 `{ pluginId, values }`）

- 状态：已落实
- 阶段：插件平台 P1（D105）
- 是否阻塞：否
- 问题：README §4.1 固定 create 入参为 `{ pluginId, values }`，但清单 `instances` 允许声明多个实例能力类型（上限 4）；多类型插件创建实例时必须能指定类型，否则无法区分。
- 影响范围：`packages/shared/src/domain/plugins.ts`（`pluginsInstancesCreateInputSchema` 增 `kind?: PluginInstanceKind`，加性变更）；`packages/core/src/plugins/instances.ts`（缺省 = 唯一声明类型；多类型且未指定 → INVALID_INPUT；指定值必须 ∈ 声明集合）。
- 可选方案：
  1. 可选 `kind` 入参（当前实现）：单类型插件零负担，多类型插件显式指定。
  2. 限制清单只能声明一个实例类型——与 `instances` 数组上限 4 的可扩展设计冲突。
- 推荐：方案 1。
- 决定：方案 1。

### DEV-065 实例崩溃恢复的边界：CREATE 窗口由 kind materializer 对账（P3），卸载崩溃由 FK CASCADE + 重放覆盖

- 状态：已落实（边界登记）
- 阶段：插件平台 P1（D105）审查修复
- 是否阻塞：否
- 问题：任务书步骤 4.3 要求「中途崩溃后 `recoverInterrupted` 不留实例孤儿」。两类窗口：① 卸载中途崩溃（`state=uninstalling`）——`recoverInterrupted` 重放 `#teardown`，实例级联（materializer 拆领域数据 + FK CASCADE 删行）幂等重放，**不留孤儿**（已加失败注入测试）；② CREATE 中途崩溃（`plugin_instances` 行已插、materializer 未落领域数据）——插件仍 `installed`，账本状态无法区分「已落地」与「未落地」，通用层无从对账；P1 无任何 materializer，该窗口不可能发生。
- 影响范围：`packages/core/src/plugins/instances.ts`（create 失败的进程内补偿已实现：materializer 抛错 → 删行回滚）；P3 的 mail materializer 须在启动对账时核对 `mail_accounts.instance_id` 与实例行的双向一致性（写进 P3 菜谱）。卸载级联对 materializer.remove 失败取 best-effort（记日志继续），直接 delete 则上抛——任务书「先拆领域数据再删行」在卸载路径为尽力而为语义。
- 可选方案：
  1. 当前：①覆盖测试，②推迟到首个 materializer（P3 mail）落地对账（当前实现）。
  2. 给 plugin_instances 加 state 列做两阶段提交——DDL 已被 README §4.2 固定，且 P1 无消费者。
- 推荐：方案 1。
- 决定：方案 1。

### DEV-066 `pluginFieldSchema` 定义在 plugin-manifest.ts（README 指定 plugins.ts）

- 状态：已落实
- 阶段：插件平台 P1（D105）
- 是否阻塞：否
- 问题：README §2.3/§4.1 指定 `pluginFieldSchema` 唯一定义放 `shared/src/domain/plugins.ts`。但 `plugin-manifest.ts` 的 `config.fields` 需要引用它，而 `plugins.ts` 已运行时依赖 `plugin-manifest.ts`（`pluginIdSchema` 等）——按 README 位置会形成 ESM 初始化环（zod schema 在模块求值期构造）。
- 影响范围：定义与全部约束在 `plugin-manifest.ts`（与 `config` / `instances` 同处）；`plugins.ts` re-export（`@kepcup/shared` 的导入面不变，README 期望的“唯一定义 + mcpb re-export 别名”语义保持）；`mcpb.ts` 的 `mcpbUserConfigFieldSchema` / `mcpbUserConfigValueSchema` 改为别名 re-export，MCPB 解析行为不变（core 自有 looseObject 解析不动，输出字段与 strict 化后的共享 schema 逐字段对齐）。
- 可选方案：
  1. 定义在 plugin-manifest.ts + 两处 re-export（当前实现）。
  2. 新建 `plugin-field.ts` 第三模块——多一个文件只为满足文档字面位置。
- 推荐：方案 1。
- 决定：方案 1。

### DEV-067 `CapabilityKindAdapter` 的两处形状微调（README §2.1 草图 vs 实现）

- 状态：已落实
- 阶段：插件平台 P1（D105）审查修复
- 是否阻塞：否
- 问题：README §2.1 的接口草图有两处落地差异：① `consentItems(ctx)` ——同意卡条目的推导需要投影器实例（文件读取），适配器实际签名是 `consentItems(inspection)`（把一次投影器检视的 items 映射为本类型同意条目；registry 经 `mergeConsentItems` 归位）；② `materializer?` 字段——README §4.3 更具体地规定 materializer 注册在 `PluginInstanceService.registerMaterializer(kind, impl)`（per-core、可测试），适配器不再携带该槽位，避免双事实来源 / 模块级可变状态。
- 影响范围：`packages/core/src/plugins/kinds.ts`；注册菜谱（“注册一个适配器 + 实例服务注册 materializer”）不受影响。
- 可选方案：
  1. 按实现签名落地（当前实现，适配器保持纯数据 + 工厂）。
  2. 严格照抄草图（consentItems 需注入投影器、materializer 做模块级可变槽）。
- 推荐：方案 1。
- 决定：方案 1。

### DEV-068 P2 技能可见性过滤豁免保留命名空间（内置插件预置技能恒可见）

- 状态：已落实
- 阶段：插件平台 P2（D105 注入模型）
- 是否阻塞：否
- 问题：P2-injection.md §3.2 字面上「公共技能行的 `plugin://` 属主 ∉ 启用集即过滤」会把内置插件（`com.kepcup/…` 保留命名空间）的预置技能一并滤掉——技能市场的预置安装（`SkillPresetsService`，`source_url = plugin://{builtinId}/{id}`）就死掉：内置插件**不进 `plugins` 表**（builtin.ts），`plugins.setBotPlugins` 的已安装校验（store 行存在且 `state==='installed'`）永远过不去，用户没有任何途径「启用」它们。
- 影响范围：`packages/core/src/skills/registry.ts` 的 `#publicSkillVisible`：属主在保留命名空间（`isReservedPluginNamespace`）→ 恒入选，视同系统技能（与 §3.2「无 `plugin://` 标记视为系统技能」同一档）。安装型插件的技能不受影响。
- 可选方案：
  1. 保留命名空间豁免（当前实现）。
  2. `pluginInstalled` 同时接受 builtin 目录（`BuiltinPlugins.get`）并让用户显式启用内置插件——改写 RPC 校验语义，且与「预置安装是用户点『添加』的显式决定」冲突。
- 推荐：方案 1。
- 决定：方案 1。

### DEV-069 `<available_apps>` 与 Bot 目录提案未按启用集过滤（P2 §3.4 的次要面；审查后收回本阶段修复）

- 状态：已落实（P2 审查修复：`availableFor` 与 `app_request_connection` 连接器分支已按 `pluginOwnerOf ∈ 启用集` 过滤，本机连接恒放行）
- 阶段：插件平台 P2（D105 注入模型）
- 是否阻塞：否
- 问题：P2-injection.md §3.4 提到「`<available_apps>` 不列该插件目录条目、Bot 提案不推荐」，但本阶段实现契约（注入装配五处）只要求 `ConnectedApps.forBot` 的视图 / 合成 server 过滤；`availableFor`（未授权目录条目的推荐来源）与 Bot 提案管线不在五处装配点内。
- 影响范围：插件连接器被停用时，已授权连接不可见（已实现），但 `<available_apps>` 仍可能列出该插件「未连接」的目录条目 / 提案推荐——展示面问题，不产生任何可调用的能力（未授权连接本就无 server / 工具）。P4 扩展中心收口时随目录重构一并处理。
- 可选方案：
  1. P2 只做 forBot，`availableFor` / 提案过滤留给 P4（当前实现）。
  2. 本阶段顺手给 `availableFor` 加启用集参数——超出阶段装配点范围，且 P4 会重构目录来源。
- 推荐：方案 1。
- 决定：方案 1。

### DEV-070 `mcp` 类别显示名直接改既有键值，未新增 `plugins.kind.tool` 键

- 状态：已落实
- 阶段：插件平台 P2（D105）
- 是否阻塞：否
- 问题：README §4.4 提出新增 i18n 键 `plugins.kind.tool`（mcp 显示名改「工具」）。实现直接把既有键 `plugins.kind.mcp` 的值改为「工具 / Tools」——键 id 非用户可见面，kind id 与键名保持一一对应，避免冗余同义键。
- 影响范围：`apps/desktop/src/renderer/src/lib/i18n/locales/{zh-CN,en-US}.ts`。
- 可选方案：1）改既有键值（当前实现）；2）新增 `plugins.kind.tool` 并弃用旧键（多一个死键）。
- 推荐：方案 1。
- 决定：方案 1。

### DEV-071 官方邮件插件的贡献 id 不能以数字开头（`netease_163` → `netease163`）

- 状态：已落实
- 阶段：插件平台 P3（D105）
- 是否阻塞：否
- 问题：`plugins/mail-163` / `mail-126` 的贡献 id 沿用了旧 `MailProvider` 枚举值 `netease_163` / `netease_126`，但贡献 id 的既有校验是 `PLUGIN_MCP_KEY_PATTERN`（`/^[a-z0-9][a-z0-9-]{0,31}$/`，语义：小写字母或数字开头）。`netease_163` 含下划线，本就不合法——之前没有任何插件带 mail 贡献所以从未暴露。
- 影响范围：`plugins/mail-163/plugin.json` / `plugins/mail-126/plugin.json` 的 `contributions.mail[0].id` 改为 `netease163` / `netease126`（账本 ref / 同意条目标识，无用户可见面；插件 id `app.kepcup/mail-163` 与显示名不变）。`MailProvider` 枚举值（DB 列 / zod）不受影响——实例账号恒 `provider:'custom'`。
- 决定：改贡献 id 而不是放宽 key 正则（放宽会让 `mail-163` 的「163 开头」类 id 混入，换取零收益）。

### DEV-072 实例账号密码的单一来源是实例 secret（非 `mail:{accountId}:password` 旧键）

- 状态：已落实
- 阶段：插件平台 P3（D105）
- 是否阻塞：否
- 问题：任务书 P3-mail.md §3.2 写「密码入 secrets `mail:{accountId}:password` 不变」。P1 的实例敏感值契约（DEV-063）与 `pluginInstanceSecretName` 已建立实例 secret 的统一规则；若 mail materializer 把密码写入旧键，同一实例的敏感值就有两套寻址，P1-3 的「前缀扫描清理」会把实例 secret 扫掉而旧键残留，卸载后授权码泄漏面扩大。
- 影响范围：`packages/core/src/plugins/materializers/mail.ts`（不改 mail 建号函数签名，密码在 `PluginInstanceService` 落实例 secret 后经 `MailService.createForInstance` 落地）；`MailService` 经 `instanceOwner` 端口把实例账号的密码读取重定向到实例 secret（会话 hub / 发信 / 更新授权码同源）；无主账号仍走 `mail:{id}:password` 旧键，行为不变。
- 决定：实例账号 = 实例 secret（单一事实来源）；任务书的旧键写法只适用于遗留无主账号。

### DEV-073 `mail.accounts.test` / `mail.accounts.create` RPC 收敛删除（任务书允许的「收敛」取舍）

- 状态：已落实
- 阶段：插件平台 P3（D105）
- 是否阻塞：否
- 问题：P3-mail.md §3.3 写「`mail.accounts.create` 校验改由实例层负责（直接 RPC 调用保留兼容行为或收敛，实施记录写明取舍）」。选**收敛删除**：直接 RPC 建号没有插件归属（instance_id 为空），建出来的账号永远标「未关联插件」，与「添加账号唯一入口 = 插件卡」的 UI 归属（§3.4）直接矛盾；保留兼容行为会让 Bot 对话内 mail_request_setup 卡（改走插件选择 + 实例表单）之外的第二条入口长期存在。`mail.accounts.test` 仅为 create/update 的预检服务，一并删除。
- 影响范围：`packages/shared/src/rpc/methods.ts`（3 个 RPC 注销）、`packages/core/src/rpc/mail-bindings.ts`；`MailService` 的建号能力保留为内部方法 `createForInstance`（materializer 专用）与 `updateInstanceAccount`（实例更新专用）。对话内 mail setup 卡改渲染插件选择 + 实例表单。
- 决定：收敛；实施记录 §6 已写明。

### DEV-074 协议词汇的收敛边界：实例字段标题去 IMAP/SMTP，官方插件 description 保留

- 状态：已落实
- 阶段：插件平台 P3（D105）审查修复
- 是否阻塞：否
- 问题：README §5「用户可见文案不出现协议词汇……协议细节只进同意面板与开发文档」。P3 有两处协议词：① mail 通用插件的实例字段标题（审查前写作「收信（IMAP）服务器」「IMAP 加密方式」等）；② 官方邮件插件 `plugin.json` 的 `description`（「支持 IMAP/SMTP 的邮箱」「16 位授权码」等）。
- 影响范围：①已收敛——`packages/core/src/plugins/kinds.ts` 的字段标题改为「收信服务器 / 收信端口 / 收信加密方式 / 发信服务器 / 发信端口 / 发信加密方式」，`ssl / starttls` 只出现在字段 description（字段值本身就是这个枚举，用户必须知道填什么）。②保留——任务书 P3-mail.md §3.5 明确要求 mail-generic「帮助文案覆盖如何获取 IMAP/SMTP 授权码」，插件 description 是配置指南而非功能文案，市场 / 插件卡展示它正是用户配置时需要的信息；与 §2.1「OAuth / MCP / IMAP 是给开发者看的接口契约」不冲突的场景按任务书更具体的条目执行（README §5 规则 2：阶段文件为准）。
- 决定：字段标题收敛 + description 保留，各自边界如上；后续新增能力类型的字段标题一律沿用「收信 / 发信」式中性命名。
### DEV-075 全局手动 MCP 管理的保留入口：「工具」筛选视图下的无圈定 McpSection（M2 顺延的必然结果）

- 状态：已落实
- 阶段：插件平台 P4（D105）
- 是否阻塞：否
- 问题：P4-extension-center.md §3.2 只规定插件卡「管理 · 工具」按 `pluginId` 圈定（只看该插件投影的 server、隐藏新建 / .mcpb 入口），但 M2（custom-mcp 实例化、`McpSection` 全局视图退役）按任务书顺延后，手动 MCP server 的新建 / 编辑 / .mcpb 安装在 M1 失去了全部 UI 入口——插件卡内容视图已圈定，设置深链落到的「工具」筛选视图又只有插件卡网格。这是任务书未写到的缺口（§2 范围表「不包含：custom-mcp 实例化（M2，可顺延）」隐含手动 server 管理在 M1 仍须可用）。
- 影响范围：`ExtensionInstalled.svelte` 的「工具」筛选（`filter === 'mcp'`）网格下方新增 `manual-mcp-section`——无圈定的完整 `McpSection`（新建 stdio/HTTP/SSE、.mcpb 安装、BYO OAuth 客户端、手动 server 编辑）。插件卡内容视图的圈定语义不受影响；Bot 侧手动 server 的 `mcp_server_ids` 细选不受影响。
- 决定：M1 以「工具」筛选视图为全局手动工具管理入口；P4-M2（custom-mcp 实例化）落地时把手动 server 收编为 `app.kepcup/custom-mcp` 插件实例后，整块退役（P4 §4.5 原计划不变）。e2e `extension-center.spec.ts` 第二用例按此模型对齐（圈定视图无手动 server / 无新建入口；全局区可见可编辑）。

### DEV-076 init 模板的「注释骨架」在 JSON 中不可表达：真实示例字段 + README 指引

- 状态：已落实
- 阶段：插件平台 P5（D105）
- 是否阻塞：否
- 问题：P5-docs-market.md §3.2 要求「`init plugin` 模板更新：生成含 `config` + `instances` **注释**骨架的 `plugin.json`」，但 `plugin.json` 是 strict JSON（清单 schema 拒绝注释语法），「注释骨架」字面不可实现；且 `instances: ['mail']` 有配对约束（必须伴随一份邮件贡献），骨架里塞 `instances` 会让新骨架直接 validate 失败。
- 影响范围：`packages/app-validator/src/plugin/init.ts`——plugin.json 生成一个真实可校验的示例 config 字段（`greetingPrefix`，宿主自动出「设置」表单，删改即学）；`instances` 的声明方式与邮件配对示例写进 init 生成的 README 模板并指向 `docs/guides/write-a-plugin.md`。
- 决定：以「可运行的示例 + 文档指引」替代「注释骨架」；示例 config 字段对骨架插件的唯一代价是设置表单多一项，可即刻删除。测试 `plugin-init-pack.test.ts` 断言骨架 validate 零 error 且 capabilities 报告 configFields=1。

### DEV-077 computer-use helper 的 peer 信任列表硬编码 orca bundle id：vendored 最小例外修改

- 状态：已落实
- 阶段：计算机操控 WP1（D105）
- 是否阻塞：是（不改则 release 版 helper 拒绝一切 KepCup 连接，能力整体不可用）
- 问题：todo/computer-use.md 硬约束「vendored 的 Swift helper 源码一行不改」，但上游 `TrustedOrcaApplication.swift` + `main.swift` 的 socket peer 校验要求连接方 bundle id ∈ {`com.stablyai.orca` 系列, `com.github.Electron`}，且 `--agent` 模式强制 token（有 token 必做 peer 校验，无绕路）。KepCup dev 壳（官方 Electron，`com.github.Electron`）恰好能过，打包版 `app.kepcup.desktop` 必被拒——设计文档与执行方案均未覆盖此点。
- 影响范围：`apps/desktop/native/computer-use-macos/Sources/OrcaComputerUseMacOSCore/TrustedOrcaApplication.swift`（唯一改动文件）；`native/NOTICE.md` 改动说明同步。
- 可选方案：
  1. vendored 最小例外：信任列表追加 `app.kepcup.desktop`（精确 + 点号前缀）两条 — 透明、纯增量（上游条目全保留）、该文件本就是宿主身份配置点；代价是打破「一行不改」的字面约束（须记录留痕）。
  2. 构建期注入补丁（Sources 拷到 .build 后追加条目再编译）— vendored 目录零改动，但产物源 ≠ 目录源，构建复杂、调试困惑，本质仍是改、只是藏进脚本。
  3. dev-only 先行 — dev 能过纯属 Electron 壳巧合；WP2 路径解析与 WP5 打包验收都被此决定绑定，越晚定返工越多。
- 决定：方案 1。改动两行判断、上游条目全部保留，NOTICE.md「唯一例外」小节 + 本条目留痕；向用户报备（2026-10-31 会话），可随时回退（改动仅一处）。helper 其余 Swift 源码维持与上游 `55507b87` 逐字节一致。

### DEV-078 computerUse 设置键平铺为 computerUseEnabled（generic 条目纪律优先）

- 状态：已落实
- 阶段：计算机操控 WP3（D105）
- 是否阻塞：否
- 问题：docs/design/52 §6 与 todo/computer-use.md WP3 写的顶层键是嵌套的 `computerUse.enabled`，但 shared 的设置目录纪律（settings-catalog.test.ts「generic items are plain top-level scalars: no sensitive / multiple / nested / widening」pin）要求 `store.generic` 条目的字段 path 必须是 settingsSchema 的顶层标量键——嵌套路径会让该 pin 失败；给嵌套键写专用适配器又违背「简单全局标量优先 generic」的 AGENTS.md 约定。
- 影响范围：settings 顶层键改为 `computerUseEnabled: z.boolean().default(false)`（domain/types.ts）、settingsUpdate patch（rpc/methods.ts）、目录条目 `browser.computer-use` 的 field path 与 store paths。语义与默认值不变。
- 决定：平铺 `computerUseEnabled`，通用标量适配器直接可用（不写 core 适配器、不加卡片）；设计文档的字面路径以本条目为准修订。

### DEV-079 CONTROLLER_BUSY 是 ZCode 的错误码，orca 侧不存在：并发互斥与 possibly-sent 的真实落点

- 状态：已落实
- 阶段：计算机操控 WP2/WP4（D105）
- 是否阻塞：否
- 问题：docs/design/52 D105-2/§4 与执行文档 WP2/WP4 验收列把 `CONTROLLER_BUSY` 当作 sidecar/helper 错误码（「并发第二会话报 CONTROLLER_BUSY」），并举例错误码「PERMISSION_DENIED / APP_NOT_FOUND / CONTROLLER_BUSY / STALE_STATE」。核对 orca `55507b87`：编排层与 helper 均**无此码**——它来自设计调研里参照的 ZCode（cua-helper）；orca 的对应错误码是 `window_stale`（STALE_STATE）。互斥的真实语义：①KepCup main 单例 sidecar（一个 provider 一个 helper），并发 core 调用天然共用；②helper 内 `AgentSessionOwnership` 对同一实例的第二个 authenticated 连接 rejected（单测覆盖）；③两个独立 sidecar 进程各自 spawn 各自 helper，进程隔离、系统允许——真机冒烟证实。
- 影响范围：`packages/core/src/tools/computer-tools.ts`——MAYBE_SENT 错误码由 CONTROLLER_BUSY 改为 `WINDOW_NOT_FOCUSED`（helper 的 focusRecordFailed 以它报出且消息明示 "input may already have been delivered"，才是真正的 possibly-sent 信号）；删 CONTROLLER_BUSY 的人话引导分支。WP2 验收脚本的并发断言改为 informational（进程隔离事实）。
- 决定：按 orca 真实语义实现；`uncertain` 的防重放主通道本来就是 `action.verification`（ComputerActionVerification），错误码只是补充。设计文档 §4 错误码清单以 shared `computerErrorCodeSchema` 为准。

### DEV-080 「无 DB 迁移」不成立：approvals.kind 的 CHECK 需要重建

- 状态：已落实
- 阶段：计算机操控 WP4（D105）
- 是否阻塞：是（不迁移则 computer_control 审批插入被 SQLite CHECK 拒绝，工具报 INTERNAL）
- 问题：设计文档头部写「无 DB 迁移」——新 kind 落进 approvals 表的封闭 CHECK 枚举，必须按 0031/0036 流程重建表（`migrations/main/0062_computer_control.sql`）。
- 影响范围：仅 `0062_computer_control.sql`（kind CHECK 追加一行）；无新表、无数据改写。
- 决定：补迁移；集成测试（test/integration/computer-use.test.ts）以真实 DB 验证插入路径。

### DEV-081 helper 公证不做「嵌入前单独 notarize」，由外层 .app 公证连带校验

- 状态：已落实
- 阶段：计算机操控 WP5 打包（D105）
- 是否阻塞：否（notarytool 扫描整个 bundle，Resources 里签名缺失/无效的嵌套可执行文件本来就会让外层提交失败，helper 缺陷同样 fail-fast）
- 问题：设计 §1 决策 7 与 §3 写「helper 嵌入主包前单独 notarize 并 staple」。helper 只会作为 `extraResources` 嵌入、从不独立分发：Gatekeeper 对嵌套代码的评估跟随外层 app 的公证票据，单独公证没有正确性收益，只是把同一次校验提前做一遍（外加每架构一次 notarytool 往返与 staple 维护成本）。
- 影响范围：`scripts/dist.mjs` 新增 0c 步骤——每个 mac 目标架构强制新鲜构建 helper（`KEPCUP_MAC_RELEASE=1` → Developer ID + hardened runtime + timestamp，签名身份继承 CI 已导出的 `CSC_NAME`），绝不复用 dev 产物；release.yml 无需改动。附带发现：AMFI 的 entitlements 解析器不支持 XML 注释，`resources/entitlements.computer-use.mac.plist` 必须保持纯净结构（本地 dist 首跑即暴露）。
- 决定：嵌套代码随外层公证校验（Apple 官方语义）；「真公证构建验证」归入 WP5 发布验收（CI 首个 release 构建通过即验收）。若未来 helper 需要脱离 app 独立分发，再补单独公证 + staple。

### DEV-082 helper 显示文案品牌化：vendored main.swift 的第二处例外

- 状态：已落实
- 阶段：计算机操控 WP5 真机冒烟（D105，2026-10-31 用户反馈）
- 是否阻塞：是（不改则用户与 Bot 直接看到竞品品牌——`get_app_state` 错误文案原样返回 "may need Orca Computer Use toggled off and on again"，权限引导窗口标题也挂 "Enable Orca Computer Use"）
- 问题：todo/computer-use.md 硬约束「vendored 的 Swift helper 源码一行不改」（DEV-077 是第一例外），但 main.swift 里 12 处用户可见显示文案仍写 orca 品牌：3 条错误文案（667 / 714 / 1199）、权限引导窗口标题与副标题（3202 / 3328 / 3330 / 3432 / 3438 / 3439 / 3611 / 4023）、stderr 提示（4393）。构建脚本只改 Info.plist 层的显示名，源内文案够不到；TS 层无绕路（字符串由 helper 直接返回/渲染）。
- 影响范围：仅 `Sources/OrcaComputerUseMacOS/main.swift` 显示字符串——`Orca Computer Use` / `Orca` → `KepCup Computer Use` / `KepCup`（全局替换，计数校验）；另改写一处失效指引：错误文案让用户跑上游 CLI `orca computer permissions`（KepCup 无此命令），改为只指设置页。标识符（可执行名 `orca-computer-use-macos`、`ORCA_*` env、socket 前缀、`OrcaComputerUse*` 包名）零改动——协议与 peer 校验依赖。`swift test` 6/6；NOTICE.md「例外」小节同步。
- 决定：品牌串随源码改（属本地化/品牌适配，与 DEV-077 同级的可回退最小例外）；上游跟进人工 diff 时需留意这两处例外文件的再应用。测试 fixture 里的 `/Applications/Orca Computer Use.app` 路径是 mock 数据，不改。

### DEV-083 TCC 归属改为 KepCup 主应用：删除独立 helper

- 状态：已落实
- 阶段：计算机操控 P-B2（2026-11-10）
- 是否阻塞：是（用户可见行为变化：原生 helper 时代的授权行不再被使用）
- 问题：D105-2 原设计让独立 `KepCup Computer Use.app` 承载辅助功能 / 屏幕录制 TCC；CuaDriver 的 embedded 模式要求宿主直接 spawn daemon，TCC 记在宿主 `KepCup.app` 名下，无法再维持独立 helper 身份。
- 影响范围：删除 `apps/desktop/native/`、helper 构建/权限模块与测试；`computer.permissionsOpen` 改为宿主 API；设置页文案与 release note 写明「老用户需重新授权」；未接线的 `macos-tcc-reset.ts` / `resetComputerUsePermissions` 一并删除。
- 决定：接受 TCC 归属变化。embedded 模式的正确性以 live 测试的 `source.attribution === "host"` 为断言；dev 壳（Electron）与 release 包的 TCC 身份不同，互不共用授权。

### DEV-084 权限状态/引导改用 Electron systemPreferences

- 状态：已落实
- 阶段：计算机操控 P-B2（2026-11-10）
- 是否阻塞：否
- 问题：cua daemon 的 `check_permissions` 可读，但 TCC 按进程缓存，授权变化后必须重启 daemon 才能读到新状态，会打断进行中的操控会话；而 embedded 模式下宿主与 daemon 是同一 TCC 身份，主进程可以直接读。
- 影响范围：新增 `apps/desktop/src/main/computer/computer-use-permissions.ts`（注入 `systemPreferences` / `openExternal`）；`computer-host.ts` 的 `permissionsStatus` / `permissionsOpen` 改用它；检测到新授权或打开设置后**标记下一次 invoke 前重启 sidecar**（不立即杀，避免在途动作被降级为 `not_started`）。
- 决定：产品权限状态用 Electron 内建读取；`cua-driver-permissions.ts` 的 `check_permissions` 仅保留为 live 测试 / embedded 归属诊断。AX 用 `isTrustedAccessibilityClient(true)` 触发系统提示；屏幕录制没有 Electron 主动请求 API，只能打开系统设置面板（macOS 26+ 首次截图还会有 direct-capture 二段同意）。

### DEV-085 删除自研 provider，CuaDriver 成为唯一 provider 且打包必需

- 状态：已落实
- 阶段：计算机操控 P-B2（2026-11-10）
- 是否阻塞：否
- 问题：用户确认「只使用 CuaDriver，不再自行实现」。保留 native 默认 provider 会让 cua 的打包/权限问题长期被掩盖，也违背不再维护自研栈的决定；`desktop-script-*` 的 runtime.ps1/runtime.py 从未落地，属于死代码。
- 影响范围：删除 `native/`、`macos-native-provider-*`、`desktop-script-*`、`KEPCUP_COMPUTER_PROVIDER` 开关及相关测试；`electron-builder.yml` / `pack-hooks.cjs` / `dist.mjs` / `dev.mjs` 改为 CuaDriver；`cua-driver.lock.json` 随包；`fetch-cua-driver.mjs` 增加 `--arch` 供交叉打包。`mac.signIgnore: ['/cua-driver/']` 阻止 electron-builder 重签上游 bundle；`afterSign` 在签名后的最终产物上再次校验哈希与上游签名（afterPack 早于签名，单独校验不够）。
- 决定：macOS 唯一 provider = CuaDriver；打包缺失 `CuaDriver.app` 或 lock 时 fail-fast；`KEPCUP_SKIP_COMPUTER_USE=1` 保留为显式豁免（产物无该能力）。

### DEV-086 CuaDriver 能力妥协（原设计要求无法完全满足的部分）

- 状态：已落实
- 阶段：计算机操控 P-B2（2026-11-10）
- 是否阻塞：否（设计已按实际能力修订并记录）
- 问题：原 D105 设计要求中的跨快照稳定元素索引、`focusedElementId`、`annotatedScreenshot` / `ocr`、scroll/drag 读回验证、后台修饰键点击、web 内容元素直写、完整大树、截图稳定可用、安装包体积与 Windows/Linux 自研 runtime，CuaDriver 不能完全满足。
- 影响范围：`cua-driver-actions.ts` / `cua-driver-observer.ts` 的如实映射；`docs/design/52-computer-use.md`「实现修订（2026-11-10）」12 条妥协表；设置页与错误文案。
- 决定：不虚报能力（`annotatedScreenshot` / `ocr` = false）、不静默降级（截图失败 / 修饰键点击 / web 内容直写都报可行动错误）、滚动与拖拽保持 `unverified`（不得报 verified）、`focusedElementId` 固定 null、索引只在当前快照内有效。Windows/Linux 后续按上游启用，不再自研。

### DEV-087 截屏被 driver 默认策略挡下：直采同意 + 真实抓帧自检

- 状态：已落实
- 阶段：计算机操控 P-B2 真机复检（2026-11-10）
- 是否阻塞：否
- 问题：真机复检发现「屏幕录制」已授权 + `check_permissions` 报 `attribution: "host"` 时，
  `computer_get_app_state(screenshot: true)` 仍失败：`px_capture_unavailable` /
  `direct_capture_consent_required`。根因是 driver 在「直采同意状态未知」时**默认不尝试
  采集**（原文：首次采集会让系统弹框并抢焦点），因而永久静默失败——不是 macOS 拒绝。
  另：embedded 模式下 `check_permissions` 的 `prompt:true` 被忽略（driver 回
  「never raises its own prompt」），所以设置页不能用它来触发任何授权。
- 影响范围：`cua-driver-process.ts` 的 daemon 环境；`cua-driver-permissions.ts`
  （`directCapture` 映射 + `probeCuaDriverDirectCapture`）；sidecar `probeDirectCapture`
  方法与 `computer-host.ts` `permissionsProbeCapture`；共享
  `computer.permissionsStatus` 的 `directCapture` 字段；设置页「直接采集」状态行与
  「检测截屏」按钮；截图失败文案。
- 决定：daemon 固定带 `CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1` 真去采集（复检机上
  宿主已有屏幕录制 → 直接成功、不弹框；系统若要求同意则由这次采集弹一次框）。状态只能
  靠真抓一帧判断：设置页按钮 → sidecar `probeDirectCapture`（取一个在屏窗口、
  `include_accessibility_tree:false` + 截图到临时文件，成功后删除）。三态如实区分：
  抓到文件→granted；`screenshot_error`→not-granted（带回 driver 原因）；没有在屏窗口等
  →unknown。自检会短暂抢焦点，只能由用户主动点击触发，不挂在状态轮询里。

### DEV-088 拖拽投递：后台合成拖拽在 Finder 内容区无效，文件拖放前台也落不了盘

- 状态：已缓解（能力限制不在我们这侧）
- 阶段：计算机操控 P-B2 真机复检（2026-11-10）
- 是否阻塞：否（工具描述与参数给出替代路径）
- 问题：Finder 列表视图实测（坐标为 `window_bounds` 换算后的截图像素，已核对落点）：
  1. `delivery_mode:"background"` 的拖拽在内容区**完全无效**——文件不动，连框选都不响应，
     只回 `effect:"unverifiable"`；驱动文档说的 `background_unavailable` /
     `drag_and_drop_session` 未触发。
  2. `delivery_mode:"foreground"` 能恢复普通拖拽（框选选中整列、窗口右下角缩放
     920×436 → 870×386 均成功）。
  3. **文件拖放**（`probe.txt` 行 → `dst` 文件夹行）后台/前台、500–2500ms/20–60 步都
     不落盘：目标目录为空，Finder 把按下/抬起当两次单击（状态栏出现双选）。macOS 的
     拖放会话要真实指针，合成事件建不起来。
- 影响范围：`packages/core/src/tools/computer-tools.ts` 的 `computer_drag`（新增
  `delivery`）；`cua-driver-actions.ts` 的 drag 分支与 `action.delivery` 元数据。
- 决定：`computer_drag` 的 `delivery` **默认 `foreground`**——后台合成拖拽拿不到系统
  拖放会话，默认即静默无效；需要「不抢焦点」时显式传 `background`。工具描述写明系统级
  文件拖放即使前台也可能失败，改用应用自带的「移动到」或文件系统操作。不做「失败后自动
  重试」：拖拽没有读回，自动重放有重复执行风险；默认前台把成本（短暂置前 + 移动真实
  指针，driver 结束会还原前台应用）变成确定行为。

### DEV-089 动作后补观察丢失像素栅格；关闭窗口后动作仍绑旧 window_id

- 状态：已落实（像素栅格）/ 记录在案（窗口重绑）
- 阶段：计算机操控 P-B2 真机复检（2026-11-10）
- 是否阻塞：否
- 问题：
  1. `get_window_state` 在 `include_screenshot:false` 时不回 `screenshot_width` /
     `screenshot_height` / `screenshot_scale`，也不回 `window_bounds`（实测均 undefined）。
     动作后的补观察（以及 `noScreenshot: true` 的观察）用这些字段重建几何，缺失时写 0，
     于是下一次坐标寻址被 `requireGeometry` 误判成「还没拿过截屏」，模型被迫每步都
     重新截屏。
  2. 窗口被用户关掉后，`resolveActionWindowId` 仍优先返回快照表里的旧 `window_id`，动作
     被 driver 拒绝（`window_not_found`：「WindowServer has no record of window N」），
     必须重新 `computer_get_app_state` 才能续投。
- 影响范围：`cua-driver-observer.ts`（`resolveGeometry`）；`cua-driver-snapshot-store` /
  `cua-driver-actions.ts` 的窗口解析。
- 决定：无截图观察时，窗口尺寸未变就沿用上一帧像素栅格（driver 自身也保留上一帧），
  尺寸变了才清空并要求重新截屏；单测覆盖「动作后补观察不断链」「尺寸变化作废旧栅格」。
  窗口目标失效的处理（2026-11-10 复检后补齐）：①默认目标改成「有标题窗口优先」——
  sheet / 无标题辅助窗口同样以 layer-0 进 `list_windows` 且常带最高 z_index，按 z 选会
  把默认目标落成 sheet，动作随即报 `off_space_or_ax_unresolved`（已映射为
  `WINDOW_NOT_FOUND`）；②按键类动作（pressKey / hotkey / pasteText / 无元素索引的
  typeText）在 driver 报窗口失效、且调用方没指定窗口时，丢弃陈旧快照、重新枚举换窗口
  重试一次。坐标与元素寻址**不**自动换目标：栅格与 element_token 都绑定旧窗口，换目标
  会打到别的位置，宁可报错让模型重新观察；显式 `windowId` 同样不重绑。

### DEV-090 截屏落盘并把文件路径交给模型

- 状态：已落实
- 阶段：计算机操控 P-B2 真机复检（2026-11-10）
- 是否阻塞：否
- 问题：截图只以 base64 放进 `ToolResult.images`；引擎在没有图像能力时会丢弃它，
  外部 Bot 既看不到像素、也没有文件路径可读，像素级校验和坐标落点确认都做不了
  （原实现读入后立即删除临时文件）。
- 影响范围：`cua-driver-observer.ts`（落盘目录与轮换）、共享
  `computerScreenshotDataSchema.path`、core `renderSnapshot` 的截屏提示文案。
- 决定：截图写到 provider 的 socket 目录下 `computer-screenshots/`（目录 0700，文件在
  驱动写入前以 0600 预创建、读入后复核权限位），每写入一张新帧后按「最近 20 张 / 30
  分钟」修剪——清理发生在新帧落盘时；工具文本里的「[附截屏 WxH]」追加「文件：<路径>
  （本次会话有效）」。不新增接口——路径随既有结果返回，base64 仍保留给有视觉能力的
  客户端。文件生命周期与 provider 会话绑定：socket 目录在 sidecar 停止（退出应用、
  `computer:stop`、权限变更后的重启）时**同步**删除（sidecar 的 SIGTERM 处理会直接
  `process.exit`，异步清理等不到），路径随之失效。

### DEV-091 声明写域下沙箱命令的收紧覆盖度（D123 W3）

- 状态：已落实
- 阶段：D123 并行写任务 W3（2026-11-11）
- 是否阻塞：否
- 问题：设计 59 §3.6 要求声明写域的任务把沙箱命令的可写挂载收紧到声明子路径。
  沙箱策略只接受目录路径，glob 里的 `*` / `?` / 字符类与段内通配无法表达；此外
  grants、应用缓存目录、以及「完全控制」档 / 沙箱后端不可用时都不经过该策略。
- 影响范围：`packages/core/src/sandbox/policy.ts`、`packages/core/src/gateway/index.ts`
  （bash 策略构造）、任务简报（`dispatch/tasks.ts`）。
- 决定：只在**每条**模式都能规约为「字面前缀目录」时收紧——`docs/**` →
  `<cwd>/docs`，纯字面路径按目录处理；任何一条无法表达（如 `*.md`、`a/*/b`）就整体
  保持整根可写（今天的行为），不做部分收紧以免误导。无论是否收紧，声明域的任务
  简报都写明「命令写入不受写域强制，冲突由检查点兜底」：bypass 档与不可用后端下
  确实没有强制，按设计如实告知而不是虚构保证。文件工具与生成产物写入仍是硬拒
  （`WRITE_OUT_OF_DOMAIN`），不受本条限制；外部智能体执行期只做提示（设计 §3.6）。
- 已更新的文档：本条；`docs/design/59-parallel-tasks-and-coordination.md` §3.6
  的「能收紧多少记 DEV」由此条落实，设计决策本身不变。

### DEV-092 claim 拦截在现有调度下是第二道防线（D123 W5）

- 状态：已落实（按第二道防线定位）
- 阶段：D123 并行写任务 W5 复核（2026-11-11）
- 是否阻塞：否
- 问题：设计 59 §5 把 `claim` 定位为「两个域任务要动同一域内文件」时的仲裁原语，
  并假设这种情形在声明期被放行。但 §3.3 的调度规则是「root 重叠 ∧ 域相交 → 后者
  排队」，而 claim 必须落在认领者自己的写域内（§5 的包含校验）。一份被 B 写到的
  claim 路径必须同时落在 A、B 的域里，意味着两个域相交，A、B 本就不会并行。
  因此按现行调度，`WRITE_CLAIMED` 只在域相交判定出现假阴性时才可能触发，而
  保守相交判定禁止假阴性。
- 影响范围：`packages/core/src/dispatch/tasks.ts`（claim / release）、
  `packages/core/src/workdir/claims.ts`、`packages/core/src/gateway/index.ts`。
- 决定：不改变任何设计决策。claim 保留为**第二道防线**：它仍然强制（网关与生成
  产物写入都查认领），在以后放宽域串行、或域判定出现未预见的保守性缺口时兜底；
  TaskView / 任务详情页照常展示认领，供用户与任务观察协调状态。`claim` 的工具
  说明与任务提示词按「协调原语」措辞，不承诺在现行调度下必然发生拦截。

### DEV-093 能力模型条目 id 复用 mcp 系 id 规则而非「skills 的 id schema」（D124 P1）

- 状态：已落实
- 阶段：D124 P1（2026-11-15）
- 是否阻塞：否
- 问题：P1 任务书步骤 1 写「`id`：复用既有贡献 id 规则（对齐 skills 贡献的 id
  schema）」，但 skills 贡献（`pluginSkillContributionSchema`）**没有 id 字段**（唯一键
  是 `dir` 相对路径）；60 号设计 §2 的注释是「贡献 id 规则复用」，示例 `'qwen-image'`。
  「既有贡献 id 规则」实际只有一条：`pluginMcpIdSchema`（`PLUGIN_MCP_KEY_PATTERN`，
  mcp / mail / im 同款，小写字母数字连字符、≤32）。
- 影响范围：`packages/shared/src/domain/plugin-manifest.ts`
  （`capabilityModelEntrySchema.id`）。
- 决定：`capabilityModelEntrySchema.id` 复用 `pluginMcpIdSchema`——与设计示例、既有
  贡献 id 规则及条目 id 作为 `plugin_items` 账本 ref 的用途（同 server id）一致；
  插件内唯一性仍由 superRefine 查重（大小写不敏感，同既有 `dup` 规则）。
- 已更新的文档：本条；60 号 §2 注释本身已是「贡献 id 规则复用」，无需改。

### DEV-094 D124 P1 触碰 testkit 一行编译修复；core / renderer 类型检查中断列为 P2/P3 待修（D124 P1）

- 状态：已落实（core / renderer 部分待 P2 / P3）
- 阶段：D124 P1（2026-11-15）
- 是否阻塞：否（P1 验收范围内不阻塞；全量收口前必须由 P2 / P3 清零）
- 问题：P1 的两处 shared 契约扩展有编译面后果，超出「本阶段纯 shared + 迁移」的
  文件面：
  1. `botRuntimeSchema` 新增 `capability_entries`（`.default([])`，输出类型必有该键）→
     手写完整 runtime 字面量的三处编译失败：`packages/testkit/src/helpers.ts`
     （botProfile fixture）、`packages/core/src/domain/bots.ts`（`emptyProfile`）、
     `apps/desktop/src/renderer/src/lib/features/bot-setup.ts`（`emptyProfile`）。
  2. `PLUGIN_INSTANCE_KINDS` 增 `'capability-model'` → core 把共享 kind 联合传入按
     窄联合收参的 `capabilityKindOf` 系函数，5 处编译失败（`plugins/instances.ts` ×4、
     `plugins/registry.ts` ×1）——这正是 P2「capabilityModelKind 适配器 + 注册表」
     的改动面。
- 影响范围：`packages/testkit/src/helpers.ts`（P1 已修：fixture 恒补
  `capability_entries: []`，一行、零行为变化）；`packages/core/src/domain/bots.ts`、
  `packages/core/src/plugins/instances.ts`、`packages/core/src/plugins/registry.ts`
  （P2 修）；`apps/desktop/src/renderer/src/lib/features/bot-setup.ts`（P3 修）。
- 决定：testkit 不在 P1 禁改清单（settings-catalog / core / renderer）内，且
  AGENTS.md 把 testkit 列为 shared 契约改动的联动面——补一行默认值让 desktop
  node 侧 typecheck（`tsconfig.node.json`，e2e / web 测试经 testkit 消费
  botProfile fixture）恢复。core 与 renderer 按 P1 硬约束**不动**，typecheck 中断
  （core 6 处、renderer 1 处；renderer 为 svelte-check `tsconfig.web.json` 下
  bot-setup.ts 的 `emptyProfile`，desktop 整体 `pnpm --filter @kepcup/desktop
  typecheck` 在 P3 之前仍不绿）如实交接：P2 落 `capabilityModelKind` 时顺带修 core
  的 6 处，P3 修 renderer 的 1 处；两阶段落地前全量 `pnpm test` 的 typecheck 段
  不会绿（P1 定向测试不受影响，vitest 不做类型检查）。
- 已更新的文档：本条；P1 任务书「实施记录」。

### DEV-095 capabilityModelKind 的 contributionSchema 用单条目 schema 而非数组 schema（D124 P2）

- 状态：已落实
- 阶段：D124 P2（2026-11-15）
- 是否阻塞：否
- 问题：P2 任务书步骤 2.1 写「`contributionSchema = z.array(capabilityModelEntrySchema).max(32)`」，
  但 `CapabilityKindAdapter.contributionSchema` 的接口契约是「manifest `contributions[kind]`
  数组**单条目**的 schema」（与 skill / mcp / connector / mail / im 五个适配器一致，均为
  单条目 schema）；≤32 上限已由 shared 清单 schema（`PLUGIN_MAX_CAPABILITY_MODELS`）
  承担。该字段当前无运行时消费方，唯一引用是 `plugin-projectors-coverage.test.ts`
  的「每个适配器引用其 kind 的 shared 条目 schema」断言（`CONTRIBUTION_SCHEMAS[adapter.kind]`）。
- 影响范围：`packages/core/src/plugins/kinds.ts`（capabilityModelKind）。
- 决定：跟随接口既有语义用单条目 `capabilityModelEntrySchema`，保持五适配器同构与
  coverage 测试的派生口径不变；≤32 不在适配器重复声明（shared 是唯一事实来源）。
- 已更新的文档：本条；P2 任务书「实施记录」。

### DEV-096 MediaEntrySource 增补实例 / 条目读取面与 ResolvedEntry 增补 displayName / instances（D124 P2）

- 状态：已落实
- 阶段：D124 P2（2026-11-15）
- 是否阻塞：否
- 问题：任务书步骤 3 只给 `MediaEntrySource { entriesFor }` 与 `ResolvedEntry = { pluginId,
  entryId, model, engine, params?, instanceId? }`，但按该最小面无法落实步骤 3.2 / 3.5 的
  行为：INSTANCE_AMBIGUOUS（多实例未指定）要在**条目选定之后**判（model 匹配在
  MediaService，条目仓库不知道哪个条目会被选中）→ MediaService 需要候选实例全集；
  缺凭据 → CAPABILITY_NOT_CONFIGURED 需要读实例凭据（secrets 名含插件 id 转义，
  media 侧不得反向依赖 plugins 的 `pluginSecretScope`）；`plugins.testCapabilityEntry`
  需要条目定义与实例解析；generateVideo → videoStatus 的 provider（pli_…）往返需要
  「实例 → 插件 + 引擎」反查；工具 model 参数要匹配 displayName（60 §6，任务书步骤
  3.2 同文）→ 条目要带 displayName。
- 影响范围：`packages/core/src/media/service.ts`（接口与 `ResolvedEntry`）、
  `packages/core/src/plugins/media-entry-source.ts`（实现）。
- 决定：`entriesFor(botId, capability)` 签名逐字保留；接口增补五个读取方法
  （`entryOf` / `instancesOf` / `instanceCredential` / `instanceConfig` /
  `capabilityInstanceOf`），`ResolvedEntry` 增补可选 `displayName` / `instances`。
  实例歧义仍由 MediaService 判（源只负责「唯一可解析时填 instanceId，否则留空 +
  带全集」）；凭据读取经接口注入，media 不 import plugins。均属任务书「阶段内接口
  细节可微调」授权面，固定契约不受影响。
- 已更新的文档：本条；P2 任务书「实施记录」。

### DEV-097 embedTexts / rerank 不开条目通道（D124 P2）

- 状态：已落实（按 60 号设计决策压过任务书字面枚举）
- 阶段：D124 P2（2026-11-15）
- 是否阻塞：否
- 问题：任务书步骤 3.3 写「六个媒体方法（generateImage / synthesizeSpeech /
  transcribeSpeech / understandImage / submitVideo / embed 等）加可选 resolve 透传
  参数」，但 60 号设计决策 6 明文「条目消费面 = 经 media 网关的五个工具能力
  （image / video / tts / asr / multimodal）；**embedding / rerank 不开放**」，
  README「不包含」栏同样写「embedding/rerank 条目消费（永不，本期范围外）」。
- 影响范围：`packages/core/src/media/service.ts`（embedTexts / rerank 签名不变）。
- 决定：条目解析只落在五个工具能力对应的五个方法上（generateImage /
  synthesizeSpeech / transcribeSpeech / generateVideo / understandImage）；embedTexts /
  rerank 保持原签名与全局槽位语义，条目仓库实现侧也把 embedding / rerank 条目挡在
  entriesFor 之外（防御直调）。与 60 号 §10 Q4 一致。
- 已更新的文档：本条；P2 任务书「实施记录」。

### DEV-098 D124 P2 顺带清 P1 遗留三件：renderer 空字面量、两个「回退重放」迁移测试、PluginItemKind 扩条目 kind（D124 P2）

- 状态：已落实
- 阶段：D124 P2（2026-11-15）
- 是否阻塞：否
- 问题：P1 契约与迁移落地后有四处顺带面没被 P1 修（P1 交接记录在 DEV-094 与
  P2 开工上下文）：
  1. `apps/desktop/src/renderer/src/lib/features/bot-setup.ts` 的 `emptyProfile` 缺
     `capability_entries`（DEV-094 第 2 条的 renderer 半句，原定 P3 修）；
  2. `tool-usage-migration.test.ts` / `public-skills-migration.test.ts` 的「回退重放」
     手法假设 0073 之后的迁移都是纯新增表——0075 对既有 `usage_ledger` 做
     ADD COLUMN，重放必失败（P1 加 0075 后即红，不在 P1 定向清单内故未暴露）；
  3. shared `pluginItemKindSchema`（`PluginItemKind`）未含 `'capability-model'`——0075
     已扩 `plugin_items` 的 kind CHECK，而设计 60 §2 要求条目「照常记入
     plugin_items 账本（kind 'capability-model'，ref = 条目 id），卸载可回滚」，
     账本写入（`PluginLedger.add`）在 P2 的投影器里没有这个枚举值写不了。
- 影响范围：`apps/desktop/src/renderer/src/lib/features/bot-setup.ts`（一行
  `capability_entries: []`）；`packages/core/test/unit/tool-usage-migration.test.ts`、
  `packages/core/test/unit/public-skills-migration.test.ts`（回退块摘除 0075 两列，
  使 0075 可重放）；`packages/shared/src/domain/plugins.ts`（`pluginItemKindSchema`
  追加 `'capability-model'`，纯枚举扩展，消费面全在 core 账本侧）；顺带
  `pnpm --filter @kepcup/desktop typecheck` 提前恢复全绿。
- 决定：三件全为 P1 契约 / 迁移的机械联动面，零行为变化，随 P2 一次清零；
  DEV-094 的 core（P2 步骤 2 一并修复的 6 处收窄）与 renderer 待修项就此闭环。
- 已更新的文档：本条；P2 任务书「实施记录」。

### DEV-099 工具 model 参数匹配键扩到 entryId；entriesFor 输出序 = 插件级勾选序 + 插件内声明序（D124 P2）

- 状态：已落实
- 阶段：D124 P2（2026-11-15，审查修正时记录）
- 是否阻塞：否
- 问题：两处与任务书字面有出入的实现口径，随审查一并定案：
  1. P2 任务书步骤 3.2 与 60 号决策 7 写工具显式 `model` 参数「匹配条目
     model / displayName，未命中回默认条目」，实现（`MediaService.#selectEntry`）
     额外把条目 `entryId` 作为第三个匹配键。
  2. 任务书步骤 3.1 写 entriesFor 返回「条目声明序」，未界定多插件时的排序；
     实现输出序 = 插件级按 `capability_entries` 勾选序（与「按插件分组勾选」的
     UI 语义一致）、插件内按清单声明序——单插件场景与「条目声明序」完全一致。
- 影响范围：`packages/core/src/media/service.ts`（#selectEntry）、
  `packages/core/src/plugins/media-entry-source.ts`（entriesFor 排序）。
- 决定：两处都保留——entryId 匹配只提高显式命中的命中率、不动「未命中回默认」
  语义与「条目 > 全局槽位」顺序；条目序以插件内声明序为准满足 60 §4「① 内排序」
  的回退默认条目 = 声明序首个。接口注释（MediaEntrySource）已写明精确口径；
  `media-entry-resolution.test.ts`（命中三分支）与
  `plugin-capability-model.test.ts`（声明序回退）锁定行为。
- 已更新的文档：本条；P2 任务书「实施记录」。

### DEV-100 「插件提供」入口行落在 ModelConfigDetail 而非任务书点名的 CapabilityModelSection（D124 P3）

- 状态：已落实
- 阶段：D124 P3（2026-11-15）
- 是否阻塞：否
- 问题：P3 任务书步骤 2.3 点名 `CapabilityModelSection.svelte` 加「插件提供」入口行，
  但该组件现仅服务对话内设置卡（`SettingCardEmbed` 唯一消费），设置页能力槽位卡
  实际在 `ModelConfigDetail.svelte` 的 `settings-capability-slots` 区（CURRENT-STATE §5
  的组件描述与代码现状有漂移）。
- 决定：入口行落 `ModelConfigDetail.svelte`（真实设置页面），`CapabilityModelSection`
  原样不动（60 §决策 10「全局七槽位卡不动」优先）。
- 已更新的文档：本条；P3 任务书「实施记录」。

### DEV-101 deepLink 新增 shell.extensionCenterPluginFocus 状态；「去配置」落插件详情页顶部（D124 P3）

- 状态：已落实
- 阶段：D124 P3（2026-11-15，审查修正深链冷启动竞态后定案）
- 是否阻塞：否
- 问题：① 任务书要求设置页入口行「deepLink 插件详情」，但既有机制（tab/anchor）
  无「直达某插件详情视图」的原语，实现仿 `extensionCenterSystemCardFocus` 先例新增
  `shell.extensionCenterPluginFocus` 状态（消费即复位）；审查补修了冷启动竞态
  （清单未 loaded 不消费，`tabs.ts#pluginFocusContentView` 纯函数 + 4 用例锁定）。
  ② 「去配置」跳转落在插件详情页顶部（模型条目区在前、账号实例区在后），
  未滚动定位到实例区。
- 决定：① 按先例模式新增状态，属任务书自由度；② 接受现状——详情页信息架构里
  条目区在前更合理，滚动定位为锦上添花，留待用户反馈。
- 已更新的文档：本条；P3 任务书「实施记录」。

### DEV-102 Bot 条目保存前渲染端剔除残留 ref（「卸载后 core 忽略」不成立）（D124 P3）

- 状态：已落实
- 阶段：D124 P3（2026-11-15，审查核实后定案）
- 是否阻塞：否
- 问题：60 §决策 5 写「卸载插件后残留引用……保存时由 core 忽略」，但 P2 落地的
  `plugins.setBotCapabilityEntries` 对未知 ref 是**整批拒绝 `INVALID_INPUT`**
  （一次列出全部违规项），并非静默忽略——照字面实现会让「带残留 ref 保存」永远失败。
- 决定：渲染端保存前剔除残留 ref（`bot-plugins.ts#saveableEntryRefs`，注释说明合成
  语义）；「已卸载」灰行不可勾选照 60 决策 5 保留。core 整批拒绝语义保持不变
  （对真实误用仍是 fail-fast）。
- 已更新的文档：本条；P3 任务书「实施记录」。

### DEV-103 条目分组常量放 bot-panel/bot-plugins.ts，extension-center 反向引用（D124 P3）

- 状态：已落实
- 阶段：D124 P3（2026-11-15）
- 是否阻塞：否
- 问题：`ENTRY_GROUP_LABEL_KEYS` / `ENTRY_GROUP_ORDER`（七能力分组）被 bot-panel 与
  extension-center 两处消费，任务书未指定落点；放 bot-panel 则 extension-center 反向
  import（bot-panel↔extension-center 双向 import 已有先例：BotPluginsSection 引
  BotImBindings）。
- 决定：维持现状不另立共享模块（两处语义本就同源：同一套能力分组）。
- 已更新的文档：本条。

### DEV-104 shared 新增 media/schema.ts（media 契约 wire schema + 双向漂移断言）（D125 P1）

- 状态：已落实
- 阶段：D125 P1（2026-11-15）
- 是否阻塞：否
- 问题：任务书步骤 1/2 未明列 wire schema 落点；61 §决策 6 要求「schema 定义在
  shared，两侧共用」。若不落 shared，P2 的 core `contracts.ts` 必然复刻第二份。
- 决定：shared `media/schema.ts`：全 strictObject wire schema + `MEDIA_CONTRACT_METHOD_WIRE`
  注册表 + 底部 schema↔types.ts 双向赋值断言（漂移即 shared typecheck 失败）。
  61 决策 6 的直接落实。
- 已更新的文档：本条；P1 任务书「实施记录」。

### DEV-105 vitest.config.ts 加 plugin-sdk 项目（D125 P1）

- 状态：已落实
- 阶段：D125 P1（2026-11-15）
- 是否阻塞：否
- 问题：任务书指定跑 `packages/plugin-sdk` 测试，但 monorepo vitest 项目表未含新包。
- 决定：加两行项目条目（跨包公共配置最小增量；未跑全量，按测试纪律只跑了定向）。
- 已更新的文档：本条。

### DEV-106 SDK 客户端行为语义三则：并发防御拒绝 / progress 尾随合并 / 进程入口 exit(0)（D125 P1）

- 状态：已落实
- 阶段：D125 P1（2026-11-15）
- 是否阻塞：否
- 问题：任务书步骤 2.3 的三个行为点需要具体化：
  ①「调用并发=1」实现为防御性拒绝（回 `PLUGIN_CONTRACT_VIOLATION`）而非客户端内排队
  ——61 §3.1 明确串行排队在宿主侧，插件只防御；
  ② progress 限速「1 次/秒」具体化为首条立即发 + 窗口内合并最新一条尾随发送 +
  调用结束丢弃（discardPending 在 finally，无跨调用定时器残留）；
  ③ shutdown 后谁退出进程任务书未指定——进程入口（缺省 IPC 通道）模式自动 `exit(0)`
  （61 §3.1「插件应尽快退出」），显式传通道（测试/嵌入）不接管。
- 决定：三点均按上述语义落地，各有专项用例锁定。
- 已更新的文档：本条；P1 任务书「实施记录」。

### DEV-107 esbuild 经 createRequire 复用 apps/desktop 0.28.2；参考插件目录含 type:module package.json（D125 P1）

- 状态：已落实
- 阶段：D125 P1（2026-11-15）
- 是否阻塞：否
- 问题：① 参考插件打包需要 esbuild——仓库已有（apps/desktop 0.28.2），按任务书
  「若仓库已有则复用」经 `createRequire` 引用，零新依赖（lockfile 单实例确认）。
  ② `plugins/reference-media/` 不是 workspace 包但 `dist/main.js` 是 ESM——fork 的
  模块类型按最近 package.json 判定，故目录内放一个仅含 `"type":"module"` 的
  package.json（非 workspace 包，无副作用）。
- 决定：均按最小面落地。
- 已更新的文档：本条。

### DEV-108 reference-media dist 产物不入库且暂无自动构建钩子（风险项，D125-P2 须处理）（D125 P1）

- 状态：待处理（移交 D125-P2）
- 阶段：D125 P1（2026-11-15，审查确认）
- 是否阻塞：否（P2 前必须解决）
- 问题：`plugins/reference-media/dist/main.js` 受根 `.gitignore`（`dist/`）既有规则保护
  不入库；`plugins/` 非 workspace 目录（`pnpm -r build` 不覆盖）、CI 与任何测试都不引用
  `build.mjs`——全新 clone 上产物静默缺失，而 P2 端到端/fork 冒烟都依赖它。
  产物本身可复现（审查代理重建后真 fork 冒烟 SMOKE PASS）。
- 决定：产物不提交（遵守 ignore 既有规则）；**D125-P2 必须把产物构建钩进测试或 CI**
  （如 checked-in fork 冒烟测试在 dist 缺失时先跑 `node plugins/reference-media/build.mjs`）。
- 已更新的文档：本条；D125-P2 派工时列入硬要求。

### DEV-109 错误码帧级选择与 engines.kepcup 版本对齐（D125 P1）

- 状态：已落实
- 阶段：D125 P1（2026-11-15）
- 是否阻塞：否
- 问题：① error 帧的 code 字段：若枚举锁死 4 个新码，会挡住 61 §5 允许的「插件显式
  声明 `PROVIDER_AUTH_FAILED`/`PROVIDER_QUOTA` 映射」——故帧级 code 开放为 string，
  宿主侧产生的 4 码（`PLUGIN_CRASHED` 等）在 shared 另册登记
  （`PLUGIN_RUNTIME_ERROR_CODES`）供内部使用。
  ② 参考插件 `engines.kepcup: ">=0.5.14"` 与当前应用版本对齐。**该值固定不随插件
  版本号抬高**（用户明确要求）：它是「应用最低版本」，不是插件版本——插件升到 1.x
  时若把这条同步抬高，当前 0.5.x 应用会直接 `PLUGIN_INCOMPATIBLE` 装不上。
  `plugin-host.test.ts` 的试点用例断言该值锁定为 `>=0.5.14`。
- 决定：均按上述口径；61 §5 的映射语义不受影响。
- 已更新的文档：本条。

### DEV-110 engine 可选化（61 §2 执行型条目）的 core 过渡适配（D125 P1）

- 状态：已落实（过渡语义，D125-P2 接管）
- 阶段：D125 P1（2026-11-15）
- 是否阻塞：否
- 问题：`CapabilityModelEntry.engine` 改可选后，core 6 文件 8 处 typecheck 错误
  （基线把 engine 当必填消费）。PluginHost 未落地，engine-less 条目暂无解析来源。
- 决定：最小适配 + 过渡语义「engine-less 条目不可消费、跳过」——
  `capabilityModelInstanceFields` 空贡献、materializer 与 `#assertEnginesKnown` 跳过
  （执行型安装校验归 D125-P2 管线）、`entriesFor`/`entryOf` 过滤、
  `testCapabilityEntry` 视同不存在、`listCapabilityEntries` 条目行 engine 映射 null
  （shared 该字段 `.nullable()`）。数据型条目（engine 恒有值）行为零变化
  （既有 continue/filter 分支对其不可达，语义与原 `MEDIA_ENGINES[undefined]` 兜底等价）。
  D125-P2 落 `HostedAdapter` 分支时替换这些过渡点。
- 已更新的文档：本条；P1 任务书「实施记录」。

### DEV-111 `pluginContributionKindSchema` 收编 `'capability-model'` + 摘要 / 徽标连带（D124 P4）

- 状态：已落实
- 阶段：D124 P4（2026-11-15）
- 是否阻塞：否
- 问题：任务书步骤 2「市场索引条目」只说加两条 verified 条目，但索引生成流程
  （`scripts/sign-plugin-index.mjs` 的 `categoriesOf`）与消费端（shared
  `pluginIndexEntrySchema.categories`、市场卡一句话概述回退、renderer 类别徽标 /
  i18n）都不认识能力模型贡献——不扩的话两个包的索引条目 `categories` 为空、概述
  回落「提供扩展能力」，与 im-wechat 上架时补 `im` 分支的先例不一致。
- 影响范围：shared `plugin-manifest.ts`（枚举 + `PluginCapabilityFacts` +
  `pluginCapabilitySummary` + `…FromCategories`）、`plugin-index.ts`（categories
  max 5→6）、`scripts/sign-plugin-index.mjs`、renderer `bot-plugins.ts`
  （`PLUGIN_KIND_LABEL_KEYS` / `pluginKindBadges`）、zh-CN / en-US 的
  `plugins.kind.capabilityModel` 与 `plugins.market.category.capability-model` 两键。
- 决定：按 im 先例收编。旧宿主兼容：索引条目校验是逐条跳过（plugin-index.ts 注释
  语义）——schema 未收编 `capability-model` 的旧客户端只跳过这两条，整份索引不受
  影响；已收编但低于 `0.5.14` 的客户端由 `engines.kepcup` 兼容性判定标为不可安装
  （P1-1 语义，不会下载后解析失败）。概述中文派生维持 DEV-074 单一中文句姿态
  （「提供 N 个模型；可添加多个厂商账号」）。
- 已更新的文档：本条；60 号 §11；plugins/README.md 批次清单。

### DEV-112 builtin 只读目录插件的条目通路补齐与实例面定界（D124 P4）

- 状态：已落实
- 阶段：D124 P4（2026-11-15）
- 是否阻塞：否
- 问题：两个官方数据包以 D104 只读目录机制（builtin 来源，不入 `plugins` 表）在
  开发 / e2e 环境投影时，P2/P3 落地的消费链路全部以 store 行为前提：
  `PluginRegistry.manifestOf` 返回 null（条目投影 / Bot 条目写入校验 / 媒体条目
  解析 / testCapabilityEntry 全部落空）、`isConsumable` 恒 false（有效集第三闸
  拦掉）、`BuiltinPlugins.summaries()` 的 `providesInstances` / `instanceFields` /
  `configFields` 恒空（渲染层「模型」管理入口不出）、`BotsService` 的
  `pluginInstalled` 不认 builtin（Bot 无法启用插件）。任务书只点名
  `listCapabilityEntries` 一处，实际是一组同根缺口。
- 影响范围：`core/plugins/registry.ts`（`manifestOf` builtin 回退 + 公开
  `isBuiltin` + `isConsumable` builtin 恒真）、`core/plugins/builtin.ts`
  （summaries 按清单派生实例供给声明与字段）、`core/start.ts`（`pluginInstalled`
  认 builtin）、`core/rpc/plugins-bindings.ts`（listCapabilityEntries 注释）、
  renderer `ExtensionCapabilityModels.svelte` + zh/en i18n（builtin 隐藏账号实例区
  并显示边界说明）。生产构建无 builtin 目录（resources/plugins 不存在），上述分支
  不可达，既有路径逐字节不变（行为零变化护栏全绿）。
- 决定（实例面定界）：**builtin 插件不能持有实例**——`plugin_instances.plugin_id`
  外键引用 `plugins(id)`（0056/0075），D104 内置插件不入该表，实例行无处挂靠；
  `#pluginForInstances` 保持 NOT_FOUND 干净拒绝（曾试放行，FK 会以 SqliteError 爆
  破，已回退并留注释）。builtin 来源只承担「安装可见 / 条目可勾选 / 解析投影」
  （P4 任务书验收的必需面）；「凭据可配 / 测试连接 / 真机出图出片」走市场安装路径
  （用户实际分发渠道，P2/P3 已测；市场安装会写入 `plugins` 表，实例外键因此成立）。
  为避免渲染层出现「添加入口可点、保存必失败」的断裂，能力模型插件详情对
  `origin: 'builtin'` 不渲染账号实例表单，只显示「从市场安装后可添加账号」的说明。
- 已更新的文档：本条；60 号 §11；plugins/dashscope/README.md §4、
  plugins/volcengine-ark/README.md §4（边界声明）；P4 任务书「实施记录」。

### DEV-113 Host API 通道以独立信封复用 fork IPC（九帧调用协议不动）（D125 P2）

- 状态：已落实
- 阶段：D125 P2（2026-11-16）
- 是否阻塞：否
- 问题：61 §4 的 `host.net.fetch / host.secrets.get / host.storage.*` 是插件进程发起、
  宿主裁决的服务面，但 §3.2 的固定协议只有九帧（init/invoke/cancel/shutdown 与
  ready/result/error/event/state），没有宿主 API 的请求 / 应答帧。若不新增通道，
  P2 的能力桥只能作为 core 内部函数存在，插件侧 `host.net` 永远抛
  `HostApiNotConnectedError`，P4 试点（百炼文生图）无法落地。
- 影响范围：shared `plugin-runtime/protocol.ts`（新增独立信封
  `pluginHostApiRequestSchema` / `pluginHostApiResponseSchema` / `pluginHostNetResponseSchema`
  + `PLUGIN_HOST_API_METHODS` 与两个上限常量）、`packages/plugin-sdk/src/host-channel.ts`
  （插件侧代理 + 看门狗 ping 应答）、SDK `client.ts`（进程入口模式自动接线）、core
  `plugins/runtime/host.ts`（信封路由）与 `bridge.ts`（逐方法裁决）。
- 决定：新增**独立信封**（判别 `type: 'host-api'` / `'host-api-response'`），与
  `PluginRuntimeFrame` 九帧判别联合并列，**九帧的成员、名字与语义均未改动**；
  `host-api` 信封只承载 §4 的能力面 + 内部 `ping`（61 §3.1 心跳）。信封同样
  `strictObject`，宿主对未知 api / 非法信封一律忽略并留痕；插件侧
  `nodeProcessTransport` 用 `skipMessage` 跳过信封，避免被当成非法调用帧。
  依据 README「协议帧字段在满足固定契约的前提下可增补（只能增不能改语义）」。
- 已更新的文档：本条；P2 任务书「实施记录」；`packages/shared/src/plugin-runtime/protocol.ts`
  文件头注释（Host API 通道落点）。

### DEV-114 执行型插件没有实例字段声明面（v1 runtime 段无 fields）（D125 P2）

- 状态：待决定
- 阶段：D125 P2（2026-11-16）
- 是否阻塞：否（P2 验收用参考插件；阻塞 P4 真机试点）
- 问题：61 §4 的 `context.credentials` 语义是「实例 sensitive 字段注入」，而
  capability-model 实例表单字段来自引擎 `credentialFields`（D124）。执行型条目不填
  `engine`（61 §2），`runtime` 段（固定契约为 `entry / hostApi / network.allow? /
  maxConcurrent`）也没有实例字段声明——执行型插件因此**无法声明**它需要哪些凭据，
  实例表单恒为空，能力桥注入的 `credentials` 恒为 `{}`。参考插件是零凭据形态
  （验收锚点 1 成立），但百炼试点需要 API Key。
- 影响范围：shared `pluginRuntimeSectionSchema`、core `capabilityModelInstanceFields`
  （执行型条目不贡献字段）、P4 试点插件与同意卡披露的 `credentialFields`（当前恒空）。
- 可选方案：
  1. `runtime.instanceFields: pluginFieldSchema[]`（与 `im` 的实例字段同形）——优点：数据
     声明式、materializer / 表单 / 披露三处一处读取；缺点：manifest 增量段扩面，旧应用
     读新包会因 strictObject 判 `PLUGIN_UPGRADE_REQUIRED`（符合既有增量字段规则）。
  2. 复用 `instances: ['capability-model']` + 新建顶层 `instanceFields`——与 54 号文档
     既有形态一致，但会与 `runtime` 段语义分离。
  3. P4 试点把 Key 放进插件 `config.fields`（敏感字段走 secrets）——改动最小，但凭据
     不在实例维度（多账号无法区分），偏离 D124「实例 = 厂商账号」。
- 推荐：方案 1（`runtime.instanceFields`），P4 落试点时补；本阶段不自行扩 manifest 契约。
- 决定：（由人工填写）
- 已更新的文档：本条；P2 任务书「实施记录」。

### DEV-115 参考插件清单新增 video 条目（参考图片之外的第二条验收面）（D125 P2）

- 状态：已落实
- 阶段：D125 P2（2026-11-16）
- 是否阻塞：否
- 问题：P1 参考插件实现了 `submitVideo / videoStatus / cancelVideo`，但清单只声明了
  `reference-image` 一条能力条目。验收锚点 1 要求「假视频任务轮询成功」，而条目链路
  （Bot 勾选条目 → `media.generateVideo` → `videoStatus` 往返）必须有 video 条目才会
  被条目仓库投影。这是 P1 产物的缺口，不是 P2 新增语义。
- 影响范围：`plugins/reference-media/plugin.json`（新增 `reference-video`，capability
  `video`，model `reference-video-1`）。
- 决定：原地补条目（插件实现早已就绪）；不新增任何运行时语义。`plugin.json` 的
  `engines.kepcup` 不变。
- 已更新的文档：本条；P2 任务书「实施记录」；参考插件 README（若仍只描述图片，下个
  触及该文件的阶段顺带补）。

### DEV-116 心跳与 Host API 通道要求插件侧 SDK 为 P2 版本（D125 P2）

- 状态：已落实
- 阶段：D125 P2（2026-11-16）
- 是否阻塞：否
- 问题：61 §3.1「每 15s ping、2 次无响应击杀」需要插件进程应答，而调用协议没有 ping
  帧（见 DEV-113）。P2 把 ping 放进 host-api 信封，由 P2 版 `@kepcup/plugin-sdk` 的
  `connectHostApiChannel` 自动应答；**P1 版 SDK 打包的插件不会应答**，会在约 30s 后被
  看门狗击杀（表现 = `PLUGIN_TIMEOUT` / error 状态）。
- 影响范围：`packages/plugin-sdk`（P2 起插件需重新打包）、`plugins/reference-media/dist`
  （DEV-108 构建钩子保证测试前重建）。
- 决定：接受。D125 尚未发布，插件与 SDK 同步升级是预期路径；`engines.kepcup` /
  `runtime.hostApi` 仍能挡住版本不匹配。集成测试的 beforeAll 显式重跑
  `build.mjs`（DEV-108），避免陈旧 dist 造成假阴性。
- 已更新的文档：本条；`packages/plugin-sdk/README.md` 的 host 命名空间表（P2 状态）。

### DEV-117 条目 `source` / 同意卡 `runtime` 披露字段在该阶段为 optional（D125 P2）

- 状态：已落实
- 阶段：D125 P2（2026-11-16）
- 是否阻塞：否
- 问题：新增 `pluginCapabilityEntryGroupSchema.entries[].source` 与
  `pluginInspectOutputSchema.runtime` 是 P3 渲染端消费的数据；若设为必填，P3 之前的
  renderer 测试夹具（`bot-plugins.test.ts` / `plugin-install.test.ts`）会因缺字段
  typecheck 失败——那是 P3 的 UI 工作，本阶段不做 UI。
- 影响范围：shared `domain/plugins.ts` 两处字段、core 输出（恒提供）。
- 决定：字段类型设为 `.optional()`（core 恒写；旧载荷 / 旧渲染端兼容），P3 消费时
  按可选处理。语义与数据面不受影响。
- 已更新的文档：本条。

### DEV-118 托管适配器的调用级取消尚未接入工具的 AbortSignal（D125 P2）

- 状态：已落实（D125 P3 接线，见 DEV-119）
- 阶段：D125 P2（2026-11-16）
- 是否阻塞：否
- 问题：61 §4 的 `signal`（用户取消任务 / 工具超时 → 插件 `cancel` 帧）在运行时层
  已实现并有真实子进程测试（`PluginHost.call` 的 `ctx.signal` → `cancel` 帧；已 abort
  的调用不发 invoke），但生产媒体调用链没有信号面：`MediaService` 的
  `MediaResolveOptions` / `VendorCallContext` 不带 `signal`，工具（image/speech）也不
  把 `ctx.signal` 传给 facade——托管适配器因此无法转发取消。用户取消只能等能力契约
  超时（image 120s / video 900s）由看门狗收尾。
- 影响范围：`packages/core/src/media/{service,types}.ts`、`tools/image-tools.ts` /
  `speech-tools.ts` 的 facade 调用、`HostedAdapter`（传 `signal`）。
- 决定：P2 保持 D124 媒体方法签名与行为零变化（硬约束），不在本阶段改工具 / facade
  结构；P3/P4 打通取消与进度 UI 时，在 `MediaResolveOptions` / `VendorCallContext`
  加可选 `signal`，由工具传 `ctx.signal`，`HostedAdapter` 原样转给 `PluginHost.call`。
  运行时与测试已就绪，届时只需接线。
- 已更新的文档：本条。

### DEV-119 取消链以「工具 facade 第 4 参 + 解析选项可选字段」接线（D125 P3）

- 状态：已落实
- 阶段：D125 P3（2026-11-16）
- 是否阻塞：否
- 问题：DEV-118 要求把工具 `ctx.signal` 接到托管适配器，但 `MediaToolFacade` 与
  `MediaService` 的公开方法只有三个参数（input / usage / resolve），orchestrator 的
  facade 又自行组装 resolve（botId / model）。把 signal 塞进 input 或改 facade 结构
  会触碰 D124 数据面契约（工具调用形状与行为零变化是硬约束）。
- 影响范围：`packages/core/src/media/{types,service}.ts`、`tools/image-tools.ts` /
  `speech-tools.ts`、`dispatch/orchestrator.ts`（仅 `#mediaFacade` 注入点）、
  `plugins/runtime/hosted-adapter.ts`。
- 决定：facade 方法加**可选第 4 参** `MediaCallControls { signal?, onProgress? }`
  （`videoStatus` 加可选第 3 参）；orchestrator 的 facade 把它并进
  `MediaResolveOptions`（新增同名可选字段）；`MediaService.#hostedProvider` 只对
  执行型条目写进 `VendorCallContext`，内置引擎路径不读取（数据面零变化）。
  `HostedAdapter` 原样转给 `PluginHost.call`（运行时的 cancel 帧 / progress 透传
  在 P2 已就绪）。取消链：任务卡取消 / 工具超时 → pi 的 `AbortSignal` →
  `ctx.signal` → facade → `MediaResolveOptions.signal` → `VendorCallContext.signal`
  → `PluginHost.call` → `cancel` 帧。
- 已更新的文档：本条；P3 任务书「实施记录」。

### DEV-120 活动历史用 `errorCode: 'CANCELLED'` 表示取消，不扩记录 schema（D125 P3）

- 状态：已落实
- 阶段：D125 P3（2026-11-16）
- 是否阻塞：否
- 问题：README 固定契约的调用历史 shape 是
  `{at, contract, method, durationMs, ok, errorCode?, message?}`；P3 任务书要求活动
  抽屉把被取消的调用标 cancelled。新增字段会改动固定契约的载荷形状。
- 影响范围：`packages/core/src/plugins/runtime/host.ts`（`#settle` / abort 监听）、
  shared `pluginRuntimeCallRecordSchema`（未改）、renderer 活动抽屉展示口径。
- 决定：`PluginHost` 在 `AbortSignal` 触发时给在途调用打 `cancelled` 标记；结算时
  写 `ok:false, errorCode:'CANCELLED', message:'调用已取消'`——即使插件按自己的
  语义迟到返回了结果，用户取消也是这次调用的真实结局（抽屉不应把迟到结果当成功）。
  记录 schema 未改；渲染端把 `CANCELLED` 单列为「已取消」结果态，不当作错误码走
  `errorText`（取消不是厂商错误）。活动历史的 `lastError`（插件卡 error tooltip 的
  「最近错误」）只收真实失败，CANCELLED 不写，避免取消污染错误提示。宿主不拦截
  插件在取消后返回的结果（保持 P2 的 invoke promise 结算语义，工具侧自行按
  `ctx.signal` 决定是否采用）；取消的 UI 结局以活动历史 / 徽标为准。
- 已更新的文档：本条；P3 任务书「实施记录」。

### DEV-121 视频阶段文案让位：插件开口后才抑制宿主自己的轮询文案（D125 P3）

- 状态：已落实
- 阶段：D125 P3（2026-11-16）
- 是否阻塞：否
- 问题：任务书要求「插件路径用透传避免双份进度（媒体工具自身轮询的 progress
  上报点要让位给插件阶段文案）」。但宿主在提交前无法知道插件是否会上报进度；
  一律抑制会让不上报进度的插件（如参考插件的 `submitVideo`）在状态行上完全静默，
  反而丢失既有反馈。
- 影响范围：`packages/core/src/tools/speech-tools.ts`（generate_video）、
  `media/plugin-progress.ts`（新增格式化）。
- 决定：工具在本次 `generate_video` 调用内记录「是否已收到插件 progress 帧」；收到
  后不再发自己的「视频任务已提交 / 排队中 / 生成中」文案（同一状态行不出现两份），
  未收到时保持既有文案（内置引擎与参考插件行为不变）。`generateVideo` 返回值不变
  （不新增 `source` 字段，避免数据面返回 shape 变化）。
- 已更新的文档：本条；P3 任务书「实施记录」。

### DEV-122 非执行型插件的判定来源是 `plugins.runtime.list` 快照（D125 P3）

- 状态：已落实
- 阶段：D125 P3（2026-11-16）
- 是否阻塞：否
- 问题：任务书要求「非执行型插件卡片无状态徽标与活动入口（零变化）」。
  `PluginSummary`（`plugins.list`）没有 `runtime` 标记——只有 `plugins.inspect`
  的同意卡披露字段（DEV-117 起为 optional）。为此扩 `PluginSummary` 会动 D124 的
  列表数据面。
- 影响范围：renderer `plugin-runtime.svelte.ts`（store）、`PluginRuntimeStatus.svelte`、
  `ExtensionInstalled.svelte` / `ExtensionCapabilityModels.svelte`（落点）。
- 决定：渲染端以 `plugins.runtime.list` 是否含该 `pluginId` 判定执行型（core 侧
  `PluginHost.list()` 只列 manifest 含 `runtime` 段的已装插件）；快照未到 / 非执行型
  = 组件不渲染任何 DOM（`runtimeBadge(null) === null` 有测试）。`PluginSummary`
  零改动。
- 已更新的文档：本条；P3 任务书「实施记录」。

### DEV-123 执行型插件实例字段声明面：`runtime.instanceFields` + `invoke.context.instanceId`（D125 P4，落实 DEV-114）

- 状态：已落实
- 阶段：D125 P4（2026-11-16）
- 是否阻塞：否（P4 开工前审查已给出方案 1；本阶段按其实施）
- 问题：DEV-114 记录的事实是「执行型插件没有实例字段声明面」——`runtime` 段只有
  entry / hostApi / network / maxConcurrent，百炼试点需要的 `apiKey` 无处声明；实例表单
  由 `capabilityModelInstanceFields` 从条目 `engine` 的 `credentialFields` 派生，而执行型
  条目**不填 engine**（61 §2），于是表单为空、secrets 管线无法把 Key 送到
  `invoke.context.credentials`。
- 影响范围：shared `plugin-manifest.ts`（`pluginRuntimeSectionSchema`）、
  `plugin-runtime/protocol.ts`（invoke.context）、core `plugins/kinds.ts`、
  `plugins/runtime/{install,host}.ts`、SDK `plugin.ts` / `client.ts`、同意卡披露、
  `todo/plugin-runtime/README.md` 固定契约、61 §2。
- 决定（方案 1）：
  1. `runtime.instanceFields: z.array(pluginFieldSchema).max(16).optional()`，复用 D105
     字段 schema；superRefine 查 key 唯一（与 mail / im / mcp 的 `instanceFields` 同规则）。
  2. `capabilityModelInstanceFields` 对含 `runtime` 的清单合并 `runtime.instanceFields`
     （声明序在前、去重），随后才追加数据型条目的引擎凭据（混合插件两者并存）。
     `sensitive: true` 的值走既有实例 secrets（`plugin:{pluginId}:instance:{instanceId}:{key}`），
     非敏感值进 `config_json`；`PluginSummary.instanceFields` / 自动实例表单自动生效。
     混合插件中 runtime 字段与引擎凭据字段**重名**时安装期拒绝（PLUGIN_INVALID）：合并
     顺序会让 runtime 声明覆盖引擎字段，若 runtime 声明成非敏感，用户填的引擎 Key 会
     落进 `config_json` 而不是 secrets。
  3. `runtimeDisclosureOf.credentialFields` = runtime 敏感字段名（声明序）∪ 引擎凭据字段，
     同意卡「将请求的凭据」直接渲染，不含值；`networkDomains` 按声明序去重（同意卡以
     域名为 keyed each 键，schema 未约束唯一性）。
  4. `invoke.context.instanceId` 新增**可选**字段（有实例才带）：多实例插件把 credentials
     与实例的非敏感配置对齐；SDK `MediaCallContext.instanceId` 恒为 string（缺省空串）。
     兼容性用握手能力位：SDK 在 `ready.features` 声明
     `invoke.context.instanceId`，宿主只向声明了的插件发送该字段（新增常量
     `PLUGIN_RUNTIME_INSTANCE_ID_FEATURE`）。
  5. 能力桥无需改动：`credentialsFor` 已按实例前缀扫描 secrets，实例字段写入即被注入。
  6. 兼容性：`instanceFields` 是清单增量可选字段，旧清单不受影响。旧 SDK 的 ready 帧
     没有 `features`，宿主不会发送 `instanceId`，因此其 strict 帧校验不会因未知字段丢弃
     invoke（旧插件继续可用，只是 `ctx.instanceId` 为空串）；新 SDK 才收到该字段。
     修正了本条最初草案里「旧 SDK 会走 PLUGIN_UPGRADE_REQUIRED」的错误描述。
- 已更新的文档：本条；61 §2 / §3.2 runtime 固定段、`todo/plugin-runtime/README.md`
  固定契约、`packages/plugin-sdk/README.md`（ctx 与实例字段）。

### DEV-124 百炼试点模型选择：wan 视频 id 被真机拒绝 → 改用 qwen-image-3.0（协议后被 DEV-130 改回异步）（D125 P4）

- 状态：已修正（真机确认根因）；协议部分**已被 DEV-130 修订**——同步单请求在真机
  60s 网络上限失败，试点最终采用异步任务 + 轮询（本条的模型选择与 `params.model`
  覆盖仍然有效，只有「同步协议」的决定作废）
- 阶段：D125 P4（2026-11-16）
- 是否阻塞：否
- 问题：任务书步骤 3 要求条目 `model` 取「16 号 wan 系列预置 id」。16 号当前登记的
  wan 系列预置只有视频三条（`wan2.7-t2v / wan3.0-video / wan2.2-t2v-plus`），没有 wan
  文生图预置；而试点的协议（`input.prompt` 顶层 + `X-DashScope-Async` +
  `GET /api/v1/tasks/{id}`）是百炼 **text2image/image-synthesis** 的异步文生图形态。
  首次实现按任务书字面取 `wan2.7-t2v`。
- **真机结果（用户实测）**：安装 → 填 Key → `plugins.testCapabilityEntry` 报
  `PROVIDER_UNAVAILABLE / 百炼文生图失败：url error, please check url!`。根因确认：
  `wan2.7-t2v` 是**视频**（t2v）模型，被发到文生图端点，百炼按 model 路由不到对应
  API，故以 `url error` 拒绝（该文案易被误读为 URL 写错；宿主 header 透传已核实正常，
  `Authorization` 与 `X-DashScope-Async` 都到达厂商）。
- 影响范围：`plugins/dashscope-t2i/plugin.json`（条目 id / model / params）、
  `plugins/dashscope-t2i/src/main.ts`（协议实现）、`plugin-host.test.ts` 试点用例。
- 决定（用户指定模型）：改用 **`qwen-image-3.0`**（官方文档
  `qwen-image-generation-and-editing-api-reference`：qwen-image 系列同步
  `multimodal-generation/generation`，官方推荐路径；同系列还有 `-3.0-pro` /
  `-2.1-pro` / `-2.1-turbo`）。条目 id `wan-t2i` → `qwen-image-3`，协议从「异步提交 +
  轮询」改为「单请求同步返回 `output.choices[0].message.content[].image`」，并支持参考图
  （3.0 系列最多 3 张，带图即编辑）、`prompt_extend` / `watermark` / `negative_prompt` /
  `seed`。附带两项增强：条目 `params.model` 可覆盖 model（在售 id 更替时改清单即可）；
  `url error` 错误文案附带「model 不在本端点支持列表」的可操作指引。
  代价：同步接口没有中间状态可上报，进度只剩 `submitting → downloading`（后者还会因
  SDK/宿主 1 次/秒限速与「调用结束丢弃尾随帧」而常不可见）；取消只能在响应返回后丢弃
  结果（signal 不能跨进程中断宿主代理请求）。A/B 前提随之修正为「同协议、不同执行引擎」。
- 已更新的文档：本条；`plugins/dashscope-t2i/README.md`、61 §12.4、P4 任务书实施记录。

### DEV-125 RSS > 512MB 观测用插件心跳自报，不引入 pidusage（D125 P4）

- 状态：已落实
- 阶段：D125 P4（2026-11-16）
- 是否阻塞：否
- 问题：61 §3.3 的「RSS > 512MB 记 warn」需要子进程内存；引入 `pidusage` 会新增运行时
  依赖与平台分支，`process.memoryUsage()` 在宿主进程里读到的不是插件进程。
- 影响范围：`packages/plugin-sdk/src/host-channel.ts`（pong 带 `rssBytes`）、
  `packages/core/src/plugins/runtime/host.ts`（阈值 warn、每进程一次）。
- 决定：SDK 在心跳 `ping` 的 pong 里附 `{ rssBytes: process.memoryUsage().rss }`；宿主
  消费超过阈值的第一次上报记 warn（`PLUGIN_RUNTIME_RSS_WARN_BYTES = 512MB`），不击杀、
  不进治理判定。插件可以谎报——这是观测项而非边界；旧 SDK 打包的插件不带该字段，静默
  不报（可接受的降级）。阈值可经 `PluginHostDeps.rssWarnBytes` 注入（测试调小）。
- 已更新的文档：本条；61 §12。

### DEV-126 静态扫描的代码面在「掩码文本」上判定，域名一致性在原文上提取（D125 P4）

- 状态：已落实
- 阶段：D125 P4（2026-11-16）
- 是否阻塞：否
- 问题：逐版本扫描直接对打包 JS 文本跑正则会把注释 / 字符串里的字样当成代码——首批
  dogfood 的两个官方插件都因 zod 打包产物里的一句注释（提到 `import()`）被判 fail，
  明显是假阳性；同理 `eval(` 出现在文档字符串里也不代表执行。
- 影响范围：`scripts/scan-plugin-runtime.mjs`。
- 决定：用一个轻量词法掩码把注释、字符串 / 模板**文本段**、正则字面量替换为空格（保留
  换行与下标），代码规则在掩码文本上判定；模板 `${…}` 表达式按代码处理，正则 / 模板嵌套
  不会让掩码失步（D125 P4 审查把初版掩码的引号 / 正则偏移问题修掉，见 DEV-129）。动态
  import 的 **specifier** 回原文读取（白名单语义：静态相对路径 / 裸包名放行，远程 scheme、
  计算值、child_process / vm 目标 fail）。域名一致性在原文上提取 `https?://host`
  （`json-schema.org` 等标识符命名空间豁免），未知域 → warn。
- 已更新的文档：本条；61 §7 / §12；额外加固见 DEV-129。

### DEV-127 产物下载 SSRF 加固对所有来源生效（数据型路径一并覆盖）（D125 P4）

- 状态：已落实
- 阶段：D125 P4（2026-11-16）
- 是否阻塞：否
- 问题：P2 审查遗留——执行型插件返回的产物 URL 在 core 侧下载（`imageBytes` /
  视频 `videoUrl`）时是裸 `fetch`，可被指向私网 / 云元数据。任务书要求「只影响执行型
  来源或对所有来源等价安全（选后者更简单，但必须证明内置厂商 URL 仍可用）」。
- 影响范围：`packages/core/src/infra/safe-dispatcher.ts`（新增 `safeFetch`）、
  `tools/image-tools.ts`、`tools/speech-tools.ts`。
- 决定：统一走 `safeFetch`：http(s) 挂 `sharedSafeDispatcher()`（连接期逐跳校验解析地址，
  重定向同样经过），IP 字面量先过 `assertNoPrivateAddress`；data: 等非网络协议原样放行。
  只加连接防线，不改错误文案 / 字节 / 落盘行为；内置厂商与 CDN 均为公网域名，行为等价
  （媒体工具回归全绿）。`media/http.ts` 错误归一未动。
  **实现细节（P4 审查修正）**：http(s) 用 `undici` 包的 `fetch`（与 Agent 同版本）而不是
  全局 `fetch`——Electron / Node 的全局 fetch 是另一个 undici 版本，把外部 Agent 传进去会
  以 `UND_ERR_INVALID_ARG` 失败（所有公网图片 / 视频下载都挂）。`safe-dispatcher-connect.test.ts`
  用真实连接链路（localhost → 连接期拒绝）覆盖该集成。
- 已更新的文档：本条；61 §12。

### DEV-128 扫描/安装的 native 扩展名补 `.dll/.so/.exe/.dylib`（D125 P4）

- 状态：已落实
- 阶段：D125 P4（2026-11-16）
- 是否阻塞：否
- 问题：P2 安装管线的包扫描只拦 `.node` / `.wasm`；Windows 的 `.dll` / `.exe` 与
  POSIX 的 `.so`（以及 macOS `.dylib`）会漏过。
- 影响范围：`packages/core/src/plugins/runtime/install.ts`、`scripts/scan-plugin-runtime.mjs`。
- 决定：两处统一扩展为 `.node/.wasm/.dll/.so/.dylib/.exe`；`.dylib` 是任务书清单之外的
  补充（macOS 动态库与 `.so` 同类）。仅对含 `runtime` 的包生效，数据型插件安装零变化。
- 已更新的文档：本条；61 §12。

### DEV-129 静态扫描在任务书规则外的加固：标识符级规则 / 静态 import / 无扩展名 entry / `.kepcup-ignore`（D125 P4 审查）

- 状态：已落实
- 阶段：D125 P4（2026-11-16 审查）
- 是否阻塞：否
- 问题：审查按「扫描是否可被简单绕过」实测初版 `scripts/scan-plugin-runtime.mjs`，确认
  以下写法**通过**（应为 fail）：`(0,eval)(...)`（规则只匹配 `eval(`）、`Function(...)`
  不带 `new`、`globalThis["ev"+"al"]` / `process["bin"+"ding"]`、`createRequire` +
  静态 `import 'node:fs'` / `import 'node:vm'`、静态 `import 'data:text/javascript,…'`、
  `import("node:"+"child_process")`（拼接 specifier）、`import(/*x*/'…')` 与
  `import(/* c */ './a.js')`（注释导致误判 / 漏判）、模板插值 `` `${eval(…)}` ``、
  正则字面量里的引号使掩码失步从而隐藏后续 `eval`、以及 `runtime.entry` 不带 JS 扩展名
  （Node 可执行，扫描器不读）。另外目录扫描会把 `build.mjs`（`createRequire` /
  `node:module`）当运行时包代码 fail，与 `.kepcup-ignore` 的发布口径不一致。
- 影响范围：`scripts/scan-plugin-runtime.mjs`、`scripts/sign-plugin-index.mjs`、
  `plugins/{dashscope-t2i,reference-media}/.kepcup-ignore`、测试
  `scan-plugin-runtime.test.ts` / `sign-plugin-index.test.ts`。
- 决定：
  1. 代码规则改为标识符级：`eval` / `Function(` / `require` / `createRequire` /
     `process.binding|_linkedBinding|dlopen|getBuiltinModule|mainModule` / `Worker(` /
     `globalThis[...]` / `process[...]`；注释、字符串、正则与模板文本先掩码，模板表达式
     按代码处理。
  2. 静态 import / re-export 也检查 specifier：拒绝 `fs / fs/promises / net / http(s) /
     http2 / dgram / dns / tls / child_process / vm / worker_threads / cluster / module /
     inspector / repl / wasi`（任务书的「不得获得 fs / 子进程 / 网络」在插件直接 import
     时同样成立），拒绝远程 scheme（含 `data:` / `file:`）与包外路径（绝对路径 / `..`）。
  3. 动态 import 跳过注释 trivia 后再读 specifier；specifier 带转义、后接 `+`（拼接）、
     模板插值、包外路径、**相对路径无扩展名**一律 fail（Node 会把无扩展名相对 import 按
     ESM 加载，否则干净的 entry 可 `import './chunk'` 拉入未扫描代码）；
     `import(/* local */ './a.js')` 不再假阳性。
  4. `runtime.entry` 必须是 `.js` / `.mjs`；`.js` 要求根 `package.json` 声明
     `"type":"module"`，并拒绝嵌套 `package.json`（Node 的「最近 package.json」判定会让
     `.js` 落回 CommonJS，`module['require']` / `module.constructor._load` 可绕过 require
     规则）。目录 / `.kepcup` 两种读取都带 entry 与根 package.json 数据；entry 无论
     扩展名都按代码扫描（策略与代码规则两条都生效）。
  5. 目录扫描镜像 `kepcup-app pack` 的排除口径（`.git` / `node_modules` / `.kepcup` /
     `.kepcup-ignore`）；签名仍扫描归档本身、**不**应用 ignore（随包发布的字节全部要扫）。
     两个官方插件新增 `.kepcup-ignore` 排除 `build.mjs` / `src/` / `tsconfig.json`。
  6. 静态扫描仍是发布门禁的一层，不是沙箱：计算成员访问经变量别名
     （`const g = globalThis; g['ev'+'al']`）、`Object.getPrototypeOf(async()=>{}).constructor`、
     Unicode 转义标识符（`\u0065val`）等仍有假阴性面；`Reflect.get(globalThis, …)` /
     `getOwnPropertyDescriptor(globalThis, …)` / `constructor.constructor` 已单独 fail。
     verified 层级仍要求人工复审，运行期依靠进程隔离与「不给 fs / 子进程」的 Host API 面。
- 已更新的文档：本条；DEV-126 / 61 §7、§12、P4 任务书实施记录。

### DEV-130 超时治理交给插件：`runtime.timeouts` + `net.fetch.init.timeoutMs`，宿主只钳制上限（D125 P4）

- 状态：已落实
- 阶段：D125 P4（2026-11-16，真机反馈后）
- 是否阻塞：否
- 问题：真机调用 `qwen-image-3.0` 时两次都在 60s 失败（`无法连接百炼服务：插件网络请求超时`）。
  根因是 `CapabilityBridge` 的 `DEFAULT_NET_TIMEOUT_MS = 60_000` —— **应用侧**对每次
  `host.net.fetch` 的固定上限，比插件声明的调用看门狗（`media.generateImage` 120s）还短。
  等于应用替插件决定了「单次请求最多多久」，违背「插件在规范内自由 / 应用提供舞台」的
  定位（D125 支柱 3）：同步出图（含 `prompt_extend` 常 60s+）、异步排队、视频生成的合理
  时长差异很大，一个固定值必然误杀其中一类。
- 影响范围：`packages/shared`（`runtime.timeouts` schema + 上限常量、`net.fetch` 的
  `timeoutMs`）、`packages/core`（host 超时解析、bridge 超时与在途取消、install 键校验）、
  `packages/plugin-sdk`（`HostNetRequestInit.timeoutMs` 与本地等待）、试点插件。
- 决定：
  1. **调用级超时由插件声明**：`runtime.timeouts: Record<'<contract>.<method>', ms>`（1s –
     15 分钟）。host 取值优先级 = 测试覆盖 > 插件声明 > 契约默认；宿主只 `Math.min` 钳制
     15 分钟上限。安装期校验键属于已注册契约方法（拼错即拒装，不静默走默认）。
  2. **单次网络请求超时由插件声明**：`host.net.fetch(url, { timeoutMs })`（1s – 15 分钟）。
     不声明时用**宿主上限**兜底（原 60s 默认删除）。SDK 侧本地等待 = 声明值 + 5s（让宿主
     的超时错误先回来）。
  3. **防泄漏**：`bridge.abortFor(pluginId)` 在 host `dispose` / `#failLive` 时取消该插件
     全部在途请求（请求由宿主代发，插件进程死亡后不会自动停止）。
  4. **试点改异步**：`qwen-image-3.0` 走 `image-generation/generation` + `X-DashScope-Async`
     + `GET /api/v1/tasks/{id}` 轮询（单次请求秒级，不受连接时长限制），清单声明
     `timeouts['media.generateImage'] = 300000`。
- 长期收益：应用的职责收敛为「有上限 + 到点必杀 + 进程退出清理」，协议时长由最了解厂商
  的插件声明；新协议（长轮询 / 大文件 / 慢模型）接入不需要应用改常量发版。
- 已更新的文档：本条；61 §2 / §3.1 / §3.3 / §4 / §12.4；`plugins/dashscope-t2i/README.md`；
  P4 任务书实施记录。

### DEV-131 执行型插件可写数据目录与生成产物默认落点（D125 补丁）

- 状态：已落实
- 阶段：D125 补丁（2026-11-16，真机反馈后）
- 是否阻塞：否
- 问题：真机任务里 Bot 绑定的是执行型插件 dashscope-t2i，任务按 `start_task` 声明写域
  `tmp/**`；`generate_image` 走 `packages/core/src/tools/image-tools.ts` 把产物保存到
  `<workspace>/.generated/`，被 `gateway.assertWritableArtifact` 判为「写域之外的路径」，
  **在写文件之前抛出**——插件已经生成的两张图片字节被直接丢弃，用户期望的
  `tmp/ai-thinking.png` 未产出。根因有两条：①执行型插件没有任何自己的可写目录，产物只能
  落 workspace；②写域门槛在付费生成之后才触发，失败时无法补救。
- 影响范围：`packages/core/src/infra/paths.ts`、`start.ts`、`plugins/registry.ts`、
  `plugins/runtime/host.ts`、`media/types.ts`、`media/service.ts`、`gateway/index.ts`、
  `tools/{media-delivery,image-tools,speech-tools,index}.ts`、`dispatch/orchestrator.ts`；
  文档 61 / 51 / 11 / 20、`docs/dev/04-agent-runtime.md`、`packages/plugin-sdk/README.md`。
- 决定：
  1. **新增数据目录根** `{home}/plugin-data/`（`AppPaths.pluginDataDir`），每个执行型插件
     一个与版本无关的私有目录 `{home}/plugin-data/{ns}/{name}/`（0700，plugin id 小写化）。
     路径用 shared `pluginIdSchema` 严格校验且必须恰好两段，越界抛
     `AppError('PLUGIN_INVALID')`。产物默认落 `.../artifacts/`。
  2. **安装期初始化**：manifest 含 `runtime` 时，安装在 `store.insert` 之后、投影之前
     `ensurePluginDataDir`（失败随安装回滚）；更新时在一切持久化写入前确保存在（更新失败 /
     补偿**不**删数据目录——版本无关，旧版本仍在使用）；卸载 / 安装回滚在 `#teardown` 内
     best-effort 删除（只 warn，不掩盖原错误）。`PluginRegistry.start()` 对已装执行型行
     也补齐数据目录（改动前安装的行没有经过安装期初始化；失败只 warn、不阻断启动，首次
     调用时 PluginHost 仍会重试）。内置执行型插件（builtin，无 store 行）由 PluginHost
     首次拉起时按需创建。
  3. **进程 cwd**：`PluginHost` fork 的 cwd 从插件安装目录改为该插件数据目录，启动前
     `mkdirSync(..., {recursive:true, mode:0o700})`；失败置 `error`（「插件数据目录不可用」）
     并抛 `PLUGIN_CRASHED`。插件沿相对路径写入即落在自己的目录（安装树只读、更新会替换）。
  4. **core 保存插件产物不走任务写域门槛**：插件产物是宿主管理的产物，不是任务写文件。
     投递（`GeneratedMediaDelivery`）新增显式 `hostOwned` 模式：`send(files, caption,
     { hostOwned: true })` 只在 `pluginDataDir` 根内（`canonicalPath` + `isInsidePath`，
     符号链接按 realpath 判定）直接 `readFileSync`，否则该文件记失败；其余情况维持原
     `gateway.checkPath` 读检查。插件私有目录的投递失败**不登记文件卡**（任务打不开应用
     数据目录），结果文案只要求模型如实说明，不引导 `attachment_paths` 补发。
  5. **`output_dir` 参数**：`generate_image` / `generate_speech` / `generate_video` 新增
     可选 `output_dir`（TypeBox string，maxLength 1000；相对 workspace 或工作目录）。显式
     指定时在调用厂商 / 插件**之前**经 `gateway.resolveArtifactTarget` 解析并预检写权限
     （避免付费生成后才发现写不了）。未指定时：执行型插件条目 → 插件 `artifacts/`；
     内置引擎 / 全局槽位 → 现有 `<workspace>/.generated/`（行为逐字节不变）。
  6. **来源回调不改 wire 类型**：`MediaResolveOptions` / `MediaCallControls` 增加可选
     `onResolved?: (origin: { pluginId?: string }) => void`；`ResolvedProvider` 内部
     `artifactPluginId` 仅由 `#hostedProvider` 设置，`#resolve` 完成后回调。数据型条目 /
     全局槽位不填。RPC 结果类型（`ImageGenerationResult` 等 strict schema）零改动。
  7. **新增 gateway 方法** `resolveArtifactTarget(identity, inputPath)`：`checkPath` 写判定
     — `allowed` 返回 resolvedPath；`outOfDomain` → `WRITE_OUT_OF_DOMAIN`；`claimed` →
     `WRITE_CLAIMED`；其余（needs_grant / needs_lease / 数据目录 / 只读 run 等）→
     `PATH_OUT_OF_SCOPE`（带原 reason）。只读 run **不沿用** D75 宿主产物豁免：D75 的
     豁免只覆盖宿主固定的 `<workspace>/.generated`（`assertWritableArtifact`），
     `output_dir` 是模型选的路径，不能借豁免写任意位置；三个生成工具本就在最前面用
     `readOnlyRefusal` 拒绝只读 run，行为无变化。
  8. **写路径安全**：插件 artifacts 目录写入前 `mkdirSync(dir, {recursive:true, mode:0o700})`；
     文件名沿用 `sanitizeFileName`；写入保持同步；零新依赖。显式 `output_dir` 即使已在
     付费前预检，写文件前仍对目录与**每个目标文件**再过 `assertWritableArtifact`——预检
     只解析目录，预先放好的 `file_name.png` 符号链接不能成为写域绕过。该门同步改为
     fail-closed：除 `allowed` 与只读 run 的 D75 固定 workspace 产物豁免外，其余判定
     （needs_grant / needs_lease / 应用数据 / 技能目录 / 外部硬链接 / 保护规则）一律
     `PATH_OUT_OF_SCOPE`，宿主写不再跟随指向范围外的符号链接 / 硬链接。
  9. **明确不是 Q5 fs 能力**：本次不新增 `host.files`、不放开 fs / secrets / env Host API；
     插件进程只是以数据目录为 cwd。需要如实说明的是：插件进程仍以用户权限运行，市场
     静态扫描（禁 `fs` / 子进程 / 网络直连等）是代码审查层，**不是 OS 沙箱**——本次不
     声称插件「不能读取任意本地文件」，只声称 Host API 不提供文件读写通道、扫描约束不变。
     插件通过 `process.cwd()` 能知道自己的数据目录绝对路径；生成产物仍由 core 下载并按
     `artifacts/` 默认落盘 + 投递，插件不参与投递语义。
- 测试证据：定向测试 `node scripts/run-tests.mjs run` 的 10 个文件（paths / plugin-registry /
  plugin-host / plugin-builtin-capability-models / plugin-capability-model / media-tools /
  media-delivery / gateway-read-only / plugin-bridge / media-entry-resolution）共
  **247 个用例通过 / 0 失败**（2026-11-16）；`pnpm --filter @kepcup/core typecheck` 通过。
  全量 `pnpm test` 收口：803 个文件通过 / 3 跳过，**8693 passed / 44 skipped / 0 failed**。
  另：三个 `output_dir` 参数使工具 schema 估算 +328 token（14,770 → 15,098），
  `task-context-compaction` 的 20k 窗口原本只剩 230 token 可用，因此把该测试的 mock
  上下文窗口调到 26k（只调整测试窗口；压缩实现与工具 schema 不变）。
- 已更新的文档：本条；61 §3.1 / §3.3 / §10 Q5 / §12；51 §5；11 数据目录；16（Bot
  消费入口）；20 §4；28（外部 Agent）；`docs/dev/04-agent-runtime.md` 工具表；
  `packages/plugin-sdk/README.md`。

### DEV-132 D125 收口独立审查修复（跨阶段集成 / 回归）

- 状态：已落实
- 阶段：D125 收口审查（2026-11-16）
- 是否阻塞：否
- 问题（按严重度）：审查 `v0.5.14...HEAD` 的插件系统全部改动时发现以下跨阶段问题：
  1. **混合插件执行体来源按插件整体判定**：清单含 `runtime` 时 `entriesFor` /
     `listCapabilityEntries` / `testCapabilityEntry` / `capabilityInstanceOf` 把所有条目
     都标成 `source:'plugin'`，而 60 §2 / manifest 注解明确「数据型条目（有 engine）语义
     不变」、安装管线也显式支持 runtime + engine 混合清单（重名凭据拒绝）——混合插件的
     engine 条目会被错误送进插件子进程，engine 绑定静默失效。
  2. **握手 `init.instances` 误用清单常量 `PLUGIN_MAX_INSTANCES`（=4）**：该常量是清单
     可声明的**实例 kind 数**上限，不是账号数；用户添加第 5 个厂商账号实例后 init 帧
     schema 校验失败 → `#failLive` → 插件永远起不来（`PLUGIN_CRASHED`）。账号实例数在
     实例服务里本来就不设限（mail / mcp / im 同口径）。
  3. **执行型产物下载没有字节上限**：`imageBytes` 对插件返回的 URL 直接
     `arrayBuffer()`（图片无任何上限）；视频只预检 `content-length`，chunked / 谎报的
     响应仍会整份读进内存——不可信 URL 可打爆宿主内存。
  4. **条目级「未保存先测」对执行型条目静默忽略 `keyOverride`**：数据型条目走
     `#resolvePluginInstance(..., keyOverride)`，托管路径不读它——用户在实例表单改 Key
     后点「测试连接」实际测的是已存 Key（误导），新增实例未保存时也无从测试。
  5. **Bot 条目 16 条上限计入不可达引用**：插件被移出 Bot / 卸载 / **更新删掉条目**后
     `capability_entries` 残留不生效却占上限，且卡上没有可取消的勾选框（勾满后新条目
     永久置灰）；后两种情况还会让下一次条目保存因「条目不存在」整批拒绝。
  6. **签名前静态扫描不校验 `runtime.entry` 是否存在，也不拦 community 执行型**：前者的
     包会被安装管线拒绝，后者在客户端必被 `PLUGIN_INCOMPATIBLE` 拒绝——市场都会发布
     「永远装不上」的版本。
  7. **Electron utilityProcess 里 fork 插件未显式 `ELECTRON_RUN_AS_NODE`**：macOS 的
     Helper 二进制实测可按 Node 执行；不同平台 / Electron 版本的 `process.execPath`
     行为并不一致，缺该标志时子进程可能按 Electron 应用启动而不是执行插件入口。
  8. **`hostApi` semver 解析偏差**：完整版本 `1.2.3` 被当成「>=1.2.3 无上界」（会接受
     2.x），`~1` 被当成 `<1.1.0`（过窄）；该函数此前零测试。
  9. **卸载 / 安装回滚不清插件级 config 敏感字段**：实例 teardown 只按
     `plugin:{scope}:instance:*` 清实例 secrets，`plugin:{scope}:config:*`（D105
     `config.fields` 的 sensitive 值）永久留在密钥库——61 验收锚点却声称「卸载插件
     … secrets 清除」。
  10. 其余小项：条目 displayName/model 进工具描述前未清洗（控制字符 / 双向控制可直接进
      系统提示词）；扩展中心条目行对执行型条目的 `engine: null` 渲染出字面「null」；取消
      信号在 `isAborted` 检查与 `addEventListener` 之间触发会永久丢取消（只能等超时）；
      空闲回收路径未取消宿主代发的在途 `net.fetch`（fire-and-forget 请求会挂到 15 分钟
      上限）；`plugins.setBotCapabilityEntries` 对未安装插件的违规文案误报「条目不存在」；
      试点 `src/main.ts` 头注释 / 测试注释 / P4 步骤仍写「同步协议」。
- 决定：逐项修复，不改变 D125 的对外契约：
  - 执行体来源**逐条判定**（`entry.engine !== undefined ? 'engine' : 'plugin'`）；混合
    插件的 engine 条目继续走 `MEDIA_ENGINES`，托管路径只接不填 engine 的条目。
  - 新增 `PLUGIN_RUNTIME_MAX_INIT_INSTANCES = 64`（协议安全界），宿主按此截断 init
    列表；超出的实例仍可在调用时经 `context.credentials` 取得凭据。
  - 新增 `readBodyCapped(response, maxBytes)`：`content-length` 预检 + 流式累计，超限
    `cancel()` 并返回 null；图片 30MB（附件上限同量级）、视频沿用 200MB。
  - `MediaEntrySource.sensitiveFieldKeysOf` + `VendorCallContext.credentialOverrides` +
    `PluginCallContext.credentialOverrides`：仅 `testCapabilityEntry` 携带，宿主在实例
    secrets 之后同名覆盖；真实调用路径不经过。
  - Bot 条目上限与保存只认「已添加（`plugin_ids`）、已安装、且条目仍在当前清单投影里」
    的引用；残留引用在下次保存时清理（core 的软引用语义不变）。
  - 静态扫描补 `runtime.entry` 存在性（缺失 / 符号链接 = fail）；签名侧拒绝
    community 层级的执行型包（市场只有 verified 可装）。
  - `PluginRegistry.#teardown` 在实例 teardown 之后按 `plugin:{scope}:` 前缀兜底清理
    该插件全部 secrets（config + 实例 + 清单改名残留）；作用域编码单射、前缀带结尾
    冒号，不会误伤命名空间相近的其它插件；失败只 warn。
  - `minimalPluginEnv` 在 Electron 宿主追加 `ELECTRON_RUN_AS_NODE=1`（纯 Node 宿主不变，
    有单测）。
  - semver 解析按 npm 语义修正（`^0.x` caret、`~1`、完整版本精确匹配），补
    `plugin-runtime-version.test.ts`（此前无覆盖）。
  - 工具描述条目名经 `sanitizeDisplayText`；条目行文案 `entryDetailText`（engine null
    不显示）；取消在注册监听后复查 `aborted`；未安装插件的违规文案分开；试点文档 /
    注释统一为异步任务实现（DEV-124 标注被 DEV-130 修订）。
- 测试证据：定向测试（`node scripts/run-tests.mjs run`）覆盖 plugin-registry / plugin-host /
  plugin-bridge / media-entry-resolution / media-tools / media-delivery / gateway-read-only /
  scan-plugin-runtime / sign-plugin-index / plugin-capability-model / plugin-runtime-version /
  plugin-sdk client + host-channel / shared protocol / paths / usage / migrations / safe-dispatcher
  ——**26 个文件 / 463 个用例通过 / 0 失败**；renderer（bot-panel / plugins / extension-center /
  chats / i18n）+ locales ——**63 个文件 / 590 个用例通过 / 0 失败**（2026-11-16）。
  `pnpm --filter @kepcup/core typecheck`、`@kepcup/shared` / `@kepcup/plugin-sdk` /
  `@kepcup/desktop`（svelte-check 0 error / 0 warning）通过。全量 `pnpm test` 收口：
  **804 个文件通过 / 3 跳过，8721 passed / 44 skipped / 0 failed**（2026-11-16）。
- 已更新的文档：本条；61 §12.3 / 验收锚点；`todo/plugin-runtime/P4-governance-pilot.md`；
  `plugins/dashscope-t2i/src/main.ts` 头注释。

### DEV-133 图像 / 视频生成插件化收口（内置引擎与全局槽位删除）

- 状态：已落实
- 阶段：媒体插件化（feat/media-pluginization，2026-11-17）
- 是否阻塞：否
- 动机：图片生成与视频生成在应用内的实现路径（dashscope / volcengine 内置厂商适配器方法 +
  `settings.capabilityModels.image/video` 全局槽位 + `media.generateImage / generateVideo /
  videoStatus` RPC + 设置页槽位卡）与 D124/D125 已跑通的插件条目通道并存，且厂商侧模型
  更新节奏远快于应用发版——这两类「生成型」能力没有跨厂商事实标准接口，内置引擎每接一个
  新模型都要发版。用户决策：此类能力统一交给能力模型插件（dashscope-t2i 图片试点已跑通；
  视频生成插件由后续独立提供，不在本次范围），应用内实现整体删除。
- 方案：
  - shared：`capabilityModelsSchema` 删 image / video 键（存量设置 JSON 残留键随 zod parse
    静默剥离）；`VENDOR_DESCRIPTORS` 两家能力矩阵去 image / video、预置模型删除对应组
    （presets 键类型收窄为 `Exclude<ModelCapability, 'image' | 'video'>`）；设置目录
    `CAPABILITY_SETTING_IDS` / `CAPABILITY_ITEMS` 删两项；RPC 删
    `media.generateImage / media.generateVideo / media.videoStatus` 三方法（含 schema 与
    APP_METHODS 登记）；`HostCapabilityPrerequisite` 的 capability-model 前置收窄为
    multimodal / tts / asr（image_generation / video 包前置置 null）。`ModelCapability`
    枚举与 `MEDIA_CONTRACT_METHOD_WIRE` **不动**（插件清单条目仍声明 image / video，
    执行型插件仍实现 generateImage / submitVideo / videoStatus / cancelVideo）。
  - core：dashscope / volcengine 适配器删 generateImage / submitVideo / videoStatus /
    cancelVideo（synthesizeSpeech / transcribeSpeech / embed / understandImage / rerank
    保留）；openai-compatible 通用适配器**补齐标准接口**——`synthesizeSpeech`
    （POST `{baseUrl}/audio/speech`，voice 缺省 alloy，二进制响应 → base64）与
    `transcribeSpeech`（POST `{baseUrl}/audio/transcriptions`，multipart file+model(+language)，
    文件名按 audioMime 映射扩展名），引擎 capabilities 改 `['embedding','tts','asr']`；
    `MediaService` 的 image / video 解析改**条目路径 only**（`#resolveEntryOnly`：Bot 绑定
    条目 → 条目解析，否则插件导向的 `CAPABILITY_NOT_CONFIGURED`，不再回落全局槽位；
    `videoStatus` 的 provider 恒为插件实例 id，按条目仓库往返）；`testCapability` /
    `#runProbe` 的 image / video 探针分支保留（`plugins.testCapabilityEntry` 条目测试仍用）；
    `providers.test` 缺省路由探测顺序去掉 image / video。
  - 安装期校验：`PluginRegistry.#assertEnginesKnown` 追加「数据型条目声明的能力必须落在
    引擎 capabilities 内」，违反即拒装 / 拒更新；已装的旧清单运行到生成条目由适配器能力
    检查给出 `NOT_IMPLEMENTED`，逐步收敛。
  - 官方数据包：`plugins/dashscope`（20 → 13 条）与 `plugins/volcengine-ark`（7 → 3 条）
    删除绑定内置引擎的 image / video 条目并 bump 版本——builtin 包不走安装管线，保留即
    是常驻的死条目（勾选后调用必 NOT_IMPLEMENTED）；`plugins/dashscope-t2i` /
    `reference-media` 的执行型（无 engine）image / video 条目不动。
  - 渲染层：能力槽位列表删 image / video 两卡（`CAPABILITY_MODEL_KEYS`）；设置卡与
    i18n 清理只为这两项服务的键；`setup-alias` 对 image / video 的 capability-model
    失败需求不再映射设置目录（条目已不存在），`SettingSetupBody` 新增插件导向分支
    （说明文案 + 打开扩展中心 + 已设置好继续）；`agents.capabilities.image_generation /
    video` 描述改插件导向；`settings.capability.image/video` 两个**能力标签键保留**
    （旧模型行仍可能声明这两种能力，供应商详情 badge 需要渲染）。
- 关键取舍：
  1. **ASR / TTS 保留全局槽位**：语音输入（26 号）与语音回复（53 号）是**无 Bot 上下文的
     前台功能**，`media.transcribeSpeech` / `media.synthesizeSpeech` 的调用方没有 botId，
     而插件条目是 Bot 绑定域（`botRuntime.capability_entries`）——全局槽位无法被条目接管。
     同时给 openai-compatible 补标准接口，让任意自定义兼容端点提供语音能力（dashscope
     原生 TTS 三路分流与 qwen3-asr 通道保留，原生形态优先）。
  2. **rerank / multimodal（看图）不动**：rerank 是记忆管线内部精排（无用户可感知的工具面），
     multimodal 是看图理解（16 号「与对话链路的分工」），两者不在本次「生成能力插件化」
     范围；插件契约（60/61 号）也不覆盖 embed / rerank。
  3. **RPC 三方法删除的核实**：全局 `rg media.generateImage|media.generateVideo|
     media.videoStatus`（排除 dist / node_modules）后，渲染层生产代码零调用（仅
     plugin-runtime 两个测试以契约方法名做夹具，`MEDIA_CONTRACT_METHOD_WIRE` 未动、测试
     无需改）；core 内 orchestrator facade 与 Bot 工具走 MediaService 方法（保留），不是 RPC。
  4. **安装校验错误码选 `PLUGIN_INVALID`**（而非 PLUGIN_ENGINE_UNKNOWN）：引擎已知、
     引擎 × 能力组合非法，属清单数据错误；PLUGIN_ENGINE_UNKNOWN 的文案语义（列出已注册
     引擎）在这里会误导，invalid 家族已有插件清单语义。
  5. **外部代理能力暴露（host-capabilities）最小处理**：image_generation / video 包的
     prerequisite 置 null——工具注入本就按用户勾选（prerequisite 只是「未配置」提示角标），
     无全局槽位可判后不做条目级判定（external agents 的 entriesFor 判定要给
     buildExternalAgentTools 增加 botId 依赖，收益低）；未绑定条目的调用由
     SETUP_REQUIRED → 插件导向卡兜底。
  6. **vendor presets 键类型收窄**而非保留空数组：类型即文档，禁止未来把生成模型预置加回
     内置描述符。
- 测试证据（定向，`node scripts/run-tests.mjs run`，2026-11-17）：
  - shared：`settings-catalog.test.ts` **35/35**（检索 / CAS 路径映射 / closest ids 用例
    改用保留条目）。
  - core 单测（精确数）：media-adapters **30/30**（删 dashscope / volcengine 生成用例，新增
    openai-compatible TTS / ASR 端点 / multipart 扩展名 / 错误归一 5 例，两个适配器补
    「生成方法不再挂载」断言）；media-service **24/24**、media-entry-resolution **24/24**
    （条目链改 tts 数据型 + hosted 双通道，新增 image / video 无全局槽位与旧清单
    NOT_IMPLEMENTED 用例）、media-service-usage **11/11**（记账用例改 tts 全局槽位与
    hosted 条目）、media-tools **41/41**（描述断言同步插件导向文案）、media-engines **8/8**
    （引擎能力矩阵断言更新）、media-delivery **15/15**、plugin-capability-model **16/16**
    （夹具 image→multimodal，新增 PLUGIN_INVALID 拒装用例）、plugin-registry **33/33**、
    plugin-builtin-capability-models **6/6**（条目数口径 20/7→13/3）、plugin-host **55/55**
    （「A/B 对照」用例改纯插件侧集成）、settings-catalog-host **57/57**（capability.image/
    video 用例改 tts / asr）、settings-service **8/8**（迁移用例 image→tts）、
    settings-item-writes **38/38**、paths **10/10**、gateway-read-only **41/41**、
    capability-catalog **26/26**、capability-discovery **21/21**、sign-plugin-index **13/13**、
    plugin-projectors-coverage **6/6**、builtin-plugins **10/10**、settings-prompt-acp **4/4**；
    integration/settings-cards **14/14**（capability.image 流程改 capability.tts），
    integration/response-loop **19/19**（D75「失败 → 设置卡 → 自动续跑」与
    「生成产物确定性投递」两条端到端用例改用保留的 tts 槽位验证——image 内置引擎已删，
    条目通道的产物交付由 media-tools / plugin-host 单测覆盖）；shared
    plugin-runtime-protocol **16/16**（契约方法 wire 不动，零改动通过）。
  - 独立审查修复（本次收口，2026-11-17）：`tools/index.ts` 的 `MIME_BY_EXTENSION`
    补齐音频 / 视频扩展名（mp3 / wav / ogg / m4a / flac / mp4 / webm / mov）——此前
    generate_speech / generate_video 的产物经 `media-delivery → attachments.upload`
    的 guessMime 落成 `application/octet-stream`，渲染层只能退回文件 chip、无法内联
    播放；response-loop 的两条端到端用例因夹具依赖已删的 image 槽位而改写为 tts
    （见上），并对以上改动复跑 typecheck（shared / core / desktop svelte-check
    0 error / 0 warning）与改动文件 eslint（0 error）。
  - renderer（精确数，13 个文件）：setting-card-model **14/14**、card-components **13/13**、
    setup-alias **11/11**（image / video 别名改 null 断言）、settings.svelte **4/4**、
    settings-changed **3/3**、agent-capabilities **8/8**、locales **2/2**、sections **5/5**、
    anchor-scroll **8/8**、bot-plugins **22/22**、plugin-runtime.svelte **9/9**、
    plugin-runtime-view.svelte **9/9**、composer-inject **5/5** —— **113 用例 / 0 失败**。
  - typecheck：`pnpm --filter @kepcup/shared typecheck` / `@kepcup/core typecheck` /
    `@kepcup/desktop typecheck`（svelte-check **0 error / 0 warning**）全绿；改动文件
    eslint 干净。全工作区 `pnpm typecheck`（10 个包，含 build）**0 error**。
  - 全量收口（`pnpm test`，2026-11-17，仅此一次）：808 个文件 / 8779 个用例中
    803 文件通过、3 跳过、**2 失败**——遗留的两个 shared 测试仍以已删条目
    `capability.image` 作字段类型 / needs-sensitive-input 夹具
    （`settings-merge-validate.test.ts`、`settings-mode.test.ts`）。改为保留的
    `capability.tts` 后单跑 **37/37 通过**（eslint 干净）；其余 8733 用例全绿
    （44 skipped），无其他回归。
- 已更新的文档：本条；`docs/design/16-capability-models.md`（能力矩阵、槽位结构、适配层
  契约、image/video 章节改插件唯一通道、连通性测试、数据包口径）；
  `docs/design/20-conversation-media.md`（工具能力来源、SETUP_REQUIRED 分流、新增 4.1
  语音标准接口小节）；`plugins/dashscope` 与 `plugins/volcengine-ark` 的 plugin.json
  描述与 README 条目口径随数据更新。

### DEV-134 消息变更时间 `messages.updated_at` 由 SQLite 触发器维护

- 状态：已落实（迁移 `0078_principal_messages` 的触发器 `messages_touch_updated_at`,T1 落地）
- 阶段：团队服务器 T1（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：62.11 C6 的 `messages.changedSince` 增量补拉需要消息级「内容变更时间」。仓库约定时间由 infra/clock 注入维护（不依赖数据库时钟），但消息内容被原地改写的位置有十余处（`settings/host.ts`、`schedule/service.ts` ×4、`dispatch/tasks.ts` ×3、`updateStreamingText`、`edit` / `recall` 等），逐一在应用层维护 `updated_at` 既侵入面大也容易漏改。
- 影响范围：`packages/core/migrations/main/`（触发器 DDL）、`domain/messages.ts`（映射与补拉比较）。
- 可选方案：a) 逐改写点维护 `updated_at`；b) SQLite `AFTER UPDATE OF content_json, status, edited_at` 触发器写 `CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`。
- 推荐 / 决定：b。触发器只在内容 / 状态真正变更时触达，补拉比较用 `coalesce(updated_at, created_at)`；该列仅用于增量补拉排序，不参与业务语义，数据库时钟精度足够。
- 已更新的文档：本条；PROGRESS.md T1 节。

### DEV-135 62.11 C6「删除以墓碑体现」的 core 侧口径

- 状态：已落实（`changedSince` 覆盖编辑 / 撤回 / 状态变化,T1;桌面缓存以 `team.bootstrap` 全量对账 + `changedSince` 两层同步,T8）
- 阶段：团队服务器 T1（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：62.11 C6 写「删除以墓碑体现」，但 core 的消息模型没有消息级软删除——物理删除只有会话删除级联与 `purgeTaskInterim`（用户不可见的中间气泡），没有可承载墓碑的消息行。
- 影响范围：`messages.list` 的 `changedSince` 语义（T1）；客户端缓存同步策略（T8）。
- 可选方案：a) core 新增消息级软删除列（扩大休眠面）；b) `changedSince` 覆盖编辑 / 撤回 / 状态变化（含 recalled），会话级删除 / 归档 / 移出（ Bot 视角）不在消息流里体现，由团队层 `team.bootstrap` 全量对比收敛。
- 推荐 / 决定：b。单用户语义零新增；T8 桌面缓存以 `team.bootstrap` 会话全集对账 + `changedSince` 消息级补拉两层实现同步。
- 已更新的文档：本条；PROGRESS.md T1 节。

### DEV-136 C15 `provisionWorkdir` 入参改为 `(conversationId, name)`

- 状态：已落实（`principal/ops.ts` 按此签名实现,T2）
- 阶段：团队服务器 T2（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：62.11 C15 设计签名为 `provisionWorkdir(root, name)`；core 缝 `workdirRoots` 已提供根列表，宿主侧再传根既冗余也扩大了 core 暴露面。同时按 README 固定契约把宿主写入口的成员查询命名为 `hasPrincipal`（core 不出现 member 语义）。
- 决定：`provisionWorkdir(conversationId, name)`——在 `workdirRoots[0]` 下建目录并绑定到会话；根由 `CoreServicesOptions.workdirRoots` 提供。
- 已更新的文档：本条；README 固定契约（已按此写）；PROGRESS.md T2 节。

### DEV-137 C15 join/leave 系统消息措辞沿用缝文本

- 状态：已落实（缝文本即交付文案,T6）
- 阶段：团队服务器 T6（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：T6 任务书要求加入 / 移出落「{name} 已加入项目组 / 已退出」，C15 缝 `principalOps.join/leave` 的既有通用文案为「{name} 已加入 / 已离开」；在 core 侧参数化文案会往通用缝里掺宿主语义。
- 决定：接受缝文本（62.04 §4 的会话类型上下文在消息所在会话里已可辨）；「项目负责人已转交给 {name}」按任务书精确落地（`appendSystemMessage`）。
- 已更新的文档：本条；PROGRESS.md T6 节。

### DEV-138 C15 join/leave 不补发 conversation.updated

- 状态：已落实（不补发;服务端由团队层 `onRosterChanged` 直清事件门缓存,T6）
- 阶段：团队服务器 T6（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：名册写不发布 `conversation.updated`，理论上依赖该事件刷新的消费者看不到名册变化；但 `conversationSchema` 载荷不含人类名册（项目组无 principals 字段），补发对客户端名册刷新零增益。
- 决定：不补发。服务端事件门的成员资格缓存由团队层 `onRosterChanged` 直清（join/leave/transfer/删除全覆盖，isolation 断言移出即断流）；客户端名册刷新由可见系统消息（message.created）驱动（T7）。
- 已更新的文档：本条；PROGRESS.md T6 节。

### DEV-139 team.profile.push 证据标记落空数组

- 状态：已落实（evidence 落 `[]`,T6;`profile_items` 未加 origin 列——按 `source:'explicit' + contributed_by NULL` 组合辨识,收编评估维持不做）
- 阶段：团队服务器 T6（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：T6 任务书要求上行条目 `evidence_json` 写 `[{"kind":"client-sync"}]` 作来源标记；evidence schema 是冻结的 shared 契约（`{messageId, conversationId}` 对），该形状不容许；任务书预案「给 `profile_items` 增可空 origin 列」属 core 迁移。
- 决定：evidence 落 schema 最小形状 `[]` + `source:'explicit'` + `contributed_by NULL` 组合辨识上行条目；T9 前评估是否给 `profile_items` 加可空 `origin` 列收编。
- 已更新的文档：本条；PROGRESS.md T6 节。

### DEV-140 team.usage.mine 无 byBot 口径

- 状态：已落实（byBot 随 T9 用量分摊全量分摊行兑现,byDay 桶边界仍按服务器本地日——62.07 §3「时区暂按服务器时区」立场,展示层标注）
- 阶段：团队服务器 T6（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：任务书把 byBot 列为可选字段；T6 钉定的 core 聚合缝 `UsageService.sumByPrincipal` 无 per-bot 分组口径。另 byDay 的 `dayStart` 标 UTC 午夜而 core 聚合按服务器本地日（62.07 §3「时区暂按服务器时区」立场，仅展示层桶边界标注差异）。
- 决定：T6 只出 byDay；byBot 与时区口径在 T9 用量分摊（`ledgerSince` 全量分摊）时统一。
- 已更新的文档：本条；PROGRESS.md T6 节。

### DEV-141 私有 Bot 配额为运行配置，管理台可视化调节面后置

- 状态：已落实（`--max-private-bots` / settings.json / env;管理台 T10 经「服务器设置」白名单键 `max-private-bots` 可视化调节,私有 Bot 页显示每成员计数与上限）
- 阶段：团队服务器 T6（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：每成员私有 Bot 上限（默认 5）任务书说「管理台可调」；管理台全量在 T10。
- 决定：上限先经 `--max-private-bots` / settings.json / env 调节（并发安全经 per-member 互斥保证）；管理台可视化调节面随 T10 管理台补。
- 已更新的文档：本条；PROGRESS.md T6 节。

### DEV-142 P1 融合视图只覆盖会话级能力，重型面板跳独立团队窗口

- 状态：已落实
- 阶段：团队服务器 T7（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：62.08 §3 的融合视图理想形态是全功能；但看板 / wiki / Bot 详情等重型面板约百个文件依赖单例 `core`，P1 全量来源化风险与工作量不成比例。
- 决定：P1 融合范围收敛为会话级能力（通讯录 / dm / 直聊 / 项目组聊天、消息收发编辑撤回、附件、审批卡、草稿与 presence、@ 成员、项目成员面板）；团队条目上的看板 / wiki / Bot 详情等入口在融合视图中以「在团队窗口打开」跳转 T5 的远程进程窗口。长期以按面板逐步来源化推进。
- 已更新的文档：本条；PROGRESS.md T7 节。

### DEV-143 safeStorage 不可用时团队凭据不持久化

- 状态：已落实
- 阶段：团队服务器 T7（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：桌面团队连接的成员 token 计划经 `safeStorage` 加密落 `<userData>/team-servers.json`；Linux 无钥匙串等场景 `safeStorage.isEncryptionAvailable()` 为 false，明文落盘不可接受。
- 决定：`safeStorage` 不可用时拒绝保存 token（「记住我」强制 false），token 仅主进程内存持有（重启后需手动重新登录）；不写明文、不做自制加密兜底。
- 已更新的文档：本条；PROGRESS.md T7 节。

### DEV-144 手写最小 RFC 6455 客户端替代全局 WebSocket

- 状态：已落实
- 阶段：团队服务器 T7（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：任务书指定主进程桥接用全局 `WebSocket` 连团队服务器 `/rpc`；实测 Node/Electron 的 `WebSocket`（undici）构造器不接受自定义头（第三参 options 被静默忽略、URL userinfo 不产生 `Authorization` 头），而 member-hub 鉴权只认 `Authorization: Bearer` 且拒绝 URL 查询串 token——Bearer 握手无法完成；任务书同时禁止新增 `ws` 依赖。
- 影响范围：`apps/desktop/src/main/team-bridge.ts`（仅桌面主进程；core / apps/server 不受影响）。
- 可选方案：a) 放宽 hub 接受查询串 token（扩大攻击面：token 进日志 / Referer，否决）；b) 新增 `ws` 依赖；c) 手写最小 RFC 6455 客户端。
- 决定：c——约 250 行 http Upgrade + 帧编解码（只实现文本帧 + 控制帧）：客户端→服务端帧恒掩码、服务端帧带掩码或 RSV≠0 拒 1002、帧长与分片累积总量对齐 hub 侧 `RELAY_MAX_FRAME_BYTES`（超限 1009 不进缓冲）、close 握手回显 code（1 字节非法载荷回空）、错误路径全部收敛到重连；协议面测试覆盖（含 64 位超限 / 分片重组 / 分片中 ping 等 8 例）。与「不新增依赖」约束一致。
- 已更新的文档：本条；PROGRESS.md T7 节。

### DEV-145 团队来源系统级通知后置

- 状态：已决定（后置，未排期——T11 最终报告列入未做项）
- 阶段：团队服务器 T7（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：桌面融合视图的团队消息提醒是渲染层被 @ toast（svelte-sonner），不走主进程系统通知链路（本机 core 的 onNotify 桥只接本机 core）；62.01 S12 的系统级通知（免打扰感知）口径未达成。
- 影响范围：仅体验层；消息本体渲染与未读角标不受影响。
- 决定：P1 交付渲染层被 @ toast（quietHours 在发送点抑制团队来源提及提醒）；系统级团队通知需主进程桥接的团队事件通知面扩展，作为遗留项另行安排（不承诺 T10——T10 任务书无此项；T11 收口时在未做项中如实列出）。
- 已更新的文档：本条；PROGRESS.md T7 节。

### DEV-146 多人类团队会话的未读静默口径两条渲染路径不一致

- 状态：已落实（T11 收口窗口内执行——渲染层 `features/chats/unread.ts` 增共享判定 `teamMessageArrival`（仅自己回声静默 + `principal:<自己>` 计提及）,本机列表路径（`chat.svelte.ts`）的团队上下文（`teamContext.member` 为权威）与团队切片（`chat-team.svelte.ts`）接线同一判定,新增 `chat-team-arrival.svelte.test.ts` 用例;无主体上下文（单用户本机）保持「user 一律静默」现状不变。渲染层改动属 T11 收口代码批,提交由 orchestrator 收尾）
- 阶段：团队服务器 T7（分支 team-server，2026-11-20）
- 是否阻塞：否
- 问题：本机列表路径（`chat.svelte.ts`，T5 web 团队上下文同样走它）沿用 `isSilentOnArrival` 的「senderType='user' 一律静默」单主体口径——多人类团队会话里其他成员的聊天消息不计未读；T7 团队切片（`chat-team.svelte.ts`）已收紧为「仅自己回声静默」（人类发送的消息计未读、人类 @ 计提及）。同一团队会话在两条路径下未读数可能不一致。
- 影响范围：T5 web 同源路径的团队会话未读显示；单用户本机行为不变（本机所有 user 消息都是本人回执）。
- 可选方案：a) T7 一并统一本机列表路径（审查期单方面改 T5 已验收行为，回归面不可控）；b) 维持两口径到 T11 统一。
- 决定：b——T11 收口时把「仅自己回声静默 + 人类 @ 计提及」落到本机列表路径的团队会话（需区分来源与本人主体；单用户路径行为不变），统一后跑相关定向测试复核。
- 已更新的文档：本条；PROGRESS.md T7 节。

### DEV-147 缓存分区标识的路径注入双保险与加密驱动 types 映射

- 状态：已落实
- 阶段：团队服务器 T8（分支 team-server，2026-11-21）
- 是否阻塞：否
- 问题：① `platform.teamCache.*` 的分区标识（serverHash / memberId）来自渲染层 IPC 入参并拼进 `<userData>/team-cache/<serverHash>/<memberId>/` 文件系统路径，移交版 zod schema 仅 `min(1)`，路径安全完全押在 service 层 `sanitizePathSegment` 兜底上；② `better-sqlite3-multiple-ciphers` 的 exports map 无 types condition，`apps/desktop` 直接依赖后 tsc 需要类型映射。
- 影响范围：`packages/shared/src/rpc/methods.ts`（platform.teamCache 入参 schema）、`apps/desktop/src/main/team-cache/service.ts`、`apps/desktop/tsconfig.node.json`。
- 决定：① 双保险——shared zod 以 regex 钉死格式（serverHash 恰 16 位小写 hex，= `remoteProfileHash` 口径；memberId `mbr_` + 白名单字符 1–64，与 team-server 铸造的 `mbr_+ULID` 兼容）+ service 层 `assertPartitionSegments` 第二道（直连 in-process 调用不过 zod）+ `sanitizePathSegment` 降为第三道兜底；注入形状用例覆盖。**后续规范：凡「渲染层入参 → 文件系统路径」的平台方法沿用「schema regex 钉格式 + service 层同款校验」双保险，不得只靠 sanitize 兜底。** ② `tsconfig.node.json` 增 driver paths 映射（`packages/core` tsconfig 同款先例；最小构建配置改动，非依赖变更）。
- 已更新的文档：本条；PROGRESS.md T8 节。

### DEV-148 用量分摊 token 取整采用最大余数法

- 状态：已落实
- 阶段：团队服务器 T9（分支 team-server，2026-11-21）
- 是否阻塞：否
- 问题：任务书未定均摊取整口径；朴素 `round(t/n)` 在人数 ≥5 时合计与账行总额出现最多 ⌊n/2⌋ token 的差额（审查用例：7 token / 5 人 → Σ=5≠7），三口径合计与账表总额守恒断言会失败。
- 影响：`apps/team-server/src/team/usage.ts` 的 `distributedShare`；`usage_allocations` 的 token 列语义。
- 决定：**最大余数法**（base = floor(t/n)，余数按余数大小摊给前几名）——Σ tokens 恒等于账行总额；cost 为实数本就精确，双守恒；`mine` / 报表展示的「成员 token」语义为**分摊额**而非精确消耗（已在迁移注释与 PROGRESS 写明）。
- 已更新的文档：本条；PROGRESS.md T9 节。

### DEV-149 宿主工具 resolution_withdraw 的 reason 截断

- 状态：已落实
- 阶段：团队服务器 T9（分支 team-server，2026-11-21）
- 是否阻塞：否
- 问题：`team.resolutions.withdraw` RPC 入参有 zod `max(500)`，但宿主工具 `resolution_withdraw` 走引擎 JSON Schema 面，引擎不校验长度约束——Bot 可写超长留痕文案进系统消息。
- 影响：`apps/team-server/src/team/resolutions.ts` 状态机 withdraw 入口。
- 决定：状态机 `withdraw` 入口对 reason 统一 `trim().slice(0, 500)`（RPC 与工具双入口同保护，与 RPC zod 对齐，截断不报错），测试断言工具路径 600 字输入落 500 字留痕。
- 已更新的文档：本条；PROGRESS.md T9 节。

### DEV-150 分身契约的 additive 扩展（setAway client / avatarRevoked targetClientId）

- 状态：已落实
- 阶段：团队服务器 T10（分支 team-server，2026-11-21）
- 是否阻塞：否
- 问题：62.06 的分身运行端语义需要「哪条连接设置的离开」与「定向撤销哪条连接」，但 T6 冻结的 `team.presence.setAway` 契约没有连接身份字段（avatarSetBy 可能记为 null，运行端判定退化），`team.avatarRevoked` 也只能成员级广播（会误投同成员其它连接）。
- 影响：shared `team/methods.ts`（setAway 增可选 `client`，D119/D121 同形）、shared `team/events.ts`（avatarRevoked 增可选 `targetClientId`）、`identity-binding.ts` CLIENT_BOUND_METHODS 增 setAway、member-hub 广播路径增连接级例外。
- 决定：两处均为**可选字段 additive 扩展**——旧客户端零感知（不带 client = 旧行为；不带 targetClientId = 原成员级广播）；运行端判定对 deviceId null 一律 fail-closed（origin='avatar' 全拒）。按 D121 先例登记为契约注记。
- 已更新的文档：本条；PROGRESS.md T10 节。

### DEV-151 管理台新包依赖与产物裁决

- 状态：已落实（依赖）/ 已决定（产物与 allowBuilds）
- 阶段：团队服务器 T10（分支 team-server，2026-11-21）
- 是否阻塞：否
- 问题：① 01-conventions 要求大依赖登记——新包 `@kepcup/team-console` 引入 React 全家桶与 Astryx 设计系统；② `@astryxdesign/core` 带 postinstall（打印 astryx init 提示），pnpm v11 不批准会 ERR_PNPM_IGNORED_BUILDS 破坏 `pnpm -r build`——allowBuilds 登记超出任务书名义文件清单；③ 管理台构建产物（约 840KB）是否随分支提交。
- 影响：`apps/team-console/package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.gitignore`。
- 决定：① 依赖**精确锁定**（react/react-dom 19.3.1、vite 7.3.6 与仓库一致、@vitejs/plugin-react **5.1.4**（vite 7 peer 匹配线，6.x 强制 vite 8；样式走 StyleX babel，仅用其 JSX 运行时与 fast refresh）、@astryxdesign/core / theme-neutral 0.7.16、@stylexjs/stylex 0.19.2；未装无作用域 `astryx`）；private / UNLICENSED / 仅存 team-server 分支不进 main。② allowBuilds 登记经实读核实（postinstall 一次性提示、`main().catch(()=>{})` 永不失败、dist 随包发布）——**维持**；升级该包时需复核 postinstall 仍满足承诺。③ **dist 不入库**（`.gitignore` 增 `apps/team-console/dist/`）：开发/验收现场 `pnpm --filter @kepcup/team-console build` 产出，Docker 镜像内构建，team-server `--console-dir` 缺省指向 `../team-console/dist`。另：`team.memory.share` 入参为 `memoryId`（T9 冻结契约）而任务书写作 `itemId`——命名口径差异非语义分歧，console revoke-share 兼容两种审计形状。
- 已更新的文档：本条；PROGRESS.md T10 节。

### DEV-152 worktree 沙箱需要放行共享对象库（`.git/objects`）

- 状态：已落实
- 阶段：D140 W5（分支 feat/d140-autonomy-parallel，2026-11-24）
- 是否阻塞：否
- 问题：D140-4 契约（`todo/agent-autonomy-and-parallel-tasks.md` §3.6）写「`readWrite` 增 `.git/worktrees/<name>` 精确子目录；**不**放行 `.git` 其余部分」，但 §6 W5 验收又要求「沙箱内 `git status` / `git diff` / `git commit` 成功」：linked worktree 的 index / HEAD / logs 在 `worktrees/<name>/`，而 `git add` / `commit` 新建的 blob / commit / tree 一律写进**共享对象库** `<git-common-dir>/objects/`（`.git/config`、`.git/hooks` 与其余部分不需要写）。只放行 `worktrees/<name>` 时 `commit` 必然失败（`unable to create ...: Permission denied`）。
- 影响：`packages/core/src/sandbox/policy.ts`（`PolicyTaskWorktree.gitObjectsDir`）、`packages/core/src/workdir/service.ts`（`TaskWorktree.gitObjectsDir`，来自 `readWorktreeMeta` 的 `commondir`）、`packages/core/test/sandbox/worktree-sandbox.test.ts`。
- 决定：在「只放行 worktree 自己的元数据子目录」之外**再放行 `<commondir>/objects`**（精确子目录，opens 的仍是沙箱外宿主执行的同一仓库对象库）。安全取舍：对象库按内容寻址，**常规 git 写入**只是新增（可能不可达的）对象，不能改配置 / hooks / refs（detached HEAD 的 commit 不写 refs），执行面不变；`.git/config`、`.git/hooks`、`.git/index` 仍然禁写（真沙箱用例钉住）。**残余风险（如实记录）**：放行的是整个 `<commondir>/objects` 子树，其中 `objects/info/alternates`（及 `http-alternates`）也落在可写范围内——沙箱内 shell 可直接写它（文件工具写这些路径会走 `#gitControlDecision` 的授权卡，shell 不会）。影响仅限「未来 git 读对象时的后备库」：无法通过它改 refs / config / hooks，也无法伪造与已有哈希冲突的对象；能让主仓在未来读到攻击者预置的、正常不可达的对象。若要彻底关闭，需要给 `SandboxPolicy` 增加 `denyWrite` 并透传到 srt（本期未做，属独立的策略面扩展）。`gitObjectsDir` 与 `gitWorktreeMeta` 一并作为 `buildSandboxPolicy` 的 `taskWorktree` 入参，后续若收紧需同时改契约与用例；两者都由 `readWorktreeMeta` 从 worktree 自己的 `.git` 指针**结构化校验**后给出（`<commondir>/worktrees/<name>` + `commondir`/`gitdir` 回指一致），指针被篡改时返回 null（任务失去写挂载，而不是获得别处的挂载）。
- 已更新的文档：本条；`packages/core/src/workdir/worktree.ts` 模块注释。

### DEV-153 worktree 任务的结算面事实（无 run_changes / 忽略文件不回流 / applyState 是进程内推导）

- 状态：已落实（按实现事实记录，非契约变更）
- 阶段：D140 W5（分支 feat/d140-autonomy-parallel，2026-11-24）
- 是否阻塞：否
- 问题：D140-4 的几个结算面行为在任务书里没有逐条写明，实施后必须以事实呈现：① 影子快照窗口（D140-1 的 `run_changes`）要求 `task_cwd` 在主 workdir 内，worktree 任务的 cwd 是**同级**目录 → `beginTaskWindow` 直接跳过，worktree 任务没有 `run_changes` 行；② 「应用」的补丁由 `git add -A -N` + `git diff <base>` 生成，`add -A` 尊重 `.gitignore` → 隔离目录里生成的**忽略文件**（构建产物、`node_modules` 等）不会回到工作目录；③ `applyState` 是 `WorktreeService` 的进程内 Map + 按「树是否存在」兜底推导；④ 结算卡的待决定项是进程内回调，重启时 `cancelAllPending` 会把它标为 cancelled；⑤ 任务失败自动重试（同一 run id 重新入队）复用原树，只有用户 `runs.retry`（新 run）才建新树；⑥ `git apply --3way` 隐含 `--index`，用户工作区只要有未暂存改动就会拒绝（「does not match index」），合同里的「三方合并」按字面实现会退化成假冲突。
- 影响：`packages/core/src/workdir/worktree.ts`（apply / restore / 私有索引）、`packages/core/src/dispatch/orchestrator.ts`（结算与回调）、`packages/core/src/dispatch/tasks.ts`（retry）、`packages/core/test/unit/worktree-service.test.ts`、`packages/core/test/integration/tasks-worktree.test.ts`。
- 决定：① **不补 run_changes**：worktree 任务的改动记录是「应用到工作目录」卡的 `files` / 增删行与 `task.applyState`；任务详情页的改动列表对它为空（代码注释与本节为证）。② 忽略文件**不回流**：只有 tracked 文件与未忽略的未跟踪文件进入补丁；树被删除 / 回收后这些产物一并丢弃（如需保留，让任务写到仓库内未忽略的路径，或用户在终端里自行处理）。③ applyState 兜底：重启后 surviving 树 = `kept`，缺失树 = `applied`（因此**冲突后重启会显示 kept**；被 reaper 回收的树会误显示 applied——唯一可见偏差，卡本身是事实来源）。④ 重启时未决定的卡变 cancelled、树保留（套用全局「待确认审批 → cancelled」），用户可在终端里手动合并；不做「重启后重新出卡」。⑤ 自动重试复用原树（同一任务的连续尝试，保留半成品；用户重试按契约建新树并把 `task_cwd` 重算为主 workdir）。⑥ 三方合并改为在**私有索引副本**上执行：把用户工作区当前 dirty / 未跟踪 / 已删除的被触路径物化进副本（`hash-object --no-filters` + `update-index --cacheinfo`），再 `GIT_INDEX_FILE=<副本> git apply --3way`——「ours」就是磁盘上的真实内容，用户真实索引从不被改写；补丁生成加 `--no-renames`，让 rename 退化为 delete+add（补丁路径集 = 还原点路径集 = 合并路径集；用户改过其中一侧时如实报冲突，绝不半写）。⑦ 「有改动」的判定用 `git diff <baseOid> --numstat` 而不是契约字面的 `git status --porcelain`：树的起点 `baseOid` 已含用户的未提交改动（`git stash create`），`status` 会把用户的既有改动算成任务的工作、无改动也出卡；`diff base` 才是任务自己的改动面，增删行与文件数也取自同一口径。另：建树（`stash create` + `worktree add`）不取主 workdir 的租约（共享租约不排除写任务，独占租约会违背「worktree 任务与主目录任务并行」的契约），因此同一时刻有主目录写任务时，起点快照可能含它写到一半的内容。
- 已更新的文档：本条；`todo/agent-autonomy-and-parallel-tasks.md` §8 第 10–13 条；`packages/core/src/workdir/worktree.ts` 模块注释与 `apply()` 注释。

### DEV-154 移除 InkCop ACP 外部智能体后的兼容策略

- 状态：已落实
- 阶段：ACP 稳定版升级（2026-11-27）
- 是否阻塞：否
- 问题：InkCop 的 ACP 条目只适用于本机桥、版本无法由官方稳定源锁定，产品决定移除该外部智能体；已有 Bot / settings / agent_sessions 可能仍引用 `inkcop`。
- 影响：`packages/shared/src/domain/agent-catalog.ts`、`packages/shared/src/domain/types.ts`、`packages/core/src/domain/settings.ts`、`apps/desktop/agent-release-gates.json`。
- 决定：目录、release gate、图标与 i18n 一并移除；存量 Bot Profile 的 `agent.id='inkcop'` 在 schema 读取时回落为显式 `builtin`（不跟随应用默认去别的外部 Agent）；`agents.inkcop` 与 `defaultTaskAgentId='inkcop'` 在 settings 读取时清理并尽力写回（只读 / 满盘时只告警、不阻断启动）；`agent_sessions` 旧行惰性保留、不再启动。独立的 InkCop 本机协作（`call_inkcop_agent`）不受影响。
- 已更新的文档：本条；`docs/design/41-inkcop-local-collab.md` §5。

### DEV-155 core 数据访问契约相对执行方案的扩展与豁免

- 状态：已落实（契约）
- 阶段：core 双数据库 P0（分支 core-dual-db，2026-12-05）
- 是否阻塞：否
- 问题：执行方案「固定架构决策」第 1 条最初冻结的数据访问接口是 `Database { dialect; prepare; exec; transaction; close }`、`Statement { get; all; run }`、`RunResult { changes; lastInsertRowid }`、`DatabaseProvider { openMain; openRuns; openMemory; close }`。P0 盘点（`core/src` 非测试代码：DB `prepare` 927 处 / 73 个文件、`transaction` 68 处 / 26 个文件）实测出三类事实是最初接口没有覆盖的：① 存在第 4 类库——每项目一个 `wiki.db`（只有一张 `wiki_fts` 虚表的全文索引库，建表是内嵌 DDL、不走 `runMigrations`），provider 没有它的入口；② 业务代码有 3 处读取 `db.inTransaction`（`packages/core/src/workbench/todo-service.ts` 的 `deliverBoardChanged` / `withTransaction`、`packages/core/src/domain/conversations.ts` 的 `#publishUpdated`），集成测试 `packages/core/test/integration/board-service.test.ts` 还断言了它的行为；③ 30 处事务用 `.immediate()`（`BEGIN IMMEDIATE`）。另一方面，better-sqlite3 的大量子 API 在业务代码里使用数为 0，需要明确划在契约之外，免得 P1A 为了「覆盖」它们返工。
- 影响：`packages/core/src/data/types.ts`（新）、`packages/core/src/index.ts`、`packages/core/test/unit/data-contract.test.ts`（新）。只有类型，不改任何运行时行为。
- 决定：① **契约冻结为下面的形状并从 `@kepcup/core` 导出；只有类型、没有任何实现**（SQLite adapter 留给 P1A，PostgreSQL adapter 留给 P2；接口不 import better-sqlite3 / pg，测试里用一个不依赖任何驱动的假实现证明可实现）：

  ```ts
  export type SqlDialect = 'sqlite' | 'postgres';
  export type TransactionMode = 'deferred' | 'immediate';
  export interface TransactionOptions { mode?: TransactionMode }
  export interface RunResult { changes: number; lastInsertRowid: number | bigint }
  export interface Statement {
    get<T = unknown>(...params: unknown[]): Promise<T | undefined>;
    all<T = unknown>(...params: unknown[]): Promise<T[]>;
    run(...params: unknown[]): Promise<RunResult>;
  }
  export interface Database {
    readonly dialect: SqlDialect;
    readonly inTransaction: boolean;
    prepare(sql: string): Statement;
    exec(sql: string): Promise<void>;
    transaction<T>(fn: (tx: Database) => Promise<T>, options?: TransactionOptions): Promise<T>;
    close(): Promise<void>;
  }
  export interface DatabaseProvider {
    openMain(): Promise<Database>;
    openRuns(): Promise<Database>;
    openMemory(botId: string): Promise<Database>;
    openWiki(projectId: string): Promise<Database>;
    close(): Promise<void>;
  }
  ```

  ② **相对最初冻结的接口补三处**（均为实测后补，完整语义见各成员 JSDoc）：`DatabaseProvider.openWiki(projectId)`——每项目一个 `wiki.db`，是 main / runs / memory 之外的第 4 类库；`Database.inTransaction`——3 处业务读取且有测试断言；`transaction` 的可选第二参数 `{ mode }`——30 处 `.immediate()` 改写为 `transaction(fn, { mode: 'immediate' })`（对应 `BEGIN IMMEDIATE`，PostgreSQL 下忽略）。③ **事务语义**：`prepare` 同步返回且不做 I/O，`get / all / run` 才异步；`transaction` 的回调拿到事务绑定句柄 `tx`，**回调内只用 `tx`**（连接池下经根句柄执行的语句会落到事务之外），嵌套走 `tx.transaction(...)`（两种方言都用 SAVEPOINT），回调抛错即回滚、返回值透传；`inTransaction` 对回调拿到的 `tx` 恒为 `true`，单连接 adapter（SQLite）的父句柄在事务期间也是 `true`，**连接池 adapter（PostgreSQL）的根句柄恒为 `false`**。④ **明确不进契约**：`iterate / pluck / raw / columns / expand / safeIntegers / bind`、`Statement.readonly`、命名参数对象、`db.pragma / function / aggregate / loadExtension / backup`，以及 `db.transaction(fn)` 返回可调用函数的同步形态。原因：业务代码里前一组子 API 使用数为 0；`iterate`、`Statement.readonly`、命名参数与「位置参数在前、命名对象垫后」的混用只出现在 widget 用户自定义 SQL 路径（父进程 `packages/core/src/widgets/query-gate.ts` 校验 + `query-runner.ts` 子进程脚本文本执行），该路径整体豁免于异步化、保持 SQLite 专属；`pragma` 等是 SQLite 专属能力，留在 adapter 内部。⑤ **参数与行值**：只支持位置参数（`?` 占位），「传一个对象做命名绑定」不属于契约（PostgreSQL adapter 可直接拒绝；唯一一处业务调用 `packages/core/src/domain/agent-sessions.ts` 的 `upsert` 在 P1B 改成位置参数）；`RunResult.changes` 保持 `number`（66 处读取），`lastInsertRowid` 没有业务读取、保留只为与 SQLite 对齐；行值约定——整数为安全范围内的 `number`、文本 `string`、JSON 列为 `text`（调用方解析）、时间为 UTC 毫秒 `number`、0/1 布尔为 `number`。⑥ **留给后续阶段的已知缺口**：`packages/core/src/workbench/todo-service.ts`（`deliverBoardChanged` / `withTransaction`）与 `packages/core/src/domain/conversations.ts`（`#publishUpdated`）两个文件里共 3 处读取**根句柄**的 `inTransaction`，做「事务内不发事件、最外层提交后才发」的隐式判断。SQLite（单连接）下行为不变，但 PostgreSQL 连接池下根句柄恒为 `false`，该判断不成立；P2 接 PostgreSQL 时必须改成判断显式传入的 `tx`。
- 已更新的文档：本条；P0 盘点文档 `INVENTORY.md` §9「契约冻结」（不随公开仓分发）。

### DEV-156 `DatabaseProvider.supportsFileBackup` 的 additive 扩展

- 状态：已落实（契约）
- 阶段：core 双数据库 P2（分支 core-dual-db，2026-12-06）
- 是否阻塞：否
- 问题：P2 任务书 §4.2 要求 provider 暴露 `supportsFileBackup=false`，并让启动在迁移前跳过文件级备份、迁移失败后不恢复不存在的备份；P0 冻结的 `DatabaseProvider`（DEV-155）没有该字段。P1A 之后实际的 `backupBeforeMigration` 调用点在 SQLite provider 的 `openMain`（`packages/core/src/data/provider.ts`），`start.ts` 只负责创建 provider 并传递 `restoreBackup` 测试缝，因此需要一个跨 provider 的能力标志，而不是在 `start.ts` 复制备份逻辑。
- 影响：`packages/core/src/data/types.ts`、`packages/core/src/data/provider.ts`、`packages/core/src/start.ts`、团队端私有仓的 postgres-adapter provider（PG 实现已迁入 `apps/team-server/postgres-adapter`）。
- 决定：在 `DatabaseProvider` 上增加**可选只读**字段 `supportsFileBackup?: boolean`（缺省 / `true` = 文件级备份可用；`false` = 备份由外部快照负责）；不改 `Database` / `Statement`，旧 provider 缺省保持 `true` 语义。SQLite provider 显式返回 `true`，PostgreSQL provider 返回 `false`。真正的备份调用点（`data/provider.ts` 的 `openMain`）按该字段跳过 `backupBeforeMigration`，此时 `backup === null`，迁移失败分支也不会调用 `restoreBackup`，不会去读不存在的备份文件；`start.ts` 读取该字段并在 `false` 时记录“依赖外部快照”的能力日志，不执行任何备份/恢复。测试：SQLite provider 断言 `true`，PG provider 断言 `false`；备份行为测试仍全部走 SQLite 原路径。
- 已更新的文档：本条。

### DEV-157 `DatabaseProvider.indexes` 与 `SearchIndex` 的 additive 扩展（P3A）

- 状态：已落实（契约）
- 阶段：core 双数据库 P3A（分支 core-dual-db，2026-12-06）
- 是否阻塞：否
- 问题：P0 冻结的 `DatabaseProvider`（DEV-155）只有 `openMain / openRuns / openMemory / openWiki`，而四类全文检索（`messages_fts` / `profile_fts` / `memory_fts` / `wiki_fts`）的 SQL 散在 `domain/messages.ts`、`memory/profile-store.ts`、`memory/store.ts`、`wiki/index-store.ts` 里；P3B 要让 PostgreSQL 用 `*_search` 表实现同一套语义，不能让调用点继续写死 SQLite FTS5 SQL，也不能让 `@kepcup/postgres-adapter` import core 的运行时（分词在 `infra/text-segment.ts`）。
- 影响：`packages/core/src/data/search.ts`（新，契约类型）、`packages/core/src/data/sqlite-search.ts`（新，SQLite 实现）、`packages/core/src/data/search-index.ts`（新，解析 + 显式降级）、`packages/core/src/data/message-search-filters.ts`（新，viewer / 转发排除 SQL，messages 读路径与索引实现共用）、`packages/core/src/data/types.ts`、`packages/core/src/data/provider.ts`、`packages/core/src/data/index.ts`、`packages/core/src/index.ts`、`packages/core/src/domain/{messages,lifecycle}.ts`、`packages/core/src/memory/{store,profile-store,manager,service}.ts`、`packages/core/src/wiki/{index-store,index-manager,fts}.ts`、`packages/core/src/start.ts`。P3V-A 追加：`packages/core/src/data/{vector.ts,sqlite-vector.ts}`（新）、`packages/core/src/data/{search,search-index,provider}.ts`、`packages/core/src/memory/{store,service}.ts`。
- 决定：① 在 `DatabaseProvider` 上增加**可选只读**字段 `indexes?: DatabaseIndexFactory`（`createSearchIndex(db): SearchIndex`，P3V-A 再向同一工厂加可选的向量索引）；`Database` / `Statement` 的方法集不变，原因是索引句柄本来就随 `Database` 走、事务内调用只需要把 `tx` 作为方法的可选尾参传入，不需要给连接接口加能力。② `SearchIndex` 的写入按 kind 分开（`upsertMessages / deleteMessages / deleteMessagesInConversation / upsertProfile / deleteProfile / upsertMemory / deleteMemory / clearMemory / upsertWikiPage / deleteWikiPage / clearWiki / wikiPagePaths / wikiPageCount`），查询统一为 `search(query)`；`SearchQuery` 同时携带 `text`（原文）与 `terms`（`segmentForFts` 去重后的词）+ `mode: 'and'|'or'`，转义与 MATCH / tsquery 构造由各实现负责，`@kepcup/postgres-adapter` 不 import `text-segment.ts`。③ 领域过滤不拆两处：messages 的 `conversation_id`、`status != 'recalled'`、viewer（共享 + 本人私有）、转发结果排除、`order by seq` 与 limit 全在索引实现内（limit 在过滤之后）；memory 的 `status='active'` + 未过期（`now` 由调用方时钟传入）+ bm25 升序；wiki 的 bm25 + `snippet(...)`。④ 事务边界不变：索引方法不自行开事务；`messages.append` 的既有事务把 `tx` 作为尾参传入，其余单语句写入仍是独立语句。⑤ 降级：`createPostgresProvider` 在 P3A 不提供 `indexes`（P3B 实现 `PgSearchIndex`），core 的 `resolveSearchIndex` 对无工厂的 PostgreSQL 句柄返回 `UnsupportedSearchIndex`（写入 no-op、查询空结果、capabilities 全 false），主路径不抛错；无工厂的 SQLite 句柄回落到 SQLite 实现（单测与内嵌场景）。⑥ 移除 `text-segment.ts` 的 `buildFtsQuery / buildFtsOrQuery`（查询构造进实现），保留 `segmentForFts` 并新增 `segmentTerms`。⑦ P3V-A 在同一工厂上增加**可选** `createVectorIndex?(db, { botId }): VectorIndex`（仍然不改 `Database` / `Statement`；`DatabaseProvider.indexes` 仍可选）：`VectorIndex`（`data/vector.ts`，纯类型）以 item id（不是 SQLite rowid）为键，方法为 `capabilities / current / ensure / upsert / delete / knn / exportVectors / vectorsForIds / clear`，不接受事务尾参（向量写入历史上不在事务里）；SQLite 实现 `SqliteVectorIndex`（`data/sqlite-vector.ts`）逐字承接原 `MemoryStore` 的 sqlite-vec 细节（扩展加载、`memory_vec` DDL、`sqlite_master` 探测、rowid 关联、float32 blob 编解码、`meta.embedding_dim/embedding_model`），对外按 item id，内部仍解析 rowid。`resolveVectorIndex(db, indexes, botId)` 与 `resolveSearchIndex` 同规则：有工厂用工厂，无工厂的 SQLite 回落 SQLite 实现，其余方言返回 `UnsupportedVectorIndex`（available=false、`current()` 恒 null、`ensure`→'unavailable'、读写降级）；其 `current()` 不读 stale meta，使 PostgreSQL 在 P3C 之前 `vecDim()` 为 null，不再白跑一次 query embedding。`MemoryStore` 公有 API 除 `upsertVec` 改为 item id、`allActiveWithRowids` 改为 `allActiveIds`（返回 `{id, item}`）外保持不变；SQLite 行为零变化（旧 KNN / 导出 SQL 与常量 `VEC_DEDUPE_K=16`、L2²0.16 均有 oracle 对照测试）。PG 的 `PgVectorIndex` 属 P3C，本切片不写。
- 已更新的文档：本条。

### DEV-158 Plan A schema 工作流的公开仓边界与已知降级（S3）

- 状态：已落实（S3 按此实现；后续切片若补齐，更新本条）
- 阶段：Plan A S3（核心双数据库，2026-12-06）
- 是否阻塞：否（公开 CI 全绿；PG/team 取证在私有仓）
- 问题：S3 把单一逻辑 schema（`packages/core/schema/model.ts`）、不可变 spec（`migrations-src/**`）、生成器、parity 与冻结清单接成长期工作流，但仓库边界决定了以下事实与设计文档的“全量双方言 parity”不完全一致：
  1. **公开 CI 不跑 PostgreSQL parity**：PostgreSQL adapter 与迁移在闭源 `apps/team-server`；公开 checkout 无基线、无 `pg` 驱动。公开 CI 只跑 `schema:typecheck` / `schema:generate:check` / `schema:parity`（SQLite 4 store）；PG 自动 `SKIP` 且不失败。PG parity 在挂载私有 clone 的环境（本地真库）执行（`--require-pg` 可强制失败）。
  2. **team 的生成与冻结在私有仓**：`team` schema、spec、`frozen-migrations.json` 与 team parity 属 S4，不进入公开仓；公开仓只保留 `packages/schema/scripts/lib/targets.mjs` 的路径扩展点与“目录不存在则跳过”的规则。
  3. **`migrations-src` 当前无真实 spec**：工作流已可运行但没有业务迁移输入；启动版本为 SQLite main 0091 / runs 0019 / memory 0007、PG main 0003 / runs 0002 / memory 0004。空输入时 `--check` 仍校验 114 个历史哈希并扫描孤儿，首次真实改表从上述版本开始。
  4. **`memory_search` 的 FK 是 raw 降级点**：emitter 尚不支持“scope 表被声明式 FK 引用”，`memory_items(bot_id,id)` 的复合 FK 用 PostgreSQL `ALTER TABLE … ADD FOREIGN KEY` raw 补齐。模型里的表/列/索引仍完整，只有这一条约束是 raw；未来扩展 scope + FK 后可收回。
  5. **bootstrap 抽取脚本不参与 CI**：`packages/schema/scripts/bootstrap/extract-core-model.mjs` 只从 SQLite 迁移恢复候选结构，无语义 overlay（json/timestampMs/bigint/bool01、scope/names/rowidAlias、PG-only 表），不能覆盖 `model.ts`，也不在 CI 中运行。
  6. **PG 比较必须回放模型 DDL**：PostgreSQL 会重写 CHECK、给默认值加 cast、格式化生成列，`describeExpected(..., 'postgres')` 只能做结构描述；`schema:parity` 因此把 `createSchemaSql(model, 'postgres')` 应用到第二个临时 schema，再 introspect 双方。PG parity 对比会剔除内部表 `schema_migrations`。
- 影响：`packages/schema/scripts/**`、`packages/core/schema/frozen-migrations.json`、`.github/workflows/ci.yml`（仅 schema 步骤）、根 `package.json`（仅 scripts）、`docs/dev/08-schema.md`；闭源侧 `apps/team-server/**` 由 S4 处理。
- 决定：接受上述边界。公开仓只承诺 SQLite parity + 生成器/frozen 安全 + 无私有依赖的 CI；PG/team 的职责与文件放在闭源仓，公共脚本只做能力注入与跳过。
- 已更新的文档：本条、[08-schema.md](08-schema.md) §9、[packages/schema/README.md](../../packages/schema/README.md#migration-workflows3)、[migrations-src/README.md](../../migrations-src/README.md)。

### DEV-159 team schema 落在闭源仓与 `--team` 的跳过语义（S4）

- 状态：已落实（S4 按此实现；后续切片若把 team 移入公开仓，更新本条）
- 阶段：Plan A S4（核心双数据库，2026-12-06）
- 是否阻塞：否
- 问题：S4 需要为 team 数据库建立单一逻辑 schema 与 SQLite/PG parity，但 team 的表/列/SQL
  属闭源资产（`apps/team-server/**`），公开仓不能携带；同时公开 CI 必须在没有私有 clone
  时保持全绿。S3 的生成器与 parity 只认识 core 的路径，私有冻结清单也没有更新入口。
- 影响：`packages/schema/scripts/lib/targets.mjs`（新增 `team.team` 输出目录与
  `TEAM_SPEC_DIR`）、`packages/schema/scripts/lib/generate.mjs`（`srcDirs` / `areas`）、
  `packages/schema/scripts/generate.mjs`（`--src` / `--team`）、`packages/schema/scripts/parity.mjs`
  （`--team`）、根 `package.json`（`schema:generate:team` / `schema:parity:team`）；
  闭源侧 `apps/team-server/schema/**`、`apps/team-server/migrations-src/**`、
  `apps/team-server/server/test/schema-model.test.ts` 与 `server/package.json` 的 typecheck。
- 决定：① team 模型、spec、私有冻结清单与生成 SQL 全部留在私有仓；公开仓只保留路径表与
  通用 CLI 接线，比较器仍只有 `scripts/lib/parity.ts` 一份。② `--team` 只在
  `apps/team-server/server/package.json` 存在时生效；公开 checkout 下
  `schema:generate:team` 打印 `SKIP team ...` 并 exit 0，`schema:parity --team` 同样 SKIP，
  `--require-pg --team` 必须 exit 1。③ `--team` 自动同时校验公开清单与私有清单（合计 137
  个哈希），team spec 因此同时受 core SQLite 与私有 `core.postgres` / `team.*` 冻结段保护。
  ④ 公开 `schema:frozen --update` 只重建 `core.sqlite.{main,runs,memory}`；私有清单的
  `core.postgres` / `team.*` 段由私有仓流程重建并人工核对（没有自动 `--update`）。
  ⑤ team 与公开 PG parity 的 CLI 约定：DSN 不可达 → SKIP（exit 0），`--require-pg` → exit 1；
  私有仓测试 `apps/team-server/server/test/schema-model.test.ts` 走 testkit 的
  `isPgTestAvailable()`，`KEPCUP_TEST_PG_DSN` 显式设置但不可用 → 测试失败（不静默 skip）。
- 已更新的文档：本条、[08-schema.md](08-schema.md) §1/§2/§3/§4/§5/§7/§8/§9。

### DEV-160 D153 后台事务的两处实现偏差（retry 拒绝 / 后台写域）

- 状态：已落实
- 阶段：D153 P6（分支 feat/bot-background-transactions，2026-12-08）
- 是否阻塞：否
- 问题：P6 收口时确认两处实现与执行方案的字面要求不同，且均为有意选择。① **retry 的拒绝语义**：执行方案 `todo/bot-independence-and-background-transactions.md` §4.5 写 `TaskHost.retry` 继承 `background` 并重新过写目录校验，「原任务若因规则变化不再合法，按普通失败结算并说明」；实现是在重试入口直接返回 `INVALID_INPUT`、**不创建新任务**，文案说明后台任务不能写用户工作目录 / 不能使用 worktree / 不能使用 glob 写域，由调用方在前台重新派单。理由：重试由宿主或 UI 发起时，创建一个注定在启动时失败的任务只会多出一条失败记录和一次无意义唤醒；直接拒绝让 UI 把明确原因报给用户，也不制造失败任务。② **后台写域**：D153-11 要求后台写任务只能写 `cwd: 'workspace'`，D123 的 glob 写域却要求任务 cwd 为绑定的工作目录，两者无法同时成立，因此后台 glob 写域实际不可用。执行方案没有把这层冲突写成显式拒绝；实现补了 `start` / `retry` 的 `INVALID_INPUT`（文案给出 `writes: true` + `cwd: 'workspace'` 的替代）与 `start_task` 的 `writes` 参数描述。
- 影响范围：`packages/core/src/dispatch/tasks.ts`（`start` / `retry` 的后台校验与拒绝文案）、`packages/core/src/tools/task-tools.ts`（`start_task.writes` 描述）、`docs/design/66-bot-background-transactions.md`（§7.3 / §11 已知遗留）。执行方案的结论不变：后台仍不能写用户工作目录，后台写任务仍只能用 `writes: true` + `cwd: 'workspace'`。
- 决定：按实现记录，不回退到「创建任务后按普通失败结算」。retry 的拒绝是 API 语义（`INVALID_INPUT`，无副作用）；glob 写域冲突按 D153-11 优先，后台不支持写域，需要写域时由对话轮派前台任务。
- 已更新的文档：本条、[design/66](../design/66-bot-background-transactions.md) §7.3 / §11（已知遗留指向本条）。

### DEV-170 D154 Bot 文件夹的实现偏差

- 状态：已落实
- 阶段：D154（Phase 0–5，2026-12-11，分支 feat/bot-home）
- 是否阻塞：否
- 问题：D154 收口时确认四处与执行方案字面或初始设计不同的实现，均为有意选择：
  1. **Phase 0 两项推迟到 Phase 4**：执行方案把 `bots.deletionPreview` 的 `homeBytes` / `homeFiles` / `homeTruncated` 与设置目录 `bot-panel-tab: files` 排除列在 Phase 0；实际与 `bots.home.*` RPC、「文件夹」tab 同一次提交落地（`18e9e1ca`），避免共享契约先落地导致 core 类型检查失败，也避免 Phase 0 引入测试侧的假扫描。最终行为与设计 §8.2 / §9 一致。
  2. **沙箱敏感文件名的写侧能力受限**：初始设计要求 home 套用 workdir 的敏感文件名保护（`.env*`、`*.pem`、`*.key` 等）且读写都拒绝。实际上 srt 0.0.78 在 Linux 上丢弃 glob 形式的 `denyWrite`：写侧逐文件敏感名保护只在 **macOS 宿主 srt** 生效；**WSL / Podman 是整目录挂载，Lima 是 `~` 同径挂载 + Linux VM 内 srt**，这三类后端只能保证 home 整体只读 / 读写。读侧逐文件 glob 在 srt（macOS / Linux）仍生效。残余风险与 workdir 的既有挂载式语义同级；设计 67 §5.3 / §12-4 与设计 10 已按实际能力改写，不承诺「挂载后端也读不到」。**注意：以上 protect glob 口径只在信任模式关闭时成立**；信任模式（D154 补充 2，默认开启）按设计整体跳过 home 的 protect globs（读和写），敏感文件名放行——这是用户的显式选择，不是后端能力问题。ACP `allowRead` / `exemptDirs` / `denyWrite` 放宽与审批 `exemptDirs` 的所有 home 豁免还要求 `homeShapeSafe`：`canonicalPath(botHomePath)` 等于词法路径且 `lstat` 为已存在的真实目录（home 缺失 / home 或父链符号链接时不豁免）。
  3. **wiki 相对 file ref 在登记时绝对化**：`wiki_enqueue` 的 `file` 来源允许相对路径（对话轮以绑定 workdir、未绑定则本对话 workspace，任务以各自 cwd 为基准），但登记时即解析为绝对路径存储；否则入库 job 用 `wiki_maintenance` 身份重解析会落到错误根。工具入口与反思建议入口同一口径，工具描述与预检测试已同步。
  4. **闭源团队服务器 method-policy 延后到私有仓跟进**：公开仓新增 `bots.home.info` / `bots.home.clear` 并进入 `APP_METHODS`；目标口径是 `bots.home.info` 按「能看到该 Bot」的可见性只读放行、`bots.home.clear` 归 `bot-edit`。按用户明确要求，本次不在公开仓改闭源 method-policy，留作私有仓跟进。Phase 5 全量复核实证：闭源 `team-server` 的 **policy 测试 + typecheck 双失败**，原因正是缺少这两个方法的归类；失败是确定性的（不是负载偶发），按用户决定在私有仓处理。**2026-12-12 已在私有仓关闭**：`bots.home.info` 归 `botVisibility`（项目名册同口径，只读），`bots.home.clear` 归 `botOwner`（与 `team.bots.update` 的 bot-edit 面一致：可见性行 owner 才可清空，只读成员可看不可清空）；私有仓 policy 测试补齐可见性与所有权断言，typecheck 与 `pnpm --filter @kepcup/team-server test`（51 文件 / 633 通过、23 skipped）恢复通过。公开仓代码无改动。
- 影响范围：`packages/shared/src/rpc/methods.ts` / `settings-catalog/coverage.ts`（Phase 0/4 落地顺序）、`packages/core/src/sandbox/policy.ts` 与 srt 后端（写侧 glob）、`packages/core/src/tools/wiki-tools.ts` / `wiki/file-source-check.ts`（相对 ref 绝对化）、闭源团队服务器 method-policy（已在私有仓按目标口径跟进）。D154 的主语义（三层目录、home 默认、只读/写权限、租约、提示词、文件夹 tab、零迁移）不受影响。
- 决定：按实现记录，不回退。Phase 0 两项保持与真实实现同次提交；沙箱能力按实际后端如实记录，不扩大承诺；wiki ref 保持登记时绝对化；method-policy 在私有仓单独跟进，公开仓只保证 RPC 与 shared 契约。
- 已更新的文档：本条、[design/67](../design/67-bot-home.md) 状态行与 §5.3 / §12-4 / §12-11、[design/10](../design/10-sandbox.md) §文件系统规则、[todo/bot-home.md](../../todo/bot-home.md) §6、[PROGRESS.md](PROGRESS.md) D154 小节。
