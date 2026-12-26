import { AppError, maskApiKey, type ProviderKeyPreview } from '@kepcup/shared';

/**
 * Key 池存取需要的密钥表切片（生产装配的 SecretsService 天然满足；设置适配器
 * 单测里的窄桩可省略池相关方法，由适配器自行降级）。
 */
export interface KeyPoolSecrets {
  names(): Promise<string[]>;
  hasValue(name: string): Promise<boolean>;
  getValue(name: string): Promise<string | null>;
  setValue(name: string, value: string): Promise<void>;
  removeValue(name: string): Promise<void>;
  registerRedactValue(value: string): void;
}

/**
 * 多条 API Key 的共用存储形态（LLM 供应商与联网检索供应商共用）：
 * - 首个 Key 沿用历史 secret 名 `{base}`（旧配置里的纯文本 Key 直接按一条
 *   启用条目读出，无需迁移）；
 * - 追加的 Key 写 `{base}:key:{4 位序号}`，删除后重新编号保持有序；
 * - 槽位值是 JSON envelope `{"key":...,"alias":...,"enabled":false}`（标注
 *   随 Key 存进同一槽位，删除 / 重编号天然对齐，明文不出加密表）。
 * 调用侧在启用中的 Key 之间轮询（进程内游标按池子独立）。
 */

/** 已存 Key 的单条状态：值 + 标注（别名、启停）。 */
export interface KeyPoolEntry {
  key: string;
  alias?: string;
  enabled: boolean;
}

/** 追加 Key 槽位的后缀（与历史 provider:<id>:key:NNNN 布局一致）。 */
const KEY_SLOT = ':key:';

function keySlotName(base: string, slot: number): string {
  return `${base}${KEY_SLOT}${String(slot).padStart(4, '0')}`;
}

/**
 * 解析单个槽位值：JSON envelope（含标注）或旧值的纯文本 Key（缺省启用、
 * 无别名）。
 */
export function parseKeyPoolEntry(value: string): KeyPoolEntry {
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value) as { key?: unknown; alias?: unknown; enabled?: unknown };
      if (typeof parsed.key === 'string' && parsed.key.length > 0) {
        return {
          key: parsed.key,
          ...(typeof parsed.alias === 'string' && parsed.alias.length > 0
            ? { alias: parsed.alias }
            : {}),
          enabled: parsed.enabled !== false,
        };
      }
    } catch {
      // 非法 JSON（理论上不会出现）：按旧格式纯 Key 处理。
    }
  }
  return { key: value, enabled: true };
}

export function serializeKeyPoolEntry(entry: KeyPoolEntry): string {
  return JSON.stringify({
    key: entry.key,
    ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
    ...(entry.enabled ? {} : { enabled: false }),
  });
}

/** 已存 Key 的 secret 名，按存储顺序（首个在前）。 */
export async function keyPoolSecretNames(secrets: KeyPoolSecrets, base: string): Promise<string[]> {
  const prefix = `${base}${KEY_SLOT}`;
  const extras = (await secrets.names())
    .filter((name) => name.startsWith(prefix))
    .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
  return (await secrets.hasValue(base)) ? [base, ...extras] : extras;
}

/** 按存储顺序读出全部 Key 条目；损坏的条目跳过，不让设置页整体失败。 */
export async function readKeyPoolEntries(
  secrets: KeyPoolSecrets,
  base: string,
): Promise<KeyPoolEntry[]> {
  const entries: KeyPoolEntry[] = [];
  for (const name of await keyPoolSecretNames(secrets, base)) {
    try {
      const value = await secrets.getValue(name);
      if (value !== null && value.length > 0) {
        const entry = parseKeyPoolEntry(value);
        // envelope 槽位的存储值是整串 JSON，secrets.redact 的精确子串匹配盖不到
        // 内层明文 Key——读出时补登记（旧纯文本值本就是存储值，重复登记无害）。
        secrets.registerRedactValue(entry.key);
        entries.push(entry);
      }
    } catch {
      // 单条解密失败（密钥轮换 / 数据损坏）时其余 Key 仍可用。
    }
  }
  return entries;
}

/** 按存储顺序读出全部 Key 值。 */
export async function readKeyPoolKeys(secrets: KeyPoolSecrets, base: string): Promise<string[]> {
  return (await readKeyPoolEntries(secrets, base)).map((entry) => entry.key);
}

async function removeKeyPoolEntries(secrets: KeyPoolSecrets, base: string): Promise<void> {
  for (const name of await keyPoolSecretNames(secrets, base)) await secrets.removeValue(name);
}

/** 整体替换 Key 列表（单 Key 覆盖语义：标注一并重置）。 */
export async function replaceKeyPoolEntries(
  secrets: KeyPoolSecrets,
  base: string,
  entries: readonly KeyPoolEntry[],
): Promise<void> {
  await removeKeyPoolEntries(secrets, base);
  // 写密钥是异步的，且槽位顺序有意义：逐个 await（保序）。
  for (const [index, entry] of entries.entries()) {
    await secrets.setValue(
      index === 0 ? base : keySlotName(base, index),
      serializeKeyPoolEntry(entry),
    );
  }
}

