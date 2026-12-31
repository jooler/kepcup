# 插件市场发布手册（RELEASE-GUIDE）

> **2026-12-31 起已冻结**：官方插件市场服务端已迁入 Connect，新版客户端直连
> `https://connect.yihu.team/api/v1/plugins`（见 [../docs/design/72-plugin-market-connect.md](../docs/design/72-plugin-market-connect.md)）。
> 旧 `dl.kepcup.com/plugins/v1/` 仅保留最后一版冻结静态索引给旧版客户端继续用，**不再更新**。
> 新插件上架 / 升版请走 Connect 投稿（扩展中心「我的」tab）；下文「签名 + R2 + 索引部署」
> 流程仅作历史留档，照它操作不会进入新版客户端的市场。

单个新插件上架 / 存量插件升版的**可执行操作手册**。是 [README.md](./README.md)「发布首批 /
增量发布」一节的展开 + 2026-11-29 `skill-mineru-api` 上架实战的坑位沉淀；密钥与基础设施
视角见 [../infra/cloudflare/plugins/README.md](../infra/cloudflare/plugins/README.md)，
新建插件视角见 [HOW-TO-CREATE-A-PLUGIN.md](./HOW-TO-CREATE-A-PLUGIN.md)。

流程总览：**门槛核查 → 校验打包 → 线上对拍 → 策展 → 签名验签 → R2 上传 → 索引部署 →
线上复核 → 留痕提交**。全程约 15 分钟（不含打包溯源）。

---

## 0. 前置检查（一次性）

```bash
# 1. 工作区干净（至少 plugins/ 干净）；当前分支即目标开发分支
git status --short -- plugins/

# 2. 签名私钥在位（只查存在性，不回显内容）
grep -c '^KEPCUP_PLUGIN_SIGNING_KEY=' .env   # 期望 1

# 3. wrangler 已认证。⚠️ wrangler 依赖只声明在 apps/website，根 node_modules/.bin 没有
apps/website/node_modules/.bin/wrangler whoami

# 4. shared 刚构建（签名脚本的条目事实 / 图标契约读 dist，stale 会算错 categories）
pnpm --filter @kepcup/shared build

# 5. 校验器就绪
ls packages/app-validator/dist/cli.js
```

## 1. 发布门槛核查（清单改动后必做，本手册最高优先级章节）

插件清单是 `z.strictObject`：**宿主不认识的新字段会让旧宿主解析清单直接失败**。用了新
字段必须把 `engines.kepcup` 抬到携带该字段的最低宿主版本，否则旧客户端「看到可更新 →
下载 → 解析失败」。抬升后旧宿主在**索引层过滤**该条目（用户看不到它，而不是装失败）——
这是设计行为，不是 bug。

对照表（新字段落地宿主时在此补一行，注明 commit 与版本）：

| 清单字段 / 能力 | 最低宿主 | 首个使用者 |
|---|---|---|
| 基线（无新字段；`usage` 必填是签名硬门槛） | `>=0.5.7` | 首批 18 包 |
| `contributions.mcp`（MCP 实例化，P4-M2） | `>=0.5.11` | mcp-tencent-docs 1.0.3 |
| `instances: ['mcp']` + `mcpb` 实例模版（`instanceFields` 镜像 `user_config`，按账号本地 stdio） | `>=0.6.8` | mcp-aliyun-ops 0.2.0 |
| `pluginFieldSchema` 的 `options` / `maxLength` / `multiline` 表单约束与 `instances: ['ssh-host']`（D152，并入 v0.6.15） | `>=0.6.15` | ssh-ops |
| `contributions.mcp[].headers[].required` / `title` / `description`（可选 header + 表单文案覆盖） | `>=0.6.10` | mcp-nocobase 1.0.0 |
| `contributions.mcp[].headers[].value`（固定值 header：无表单字段、恒定发送） | `>=0.6.19` | mcp-nocobase 1.1.0 |
| `contributions.mcp[].maxTools`（每服务器工具数上限覆盖，硬顶 1024） | `>=0.6.19` | mcp-nocobase 1.1.0 |
| 邮件 D144 描述能力（已读 / 标签 / 移动 / 草稿 / 文件夹） | `>=0.5.12` | mail-* 1.2.0 |
| `contributions.capabilityModels` / `runtime` 段 | `>=0.5.14` | dashscope、dashscope-t2i |
| `config.fields[].masked` / `env`（凭据注入 + 掩码回显） | `>=0.6.5` | skill-mineru-api 1.0.9 |
| `contributions.im[].routing`（D156 入站路由形态，随 IM 多 Bot 绑定并入 v0.6.24） | `>=0.6.24` | im-wechat 1.2.0 |

