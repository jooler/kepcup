import { describe, expect, it } from 'vitest';
import {
  README_MEDIA_MAX_BYTES,
  isBlockedReadmeMediaAddress,
  isBlockedReadmeMediaHostname,
  isConvertibleReadmeImageUrl,
  isIpLiteralHost,
  type ReadmeMediaMime,
} from '@kepcup/shared';
import { createReadmeMediaDownloader, ReadmeMediaDownloadError } from './readme-media-download';
import { ConnectPluginMarket } from './connect-plugin-market';
import { readmeMediaFilename } from './readme-media-transfer';
import { uploadReadmeMedia, README_MEDIA_UPLOAD_PATH } from './readme-media-upload';
import { ReadmeMediaTransferService } from './readme-media-transfer';

describe('README media shared guards', () => {
  it('blocks private / loopback / link-local addresses and allows public ones', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      'fc00::1',
      'fd12::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedReadmeMediaAddress(address), address).toBe(true);
    }
    expect(isBlockedReadmeMediaAddress('8.8.8.8')).toBe(false);
    expect(isBlockedReadmeMediaAddress('2606:4700::1111')).toBe(false);
    expect(isBlockedReadmeMediaHostname('localhost')).toBe(true);
    expect(isBlockedReadmeMediaHostname('foo.localhost')).toBe(true);
    expect(isBlockedReadmeMediaHostname('[::1]')).toBe(true);
    expect(isBlockedReadmeMediaHostname('example.com')).toBe(false);
    expect(isIpLiteralHost('192.168.1.1')).toBe(true);
    expect(isIpLiteralHost('[fe80::1]')).toBe(true);
    expect(isIpLiteralHost('example.com')).toBe(false);
    expect(isConvertibleReadmeImageUrl('https://cdn.example.com/a.png')).toBe(true);
    expect(isConvertibleReadmeImageUrl('data:image/png;base64,AA')).toBe(false);
    expect(isConvertibleReadmeImageUrl('kepcup-media://abc')).toBe(false);
  });
});

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
const GIF_BYTES = new TextEncoder().encode('GIF89a000000');
const WEBP_BYTES = (() => {
  const bytes = new Uint8Array(16);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WEBP'), 8);
  return bytes;
})();

function imageResponse(bytes: Uint8Array, contentType: string, status = 200): Response {
  return new Response(bytes, { status, headers: { 'content-type': contentType } });
}

