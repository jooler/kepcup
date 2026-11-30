import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  expectedWheelhouse,
  pickWheel,
  verifyInputs,
  wheelScore,
} from './build.mjs';

const lock = readFileSync(new URL('./mcp/uv.lock', import.meta.url), 'utf8');
const expected = expectedWheelhouse(lock);
const names = expected.map((entry) => entry.filename);

test('rejects free-threaded and musl wheels', () => {
  assert.equal(
    wheelScore('pkg-1.0-cp312-cp312t-macosx_11_0_arm64.whl', 'mac-arm64'),
    -1,
  );
  assert.equal(
    wheelScore('pkg-1.0-cp312-cp312-musllinux_1_2_x86_64.whl', 'linux-x64'),
    -1,
  );
});

test('prefers exact mac architecture and lower deployment target', () => {
  const arm64 = wheelScore('pkg-1.0-cp312-cp312-macosx_11_0_arm64.whl', 'mac-arm64');
  const universal = wheelScore(
    'pkg-1.0-cp312-cp312-macosx_10_9_universal2.whl',
    'mac-arm64',
  );
  assert.ok(arm64 > universal);
  assert.ok(
    wheelScore('pkg-1.0-cp312-cp312-macosx_10_12_x86_64.whl', 'mac-x64') >
      wheelScore('pkg-1.0-cp312-cp312-macosx_14_0_x86_64.whl', 'mac-x64'),
  );
});

test('picks a compatible wheel per target', () => {
  const files = [
    {
      url: 'https://example.invalid/pkg-1.0-cp312-cp312-macosx_11_0_arm64.whl',
      sha256: 'a',
      size: 1,
    },
    {
      url: 'https://example.invalid/pkg-1.0-cp312-cp312-macosx_10_9_universal2.whl',
      sha256: 'b',
      size: 1,
    },
  ];
  const picked = pickWheel(files, 'mac-arm64', /(macosx_.*(arm64|universal2))\.whl$/);
  assert.equal(picked?.filename, 'pkg-1.0-cp312-cp312-macosx_11_0_arm64.whl');
});

test('wheelhouse covers six targets for native packages', () => {
  const targetPatterns = {
    'mac-arm64': /macosx_.*_(arm64|universal2)/,
    'mac-x64': /macosx_.*_(x86_64|universal2)/,
    'linux-x64': /manylinux.*_x86_64/,
    'linux-arm64': /manylinux.*_aarch64/,
    'win-x64': /win_amd64/,
    'win-arm64': /win_arm64/,
  };
  for (const packagePrefix of ['cryptography-', 'pydantic_core-']) {
    const packageFiles = names.filter((name) => name.startsWith(packagePrefix));
    for (const [target, pattern] of Object.entries(targetPatterns)) {
      assert.ok(
        packageFiles.some((name) => pattern.test(name)),
        `${packagePrefix} missing ${target}`,
      );
    }
  }
  assert.ok(names.some((name) => name.startsWith('pywin32-') && name.includes('win_amd64')));
  assert.ok(names.some((name) => name.startsWith('pywin32-') && name.includes('win_arm64')));
  assert.ok(!names.some((name) => name.includes('musllinux')));
  assert.ok(!names.some((name) => /cp\d+t/.test(name)));
  assert.ok(!names.some((name) => name.includes('-pp')));
});

test('manifest and main.py keep the security defaults', () => {
  assert.doesNotThrow(() => verifyInputs());
});
