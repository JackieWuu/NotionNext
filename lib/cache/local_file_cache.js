import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { hashForCachePath } from './cache_key_path'
import { getNotionCacheRoot, getNotionPageDataDir } from './build_session'

const CACHE_DIR = path.join(getNotionCacheRoot(), 'data')

// 2026-12-07：全站级数据（全站列表 / 站点配置 / 站点数据）单独存放，不参与
// next build 每轮的「剪枝」（剪枝会把这些条目删掉，逼每个子进程重拉一次全站列表，
// 而那次请求曾整夜不返回）。键的形态与页面块直接可见，不需要读半段文件。
const PAGE_DATA_KEY_PATTERNS = [
  /^build_static_paths_/,
  /^global_data_/,
  /^site_[\w:,-]+$/,
  /^site$/,
  /^site_map$/,
  /^all_pages_[\w:,-]+$/,
  /^page_ids_[\w:,-]+$/
]

function isPageDataKey(key) {
  return PAGE_DATA_KEY_PATTERNS.some(re => re.test(String(key || '')))
}

let pageDataDir = null
function getPageDataDir() {
  if (!pageDataDir) {
    pageDataDir = getNotionPageDataDir()
  }
  return pageDataDir
}

function ensureCacheDir() {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
}

function getCacheFilePath(key) {
  const fileName = `${hashForCachePath(key)}.json`
  const dir = isPageDataKey(key) ? getPageDataDir() : CACHE_DIR
  return path.join(dir, fileName)
}

function readCacheEntry(cacheFile) {
  try {
    if (!fs.existsSync(cacheFile)) {
      return null
    }

    const raw = fs.readFileSync(cacheFile, 'utf8')
    if (!raw) {
      return null
    }

    return JSON.parse(raw)
  } catch (error) {
    console.error(
      '[FileCache] Failed to read cache entry',
      cacheFile,
      error.message
    )
    return null
  }
}

export function getCache(key) {
  const cacheFile = getCacheFilePath(key)
  const entry = readCacheEntry(cacheFile)
  if (!entry) return null

  if (entry.expireTime && entry.expireTime <= Date.now()) {
    try {
      fs.rmSync(cacheFile, { force: true })
    } catch {}
    return null
  }

  return entry.value ?? null
}

/**
 * Persist one cache key per file so concurrent workers never overwrite
 * unrelated cache entries during a shared build.
 */
export function setCache(key, data, customCacheTime) {
  ensureCacheDir()
  const cacheFile = getCacheFilePath(key)
  const expireTime =
    Number.isFinite(customCacheTime) && customCacheTime > 0
      ? Date.now() + customCacheTime * 1000
      : null

  const payload = {
    key,
    expireTime,
    updatedAt: Date.now(),
    value: data
  }

  const tempFile = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`

  try {
    fs.writeFileSync(tempFile, JSON.stringify(payload))
    fs.renameSync(tempFile, cacheFile)
  } catch (error) {
    fs.rmSync(tempFile, { force: true })
    throw error
  }
}

export function delCache(key) {
  const cacheFile = getCacheFilePath(key)
  fs.rmSync(cacheFile, { force: true })
}

export function cleanCache() {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true })
  ensureCacheDir()
}

const LocalFileCache = { getCache, setCache, delCache, cleanCache }

export default LocalFileCache