describe('createReadmeMediaDownloader', () => {
  it('downloads and validates a png with public DNS resolution', async () => {
    const calls: string[] = [];
    const download = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      fetch: (async (input: RequestInfo | URL) => {
        calls.push(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        return imageResponse(PNG_BYTES, 'image/png');
      }) as typeof fetch,
    });
    const result = await download('https://cdn.example.com/a.png');
    expect(result.mime).toBe('image/png');
    expect(Buffer.compare(result.buffer, Buffer.from(PNG_BYTES))).toBe(0);
    expect(calls).toEqual(['https://cdn.example.com/a.png']);
  });

  it('detects gif / jpeg / webp magic bytes', async () => {
    const cases: Array<[Uint8Array, ReadmeMediaMime, string]> = [
      [JPEG_BYTES, 'image/jpeg', 'image/jpeg'],
      [GIF_BYTES, 'image/gif', 'image/gif'],
      [WEBP_BYTES, 'image/webp', 'image/webp'],
    ];
    for (const [bytes, mime, header] of cases) {
      const download = createReadmeMediaDownloader({
        lookup: async () => ['93.184.216.34'],
        fetch: (async () => imageResponse(bytes, header)) as typeof fetch,
      });
      expect((await download('https://cdn.example.com/a.img')).mime).toBe(mime);
    }
  });

  it('rejects private IP literals and localhost without fetching', async () => {
    let fetched = 0;
    const lookup = async () => ['93.184.216.34'];
    const download = createReadmeMediaDownloader({
      lookup,
      fetch: (async () => {
        fetched += 1;
        return imageResponse(PNG_BYTES, 'image/png');
      }) as typeof fetch,
    });
    for (const url of [
      'http://127.0.0.1/a.png',
      'http://localhost:8080/a.png',
      'http://10.0.0.8/a.png',
      'http://192.168.1.2/a.png',
      'http://169.254.169.254/latest',
      'http://[::1]/a.png',
      'http://[fe80::1]/a.png',
      'ftp://example.com/a.png',
    ]) {
      await expect(download(url), url).rejects.toMatchObject({
        reason: url.startsWith('ftp:') ? 'unsupported-scheme' : 'blocked-address',
      });
    }
    expect(fetched).toBe(0);
  });

  it('rejects hostnames that resolve to private addresses', async () => {
    let fetched = 0;
    const download = createReadmeMediaDownloader({
      lookup: async () => ['10.0.0.5'],
      fetch: (async () => {
        fetched += 1;
        return imageResponse(PNG_BYTES, 'image/png');
      }) as typeof fetch,
    });
    await expect(download('https://inner.example.com/a.png')).rejects.toMatchObject({
      reason: 'blocked-address',
    });
    expect(fetched).toBe(0);
  });

  it('revalidates every redirect hop and blocks redirects to private targets', async () => {
    const requested: string[] = [];
    const download = createReadmeMediaDownloader({
      lookup: async (host) => (host === 'internal.example.com' ? ['127.0.0.1'] : ['93.184.216.34']),
      fetch: (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requested.push(url);
        if (url === 'https://cdn.example.com/redirect') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://internal.example.com/a.png' },
          });
        }
        return imageResponse(PNG_BYTES, 'image/png');
      }) as typeof fetch,
    });
    await expect(download('https://cdn.example.com/redirect')).rejects.toMatchObject({
      reason: 'blocked-address',
    });
    expect(requested).toEqual(['https://cdn.example.com/redirect']);
  });

  it('follows public redirects and stops redirect loops', async () => {
    let hop = 0;
    const download = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      maxRedirects: 2,
      fetch: (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://cdn.example.com/1') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://cdn.example.com/2' },
          });
        }
        hop += 1;
        return imageResponse(PNG_BYTES, 'image/png');
      }) as typeof fetch,
    });
    expect((await download('https://cdn.example.com/1')).mime).toBe('image/png');
    expect(hop).toBe(1);

    const loop = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      maxRedirects: 2,
      fetch: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.com/loop' },
        })) as typeof fetch,
    });
    await expect(loop('https://cdn.example.com/loop')).rejects.toMatchObject({
      reason: 'too-many-redirects',
    });
  });

  it('rejects non-image content types and mismatched magic bytes', async () => {
    const download = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      fetch: (async () =>
        imageResponse(new TextEncoder().encode('<svg/>'), 'image/svg+xml')) as typeof fetch,
    });
    await expect(download('https://cdn.example.com/a.svg')).rejects.toMatchObject({
      reason: 'not-image',
    });

    const mismatch = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      fetch: (async () => imageResponse(JPEG_BYTES, 'image/png')) as typeof fetch,
    });
    await expect(mismatch('https://cdn.example.com/a.png')).rejects.toMatchObject({
      reason: 'not-image',
    });

    const htmlSpoof = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      fetch: (async () =>
        imageResponse(new TextEncoder().encode('<html>nope</html>'), 'image/png')) as typeof fetch,
    });
    await expect(htmlSpoof('https://cdn.example.com/a.png')).rejects.toMatchObject({
      reason: 'not-image',
    });
  });

  it('caps streamed body at 10MiB and rejects oversized content-length', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES);
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const streaming = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      maxBytes: 512,
      fetch: (async () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })) as typeof fetch,
    });
    await expect(streaming('https://cdn.example.com/big.png')).rejects.toMatchObject({
      reason: 'too-large',
    });
    expect(cancelled).toBe(true);

    const declared = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      fetch: (async () =>
        new Response(PNG_BYTES, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': String(README_MEDIA_MAX_BYTES + 1),
          },
        })) as typeof fetch,
    });
    await expect(declared('https://cdn.example.com/big.png')).rejects.toMatchObject({
      reason: 'too-large',
    });
  });

  it('times out after 10s (injectable timeout for tests)', async () => {
    const download = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      timeoutMs: 25,
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'TimeoutError';
            reject(error);
          });
        })) as typeof fetch,
    });
    await expect(download('https://cdn.example.com/slow.png')).rejects.toMatchObject({
      reason: 'timeout',
    });
    await expect(download('https://cdn.example.com/slow.png')).rejects.toBeInstanceOf(
      ReadmeMediaDownloadError,
    );
  });

  it('reports http errors and unresolvable hosts', async () => {
    const notFound = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      fetch: (async () => new Response('nope', { status: 404 })) as typeof fetch,
    });
    await expect(notFound('https://cdn.example.com/404.png')).rejects.toMatchObject({
      reason: 'http-status',
    });

    const dnsFail = createReadmeMediaDownloader({
      lookup: async () => {
        throw new Error('ENOTFOUND');
      },
      fetch: (async () => imageResponse(PNG_BYTES, 'image/png')) as typeof fetch,
    });
    await expect(dnsFail('https://missing.example.com/a.png')).rejects.toMatchObject({
      reason: 'dns-failed',
    });
  });
});

