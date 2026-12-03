import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// cua-driver lock 完整性（升版时的人工检查固化成断言，见 docs/dev/PROGRESS.md
// 「CuaDriver 升版 0.46.1 → 0.73.0」）。lock 是 fetch / 打包 / 发版校验的唯一
// 事实来源：半成品 lock（漏平台、漏 files、版本与 tag 不一致）必须在测试期就被
// 拦下，而不是等 pack-hooks 或 release 守卫。

const lockPath = join(
  fileURLToPath(new URL('.', import.meta.url)),
  '..',
  '..',
  '..',
  'resources',
  'cua-driver.lock.json'
)

type LockAsset = {
  asset: string
  assetSha256: string
  files: Record<string, string>
}

type Lock = {
  version: string
  tag: string
  repository: string
  assets: Record<string, LockAsset>
  license: string
  licenseSha256: string
}

const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as Lock
const SHA256 = /^[0-9a-f]{64}$/u
const PLATFORM_ASSETS = {
  'darwin-arm64': 'darwin',
  'darwin-x64': 'darwin',
  'win-x64': 'win',
  'win-arm64': 'win',
  'linux-x64': 'linux',
  'linux-arm64': 'linux'
} as const

// 每平台的「运行时入口」必须被 pin 住：缺了它们 fetch 的 --record 输出就是残的。
const REQUIRED_FILES: Record<'darwin' | 'win' | 'linux', string[]> = {
  darwin: ['CuaDriver.app/Contents/MacOS/cua-driver'],
  win: ['cua-driver.exe', 'cua-driver-uia.exe', 'cua_driver_sdk.dll'],
  linux: ['cua-driver', 'cua-cursor-theme', 'libcua_driver_sdk.so']
}

describe('cua-driver lock', () => {
  it('版本、tag 与 repository 自洽', () => {
    expect(lock.version).toMatch(/^\d+\.\d+\.\d+$/u)
    expect(lock.tag).toBe(`cua-driver-rs-v${lock.version}`)
    expect(lock.repository).toBe('trycua/cua')
  })

  it('恰好 pin 六个平台资产，资产名带当前版本与平台后缀', () => {
    expect(Object.keys(lock.assets).sort()).toEqual(Object.keys(PLATFORM_ASSETS).sort())
    for (const [key, os] of Object.entries(PLATFORM_ASSETS)) {
      const asset = lock.assets[key]!
      const suffix = {
        darwin: key === 'darwin-x64' ? 'darwin-x86_64.tar.gz' : 'darwin-arm64.tar.gz',
        win: key === 'win-x64' ? 'windows-x86_64.zip' : 'windows-arm64.zip',
        linux: key === 'linux-x64' ? 'linux-x86_64.tar.gz' : 'linux-arm64.tar.gz'
      }[os]
      expect(asset.asset).toBe(`cua-driver-rs-${lock.version}-${suffix}`)
      expect(asset.assetSha256).toMatch(SHA256)
    }
  })

  it('每个资产都 pin 了运行时入口文件的哈希', () => {
    for (const [key, os] of Object.entries(PLATFORM_ASSETS)) {
      const files = lock.assets[key]!.files
      expect(Object.keys(files).length).toBeGreaterThan(0)
      for (const required of REQUIRED_FILES[os]) {
        expect(files[required], `${key} 缺 ${required}`).toMatch(SHA256)
      }
      for (const [name, sha] of Object.entries(files)) {
        expect(sha, `${key} ${name} 哈希格式`).toMatch(SHA256)
      }
    }
  })

  it('darwin 两个架构 pin 同一个 universal 可执行文件', () => {
    expect(lock.assets['darwin-arm64']!.files['CuaDriver.app/Contents/MacOS/cua-driver']).toBe(
      lock.assets['darwin-x64']!.files['CuaDriver.app/Contents/MacOS/cua-driver']
    )
  })

  it('许可证 pin 存在且为 SHA-256', () => {
    expect(lock.license).toBe('MIT')
    expect(lock.licenseSha256).toMatch(SHA256)
  })
})
