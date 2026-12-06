import fs from 'fs'
import os from 'os'
import path from 'path'

/** 惰性解析：构建/本地可写 `.notion-cache/blocks`；Serverless（如 Netlify）只读盘则落到 `os.tmpdir()` */
let cachedNotionCacheRoot = null

function resolveNotionCacheRoot() {
  if (cachedNotionCacheRoot) {
    return cachedNotionCacheRoot
  }

  // 2026-12-07 调整顺序：优先用模块自己的目录变量（NOTION_BLOCK_CACHE_DIR），
  // 其次才是通用的 NOTION_NEXT_NOTION_CACHE_DIR；都没给时落在 .notion-cache/blocks。
  // 放在 .notion-cache/ 而不是 .next/ 下，是为了让 next build 的 preBuild 剪枝
  // 与 `.next` 清理再也不会误删缓存。
  for (const candidate of [
    process.env.NOTION_BLOCK_CACHE_DIR,
    process.env.NOTION_NEXT_NOTION_CACHE_DIR
  ]) {
    if (!candidate) continue
    const dir = path.resolve(candidate)
    try {
      fs.mkdirSync(dir, { recursive: true })
      cachedNotionCacheRoot = dir
      return cachedNotionCacheRoot
    } catch (err) {
      // 目录不可写（如 Serverless 只读盘）时继续尝试下一个候选
    }
  }

  const primary = path.join(process.cwd(), '.notion-cache', 'blocks')
  try {
    fs.mkdirSync(primary, { recursive: true })
    cachedNotionCacheRoot = primary
    return cachedNotionCacheRoot
  } catch (err) {
    const code = err && err.code
    if (
      code !== 'ENOENT' &&
      code !== 'EROFS' &&
      code !== 'EACCES' &&
      code !== 'EPERM'
    ) {
      throw err
    }
    const fallback = path.join(os.tmpdir(), 'notionnext-notion-cache')
    fs.mkdirSync(fallback, { recursive: true })
    cachedNotionCacheRoot = fallback
    if (process.env.NODE_ENV !== 'test') {
      console.warn(
        '[NotionNext] Notion file cache root (read-only deploy, using tmpdir):',
        fallback
      )
    }
    return cachedNotionCacheRoot
  }
}

function sanitizeSessionId(sessionId) {
  return String(sessionId || 'default').replace(/[^a-z0-9_-]/gi, '_')
}

export function getNotionCacheRoot() {
  return resolveNotionCacheRoot()
}

let cachedNotionPageDataDir = null

/**
 * 全站级页面数据（全站列表 / 站点配置 / 站点数据）的缓存目录。
 *
 * 2026-12-07：这些条目原先和页面块放在同一个缓存根目录下，每次 next build 都会被
 * 「Pruned transient Notion cache entries」整批删掉，于是每个子进程都要重新从 Notion
 * 拉一次全站列表；一旦那次请求不返回，构建就卡死（见 2026-12-06 的几次 run）。
 * 现在拆到独立目录（默认 .notion-cache/page-data），不参与剪枝。
 * 用户改了文章后，全站数据本来就会过期，下次构建照样重新拉，不会读到旧内容。
 */
export function getNotionPageDataDir() {
  if (cachedNotionPageDataDir) {
    return cachedNotionPageDataDir
  }

  const fromEnv = process.env.NOTION_PAGE_DATA_DIR
  if (fromEnv) {
    const dir = path.resolve(fromEnv)
    fs.mkdirSync(dir, { recursive: true })
    cachedNotionPageDataDir = dir
    return cachedNotionPageDataDir
  }

  // 不放在块缓存目录里，避免被剪枝 / 会话清理一并删除。
  const primary = path.join(process.cwd(), '.notion-cache', 'page-data')
  try {
    fs.mkdirSync(primary, { recursive: true })
    cachedNotionPageDataDir = primary
  } catch {
    const fallback = path.join(os.tmpdir(), 'notionnext-page-data')
    fs.mkdirSync(fallback, { recursive: true })
    cachedNotionPageDataDir = fallback
  }
  return cachedNotionPageDataDir
}

export function getBuildSessionId() {
  const buildSessionFile = path.join(getNotionCacheRoot(), 'build-session.json')
  try {
    const raw = fs.readFileSync(buildSessionFile, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed?.sessionId) {
      return sanitizeSessionId(parsed.sessionId)
    }
  } catch {}

  return sanitizeSessionId(process.env.npm_lifecycle_event || 'runtime')
}

export function getBuildSessionPath(...parts) {
  return path.join(
    getNotionCacheRoot(),
    'sessions',
    getBuildSessionId(),
    ...parts
  )
}
