/**
 * 触发批图片的入模组装（docs/design/20-conversation-media.md）：支持视觉的
 * 模型收 text + image blocks；不支持的收一行提示文本（与 ToolResult.images
 * 同判定）。纯函数，便于单测。空文本不产生空 text block——部分厂商（如
 * Anthropic）对空文本块直接 400。
 *
 * 放在独立模块，避免 `pre-send-check` 与 `pi-engine` 循环依赖。
 */
export function buildUserMessageContent(
  text: string,
  images: Array<{ mimeType: string; base64: string }> | undefined,
  acceptsImages: boolean,
): string | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> {
  if (images === undefined || images.length === 0) return text;
  return [
    ...(text.length > 0 ? [{ type: 'text' as const, text }] : []),
    ...(acceptsImages
      ? images.map((image) => ({
          type: 'image' as const,
          data: image.base64,
          mimeType: image.mimeType,
        }))
      : [
          {
            type: 'text' as const,
            text: '（用户消息中的图片未注入：当前模型不支持图像输入。可用 understand_image 工具识别图片内容——本执行的工具面里没有它时（对话轮），用 start_task 派任务调用；或建议用户配置支持视觉的模型。）',
          },
        ]),
  ];
}
