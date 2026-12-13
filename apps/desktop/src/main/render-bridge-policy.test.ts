import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  isExpectedRequestHost,
  isLoopbackHttpUrl,
  renderBridgeDescriptorPath,
} from './render-bridge-policy';

describe('render bridge policy', () => {
  test('descriptor lives under the data home runtime directory', () => {
    expect(renderBridgeDescriptorPath({ KEPCUP_HOME: path.join('/tmp', 'kepcup-home') })).toBe(
      path.join('/tmp', 'kepcup-home', 'runtime', 'poster-render-bridge.json'),
    );
  });

  test('default descriptor path uses ~/.kepcup', () => {
    expect(renderBridgeDescriptorPath({})).toBe(
      path.join(homedir(), '.kepcup', 'runtime', 'poster-render-bridge.json'),
    );
    expect(renderBridgeDescriptorPath({ KEPCUP_HOME: '~/custom' })).toBe(
      path.join(homedir(), 'custom', 'runtime', 'poster-render-bridge.json'),
    );
  });

  test('only loopback http pages are accepted', () => {
    for (const url of [
      'http://127.0.0.1:4123/',
      'http://localhost:4123/render',
      'http://[::1]:4123/',
    ]) {
      expect(isLoopbackHttpUrl(url), url).toBe(true);
    }
    for (const url of [
      'https://127.0.0.1:4123/',
      'http://192.168.1.10:4123/',
      'http://example.com/',
      'file:///tmp/poster.html',
      'http://user:pass@127.0.0.1:4123/',
      'not a url',
    ]) {
      expect(isLoopbackHttpUrl(url), url).toBe(false);
    }
  });

  test('Host header must match the bound loopback authority', () => {
    expect(isExpectedRequestHost('127.0.0.1:4100', 4100)).toBe(true);
    expect(isExpectedRequestHost('localhost:4100', 4100)).toBe(false);
    expect(isExpectedRequestHost('127.0.0.1:4101', 4100)).toBe(false);
    expect(isExpectedRequestHost(undefined, 4100)).toBe(false);
  });
});
