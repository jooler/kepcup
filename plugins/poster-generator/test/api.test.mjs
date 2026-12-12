import assert from 'node:assert/strict';
import test from 'node:test';
import { PosterApi } from '../src/api.mjs';

test('PosterApi 只接受 HTTPS 或本机 HTTP 的 base URL', () => {
  assert.doesNotThrow(() => new PosterApi({ baseUrl: 'https://poster.kepcup.app' }));
  assert.doesNotThrow(() => new PosterApi({ baseUrl: 'http://127.0.0.1:8787' }));
  assert.doesNotThrow(() => new PosterApi({ baseUrl: 'http://localhost:8787' }));
  assert.throws(() => new PosterApi({ baseUrl: 'http://evil.example' }), /必须使用 HTTPS/);
  assert.throws(
    () => new PosterApi({ baseUrl: 'https://user:pass@poster.kepcup.app' }),
    /不能包含用户名或密码/,
  );
  assert.throws(() => new PosterApi({ baseUrl: 'not a url' }), /地址无效/);
});
