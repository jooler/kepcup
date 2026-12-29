export type AttachmentKind = 'image' | 'video' | 'audio' | 'file';

/**
 * 挂载即自动解析字节的附件类型（MessageAttachments）：图片缩略图一直自动加载；
 * 视频自 2026-12-29 起也自动加载并直接展示 ArtPlayer 播放器（默认暂停态，点击
 * 即播放），不再先显示「文件名 · 大小」占位卡等用户点一次。音频保持点击加载，
 * 避免大文件 / 长音频自动下载。
 */
export function shouldAutoLoadAttachment(kind: AttachmentKind): boolean {
  return kind === 'image' || kind === 'video';
}
