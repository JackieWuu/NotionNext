import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { hashForCachePath } from './cache_key_path'
import os from 'os'
import { getBuildSessionId } from './build_session'

const LOCK_MISS = Symbol('lock_miss')
const DEFAULT_TIMEOUT_MS = 30000
const DEFAULT_STALE_LOCK_MS = 120000
const HEARTBEAT_INTERVAL_MS = 15000
const DEFAULT_MAX_WAIT_MS = 300000
const VALID_TIMEOUT_STRATEGIES = new Set(['bypass', 'wait', 'throw'])

/**
 * 锁文件不放在缓存目录里：next build 每轮都会重建 .next 下的会话目录，
 * 而 Notion 限流器用的 .notion-api-lock 在仓库根目录，两套锁不该受缓存清理影响。
 * 统一放进系统临时目录下按会话隔离的目录。
 */
function getLockPath(key) {
  const dir = path.join(os.tmpdir(), 'notionnext-locks', getBuildSessionId())
  return path.join(dir, `${hashForCachePath(key)}.lock`)
}

function createLockPayload() {
  return {
    token: randomUUID(),
    pid: process.pid,
    acquiredAt: Date.now(),
    heartbeatAt: Date.now()
  }
}

function readLockPayload(lockPath) {
  try {
    if (!fs.existsSync(lockPath)) {
      return null
    }

    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    if (!raw) {
      return null
    }

    try {
      const payload = JSON.parse(raw)
      if (payload && typeof payload === 'object') {
        return payload
      }
    } catch {}

    const legacyPid = Number(raw)
    if (Number.isInteger(legacyPid) && legacyPid > 0) {
      const stat = fs.statSync(lockPath)
      return {
        token: null,
        pid: legacyPid,
        acquiredAt: stat.mtimeMs,
        heartbeatAt: stat.mtimeMs
      }
    }

    return null
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

function writeLockPayload(lockPath, payload, flag = 'w') {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify(payload), { flag })
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }

  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'EPERM') {
      return true
    }
    if (error.code === 'ESRCH') {
      return false
    }
    return true
  }
}

function maybeCleanupStaleLock(lockPath, staleLockMs) {
  try {
    const stat = fs.statSync(lockPath)
    const ageMs = Date.now() - stat.mtimeMs

    if (ageMs < staleLockMs) {
      return false
    }

    const payload = readLockPayload(lockPath)
    if (!payload) {
      fs.rmSync(lockPath, { force: true })
      console.warn(
        `[FileLock][pid:${process.pid}] removed malformed stale lock ${lockPath}`
      )
      return true
    }

    if (!isProcessAlive(Number(payload.pid))) {
      fs.rmSync(lockPath, { force: true })
      console.warn(
        `[FileLock][pid:${process.pid}] removed dead-owner lock key:${path.basename(lockPath)} owner:${payload.pid}`
      )
      return true
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      // 锁刚好在检查期间被释放，这是正常竞态；返回 true 让外层立即重试抢锁。
      return true
    }
    console.warn(
      `[FileLock] failed to check stale lock ${lockPath}`,
      error.message
    )
  }
  return false
}

function tryAcquire(lockPath, staleLockMs) {
  const payload = createLockPayload()

  try {
    writeLockPayload(lockPath, payload, 'wx')
    return { acquired: true, payload }
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error
    }

    const cleaned = maybeCleanupStaleLock(lockPath, staleLockMs)
    return { acquired: false, cleaned }
  }
}

function startHeartbeat(lockPath, payload) {
  const timer = setInterval(() => {
    try {
      const current = readLockPayload(lockPath)
      if (!current || current.token !== payload.token) {
        return
      }

      current.heartbeatAt = Date.now()
      writeLockPayload(lockPath, current)
    } catch (error) {
      console.warn(
        `[FileLock][pid:${process.pid}] heartbeat failed key:${path.basename(lockPath)}`,
        error.message
      )
    }
  }, HEARTBEAT_INTERVAL_MS)

  if (typeof timer.unref === 'function') {
    timer.unref()
  }

  return timer
}

