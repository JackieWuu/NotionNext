#!/usr/bin/env node
/**
 * 构建前预热「优先页面」的 Notion block。
 *
 * 背景（2026-12-07）：原先在 next build 的每个子进程里做全量预热（96 篇、并发 1、间隔 1s），
 * 只要有一篇请求挂住，整次构建就会拖到被取消（见 2026-12-06 的两次 run）。
 * 现在把预热挪到构建前单独跑一次：只预热「默认排序前 5 + 最新 5」共约 10 篇，
 * 写入与构建共享的 .next/cache/notion/data（键 = page_block_<id>_<lastEditedDate>），
 * 构建阶段这些页面直接命中缓存，其余页面按需抓取。
 *
 * 设计成「尽力而为」：
 * - 任何一篇失败 / 超时都只记日志，不阻断构建（工作流里用 `|| true` 调用）；
 * - 预热内容过期（Notion 改过页面）时会自然 miss 并重新抓取，不会误用旧正文。
 *
 * 用法：node scripts/prefetch-blocks.mjs
 * 环境变量：
 *   NOTION_FETCH_TIMEOUT_MS  单次请求超时（默认 30000）
 *   NOTION_FETCH_RETRIES     请求重试次数（默认 1）
 *   NOTION_CALL_TIMEOUT_MS   单次调用硬上限（默认 60000）
 *   PREFETCH_LIMIT           预热篇数上限（默认 10）
 */

import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { NotionAPI as NotionLibrary } from 'notion-client'

const ROOT = process.cwd()
const CACHE_ROOT = path.join(ROOT, '.next/cache/notion')
const DATA_DIR = path.join(CACHE_ROOT, 'data')
const SESSION_FILE = path.join(CACHE_ROOT, 'build-session.json')
const API_BASE_URL = process.env.API_BASE_URL || 'https://www.notion.so/api/v3'

