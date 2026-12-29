import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 对话内联视频接线：MessageAttachments 与 ConnectAttachment 的视频分支都改走
 * ArtVideoPlayer（ArtPlayer 封装），不再保留裸 <video> 与固定裁剪尺寸；原有
 * data-testid 与错误/过期/重试链路保留。
 */
describe('ArtVideoPlayer 接线', () => {
  const player = readFileSync(new URL('./ArtVideoPlayer.svelte', import.meta.url), 'utf8');
  const messageAttachments = readFileSync(
    new URL('./MessageAttachments.svelte', import.meta.url),
    'utf8',
  );
  const connectAttachment = readFileSync(
    new URL('../connect-im/ConnectAttachment.svelte', import.meta.url),
    'utf8',
  );

  it('ArtVideoPlayer 封装 ArtPlayer：卸载/换源 destroy，按原始尺寸 + 容器宽度计算', () => {
    expect(player).toContain("import Artplayer from 'artplayer'");
    expect(player).toContain('new Artplayer(');
    expect(player).toContain('art.destroy()');
    expect(player).toContain('ResizeObserver');
    expect(player).toContain('fitVideoBox(');
    expect(player).toContain("art.on('video:loadedmetadata'");
    expect(player).toContain("art.on('video:error'");
    expect(player).toContain('max-width="100%"');
  });

  it('MessageAttachments 视频分支改用 ArtVideoPlayer，去掉固定裁剪尺寸', () => {
    expect(messageAttachments).toContain("import ArtVideoPlayer from './ArtVideoPlayer.svelte'");
    expect(messageAttachments).toContain('<ArtVideoPlayer src={state.url} />');
    expect(messageAttachments).not.toContain('<video');
    expect(messageAttachments).not.toContain('max-h-64 max-w-80');
    expect(messageAttachments).toContain('data-testid="attachment-video"');
    expect(messageAttachments).toContain('data-testid="attachment-video-expand"');
  });

  it('ConnectAttachment 视频分支改用 ArtVideoPlayer 并保留播放/错误/过期链路', () => {
    expect(connectAttachment).toContain('ArtVideoPlayer');
    expect(connectAttachment).toContain('src={playbackUrl}');
    expect(connectAttachment).not.toContain('<video');
    expect(connectAttachment).not.toContain('max-h-72 max-w-72');
    expect(connectAttachment).toContain('data-testid="connect-im-video-player"');
    expect(connectAttachment).toContain('data-testid="connect-im-video-attachment"');
    expect(connectAttachment).toContain('connectIm.videoExpired');
    expect(connectAttachment).toContain('connectIm.videoPlayFailed');
  });
});
