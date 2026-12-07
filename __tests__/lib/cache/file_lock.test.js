/**
 * @jest-environment node
 */

import fs from 'fs'
import os from 'os'
import path from 'path'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function loadFileLockWithTempCache() {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notionnext-lock-'))
  process.env.NOTION_NEXT_NOTION_CACHE_DIR = cacheDir
  jest.resetModules()

  const mod = await import('@/lib/cache/file_lock')

  return {
    cacheDir,
    withFileLock: mod.withFileLock
  }
}

describe('withFileLock', () => {
  afterEach(() => {
    delete process.env.NOTION_NEXT_NOTION_CACHE_DIR
  })

  it('downgrades wait strategy to bypass on timeout (lock holder may be killed)', async () => {
    const { cacheDir, withFileLock } = await loadFileLockWithTempCache()
    let calls = 0

    try {
      // holder 持锁 50ms；readCache 恒为 null（模拟持有者最终没把结果写进缓存）。
      const holder = withFileLock(
        'shared-build-key',
        async () => {
          calls++
          await sleep(50)
          return 'from-holder'
        },
        () => null,
        {
          timeout: 1000,
          staleLockMs: 5000,
          timeoutStrategy: 'wait',
          maxWaitMs: 1000
        }
      )

      await sleep(5)

      // timeout: 0 让等待者必然走进超时分支；'wait' 已被 normalizeOptions 降级为 bypass，
      // 于是它直接执行自己的 fn，而不是等持有者把缓存写出来。
      const waiter = withFileLock(
        'shared-build-key',
        () => {
          calls++
          return 'from-waiter'
        },
        () => null,
        {
          timeout: 0,
          staleLockMs: 5000,
          timeoutStrategy: 'wait',
          maxWaitMs: 0
        }
      )

      // 2026-12-06：'wait' 被主动降级为 bypass——Next 多进程收集页面数据时会杀掉
      // 持有锁的子进程，等待者若死等缓存会拖满 maxWaitMs；绕过锁自己取数是安全降级。
      await expect(Promise.all([holder, waiter])).resolves.toEqual([
        'from-holder',
        'from-waiter'
      ])
      expect(calls).toBe(2)
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it('keeps the default timeout bypass behavior for existing callers', async () => {
    const { cacheDir, withFileLock } = await loadFileLockWithTempCache()
    let cachedValue = null
    let calls = 0

    try {
      const holder = withFileLock(
        'compat-key',
        async () => {
          calls++
          await sleep(500)
          cachedValue = 'from-holder'
          return cachedValue
        },
        () => cachedValue,
        1000
      )

      await sleep(5)

      const waiter = withFileLock(
        'compat-key',
        () => {
          calls++
          return 'from-bypass'
        },
        () => cachedValue,
        10
      )

      await expect(Promise.all([holder, waiter])).resolves.toEqual([
        'from-holder',
        'from-bypass'
      ])
      expect(calls).toBe(2)
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true })
    }
  })
})