规则：
- 拿不准数值时 = **携带该特性的开发分支版本号**（例：masked/env 落在分支 v0.6.5 →
  `>=0.6.5`；先例 mail-aliyun「开发版 0.5.12 恰好满足」）。
- engines 抬升伴随插件版本 +1（如 1.0.8 → 1.0.9）——清单变了就是新产物。
- 宁高勿低：门槛过高只是旧客户端暂不可见，门槛过低是装失败。

## 2. 校验 + 打包 + 与线上对拍

```bash
# 校验：PASS 0 error / 0 warning 才继续
node packages/app-validator/dist/cli.js validate plugins/<你的插件>

# 打包全部（产物可复现，重跑 sha 不变）
rm -rf /tmp/market/packages && mkdir -p /tmp/market/packages
for d in plugins/*/; do n=$(basename "$d"); [ "$n" = "README.md" ] && continue
  node packages/app-validator/dist/cli.js pack "$d" --out "/tmp/market/packages/$n.kepcup" >/dev/null || echo "PACK FAIL: $n"
done
```

⚠️ **待发布批次排除**：签名脚本会给 packages 目录里**每个**包生成索引条目——混进去就等于
上架。截至 2026-11-29 不进索引的目录：`dashscope` / `volcengine-ark` / `mcp-feishu`（随
各自宿主功能收口，见 README 批次记录）、`reference-media`（开发者调试包）。发布集 =
线上 27 条 + 本次新包，打包后按此从 /tmp/market/packages 里删掉多余项。

与线上对拍（既有插件必须逐字节一致）：

```bash
curl -sS https://dl.kepcup.com/plugins/v1/index.json -o /tmp/market/online-index.json
python3 - <<'EOF'
import json, hashlib, os
idx = json.load(open('/tmp/market/online-index.json'))
online = {e['id']: e for e in idx['entries']}
for f in sorted(os.listdir('/tmp/market/packages')):
    slug = f[:-7]
    hit = [i for i in online if i.split('/', 1)[1] == slug]
    if not hit:
        print('NOT-ONLINE (新插件，属预期):', f); continue
    e = online[hit[0]]
    h = hashlib.sha256(open('/tmp/market/packages/' + f, 'rb').read()).hexdigest()
    print('OK' if (h == e['sha256'] and os.path.getsize('/tmp/market/packages/' + f) == e['size'])
          else f"MISMATCH {e['sha256'][:8]} -> {h[:8]}", f, f"({e['version']})")
EOF
```

**MISMATCH 决策树**（2026-11-29 dashscope-t2i 实战）：

1. 下载线上包 diff 内容定位差异来源：`curl -sS https://pkg.kepcup.com/<线上sha>.kepcup -o /tmp/x.kepcup && unzip` 后逐文件比对。
2. 分流：
   - **插件自身文件真的变了**（README / manifest 等提交与包不同步）→ 内容变化就是变化：
     随本批**升版**重新发布，不要试图逐字节还原线上旧状态。
   - **只有构建产物漂移**（runtime 插件：shared / plugin-sdk 源码演进被 bundle 进
     `dist/main.js`）→ 二选一：
     a. **推荐**：把线上字节直接收进发布集（`curl -sS https://pkg.kepcup.com/<sha>.kepcup
        -o /tmp/market/packages/<插件名>.kepcup`），本批零重传；
     b. 需要证明「当前树可复现线上产物」时按 §10 溯源重建。
   - **红线：同一个 version 不允许出现两种字节**——要么收录线上字节，要么升版。
3. 全部 OK / 分流完毕后，发布集 = 线上全量 + 本次新包。

## 3. catalog.json（策展文件）

tier 是**策展元数据**（信任来源，绝不取自包内清单）；官方插件一律 `verified`。
⚠️ catalog.json **不入库**，历史副本在本地 /tmp/market 会丢。丢失时从线上索引反推重建：

