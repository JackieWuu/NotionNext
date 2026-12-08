import BLOG from '@/blog.config'
import FileCache from './local_file_cache'
import MemoryCache from './memory_cache'
import RedisCache from './redis_cache'
import { withFileLock } from './file_lock'
import { getCacheGeneration, rotateCacheGeneration } from './invalidation'

const cacheStats = {
  hit: 0,
  miss: 0,
  set: 0,
  error: 0,
  total: 0,
  perStore: {}
}

const isBuildPhase =
  process.env.npm_lifecycle_event === 'build' ||
  process.env.npm_lifecycle_event === 'export'

const enableLocalCache = isBuildPhase || !BLOG.isProd
const hasRedis = !!BLOG.REDIS_URL
const inflightMap = new Map()
// 2026-12-07：原先锁超时 120s、等待上限 600s。一旦持有锁的进程卡在 Notion 请求上，
// 其他子进程会在每次取数前各等 10 分钟，导出的每个页面都要多花 10 分钟。
// 锁只用于「同一份数据只抓一次」，超过等待上限直接自己取数是安全降级。
const BUILD_LOCK_TIMEOUT_MS = 60000
const BUILD_LOCK_MAX_WAIT_MS = 90000

/** 与 dev.config 中 ENABLE_CACHE 的多种写法兼容（boolean / JSON 字符串 / 'true'|'false'） */
function cacheReadsEnabled(force) {
  if (force) return true
  const v = BLOG.ENABLE_CACHE
  if (v === true) return true
  if (v === false) return false
  if (typeof v === 'string') {
    const s = v.trim()
    if (s === '' || s === 'false' || s === '0') return false
    if (s === 'true' || s === '1') return true
    try {
      return Boolean(JSON.parse(s))
    } catch {
      return true
    }
  }
  return Boolean(v)
}

function cacheLog(action, key, extra = '') {
  const type = getCacheType()
  console.log(
    `[Cache][${type.toUpperCase()}][pid:${process.pid}] ${action} key:${key} ${extra}`
  )
}

// 2026-12-08：EmptyData（根页取不到时带 oops 的占位数据）曾被当作正常值写进
// `site_*` / `global_data_*` 缓存，坏缓存跨 run 存活后构建只会一直出 oops，
// 只能人工清缓存。带 `__notionDataUnavailable` 标记的数据一律不算可缓存值。
export function isUsableCacheValue(data) {
  if (data == null) return false
  if (data.__notionDataUnavailable) return false
  if (Array.isArray(data)) return data.length > 0
  return true
}

export async function getOrSetDataWithCache(key, getDataFunction, ...getDataArgs) {
  return getOrSetDataWithCustomCache(key, null, getDataFunction, ...getDataArgs)
}

export async function getOrSetDataWithCustomCache(
  key,
  customCacheTime,
  getDataFunction,
  ...getDataArgs
) {
  const generation = await getCacheGeneration()
  const inflightKey = `${generation}:${key}`
  const dataFromCache = await getDataFromCache(key, false, generation)
  if (dataFromCache) {
    return dataFromCache
  }

  if (inflightMap.has(inflightKey)) {
    return inflightMap.get(inflightKey)
  }

  cacheLog('MISS', key, 'cache miss, fetch from source')

  if (isBuildPhase) {
    const promise = withFileLock(
      inflightKey,
      async () => {
        const doubleCheck = await getDataFromCache(key, false, generation)
        if (doubleCheck) {
          cacheLog('DOUBLE-CHECK-HIT', key, 'lock holder found cached value')
          return doubleCheck
        }

        const data = await getDataFunction(...getDataArgs)
        if (data) {
          await setDataToCache(key, data, customCacheTime, generation)
          cacheLog('SET', key, 'cache stored by lock holder')
        }

        return data || null
      },
      () => getDataFromCache(key, false, generation),
      {
        timeout: BUILD_LOCK_TIMEOUT_MS,
        staleLockMs: BUILD_LOCK_TIMEOUT_MS,
        timeoutStrategy: 'wait',
        maxWaitMs: BUILD_LOCK_MAX_WAIT_MS
      }
    ).catch(err => {
      cacheLog('ERROR', key, err.message)
      throw err
    })

    inflightMap.set(inflightKey, promise)
    const remove = () => { if (inflightMap.get(inflightKey) === promise) inflightMap.delete(inflightKey) }
    promise.then(remove, remove)
    return promise
  }

  const promise = Promise.resolve().then(() => getDataFunction(...getDataArgs))
    .then(async data => {
      if (data) {
        await setDataToCache(key, data, customCacheTime, generation)
        cacheLog('SET', key, 'cache stored')
      }

      if (inflightMap.get(inflightKey) === promise) inflightMap.delete(inflightKey)
      return data || null
    })
    .catch(err => {
      if (inflightMap.get(inflightKey) === promise) inflightMap.delete(inflightKey)
      cacheLog('ERROR', key, err.message)
      throw err
    })

  inflightMap.set(inflightKey, promise)
  return promise
}

