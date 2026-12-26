// 测试专用预加载：把发往固定线上地址的请求改写到本地 mock 服务器。
// 生产代码不读取任何服务地址覆盖；测试子进程通过 `--import` 加载本文件。
const upstream = process.env.KEPCUP_CLOUD_TEST_UPSTREAM ?? '';
const fixedOrigin = process.env.KEPCUP_CLOUD_TEST_FIXED_ORIGIN ?? '';

if (upstream !== '' && fixedOrigin !== '') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (raw === fixedOrigin || raw.startsWith(`${fixedOrigin}/`)) {
      return realFetch(upstream + raw.slice(fixedOrigin.length), init);
    }
    return realFetch(input, init);
  };
}
