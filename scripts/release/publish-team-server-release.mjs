#!/usr/bin/env node
// team-server 发布脚本：把 pack-server 产出的 tar.gz 发布到 R2 更新源 + 更新
// Ed25519 签名的 manifest（与 plugins 市场的 Ed25519 方案同构，但密钥独立）。
//
//   # 1) 生成发布签名密钥（一次性；私钥只写本地 .env.release，不打印、不入库）
//   node scripts/release/publish-team-server-release.mjs --generate-key --key-id team-release-2026-01
//   # 2) 发布一个版本（自动打包可省 --tarball：--pack 会调用 pack-server）
//   node scripts/release/publish-team-server-release.mjs --publish \
//     --tarball apps/team-server/release/kepcup-team-server-v0.1.0-linux-x64.tar.gz \
//     --version 0.1.0 --target linux-x64 --notes-file notes.md \
//     [--channel stable] [--breaking] [--min-node 22.19.0] [--abi 127] \
//     [--base-url https://releases.kepcup.com] [--bucket kepcup-team-server] \
//     [--dry-run] [--skip-upload]
//   # 3) 线上复核（匿名 GET 签名清单 + 每平台包大小与 sha256；可附 --local 校对）
//   node scripts/release/publish-team-server-release.mjs --verify \
//     [--manifest-url https://releases.kepcup.com/team-server/v1/manifest.json] \
//     [--local <tarball> --version 0.1.0 --target linux-x64]
//
// 安全约定：
// - 私钥只在环境变量 KEPCUP_TEAM_RELEASE_SIGNING_KEY（或本地 .env.release 同名键）
//   里，PKCS8 PEM 或 32 字节 raw seed 的 base64；绝不打印、绝不出现在提交/主机上。
// - 签名前会校验「私钥推导出的公钥」与 apps/team-server/server/src/update/keys.ts
//   里该 kid 登记的公钥一致——密钥不匹配直接失败（避免签出无人能验的清单）。
// - 上传顺序：包 → manifest.json.sig → manifest.json（任何时刻清单都不指向缺失文件）。
// - R2 凭据读 .env.release 的 R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
//   （与 sync-mirrors.mjs 同一套；bucket 用 --bucket 指定，默认 kepcup-team-server）。

import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnvFile, repoDir } from './lib.mjs';

const SIGNING_KEY_ENV = 'KEPCUP_TEAM_RELEASE_SIGNING_KEY';
const DEFAULT_BUCKET = 'kepcup-team-server';
const DEFAULT_BASE_URL = 'https://releases.kepcup.com';
const DEFAULT_KEY_ID = 'team-release-2026-01';
const MANIFEST_KEY = 'team-server/v1/manifest.json';
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const KEYS_TS = path.join(repoDir, 'apps/team-server/server/src/update/keys.ts');
const ENV_RELEASE = path.join(repoDir, '.env.release');

class ReleaseError extends Error {}

// --- args --------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    mode: null,
    keyId: DEFAULT_KEY_ID,
    version: null,
    target: 'linux-x64',
    tarball: null,
    notes: null,
    notesFile: null,
    channel: 'stable',
    breaking: false,
    minNode: '22.19.0',
    maxNode: null,
    abi: [127],
    minSupported: null,
    revoked: null,
    baseUrl: DEFAULT_BASE_URL,
    bucket: DEFAULT_BUCKET,
    manifestUrl: null,
    local: null,
    dryRun: false,
    skipUpload: false,
    force: false,
    out: null,
    manifestIn: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new ReleaseError(`${arg} 需要一个值`);
      return value;
    };
    if (arg === '--help' || arg === '-h') options.mode = 'help';
    else if (arg === '--generate-key') options.mode = 'generate-key';
    else if (arg === '--publish') options.mode = 'publish';
    else if (arg === '--verify') options.mode = 'verify';
    else if (arg === '--key-id') options.keyId = next();
    else if (arg === '--version') options.version = next();
    else if (arg === '--target') options.target = next();
    else if (arg === '--tarball') options.tarball = next();
    else if (arg === '--notes') options.notes = next();
    else if (arg === '--notes-file') options.notesFile = next();
    else if (arg === '--channel') options.channel = next();
    else if (arg === '--breaking') options.breaking = true;
    else if (arg === '--min-node') options.minNode = next();
    else if (arg === '--max-node') options.maxNode = next();
    else if (arg === '--abi') options.abi = next().split(',').map((v) => Number(v.trim()));
    else if (arg === '--min-supported') options.minSupported = next();
    else if (arg === '--revoked') options.revoked = next().split(',').map((v) => v.trim()).filter(Boolean);
    else if (arg === '--base-url') options.baseUrl = next().replace(/\/+$/, '');
    else if (arg === '--bucket') options.bucket = next();
    else if (arg === '--manifest-url') options.manifestUrl = next();
    else if (arg === '--local') options.local = next();
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--skip-upload') options.skipUpload = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--out') options.out = next();
    else if (arg === '--manifest') options.manifestIn = next();
    else throw new ReleaseError(`未知参数 ${arg}`);
  }
  return options;
}

