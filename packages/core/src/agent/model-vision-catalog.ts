import { isModelType } from '@earendil-works/pi-ai';
import { getAllBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';

/**
 * pi 内置目录里支持图片输入的对话模型 id 集合（小写规范化），仅用于旧数据
 * 迁移：存量模型（旧 `capabilities` 形状、未声明 `input`）迁到两区声明时，
 * 按目录把视觉模型的 `input` 落成 `['text', 'image']`。运行时判定只认模型
 * 自己的 `input` / `output`（不再按模型 id 回填，否则用户显式取消「图片」
 * 输入也会被旁路）。
 * 静态数据懒构建一次，加载失败降级为空表。
 */
let catalogVisionIds: ReadonlySet<string> | null = null;

export function catalogModelSupportsImage(id: string): boolean {
  if (catalogVisionIds === null) {
    const ids = new Set<string>();
    try {
      for (const providerId of getBuiltinProviders()) {
        for (const model of getAllBuiltinModels(providerId)) {
          if (!isModelType(model, 'chat')) continue;
          const input = (model as { input?: readonly string[] }).input;
          if (Array.isArray(input) && input.includes('image')) {
            ids.add(String(model.id).trim().toLowerCase());
          }
        }
      }
    } catch {
      // 目录是可信静态数据，异常面很小；兜底按未知处理。
    }
    catalogVisionIds = ids;
  }
  return catalogVisionIds.has(id.trim().toLowerCase());
}
