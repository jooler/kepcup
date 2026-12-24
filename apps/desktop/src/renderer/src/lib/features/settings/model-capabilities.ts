import type { ModelCapability } from '@kepcup/shared';

/** 决策模型能力：与其他能力互斥，只能单独声明。 */
export const DECISION_CAPABILITY = 'decision' as const satisfies ModelCapability;

/** 打开编辑弹框时归一化草稿：含 decision 的异常旧数据只保留 decision。 */
export function seedModelDialogCapabilities(
  capabilities: readonly ModelCapability[] | undefined,
): ModelCapability[] {
  const source: readonly ModelCapability[] =
    capabilities !== undefined && capabilities.length > 0 ? capabilities : ['chat'];
  if (source.includes(DECISION_CAPABILITY)) return [DECISION_CAPABILITY];
  return [...new Set(source)];
}

/** 决策模型已勾选时，其他能力都锁定不可勾选（decision 本身仍可取消勾选）。 */
export function isModelCapabilityLocked(
  capability: ModelCapability,
  capabilities: readonly ModelCapability[],
): boolean {
  return capability !== DECISION_CAPABILITY && capabilities.includes(DECISION_CAPABILITY);
}

/** 勾选 / 取消能力：勾选 decision 会清空其他全部能力；decision 勾选期间其他能力不可勾选。 */
export function toggleModelCapability(
  capabilities: readonly ModelCapability[],
  capability: ModelCapability,
  checked: boolean,
): ModelCapability[] {
  if (capability === DECISION_CAPABILITY) {
    return checked ? [DECISION_CAPABILITY] : capabilities.filter((entry) => entry !== capability);
  }
  if (isModelCapabilityLocked(capability, capabilities)) {
    return capabilities.includes(DECISION_CAPABILITY) ? [DECISION_CAPABILITY] : [...capabilities];
  }
  return checked
    ? [...new Set([...capabilities, capability])]
    : capabilities.filter((entry) => entry !== capability);
}