function release(lockPath, payload) {
  try {
    const current = readLockPayload(lockPath)
    if (!current) {
      return
    }

    if (payload?.token && current.token && current.token !== payload.token) {
      console.warn(
        `[FileLock][pid:${process.pid}] skip release, ownership changed key:${path.basename(lockPath)}`
      )
      return
    }

    fs.unlinkSync(lockPath)
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(
        `[FileLock][pid:${process.pid}] release failed key:${path.basename(lockPath)}`,
        error.message
      )
    }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitForUnlock(lockPath, readCache, key, timeout) {
  const start = Date.now()

  while (Date.now() - start < timeout) {
    const cached = await readCache()
    if (cached) {
      console.log(`[FileLock][pid:${process.pid}] wait-hit key:${key}`)
      return cached
    }

    if (!fs.existsSync(lockPath)) {
      const unlockedCached = await readCache()
      if (unlockedCached) {
        console.log(`[FileLock][pid:${process.pid}] unlock-hit key:${key}`)
        return unlockedCached
      }
      return LOCK_MISS
    }

    await sleep(200)
  }

  const cached = await readCache()
  if (cached) {
    console.log(`[FileLock][pid:${process.pid}] timeout-hit key:${key}`)
    return cached
  }

  return LOCK_MISS
}

function normalizeOptions(timeoutOrOptions) {
  if (typeof timeoutOrOptions === 'number') {
    return {
      timeout: timeoutOrOptions,
      staleLockMs: DEFAULT_STALE_LOCK_MS,
      // 2026-12-06：等待期间锁持有者可能已被杀掉（Next 在多进程收集页面数据时会
      // 杀掉承载锁的进程），旧锁因此永远释放不了。默认改为「绕过锁直接执行」，
      // 让后来者自己去取数，而不是把整次构建干等满 maxWaitMs 再失败。
      timeoutStrategy: 'bypass',
      maxWaitMs: DEFAULT_MAX_WAIT_MS
    }
  }

  const timeoutStrategy = VALID_TIMEOUT_STRATEGIES.has(
    timeoutOrOptions?.timeoutStrategy
  )
    ? timeoutOrOptions.timeoutStrategy
    : 'bypass'

  return {
    timeout: timeoutOrOptions?.timeout ?? DEFAULT_TIMEOUT_MS,
    staleLockMs: timeoutOrOptions?.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
    // 同上：'wait' 会让子进程苦等缓存，锁持有者已死时必然等到 maxWaitMs 超时。
    // 锁只用来去重，取数本身有 inflight 去重与限流，绕过是安全降级。
    timeoutStrategy: timeoutStrategy === 'wait' ? 'bypass' : timeoutStrategy,
    maxWaitMs: timeoutOrOptions?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
  }
}

async function runWithOwnedLock(lockPath, payload, fn) {
  const heartbeat = startHeartbeat(lockPath, payload)

  try {
    return await fn(payload)
  } finally {
    clearInterval(heartbeat)
    release(lockPath, payload)
  }
}

async function waitForLockResult({
  key,
  lockPath,
  fn,
  readCache,
  staleLockMs,
  maxWaitMs
}) {
  const waitStartedAt = Date.now()
  let lastLogAt = 0

  while (Date.now() - waitStartedAt < maxWaitMs) {
    const cached = await readCache()
    if (cached) {
      console.log(`[FileLock][pid:${process.pid}] extended-wait-hit key:${key}`)
      return cached
    }

    const attempt = tryAcquire(lockPath, staleLockMs)
    if (attempt.acquired) {
      const cachedAfterAcquire = await readCache()
      if (cachedAfterAcquire) {
        release(lockPath, attempt.payload)
        console.log(`[FileLock][pid:${process.pid}] acquire-hit key:${key}`)
        return cachedAfterAcquire
      }

      console.warn(
        `[FileLock][pid:${process.pid}] acquired after extended wait key:${key}`
      )
      return runWithOwnedLock(lockPath, attempt.payload, fn)
    }

    if (attempt.cleaned) {
      console.warn(
        `[FileLock][pid:${process.pid}] retry after stale cleanup key:${key}`
      )
      continue
    }

    const now = Date.now()
    if (now - lastLogAt >= 5000) {
      lastLogAt = now
      console.warn(`[FileLock][pid:${process.pid}] extended waiting key:${key}`)
    }

    await sleep(500)
  }

  throw new Error(
    `[FileLock] timed out waiting for cache key:${key} after ${maxWaitMs}ms`
  )
}

/**
 * 尝试获取跨进程文件锁，持锁者执行 fn。
 *
 * 语义说明：
 * 此函数并非绝对的排他锁（Exclusive Lock）。为了防止分布式构建环境下的死锁，
 * 它采用了“优先锁，超时可降级”的策略。
 * 如果等待超过 timeout 仍未获取到锁，它将跳过锁保护，强制无锁执行 fn。
 * 因此，传入的 fn 应当是幂等的（Idempotent），或者在内部自行实现 double-check 逻辑。
 */
export async function withFileLock(
  key,
  fn,
  readCache,
  timeoutOrOptions = DEFAULT_TIMEOUT_MS
) {
  const { timeout, staleLockMs, timeoutStrategy, maxWaitMs } =
    normalizeOptions(timeoutOrOptions)
  const lockPath = getLockPath(key)
  const absoluteDeadline = Date.now() + timeout

  while (Date.now() < absoluteDeadline) {
    const attempt = tryAcquire(lockPath, staleLockMs)

    if (attempt.acquired) {
      return runWithOwnedLock(lockPath, attempt.payload, fn)
    }

    if (attempt.cleaned) {
      console.warn(
        `[FileLock][pid:${process.pid}] retry after stale cleanup key:${key}`
      )
      continue
    }

    console.log(`[FileLock][pid:${process.pid}] waiting key:${key}`)

    // 动态计算剩余的超时时间
    const remainingTimeout = absoluteDeadline - Date.now()
    if (remainingTimeout <= 0) break

    const result = await waitForUnlock(
      lockPath,
      readCache,
      key,
      remainingTimeout
    )
    if (result !== LOCK_MISS) {
      return result
    }

    console.warn(`[FileLock][pid:${process.pid}] retry lock key:${key}`)
  }

  // 绝对超时兜底：强制执行 fn，回退到降级并发模式
  if (timeoutStrategy === 'throw') {
    throw new Error(
      `[FileLock] timed out acquiring key:${key} after ${timeout}ms`
    )
  }

  if (timeoutStrategy === 'wait') {
    console.warn(
      `[FileLock][pid:${process.pid}] timeout (${timeout}ms) key:${key}. Waiting for cache instead of bypassing.`
    )
    return waitForLockResult({
      key,
      lockPath,
      fn,
      readCache,
      staleLockMs,
      maxWaitMs
    })
  }

  console.warn(
    `[FileLock][pid:${process.pid}] ABSOLUTE TIMEOUT (${timeout}ms) key:${key}. Bypassing lock as fallback.`
  )
  return await fn()
}