describe('uploadReadmeMedia thin wrapper', () => {
  it('posts multipart file to /api/v1/me/plugins/media and returns mediaKey', async () => {
    const calls: Array<{ method: string; path: string; form: FormData }> = [];
    const result = await uploadReadmeMedia(
      {
        buffer: Buffer.from(PNG_BYTES),
        filename: 'a.png',
        contentType: 'image/png',
      },
      async (method, path, options) => {
        calls.push({ method, path, form: options.formData });
        return { mediaKey: 'abc_123', mime: 'image/png', sizeBytes: 12, sha256: 'x' };
      },
    );
    expect(result).toEqual({ mediaKey: 'abc_123' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: README_MEDIA_UPLOAD_PATH });
    expect(README_MEDIA_UPLOAD_PATH).toBe('/api/v1/me/plugins/media');
    const file = calls[0]?.form.get('file');
    expect(file).toBeInstanceOf(Blob);
    expect((file as File).name).toBe('a.png');
    expect((file as Blob).type).toBe('image/png');
  });

  it('rejects invalid mediaKey responses', async () => {
    await expect(
      uploadReadmeMedia(
        { buffer: Buffer.from(PNG_BYTES), filename: 'a.png', contentType: 'image/png' },
        async () => ({ mediaKey: '../bad key' }),
      ),
    ).rejects.toThrow('mediaKey');
    await expect(
      uploadReadmeMedia(
        { buffer: Buffer.from(PNG_BYTES), filename: 'a.png', contentType: 'image/png' },
        async () => null,
      ),
    ).rejects.toThrow('响应格式');
  });

  it('derives safe upload filenames from urls', () => {
    expect(readmeMediaFilename('https://cdn.example.com/path/Logo%20Big.PNG', 'image/png')).toBe(
      'Logo-Big.PNG',
    );
    expect(readmeMediaFilename('https://cdn.example.com/', 'image/webp')).toBe('image.webp');
    expect(readmeMediaFilename('https://cdn.example.com/???', 'image/jpeg')).toBe('image.jpg');
  });
});

describe('ConnectPluginMarket.uploadReadmeMedia', () => {
  it('attaches Bearer and retries once on 401 via ConnectClient', async () => {
    const requests: Array<{ url: string; auth: string | undefined }> = [];
    let attempt = 0;
    const market = new ConnectPluginMarket({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requests.push({ url, auth: new Headers(init?.headers).get('authorization') ?? undefined });
        attempt += 1;
        if (attempt === 1) {
          return new Response(
            JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'expired' } }),
            {
              status: 401,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ mediaKey: 'media_key_1' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
      apiBaseUrl: () => 'https://connect.example.test',
      accessToken: async () => 'token-1',
      refreshAccessToken: async () => true,
    });
    const result = await market.uploadReadmeMedia({
      buffer: Buffer.from(PNG_BYTES),
      filename: 'pic.png',
      contentType: 'image/png',
    });
    expect(result).toEqual({ mediaKey: 'media_key_1' });
    expect(requests.map((r) => r.url)).toEqual([
      'https://connect.example.test/api/v1/me/plugins/media',
      'https://connect.example.test/api/v1/me/plugins/media',
    ]);
    expect(requests[0]?.auth).toBe('Bearer token-1');
  });
});