```bash
python3 - <<'EOF'
import json
idx = json.load(open('/tmp/market/online-index.json'))
catalog = [{'file': e['id'].split('/', 1)[1] + '.kepcup', 'tier': e['tier'],
            'summary': {'name': e['summary']['name'], 'description': e['summary']['description'],
                        'author': e['summary']['author']}}
           for e in idx['entries']]
pj = json.load(open('plugins/<你的插件>/plugin.json'))
catalog.append({'file': '<你的插件>.kepcup', 'tier': 'verified',
                'summary': {'name': pj['name'], 'description': pj['description'],
                            'author': pj['author']['name']}})
json.dump(catalog, open('/tmp/market/catalog.json', 'w'), ensure_ascii=False, indent=2)
print('catalog entries:', len(catalog))
EOF
```

注意：`file` = **插件目录名 + .kepcup**（pack 的输出文件名），必须精确同名；
`summary.description` ≤500 字（超出会被签名脚本截断）；icon 不写在 catalog 里，签名脚本
从包内重读内联。

## 4. 签名 + 本地验签

```bash
rm -rf /tmp/market/dist
infra/cloudflare/sign-plugins.sh --out /tmp/market/dist --key-id kepcup-plugins-2026-1 \
  --packages /tmp/market/packages --catalog /tmp/market/catalog.json \
  --download-base https://pkg.kepcup.com
# ⚠️ 脚本内部 cd 仓库根：--out / --packages / --catalog 必须绝对路径

node scripts/sign-plugin-index.mjs --verify /tmp/market/dist
# verify 会核对 <dir>/packages/ 下全部内容寻址包——签名产物自带，直接可跑
```

- `generatedAt` 默认取当前时间（UTC），必须**严格递增**（防回滚）；重复重签无妨。
- 条目 `updatedAt` = 包文件 mtime：全量重打包会刷新所有条目的 updatedAt（内容未变也会
  变），历批皆如此，不是异常。
- 期望输出：`signed 28 entries (+0 revoked) (keyId=kepcup-plugins-2026-1)`，末行回显
  **公钥**（公开信息，可回显；私钥永不落日志）。

## 5. 上传 R2（只传新对象）

```bash
SHA=<新包 sha256>   # shasum -a 256 /tmp/market/dist/packages/<名>.kepcup，或从 dist 索引读
apps/website/node_modules/.bin/wrangler r2 object put "kepcup-plugins/$SHA.kepcup" --remote \
  --file "/tmp/market/dist/packages/$SHA.kepcup" \
  --cache-control "public, max-age=31536000, immutable"
```

- ⚠️ `--remote` 必带：缺了写进本地 miniflare，线上没有。
- 内容寻址（对象键 = sha256）天然幂等，重复 put 无害；既有插件 sha 不变时**零重传**。

## 6. 部署索引（本手册最容易翻车的步骤）

```bash
cp /tmp/market/dist/plugins/v1/index.json /tmp/market/dist/plugins/v1/index.json.sig \
  infra/cloudflare/directory/public/plugins/v1/
cd infra/cloudflare/directory && "$(git rev-parse --show-toplevel)/apps/website/node_modules/.bin/wrangler" deploy
```

⚠️ **绝对不要 `pnpm --filter @kepcup/website exec wrangler deploy`**：`pnpm --filter exec`
会把 cwd 切到 apps/website，部署的是**官网 worker**（kepcup-website / kepcup.app）而不是
**目录 worker**（kepcup-directory / dl.kepcup.com）——2026-11-29 实战踩中。官网为干净树
重复部署无实害，但索引没上线且极难当场察觉。

判据（deploy 输出必须逐项核对）：
- `Uploaded kepcup-directory`（不是 kepcup-website）；
- `dl.kepcup.com (custom domain)`（不是 kepcup.app）；
- `Uploaded 2 of 2 assets`（index.json + index.json.sig）。

部署前确认两个产物已 cp 到位（签名产物不入库，public/plugins/v1/ 有 .gitignore，只留
这两个文件 + `.assetsignore` 之外的公共资源；缺了就是在线上把索引顶成 404）。

## 7. 线上复核（做完才算发布完成）

