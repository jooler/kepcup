/**
 * 对话内联视频（ArtPlayer）容器尺寸规则：
 * 容器宽度 = min(原始视频宽度, 消息容器可用宽度)，高度按原始宽高比等比计算。
 * 原始视频比消息容器窄时保持原始尺寸（不放大）；比消息容器宽时按容器宽度等比缩小。
 * 纯函数，供 ArtVideoPlayer 与定向单测共用。
 */

export interface VideoBox {
  width: number;
  height: number;
}

export interface VideoDimensions {
  width: number;
  height: number;
}

/** 元数据（videoWidth / videoHeight）就绪前的占位宽高比。 */
export const FALLBACK_VIDEO_ASPECT_RATIO = 16 / 9;

/** 元数据就绪前的占位宽度上限（px）；实际仍受 max-width: 100% 约束。 */
export const FALLBACK_VIDEO_WIDTH = 320;

export function isPositiveVideoSize(width: number, height: number): boolean {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

/**
 * 按原始视频尺寸与消息容器可用宽度计算播放容器尺寸。
 * 返回 null 表示尺寸信息不足（元数据未就绪或容器尚未完成布局）。
 */
export function fitVideoBox(
  naturalWidth: number,
  naturalHeight: number,
  containerWidth: number,
): VideoBox | null {
  if (!isPositiveVideoSize(naturalWidth, naturalHeight)) return null;
  if (!Number.isFinite(containerWidth) || containerWidth < 1) return null;
  const available = Math.max(1, Math.floor(containerWidth));
  const width = Math.max(1, Math.min(Math.round(naturalWidth), available));
  const height = Math.max(1, Math.round((width * naturalHeight) / naturalWidth));
  return { width, height };
}

/** 原始宽高比；元数据无效时回退到 16:9 占位比例。 */
export function videoAspectRatio(naturalWidth: number, naturalHeight: number): number {
  if (!isPositiveVideoSize(naturalWidth, naturalHeight)) return FALLBACK_VIDEO_ASPECT_RATIO;
  return naturalWidth / naturalHeight;
}