/** 追加一个 Key；已存在相同值时不重复写入。 */
export async function addKeyPoolEntry(
  secrets: KeyPoolSecrets,
  base: string,
  key: string,
): Promise<void> {
  if ((await readKeyPoolKeys(secrets, base)).includes(key)) return;
  const names = await keyPoolSecretNames(secrets, base);
  if (names.length === 0) {
    await secrets.setValue(base, serializeKeyPoolEntry({ key, enabled: true }));
    return;
  }
  const prefix = `${base}${KEY_SLOT}`;
  const used = new Set(
    names
      .filter((name) => name.startsWith(prefix))
      .map((name) => Number(name.slice(prefix.length))),
  );
  let slot = 1;
  while (used.has(slot)) slot++;
  await secrets.setValue(keySlotName(base, slot), serializeKeyPoolEntry({ key, enabled: true }));
}

/** 按下标删除一个 Key 并重新编号（其余条目的标注原样保留）；下标非法时报 INVALID_INPUT。 */
export async function removeKeyPoolEntryAt(
  secrets: KeyPoolSecrets,
  base: string,
  index: number,
): Promise<void> {
  const entries = await readKeyPoolEntries(secrets, base);
  if (index < 0 || index >= entries.length) {
    throw new AppError('INVALID_INPUT', `API Key #${index} 不存在`);
  }
  entries.splice(index, 1);
  await replaceKeyPoolEntries(secrets, base, entries);
}

/** 更新单个 Key 的标注（别名 / 启停）；其余条目不动。 */
export async function updateKeyPoolEntryMeta(
  secrets: KeyPoolSecrets,
  base: string,
  index: number,
  patch: { alias?: string; enabled?: boolean },
): Promise<void> {
  const names = await keyPoolSecretNames(secrets, base);
  if (index < 0 || index >= names.length) {
    throw new AppError('INVALID_INPUT', `API Key #${index} 不存在`);
  }
  const current = parseKeyPoolEntry((await secrets.getValue(names[index]!)) ?? '');
  if (current.key.length === 0) {
    throw new AppError('INVALID_INPUT', `API Key #${index} 不存在`);
  }
  const alias = patch.alias !== undefined ? patch.alias.trim() : current.alias;
  // 单槽位原位更新：别名 / 启停是高频操作，不走「全删重写」，避免进程在
  // 删除与重写之间中断时丢掉该供应商的全部 Key。
  await secrets.setValue(
    names[index]!,
    serializeKeyPoolEntry({
      key: current.key,
      ...(alias !== undefined && alias.length > 0 ? { alias } : {}),
      enabled: patch.enabled ?? current.enabled,
    }),
  );
}

/** 有已存 Key 但全部停用：调用必须失败而不是继续用（用户明确的意图）。 */
export function keyPoolAllDisabled(entries: readonly KeyPoolEntry[]): boolean {
  return entries.length > 0 && entries.every((entry) => !entry.enabled);
}

/** 已存 Key 的掩码与标注预览（明文永不出 core）。 */
export function keyPoolPreviews(entries: readonly KeyPoolEntry[]): ProviderKeyPreview[] {
  return entries.map((entry) => ({
    mask: maskApiKey(entry.key),
    ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
    enabled: entry.enabled,
  }));
}

/** 进程内轮询游标：每个 Key 池独立，逐个请求在启用中的 Key 间轮换。 */
const keyPoolCursor = new Map<string, number>();

/** 重置某个池子的轮询游标（测试用，保证轮询起点可预期）。 */
export function resetKeyPoolCursor(cursorKey: string): void {
  keyPoolCursor.delete(cursorKey);
}

/** 在已读出的条目里按游标取下一个启用的 Key；没有启用的条目时返回 null。 */
export function selectNextKeyPoolEntry(
  entries: readonly KeyPoolEntry[],
  cursorKey: string,
): KeyPoolEntry | null {
  const enabled = entries.filter((entry) => entry.enabled);
  if (enabled.length === 0) return null;
  const cursor = keyPoolCursor.get(cursorKey) ?? 0;
  keyPoolCursor.set(cursorKey, (cursor + 1) % enabled.length);
  return enabled[cursor % enabled.length] ?? null;
}

/**
 * 一次调用内要尝试的启用条目顺序（轮询起点由游标决定并前进一格，余下按
 * 存储顺序环形展开）：供「失败自动切下一条」这类单次调用多条尝试的调用方
 * 使用——在调用开始时同步取好局部顺序，后续重试不再读共享游标，避免并发
 * 调用交错推进游标导致同一次调用重复试同一条 Key / 漏试。
 */
export function rotateEnabledKeyPoolEntries(
  entries: readonly KeyPoolEntry[],
  cursorKey: string,
): KeyPoolEntry[] {
  const enabled = entries.filter((entry) => entry.enabled);
  if (enabled.length === 0) return [];
  const start = (keyPoolCursor.get(cursorKey) ?? 0) % enabled.length;
  keyPoolCursor.set(cursorKey, (start + 1) % enabled.length);
  return [...enabled.slice(start), ...enabled.slice(0, start)];
}

/** 取下一次调用应使用的 Key（跳过停用条目）；没有可用 Key 时返回 null。 */
export async function nextKeyPoolKey(
  secrets: KeyPoolSecrets,
  base: string,
): Promise<string | null> {
  return selectNextKeyPoolEntry(await readKeyPoolEntries(secrets, base), base)?.key ?? null;
}