```bash
mkdir -p /tmp/market/online-check/plugins/v1 /tmp/market/online-check/packages
curl -sS https://dl.kepcup.com/plugins/v1/index.json     -o /tmp/market/online-check/plugins/v1/index.json
curl -sS https://dl.kepcup.com/plugins/v1/index.json.sig -o /tmp/market/online-check/plugins/v1/index.json.sig
# 索引与签名产物逐字节一致：
cmp /tmp/market/online-check/plugins/v1/index.json /tmp/market/dist/plugins/v1/index.json
cmp /tmp/market/online-check/plugins/v1/index.json.sig /tmp/market/dist/plugins/v1/index.json.sig

# 全量拉回 R2 包逐一 sha256 / 大小复核：
python3 - <<'EOF'
import json, subprocess, hashlib, os
d = json.load(open('/tmp/market/online-check/plugins/v1/index.json'))
ok = fail = 0
for e in d['entries']:
    sha, path = e['sha256'], f"/tmp/market/online-check/packages/{e['sha256']}.kepcup"
    if not os.path.exists(path):
        subprocess.run(['curl', '-sS', '-f', f"https://pkg.kepcup.com/{sha}.kepcup", '-o', path], check=True)
    if hashlib.sha256(open(path, 'rb').read()).hexdigest() == sha and os.path.getsize(path) == e['size']:
        ok += 1
    else:
        print('MISMATCH', e['id'], sha[:8]); fail += 1
print(f'pulled+verified: {ok} ok, {fail} fail')
EOF

node scripts/sign-plugin-index.mjs --verify /tmp/market/online-check
```

⚠️ verify 的目录布局必须是 `<dir>/plugins/v1/index.json(.sig)` + `<dir>/packages/` 两层——
直接把 curl 产物平铺在根目录会得到吞掉原因的 `error: unexpected failure`（ENOENT 未转
人话，见 §11 优化项 2）。

缓存注意：索引 `Cache-Control: max-age=300`（见 directory/public/_headers）——上线后
CDN / 客户端最长 5 分钟陈旧窗口；看不到新条目先等 5 分钟再怀疑人生。R2 包对象
immutable 一年，内容寻址无需失效。

## 8. 留痕与提交

- [README.md](./README.md) 批次清单按既有格式追加一节（标题 = 主题（N 个，日期发布）），
  必写：版本 / 命名空间 / engines 及**理由**、对拍结果（几个一致、几个重传）、新对象 sha
  与大小、generatedAt、Worker version、线上复核结论、待发布批次状态。
- 提交只带本次相关文件（plugin.json / README.md 等），工作区无关改动不裹进；本地提交，
  推送按项目节奏另行决定。

```bash
git add plugins/<你的插件>/plugin.json plugins/README.md
git commit -m "feat(plugins): <插件名>上架官方市场（<版本>）——<engines 理由>" -- plugins/<你的插件>/plugin.json plugins/README.md
```

## 9. 坑位清单（按踩中概率排序）

1. **engines 未随新清单字段抬升**（2026-11-29 skill-mineru-api 上架前拦下：masked/env 是
   v0.6.5 才进的 strict 字段，清单还写 `>=0.5.7`）→ §1 对照表。
2. **`pnpm --filter exec wrangler deploy` 部署错 worker**（2026-11-29 踩中，官网被重复
   部署、目录索引未上线）→ §6 直接用二进制路径 + 判据核对。
3. **verify 报 `unexpected failure`**：几乎总是目录布局不对（curl 产物没放 plugins/v1/
   层、或缺 packages/ 目录）——脚本把非 SignError 异常吞成一句黑话 → §7 布局。
4. **runtime 插件 dist 重建漂移**：bundle 直接 alias workspace 源码，shared/plugin-sdk
   演进即漂移；root node_modules 以符号链接提供时 esbuild 会把注释路径写成绝对相对路径
   （要逐字节复现必须真实拷贝，见 §10）→ §2 决策树。
5. `sign-plugins.sh` 的 `--out / --packages / --catalog` 必须**绝对路径**（脚本会 cd 仓库根）。
6. 策展 `file` 必须精确等于「目录名 + .kepcup」；catalog 重复 file、缺 file 都会拒签。
7. 待发布批次混进 packages 目录 = 意外上架 → §2 排除清单。
8. `generatedAt` 必须严格递增；密钥只从根 `.env` 读，不进 Workers Secrets、不落日志。
9. 图标进索引的硬上限 64 KiB；缺失 / 超限 validate 报 error、签名告警回落默认图标。
10. 打包全部重跑会把所有条目 updatedAt 刷新到当批 mtime（内容未变也变）——对拍只看
    sha256 / size，忽略 updatedAt。

