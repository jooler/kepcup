import type { EnvRuntimeSource, EnvRuntimeStatus } from '@kepcup/shared';

/**
 * 「设置 → 环境」的 Node.js 运行时行视图投影（纯函数）：把 `environment.list` / `environment.recheck`
 * 返回的 `runtimes` 与已保存的 `customNodePath` 拼成一行要展示的状态（可用 / 版本 / 路径 / 来源 /
 * 自定义路径回退提示）。组件只管渲染与调用，映射逻辑在这里单测。
 */

export type NodeRuntimeSourceKey = EnvRuntimeSource;

export interface NodeRuntimeView {
  /** core 是否返回了 node 这一行（旧 core 没有 `runtimes` 字段时为 false）。 */
  found: boolean;
  available: boolean;
  version: string | null;
  path: string;
  source: NodeRuntimeSourceKey | null;
  /** 用户填写了自定义路径，但解析结果没有用它（无效并回退自动检测）。 */
  customFallback: boolean;
  /** 已保存的自定义路径（trim 后；空串 = 自动检测）。 */
  customPath: string;
  /** core 的一行说明（自定义路径无效回退时以「自定义路径不可用，已回退」开头）。 */
  detail: string;
}

export function nodeRuntimeView(
  runtimes: readonly EnvRuntimeStatus[] | null | undefined,
  customNodePath: string | null | undefined,
): NodeRuntimeView {
  const list = Array.isArray(runtimes) ? runtimes : [];
  const runtime = list.find((entry) => entry.item === 'node') ?? null;
  const customPath = typeof customNodePath === 'string' ? customNodePath.trim() : '';
  const source = runtime?.source ?? null;
  return {
    found: runtime !== null,
    available: runtime?.available === true,
    version: runtime?.version ?? null,
    path: runtime?.path ?? '',
    source,
    // 没有这一行（旧 core / 尚未加载）时无从判定回退：只有 core 明确给了来源才提示。
    customFallback: runtime !== null && customPath.length > 0 && source !== 'custom',
    customPath,
    detail: runtime?.detail ?? '',
  };
}
