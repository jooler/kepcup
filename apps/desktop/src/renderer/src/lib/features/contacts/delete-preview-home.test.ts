import { describe, expect, it } from 'vitest';
import { deletePreviewHomeLabel } from './delete-preview-home';

describe('delete preview bot home label', () => {
  it('hides the row when the Bot folder has no occupancy', () => {
    expect(
      deletePreviewHomeLabel({ homeBytes: 0, homeFiles: 0, homeTruncated: false }, '约 '),
    ).toBeNull();
    // 降级为 0 且 truncated（home 路径无效 / 不存在）时不显示误导性的 0 B 行。
    expect(
      deletePreviewHomeLabel({ homeBytes: 0, homeFiles: 0, homeTruncated: true }, '约 '),
    ).toBeNull();
  });

  it('formats size and file count', () => {
    expect(
      deletePreviewHomeLabel({ homeBytes: 2048, homeFiles: 3, homeTruncated: false }, '约 '),
    ).toEqual({ size: '2.0 KB', files: '3' });
  });

  it('marks both facts approximate when the scan was truncated', () => {
    expect(
      deletePreviewHomeLabel({ homeBytes: 2048, homeFiles: 120, homeTruncated: true }, '约 '),
    ).toEqual({ size: '约 2.0 KB', files: '约 120' });
  });

  it('shows occupancy with zero bytes when only files are known', () => {
    expect(
      deletePreviewHomeLabel({ homeBytes: 0, homeFiles: 2, homeTruncated: false }, '约 '),
    ).toEqual({ size: '0 B', files: '2' });
  });
});