## 10. 附：runtime 插件逐字节溯源重建配方

适用于「当前树 ≠ 打包时刻源码状态，但要证明线上产物可从源码复现」的场景
（2026-11-29 dashscope-t2i 实战命中）。步骤：

```bash
# 1. 找到发布批次对应提交（README 批次记录有日期与 sha），取其父提交检出 worktree
git worktree add --detach /tmp/market/wt 8124742e^

# 2. 对齐线上包内容（线上包相对该提交的已知差异，如打包时未提交的 plugin.json）
cp plugins/<插件>/plugin.json /tmp/market/wt/plugins/<插件>/plugin.json

# 3. node_modules 用"真实目录"而非符号链接：esbuild 注释路径按真实解析路径计算，
#    symlink 会让注释漂移成绝对路径。只拷 bundle 实际引用的包：
#    grep -o 'node_modules/\.pnpm/[^/]*' <线上包解包>/dist/main.js | sort -u
mkdir -p /tmp/market/wt/node_modules/.pnpm
for p in zod@4.6.5 ulid@3.0.2 birpc@4.2.0; do
  cp -R node_modules/.pnpm/$p /tmp/market/wt/node_modules/.pnpm/; done
ln -s .pnpm/zod@4.6.5/node_modules/zod /tmp/market/wt/node_modules/zod   # 每个 .pnpm 包一条顶层链接
# esbuild 本体仍从主仓解析（build.mjs createRequire(apps/desktop/package.json)）：
ln -s "$(git rev-parse --show-toplevel)/apps/desktop/node_modules" /tmp/market/wt/apps/desktop/node_modules

# 4. 在 worktree 插件目录内构建 + 打包（esbuild 必须在插件目录内执行，cwd 漂移注释路径）
cd /tmp/market/wt/plugins/<插件> && node build.mjs
node "$(git rev-parse --show-toplevel)/packages/app-validator/dist/cli.js" pack . --out /tmp/market/repro.kepcup

# 5. sha 对拍线上值；命中后拷进发布集。收尾：
git worktree remove --force /tmp/market/wt
```

## 11. 建议的后续优化

**工具链**（收益从高到低）：

1. **catalog.json 转正入库**（如 `infra/cloudflare/plugins/catalog.json`）：策展元数据是
   信任来源，不该活在 /tmp 里靠线上反推——反推正确性依赖「线上索引从未被污染」这一循环
   假设。入库后每次发布在文件上直接改 + 提交，签名单传 `--catalog`。
2. **sign-plugin-index.mjs verify 体验**：加 `--index-only`（不核对 packages 目录）；
   ENOENT 等文件系统错误转 SignError 人话（`<dir>/packages/<sha>.kepcup missing`）；
   非 SignError 异常在 `--debug` 下打印 stack——`unexpected failure` 这句黑话本次浪费了
   一轮排查。
3. **updatedAt 保留**：签名支持 `--prev-index`，sha256 未变的条目沿用旧 updatedAt——
   索引 diff 才有「本批真正变了什么」的信息量，也消除 §9.10。
4. **engines 门槛自动化**：把 §1 对照表内置进签名侧或 app-validator（清单出现新字段而
   engines 低于门槛 → fail），把每次的人肉核查变成机器守门。
5. **发布脚本化**：§2–§7 收进一个交互式脚本（每步打印判据、MISMATCH 处按 §2 决策树
   分流），人只做决策不做复制粘贴。

**商店服务端**（目录 Worker / R2）：**现状不需要动**。静态 + Ed25519 签名 + 内容寻址 +
防回滚的设计在当前规模（28 条、索引 46 KiB、上限 8 MiB）没有瓶颈；图标内联是体积主项
（64 KiB/条目硬上限），条目过百前无需分片。两个可选小项，均低收益：
- 索引响应加 ETag（客户端已有每日拉取 + 验签 + 本地缓存回落，省的只是 304 判断）；
- 条目级端点（`/plugins/v1/entries/<id>.json`）——等索引体积影响冷启动或需要按类目拉取
  时再评估。