describe('ReadmeMediaTransferService', () => {
  function service(overrides: {
    download: (url: string) => Promise<{ buffer: Buffer; mime: ReadmeMediaMime }>;
    upload: (input: {
      buffer: Buffer;
      filename: string;
      contentType: ReadmeMediaMime;
    }) => Promise<{ mediaKey: string }>;
    maxImages?: number;
  }) {
    return new ReadmeMediaTransferService({
      download: overrides.download,
      upload: overrides.upload,
      ...(overrides.maxImages === undefined ? {} : { maxImages: overrides.maxImages }),
    });
  }

  it('replaces successfully uploaded urls with kepcup-media:// refs', async () => {
    const markdown = [
      '![logo](https://cdn.example.com/a.png)',
      '<img src="https://cdn.example.com/b.jpg" alt="b">',
      '![dup](https://cdn.example.com/a.png)',
      '![skip](data:image/png;base64,AAAA)',
    ].join('\n');
    const uploaded: string[] = [];
    const result = await service({
      download: async (url) => ({
        buffer: Buffer.from(url.endsWith('.png') ? PNG_BYTES : JPEG_BYTES),
        mime: url.endsWith('.png') ? 'image/png' : 'image/jpeg',
      }),
      upload: async (input) => {
        uploaded.push(`${input.filename}:${input.contentType}`);
        return { mediaKey: input.filename === 'a.png' ? 'key-a' : 'key-b' };
      },
    }).transfer(markdown);
    expect(result.converted).toBe(2);
    expect(result.warnings).toEqual([]);
    expect(result.skippedOverLimit).toBe(0);
    expect(result.markdown).toContain('![logo](kepcup-media://key-a)');
    expect(result.markdown).toContain('<img src="kepcup-media://key-b" alt="b">');
    expect(result.markdown).toContain('![dup](kepcup-media://key-a)');
    expect(result.markdown).toContain('![skip](data:image/png;base64,AAAA)');
    expect(uploaded.sort()).toEqual(['a.png:image/png', 'b.jpg:image/jpeg']);
  });

  it('keeps original links and collects warnings when download or upload fails', async () => {
    const markdown = [
      '![ok](https://cdn.example.com/ok.png)',
      '![blocked](https://cdn.example.com/blocked.png)',
      '![upload](https://cdn.example.com/upload.png)',
    ].join('\n');
    const result = await service({
      download: async (url) => {
        if (url.includes('blocked')) {
          throw new ReadmeMediaDownloadError('blocked-address', 'nope');
        }
        return { buffer: Buffer.from(PNG_BYTES), mime: 'image/png' };
      },
      upload: async (input) => {
        if (input.filename === 'upload.png') throw new Error('upload failed');
        return { mediaKey: 'key-ok' };
      },
    }).transfer(markdown);
    expect(result.converted).toBe(1);
    expect(result.markdown).toContain('![ok](kepcup-media://key-ok)');
    expect(result.markdown).toContain('![blocked](https://cdn.example.com/blocked.png)');
    expect(result.markdown).toContain('![upload](https://cdn.example.com/upload.png)');
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        { url: 'https://cdn.example.com/blocked.png', reason: 'blocked-address' },
        { url: 'https://cdn.example.com/upload.png', reason: 'upload-failed' },
      ]),
    );
    expect(result.warnings).toHaveLength(2);
  });

  it('converts at most 20 images and reports over-limit urls', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 21; i += 1) lines.push(`![i${i}](https://cdn.example.com/${i}.png)`);
    const downloaded: string[] = [];
    const result = await service({
      download: async (url) => {
        downloaded.push(url);
        return { buffer: Buffer.from(PNG_BYTES), mime: 'image/png' };
      },
      upload: async (input) => ({ mediaKey: `key-${input.filename.replace('.png', '')}` }),
    }).transfer(lines.join('\n'));
    expect(downloaded).toHaveLength(20);
    expect(result.converted).toBe(20);
    expect(result.skippedOverLimit).toBe(1);
    expect(result.maxImages).toBe(20);
    expect(result.markdown).toContain('![i20](https://cdn.example.com/20.png)');
    expect(result.markdown).toContain('![i0](kepcup-media://key-0)');
  });

  it('runs the full pipeline against mocked fetch + upload', async () => {
    const markdown = '![pic](https://cdn.example.com/pic.png)';
    const download = createReadmeMediaDownloader({
      lookup: async () => ['93.184.216.34'],
      fetch: (async () => imageResponse(PNG_BYTES, 'image/png')) as typeof fetch,
    });
    const receivedForm: unknown[] = [];
    const serviceHost = new ReadmeMediaTransferService({
      download,
      upload: (input) =>
        uploadReadmeMedia(input, async (_method, _path, options) => {
          receivedForm.push(options.formData.get('file'));
          return { mediaKey: 'pic_key' };
        }),
    });
    const result = await serviceHost.transfer(markdown);
    expect(result.markdown).toBe('![pic](kepcup-media://pic_key)');
    expect(result.converted).toBe(1);
    expect(result.warnings).toEqual([]);
    expect(receivedForm).toHaveLength(1);
  });
});