function readBlogConfigValue(key) {
  const candidates = ['blog.config.js', 'blog.config.ts', 'blog.config.mjs', 'blog.config.cjs']
  for (const file of candidates) {
    const full = path.join(ROOT, file)
    if (!fs.existsSync(full)) continue
    const text = fs.readFileSync(full, 'utf8')
    const start = text.indexOf(`${key}:`)
    if (start < 0) continue
    // blog.config.js 里 NOTION_PAGE_ID 的写法是「process.env.X || '默认值'」，
    // 这里取该配置项之后的第一个引号串即可覆盖单值与环境变量回退两种形态。
    const match = text.slice(start).match(/['"`]([^'"`]+)['"`]/)
    if (match) return match[1]
  }
  return undefined
}

function envNumber(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function normalizeVersion(value) {
  if (!value) return undefined
  const text = String(value).trim()
  if (!text) return undefined
  // 与 lib/db/notion/getPostBlocks.js 的 normalizePageBlockCacheVersion 保持一致：
  // 只用「字母数字」，其余的日期分隔符/冒号一律抹掉。
  const normalized = text.replace(/[^A-Za-z0-9]/g, '')
  return normalized || undefined
}

function hashForCachePath(key) {
  return createHash('sha256').update(String(key)).digest('base64url')
}

function blockCacheFile(id, version) {
  const normalized = normalizeVersion(version)
  const key = normalized ? `page_block_${id}_${normalized}` : `page_block_${id}`
  return path.join(DATA_DIR, `${hashForCachePath(key)}.json`)
}

function hasCache(id, version) {
  try {
    const entry = JSON.parse(fs.readFileSync(blockCacheFile(id, version), 'utf8'))
    return Boolean(entry && entry.value)
  } catch {
    return false
  }
}

function ensureBuildSession() {
  // 构建期缓存/锁的路径依赖 build-session.json；单独运行本脚本时先建一个，
  // 让 next build 复用同一份缓存根目录。
  fs.mkdirSync(DATA_DIR, { recursive: true })
  if (fs.existsSync(SESSION_FILE)) return
  fs.writeFileSync(
    SESSION_FILE,
    JSON.stringify(
      {
        sessionId: `prefetch-${Date.now()}-${process.pid}`,
        createdAt: new Date().toISOString(),
        lifecycle: 'export',
        pid: process.pid
      },
      null,
      2
    ) + '\n'
  )
}

class TimeoutNotionClient extends NotionLibrary {
  async fetch(opts) {
    if (!opts?.ofetchOptions) return super.fetch(opts)
    const { ofetchOptions, ...rest } = opts
    return super.fetch({
      ...rest,
      ofetchOptions: {
        ...(this._ofetchOptions ?? {}),
        ...ofetchOptions,
        timeout: ofetchOptions.timeout ?? envNumber('NOTION_FETCH_TIMEOUT_MS', 30000),
        retry: ofetchOptions.retry ?? envNumber('NOTION_FETCH_RETRIES', 1)
      }
    })
  }
}

function withCallTimeout(promise, label) {
  const timeoutMs = envNumber('NOTION_CALL_TIMEOUT_MS', 60000)
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超过 ${timeoutMs}ms 未返回`)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function getBlockValue(entry) {
  if (!entry) return undefined
  return entry.value || entry
}

function toDateKey(page) {
  const raw =
    page.publishDate ||
    page.date ||
    page.lastEditedDate ||
    page.lastEditedTime ||
    ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}

function pickPriorityPages(allPages, limit) {
  const published = (allPages || []).filter(
    page => page.type === 'Post' && page.status === 'Published'
  )
  const topDefault = published.slice(0, 5)
  const topLatest = [...published]
    .sort((a, b) => toDateKey(b).localeCompare(toDateKey(a)))
    .slice(0, 5)

  const seen = new Set()
  const picked = []
  for (const page of [...topDefault, ...topLatest]) {
    if (!page?.id || seen.has(page.id)) continue
    seen.add(page.id)
    picked.push(page)
    if (picked.length >= limit) break
  }
  return picked
}

async function main() {
  const pageId = process.env.NOTION_PAGE_ID || readBlogConfigValue('NOTION_PAGE_ID')
  if (!pageId) {
    console.warn('[prefetch] 缺少 NOTION_PAGE_ID（环境变量或 blog.config），跳过预热')
    return 0
  }

  ensureBuildSession()

  const concurrency = envNumber('BUILD_PREFETCH_CONCURRENCY', 1)
  const minIntervalMs = envNumber('NOTION_BUILD_RATE_MIN_INTERVAL_MS', 1000)
  const limit = envNumber('PREFETCH_LIMIT', 10)

  const notion = new TimeoutNotionClient({
    apiBaseUrl: API_BASE_URL,
    authToken: process.env.NOTION_TOKEN_V2 || null,
    activeUser: process.env.NOTION_ACTIVE_USER || null,
    ofetchOptions: {
      headers: { 'User-Agent': 'NotionNext prefetch (+https://github.com/NotionNext/NotionNext)' }
    }
  })

  console.log(`[prefetch] 开始：pageId=${pageId} 并发=${concurrency} 间隔=${minIntervalMs}ms`)

  let site
  try {
    site = await withCallTimeout(
      notion.getPage(pageId.split(',')[0]),
      'syncRecordValuesMain(全站数据)'
    )
  } catch (error) {
    console.warn('[prefetch] 拉取全站数据失败，跳过预热：', error.message)
    return 1
  }

  const siteBlocks = site?.recordMap?.block || {}
  const collectionId =
    siteBlocks[pageId.split(',')[0]]?.value?.collection_id ||
    Object.keys(siteBlocks).find(key => siteBlocks[key]?.value?.type === 'collection')
  const allPages = []
  for (const blockId of Object.keys(siteBlocks)) {
    const block = getBlockValue(siteBlocks[blockId])
    if (block?.type !== 'page') continue
    if (block.parent_id !== collectionId) continue
    const props = block.properties || {}
    const title = props.title?.[0]?.[0] || block.title?.[0]?.[0] || ''
    const type = props.type?.[0]?.[0]?.[0] || props.type?.[0]?.[0] || ''
    const status = props.status?.[0]?.[0]?.[0] || props.status?.[0]?.[0] || ''
    const dateRaw =
      props.publishDate?.[0]?.[0]?.[0]?.start_date ||
      props.date?.[0]?.[0]?.[0]?.start_date ||
      ''
    allPages.push({
      id: blockId,
      title: String(title).trim(),
      type: String(type).trim() === 'Post' ? 'Post' : String(type).trim(),
      status: String(status).trim(),
      publishDate: dateRaw || block.created_time,
      lastEditedDate: block.last_edited_time
    })
  }

  const targets = pickPriorityPages(allPages, limit)
  console.log(`[prefetch] 全站 ${allPages.length} 个页面块，选中 ${targets.length} 篇优先页预热`)

  let hit = 0
  let fetched = 0
  let failed = 0
  let lastRequestAt = 0
  const startedAt = Date.now()

  for (const page of targets) {
    if (hasCache(page.id, page.lastEditedDate)) {
      hit++
      continue
    }
    const wait = Math.max(0, minIntervalMs - (Date.now() - lastRequestAt))
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    lastRequestAt = Date.now()
    try {
      const data = await withCallTimeout(notion.getPage(page.id), `getPage(${page.id})`)
      if (data?.recordMap) fetched++
      else failed++
    } catch (error) {
      failed++
      console.warn(`[prefetch] 失败 page:${page.id}「${page.title}」:`, error.message)
    }
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(
    `[prefetch] 完成：命中缓存 ${hit} / 新抓 ${fetched} / 失败 ${failed}，耗时 ${elapsed}s`
  )
  // Notion 改过的页面再由构建侧按需抓取；这里失败不阻断构建。
  return 0
}

main()
  .then(code => process.exit(code))
  .catch(error => {
    console.warn('[prefetch] 未预期错误，跳过预热：', error?.message || error)
    process.exit(1)
  })