function usage() {
  return `team-server 发布脚本

用法：
  ... --generate-key --key-id <kid>           生成 Ed25519 发布密钥（私钥追加到 .env.release）
  ... --publish --tarball <tar.gz> --version <x.y.z> --target <platform-arch>
        [--notes <text> | --notes-file <file>] [--breaking] [--min-node 22.19.0]
        [--max-node 24.x] [--abi 127] [--channel stable] [--min-supported 0.1.0]
        [--revoked 1.0.0,1.0.1] [--base-url https://releases.kepcup.com]
        [--bucket kepcup-team-server] [--manifest <local manifest.json>]
        [--dry-run] [--skip-upload] [--out <dir>] [--force]
  ... --verify [--manifest-url <url>] [--local <tarball> --version <v> --target <t>]

环境（或 .env.release）：
  ${SIGNING_KEY_ENV}   发布签名私钥（PKCS8 PEM 或 32 字节 seed base64）
  R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY   R2 写入凭据`;
}

// --- keys --------------------------------------------------------------------

function loadReleaseEnv() {
  const env = { ...parseEnvFile(ENV_RELEASE), ...process.env };
  return env;
}

function privateKeyFromValue(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ReleaseError(`${SIGNING_KEY_ENV} 未配置（环境变量或 .env.release）`);
  }
  const text = value.trim();
  try {
    if (text.includes('BEGIN')) return createPrivateKey(text);
    const seed = Buffer.from(text, 'base64');
    if (seed.length !== 32) throw new Error('seed length');
    return createPrivateKey({
      key: Buffer.concat([PKCS8_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8',
    });
  } catch {
    throw new ReleaseError(`${SIGNING_KEY_ENV} 不是合法的 Ed25519 私钥（PKCS8 PEM 或 base64 32 字节 seed）`);
  }
}

function rawPublicKeyBase64(privateKey) {
  const der = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return Buffer.from(der).subarray(SPKI_PREFIX.length).toString('base64');
}

function publicKeyObject(rawBase64) {
  const raw = Buffer.from(rawBase64, 'base64');
  if (raw.length !== 32) throw new ReleaseError('公钥必须是 32 字节 raw base64');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** Parse TEAM_RELEASE_PUBLIC_KEYS from apps/team-server/server/src/update/keys.ts. */
function loadPublicKeysFromKeysTs() {
  if (!existsSync(KEYS_TS)) throw new ReleaseError(`找不到公钥表：${KEYS_TS}`);
  const text = readFileSync(KEYS_TS, 'utf8');
  const entries = [];
  for (const block of text.matchAll(/\{[^{}]*kid:[^{}]*\}/g)) {
    const body = block[0];
    const kid = /kid:\s*['"]([^'"]+)['"]/.exec(body)?.[1];
    const publicKey = /publicKey:\s*['"]([^'"]+)['"]/.exec(body)?.[1];
    if (kid !== undefined && publicKey !== undefined) {
      entries.push({ kid, publicKey, revoked: /revoked:\s*true/.test(body) });
    }
  }
  if (entries.length === 0) throw new ReleaseError('keys.ts 中没有解析到任何公钥条目');
  return entries;
}

function generateKey(options) {
  const env = loadReleaseEnv();
  if (typeof env[SIGNING_KEY_ENV] === 'string' && env[SIGNING_KEY_ENV].trim().length > 0) {
    throw new ReleaseError(`${SIGNING_KEY_ENV} 已存在（${ENV_RELEASE} 或环境变量），拒绝覆盖`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.keyId)) throw new ReleaseError('--key-id 只允许字母数字与 . _ -');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const seedB64 = seed.toString('base64');
  const line = `\n# team-server 发布清单签名私钥（Ed25519 32 字节种子，base64）kid=${options.keyId}\n${SIGNING_KEY_ENV}=${seedB64}\n`;
  appendFileSync(ENV_RELEASE, line, { mode: 0o600 });
  console.log(`已生成发布签名密钥并追加到 .env.release（${SIGNING_KEY_ENV}，未回显）`);
  console.log(`kid: ${options.keyId}`);
  console.log(`publicKey (raw 32B base64): ${rawPub.toString('base64')}`);
  console.log('\n把下面条目加入 apps/team-server/server/src/update/keys.ts 的 TEAM_RELEASE_PUBLIC_KEYS：');
  console.log(`  { kid: '${options.keyId}', publicKey: '${rawPub.toString('base64')}' },`);
}

// --- S3 / R2 (SigV4) ---------------------------------------------------------

function r2Target(env, bucket) {
  const accountId = (env.R2_ACCOUNT_ID ?? '').trim();
  const accessKeyId = (env.R2_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = (env.R2_SECRET_ACCESS_KEY ?? '').trim();
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new ReleaseError('R2 凭据缺失（R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY）');
  }
  return {
    name: 'r2',
    bucket,
    host: `${bucket}.${accountId}.r2.cloudflarestorage.com`,
    region: 'auto',
    accessKeyId,
    secretAccessKey,
  };
}

function signedS3Request(target, method, key, { body = null, query = [], headers = {} } = {}) {
  const payloadHash = createHash('sha256').update(body ?? '').digest('hex');
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = `/${key.split('/').map(encodeURIComponent).join('/')}`;
  const params = new URLSearchParams(query);
  params.sort();
  const canonicalQuery = query.length === 0 ? '' : params.toString();
  const allHeaders = {
    host: target.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
  };
  const headerNames = Object.keys(allHeaders).sort();
  const canonicalHeaders = headerNames.map((name) => `${name}:${allHeaders[name]}\n`).join('');
  const signedHeaders = headerNames.join(';');
  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${target.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const hmac = (keyMaterial, data) => createHmac('sha256', keyMaterial).update(data).digest();
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${target.secretAccessKey}`, dateStamp), target.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const outHeaders = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${target.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  for (const [k, v] of Object.entries(headers)) outHeaders[k] = v;
  return {
    url: `https://${target.host}${canonicalUri}${canonicalQuery === '' ? '' : `?${canonicalQuery}`}`,
    headers: outHeaders,
  };
}

async function s3Fetch(target, method, key, options = {}) {
  const signed = signedS3Request(target, method, key, options);
  const response = await fetch(signed.url, { method, headers: signed.headers, body: options.body ?? null });
  return response;
}

async function getRemoteManifest(target) {
  const response = await s3Fetch(target, 'GET', MANIFEST_KEY);
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new ReleaseError(`读取线上 manifest 失败：HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  return { bytes, manifest: JSON.parse(bytes.toString('utf8')) };
}

// --- manifest helpers --------------------------------------------------------

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?/;

function parseSemver(value) {
  const m = SEMVER_RE.exec(String(value));
  if (m === null) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === null || pb === null) throw new ReleaseError(`版本号不合法：${a} / ${b}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function signManifestBytes(bytes, privateKey) {
  return cryptoSign(null, bytes, privateKey).toString('base64');
}

// --- publish -----------------------------------------------------------------

async function publish(options) {
  if (options.version === null) throw new ReleaseError('--publish 需要 --version');
  if (parseSemver(options.version) === null) throw new ReleaseError(`--version 不是合法 semver：${options.version}`);
  if (!/^[a-z0-9]+-(x64|arm64)$/.test(options.target)) throw new ReleaseError('--target 形如 linux-x64 / linux-arm64');
  if (options.tarball === null) throw new ReleaseError('--publish 需要 --tarball');
  if (!existsSync(options.tarball)) throw new ReleaseError(`找不到更新包：${options.tarball}`);
  const tarBytes = readFileSync(options.tarball);
  const sha256 = createHash('sha256').update(tarBytes).digest('hex');
  const size = tarBytes.length;

  const env = loadReleaseEnv();
  const privateKey = privateKeyFromValue(env[SIGNING_KEY_ENV]);
  const publicKeyB64 = rawPublicKeyBase64(privateKey);
  const registeredKeys = loadPublicKeysFromKeysTs();
  const registered = registeredKeys.find((entry) => entry.kid === options.keyId);
  if (registered === undefined) {
    throw new ReleaseError(`keys.ts 中没有登记 kid=${options.keyId} 的公钥（先用 --generate-key 并把公钥写入 keys.ts）`);
  }
  if (registered.publicKey !== publicKeyB64) {
    throw new ReleaseError(`私钥与 keys.ts 中 kid=${options.keyId} 的公钥不匹配（拒绝签名）`);
  }

  const notes =
    options.notesFile !== null
      ? readFileSync(options.notesFile, 'utf8')
      : (options.notes ?? '');
  if (Buffer.byteLength(notes, 'utf8') > 16 * 1024) throw new ReleaseError('release notes 超过 16 KiB');

  const target = r2Target(env, options.bucket);
  let existing = null;
  if (options.manifestIn !== null) {
    existing = JSON.parse(readFileSync(options.manifestIn, 'utf8'));
  } else if (!options.dryRun) {
    const remote = await getRemoteManifest(target);
    existing = remote?.manifest ?? null;
  }

  const nowIso = new Date().toISOString();
  const manifest = existing !== null
    ? JSON.parse(JSON.stringify(existing))
    : {
        schemaVersion: 1,
        keyId: options.keyId,
        generatedAt: nowIso,
        channel: 'stable',
        latest: options.version,
        minSupported: options.minSupported ?? options.version,
        releases: [],
        revoked: [],
      };
  if (existing !== null && existing.keyId !== options.keyId) {
    // Key rotation: the new manifest is signed by the new key and names it.
    manifest.keyId = options.keyId;
  }
  if (manifest.schemaVersion !== 1) throw new ReleaseError('线上 manifest schemaVersion 不是 1');
  if (options.minSupported !== null) manifest.minSupported = options.minSupported;
  if (options.revoked !== null) manifest.revoked = options.revoked;

  const pkgKey = `${path.posix.dirname(MANIFEST_KEY)}/packages/kepcup-team-server-v${options.version}-${options.target}.tar.gz`;
  const pkgUrl = `${options.baseUrl}/${pkgKey}`;
  const releases = Array.isArray(manifest.releases) ? manifest.releases : [];
  let release = releases.find((entry) => entry.version === options.version);
  if (release === undefined) {
    release = {
      version: options.version,
      channel: options.channel,
      publishedAt: nowIso,
      minNode: options.minNode,
      ...(options.maxNode !== null ? { maxNode: options.maxNode } : {}),
      abi: options.abi,
      notes,
      breaking: options.breaking,
      platforms: {},
    };
    releases.push(release);
  } else {
    if (options.notes !== null || options.notesFile !== null) release.notes = notes;
    if (options.breaking) release.breaking = true;
    release.channel = options.channel;
    release.minNode = options.minNode;
    if (options.maxNode !== null) release.maxNode = options.maxNode;
    release.abi = options.abi;
    release.platforms = release.platforms ?? {};
  }
  // 已发布包不可变：自定义域按 immutable 长缓存，覆盖同名对象不会让 CDN 失效。
  // 同版本同平台 + 不同内容时要求显式 --force（并先清 CDN 缓存），正常发布请升版本号。
  const existingPkg = release.platforms?.[options.target];
  if (existingPkg !== undefined && (existingPkg.sha256 !== sha256 || existingPkg.size !== size) && !options.force) {
    throw new ReleaseError(
      `版本 ${options.version} 的 ${options.target} 包已发布且内容不同：已发布包不可变（CDN 长缓存），` +
        '请升版本号；确需覆盖请先清 releases.kepcup.com 缓存并加 --force',
    );
  }
  release.platforms[options.target] = { url: pkgUrl, sha256, size };
  releases.sort((a, b) => compareSemver(a.version, b.version));
  manifest.releases = releases;
  const stable = releases.filter(
    (entry) => (entry.channel ?? 'stable') === 'stable' && !entry.version.includes('-') && !(manifest.revoked ?? []).includes(entry.version),
  );
  if (stable.length === 0) throw new ReleaseError('没有可发布的 stable 版本');
  manifest.latest = stable[stable.length - 1].version;
  const prevGenerated = Date.parse(manifest.generatedAt ?? '');
  const nextGenerated = !Number.isFinite(prevGenerated) || Date.parse(nowIso) > prevGenerated ? nowIso : new Date(prevGenerated + 1000).toISOString();
  manifest.generatedAt = nextGenerated;
  manifest.channel = manifest.channel ?? 'stable';
  // Keep canonical key order for deterministic diffs.
  const ordered = {
    schemaVersion: manifest.schemaVersion,
    keyId: manifest.keyId,
    generatedAt: manifest.generatedAt,
    channel: manifest.channel,
    latest: manifest.latest,
    minSupported: manifest.minSupported,
    releases: manifest.releases,
    revoked: manifest.revoked ?? [],
  };
  const bytes = Buffer.from(JSON.stringify(ordered), 'utf8');
  const signature = signManifestBytes(bytes, privateKey);

  console.log(`[publish] 版本 ${options.version} → ${options.target}`);
  console.log(`[publish] 包 key: ${pkgKey}`);
  console.log(`[publish] sha256: ${sha256}（${size} 字节）`);
  console.log(`[publish] 清单 latest=${ordered.latest} generatedAt=${ordered.generatedAt} kid=${ordered.keyId}`);

  if (options.out !== null) {
    const outDir = path.resolve(options.out);
    mkdirSync(path.join(outDir, path.posix.dirname(MANIFEST_KEY)), { recursive: true });
    writeFileSync(path.join(outDir, MANIFEST_KEY), bytes);
    writeFileSync(path.join(outDir, `${MANIFEST_KEY}.sig`), `${signature}\n`);
    console.log(`[publish] 本地副本已写入 ${outDir}`);
  }
  if (options.dryRun) {
    console.log('[publish] --dry-run：未上传');
    return;
  }
  if (options.skipUpload) {
    console.log('[publish] --skip-upload：未上传');
    return;
  }

  // 1) package first
  const putPkg = await s3Fetch(target, 'PUT', pkgKey, {
    body: tarBytes,
    headers: { 'cache-control': 'public, max-age=31536000, immutable' },
  });
  if (!putPkg.ok) throw new ReleaseError(`上传更新包失败：HTTP ${putPkg.status} ${(await putPkg.text()).slice(0, 300)}`);
  console.log(`[publish] 已上传 ${pkgKey}`);
  // 2) signature, then manifest (manifest never points at missing sig/package)
  const putSig = await s3Fetch(target, 'PUT', `${MANIFEST_KEY}.sig`, {
    body: Buffer.from(`${signature}\n`, 'utf8'),
    headers: { 'cache-control': 'no-cache, max-age=0' },
  });
  if (!putSig.ok) throw new ReleaseError(`上传 manifest.json.sig 失败：HTTP ${putSig.status}`);
  const putManifest = await s3Fetch(target, 'PUT', MANIFEST_KEY, {
    body: bytes,
    headers: { 'cache-control': 'no-cache, max-age=0' },
  });
  if (!putManifest.ok) throw new ReleaseError(`上传 manifest.json 失败：HTTP ${putManifest.status}`);
  console.log('[publish] 已上传 manifest.json.sig 与 manifest.json');

  // 3) public verify (anonymous GET through the custom domain / base URL)
  await verifyOnline({
    manifestUrl: options.manifestUrl ?? `${options.baseUrl}/${MANIFEST_KEY}`,
    localTarball: null,
    version: options.version,
    target: options.target,
    publicKeys: registeredKeys,
    retries: 5,
  });
}

// --- verify ------------------------------------------------------------------

async function verifyOnline({ manifestUrl, localTarball, version, target, publicKeys, retries = 0 }) {
  let manifestResponse;
  let sigResponse;
  let attempt = 0;
  for (;;) {
    try {
      manifestResponse = await fetch(manifestUrl, { headers: { accept: 'application/json' } });
      sigResponse = await fetch(`${manifestUrl}.sig`);
      if (manifestResponse.ok && sigResponse.ok) break;
      if (retries === 0 || attempt >= retries) {
        throw new ReleaseError(`线上清单不可读：manifest HTTP ${manifestResponse.status} / sig HTTP ${sigResponse.status}`);
      }
    } catch (error) {
      if (retries === 0 || attempt >= retries) {
        throw new ReleaseError(`线上复核失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const manifestBytes = Buffer.from(await manifestResponse.arrayBuffer());
  const signature = (await sigResponse.text()).trim();
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const key = publicKeys.find((entry) => entry.kid === manifest.keyId);
  if (key === undefined) throw new ReleaseError(`线上清单 kid=${manifest.keyId} 不在 keys.ts 中`);
  if (key.revoked) throw new ReleaseError(`线上清单 kid=${manifest.keyId} 已吊销`);
  const ok = cryptoVerify(null, manifestBytes, publicKeyObject(key.publicKey), Buffer.from(signature, 'base64'));
  if (!ok) throw new ReleaseError('线上清单签名校验失败');
  console.log(`[verify] 签名校验通过：kid=${manifest.keyId} latest=${manifest.latest} releases=${manifest.releases.length}`);

  let checked = 0;
  for (const release of manifest.releases) {
    for (const [platform, pkg] of Object.entries(release.platforms ?? {})) {
      const response = await fetch(pkg.url);
      if (!response.ok || response.body === null) {
        throw new ReleaseError(`下载 ${pkg.url} 失败：HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const hash = createHash('sha256');
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        received += value.byteLength;
        hash.update(value);
      }
      const digest = hash.digest('hex');
      if (received !== pkg.size || digest !== pkg.sha256) {
        throw new ReleaseError(
          `包校验不一致 ${release.version}/${platform}：size ${received}/${pkg.size} sha256 ${digest}/${pkg.sha256}`,
        );
      }
      checked += 1;
    }
  }
  console.log(`[verify] 线上 ${checked} 个包大小与 sha256 全部一致`);

  if (localTarball !== null) {
    if (version === null || target === null) throw new ReleaseError('--verify --local 需要同时给 --version 与 --target');
    const entry = manifest.releases.find((release) => release.version === version);
    const pkg = entry?.platforms?.[target];
    if (pkg === undefined) throw new ReleaseError(`线上清单没有 ${version}/${target}`);
    const localSha = sha256File(localTarball);
    const localSize = statSync(localTarball).size;
    if (localSha !== pkg.sha256 || localSize !== pkg.size) {
      throw new ReleaseError(`本地包与线上清单不一致：${localSha}(${localSize}) vs ${pkg.sha256}(${pkg.size})`);
    }
    console.log(`[verify] 本地包 ${localTarball} 与线上清单一致`);
  }
  return manifest;
}

async function verify(options) {
  const manifestUrl = options.manifestUrl ?? `${options.baseUrl}/${MANIFEST_KEY}`;
  const publicKeys = loadPublicKeysFromKeysTs();
  await verifyOnline({
    manifestUrl,
    localTarball: options.local,
    version: options.version,
    target: options.target,
    publicKeys,
  });
}

// --- main --------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === 'help' || options.mode === null) {
    console.log(usage());
    if (options.mode === null) process.exit(2);
    return;
  }
  if (options.mode === 'generate-key') generateKey(options);
  else if (options.mode === 'publish') await publish(options);
  else if (options.mode === 'verify') await verify(options);
}

main().catch((error) => {
  console.error(`\n[publish-team-server-release] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