export async function setDataToCache(key, data, customCacheTime, generation) {
  if (!data) return
  if (data.__notionDataUnavailable) return
  const scopedKey = `${generation ?? await getCacheGeneration()}:${key}`

  const chain = getCacheChain()

  for (const { name, api } of chain) {
    try {
      await api.setCache(scopedKey, data, customCacheTime)

      cacheStats.set++
      cacheStats.perStore[name] = cacheStats.perStore[name] || { hit: 0, set: 0 }
      cacheStats.perStore[name].set++

      return
    } catch (e) {
      console.warn(`[Cache] ${name} set failed key:${key}`, e.message)
      cacheStats.error++
    }
  }

  console.warn(`[Cache] ALL set failed key:${key}`)
}

export async function getDataFromCache(key, force, generation) {
  if (!cacheReadsEnabled(force)) return null
  const scopedKey = `${generation ?? await getCacheGeneration()}:${key}`

  cacheStats.total++
  const chain = getCacheChain()

  for (const { name, api } of chain) {
    try {
      const data = await api.getCache(scopedKey)

      if (isUsableCacheValue(data)) {
        cacheStats.hit++
        cacheStats.perStore[name] = cacheStats.perStore[name] || { hit: 0, set: 0 }
        cacheStats.perStore[name].hit++
        return data
      }
    } catch (e) {
      cacheStats.error++
      console.warn(`[Cache] ${name} get failed key:${key}`, e.message)
    }
  }

  cacheStats.miss++
  return null
}

export async function delCacheData(key) {
  const scopedKey = `${await getCacheGeneration()}:${key}`
  const chain = getCacheChain()

  for (const { name, api } of chain) {
    try {
      await api.delCache(scopedKey)
    } catch (e) {
      console.warn(`[Cache] ${name} del failed key:${key}`, e.message)
    }
  }
}

/** Invalidate all configured stores before regenerating any page. */
export async function clearDataCache() {
  await rotateCacheGeneration()
  inflightMap.clear()
  const stores = [
    { name: 'file', api: FileCache },
    { name: 'memory', api: MemoryCache },
    ...(hasRedis ? [{ name: 'redis', api: RedisCache }] : [])
  ]
  const results = await Promise.allSettled(stores.map(store => Promise.resolve().then(() => store.api.cleanCache())))
  const failed = results.flatMap((result, index) => result.status === 'rejected' ? [stores[index].name] : [])
  if (failed.length) throw new Error(`Cache invalidation failed: ${failed.join(', ')}`)
  return stores.map(store => store.name)
}

function getCacheType() {
  if (hasRedis) return 'redis'
  if (isBuildPhase) return 'file'
  return 'memory'
}

export function getApi() {
  const type = getCacheType()

  switch (type) {
    case 'redis':
      return RedisCache
    case 'file':
      return FileCache
    default:
      return MemoryCache
  }
}

function getCacheChain() {
  const chain = []

  if (hasRedis) {
    chain.push({ name: 'redis', api: RedisCache })
  }

  if (enableLocalCache) {
    chain.push({ name: 'file', api: FileCache })
  }

  chain.push({ name: 'memory', api: MemoryCache })

  return chain
}

function printCacheSummary() {
  const hitRate = cacheStats.total
    ? ((cacheStats.hit / cacheStats.total) * 100).toFixed(1)
    : 0

  console.log('\n[Cache Summary]')
  console.log('Strategy:', getCacheChain().map(c => c.name).join(' -> '))
  console.log(
    `Stats: HIT ${hitRate}% | MISS ${cacheStats.miss} | ERROR ${cacheStats.error} | total ${cacheStats.total}`
  )
  console.log('[Per Store]')

  Object.entries(cacheStats.perStore).forEach(([name, stat]) => {
    console.log(`  ${name}: hit=${stat.hit || 0}, set=${stat.set || 0}`)
  })

  console.log('----------------------------------\n')
}

if (typeof process !== 'undefined') {
  process.on('exit', printCacheSummary)
}
