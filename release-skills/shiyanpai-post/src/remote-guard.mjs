/**
 * 远程封面下载的安全护栏（与 api.mjs 拆开，便于单元测试直接导入）：
 * - SSRF 地址校验：拒绝本机 / 私网 / 链路本地等地址（含 IPv4-mapped IPv6 的 hex 写法）；
 * - 响应体流式读取上限：先看 content-length，再边读边计数，超限立即中止。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ToolError } from './lib.mjs';

/**
 * IPv4 地址是否属于禁止访问的范围：未指定 / 回环 / 私网 / 链路本地 / CGNAT。
 * @param {string} address
 */
function isDisallowedIPv4(address) {
  const [a, b] = address.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * 把 IPv6 文字量展开成 8 组 16 位整数（支持 `::` 缩写与尾部点分 IPv4）。
 * 无法解析返回 null（调用方按禁止处理）。
 * @param {string} address
 * @returns {number[] | null}
 */
function expandIpv6(address) {
  let head = address;
  const zone = head.indexOf('%');
  if (zone >= 0) head = head.slice(0, zone);
  const lastColon = head.lastIndexOf(':');
  const tail = head.slice(lastColon + 1);
  if (tail.includes('.')) {
    const parts = tail.split('.');
    if (parts.length !== 4) return null;
    if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
    const [v0, v1, v2, v3] = parts.map(Number);
    head = `${head.slice(0, lastColon + 1)}${((v0 << 8) | v1).toString(16)}:${((v2 << 8) | v3).toString(16)}`;
  }
  const doubleIndex = head.indexOf('::');
  /** @type {string[]} */
  let groups;
  if (doubleIndex >= 0) {
    if (head.indexOf('::', doubleIndex + 2) >= 0) return null;
    const left = head.slice(0, doubleIndex) === '' ? [] : head.slice(0, doubleIndex).split(':');
    const right = head.slice(doubleIndex + 2) === '' ? [] : head.slice(doubleIndex + 2).split(':');
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...new Array(missing).fill('0'), ...right];
  } else {
    groups = head.split(':');
  }
  if (groups.length !== 8) return null;
  /** @type {number[]} */
  const parsed = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(parseInt(group, 16));
  }
  return parsed;
}

/**
 * 远程封面下载前的 SSRF 防护：只允许解析到公网地址的 http(s) 主机。
 * 拒绝 loopback / 私网 / 链路本地 / CGNAT / 未指定地址（IPv4 与 IPv6）。
 * IPv6 先展开成 8 组 16 位再判：WHATWG URL 会把 `[::ffff:127.0.0.1]` 归一成
 * `::ffff:7f00:1`（hex 形式），只看点分正则会漏；IPv4-mapped（`::ffff:0:0/96`）、
 * IPv4-translated（`::ffff:0:0:0/96`）、IPv4-compatible（`::/96`，含 `::` / `::1`）、
 * NAT64（`64:ff9b::/96`）都还原出内嵌 IPv4 后复用 IPv4 判定。
 * @param {string} address
 */
export function isDisallowedAddress(address) {
  const normalized = address.trim().toLowerCase();
  const family = isIP(normalized);
  if (family === 4) return isDisallowedIPv4(normalized);
  if (family === 6) {
    const g = expandIpv6(normalized);
    if (g === null) return true;
    const embedded = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    const firstFourZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
    // ::ffff:a.b.c.d（IPv4-mapped，hex 与点分两种写法展开后同形）
    if (firstFourZero && g[4] === 0 && g[5] === 0xffff) return isDisallowedIPv4(embedded);
    // ::ffff:0:a.b.c.d（IPv4-translated）
    if (firstFourZero && g[4] === 0xffff && g[5] === 0) return isDisallowedIPv4(embedded);
    // ::a.b.c.d（IPv4-compatible，含 :: 与 ::1）
    if (firstFourZero && g[4] === 0 && g[5] === 0) return isDisallowedIPv4(embedded);
    // 64:ff9b::a.b.c.d（NAT64）
    if (
      g[0] === 0x0064 &&
      g[1] === 0xff9b &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0
    ) {
      return isDisallowedIPv4(embedded);
    }
    // fc00::/7 唯一本地地址；fe80::/10 链路本地；fec0::/10 已废弃的站点本地
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    return false;
  }
  return true;
}

/**
 * 校验远程封面地址：http(s) 且解析出的所有 IP 都不是本机 / 内网 / 链路本地地址。
 * 局限（已知剩余风险）：校验用 `lookup(all)`，随后 `fetch` 会自行再解析一次（两次
 * 独立解析的 TOCTOU），不改宿主 fetch 实现无法固定连接地址；已尽力做到「任一解析
 * 结果落在内网范围即拒绝」，残余风险是权威 DNS 在两次解析间返回不同答案（DNS
 * rebinding）——需要固定被解析出的公网地址才能彻底消除（未做，避免过度工程）。
 * @param {string} raw
 */
export async function assertPublicRemoteUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError('COVER_URL', `封面地址无效：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolError('COVER_URL', `封面地址无效：${raw}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) {
    if (isDisallowedAddress(host)) {
      throw new ToolError('COVER_URL', `封面地址不能是本机或内网地址：${raw}`);
    }
    return;
  }
  let records;
  try {
    records = await lookup(host, { all: true });
  } catch (error) {
    throw new ToolError(
      'COVER_URL',
      `封面域名解析失败：${host}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
  if (records.length === 0 || records.some((record) => isDisallowedAddress(record.address))) {
    throw new ToolError('COVER_URL', `封面地址不能是本机或内网地址：${raw}`);
  }
}

/**
 * 流式读取响应体并限制字节上限：超过即中止读取并抛 IMAGE_TOO_LARGE，不把超大响应读进内存。
 * 先看 `content-length`（超限直接拒、不读 body），随后读流时累加计数。
 * @param {Response} response
 * @param {number} maxBytes
 * @param {string} message
 * @returns {Promise<Buffer>}
 */
export async function readResponseLimited(response, maxBytes, message) {
  const tooLarge = () => new ToolError('IMAGE_TOO_LARGE', message);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel?.();
    } catch {
      // 取消响应流失败不影响拒绝结果。
    }
    throw tooLarge();
  }
  const stream = response.body;
  if (stream === null || stream === undefined || typeof stream.getReader !== 'function') {
    // 无可读流（或已被消费）：退化为整读后再判上限。
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw tooLarge();
    return buffer;
  }
  const reader = stream.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // 忽略取消失败：下面抛错照常生效。
        }
        throw tooLarge();
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}
