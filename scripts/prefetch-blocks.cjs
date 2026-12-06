#!/usr/bin/env node
/**
 * 构建前预热「优先页面」的 Notion block，并把正文写进缓存。
 *
 * 背景（2026-12-07）：原先在 next build 的每个子进程里做全量预热（96 篇、并发 1、间隔 1s），
 * 只要有一篇请求挂住，整次构建就会拖到被取消（见 2026-12-06 的几次 run）。
 * 现在把预热挪到构建前单独跑一次：
 *   1. 只抓「默认排序前 5 + 最新 5」共约 10 篇的正文块，写入构建共享的块缓存
 *      （键 = page_block_<id>_<lastEditedDate>，与 lib/db/notion/getPostBlocks.js 一致）；
 *   2. 顺带把全站列表 / 站点配置 / 站点数据写进全站级缓存（fetchGlobalAllData 内完成）。
 * 构建阶段这些页面直接命中缓存，其余页面按需抓取。
 *
 * 为什么要自己加载应用的模块：应用代码是 JS 里写的 ESM（`import ... from '@/lib/...'`），
 * 仓库又没有 `"type": "module"`，直接用 node 跑会卡在别名/扩展名解析上。这里用 Next 自带的
 * SWC 把文件转成 CommonJS 后手工执行，并补齐 `@/`、`~/` 与相对路径的扩展名解析。
 *
 * 退出码：0 = 优先页全部就绪（含命中缓存）；1 = 有优先页正文没拿到（工作流据此失败）。
 *
 * 环境变量：
 *   NOTION_PAGE_ID          Notion 页面 ID（多个站点用逗号分隔）
 *   NOTION_FETCH_TIMEOUT_MS 单次请求超时（默认 30000）
 *   NOTION_FETCH_RETRIES    请求重试次数（默认 1）
 *   NOTION_CALL_TIMEOUT_MS  单次调用硬上限（默认 60000）
 *   PREFETCH_LIMIT          预热篇数上限（默认 10）
 *   NOTION_BUILD_RATE_MIN_INTERVAL_MS 两次请求最小间隔（默认 1000）
 */

const fs = require('fs')
const path = require('path')

const ROOT = process.cwd()
process.env.NODE_ENV = process.env.NODE_ENV || 'production'

const FETCH_TIMEOUT_MS = Number(process.env.NOTION_FETCH_TIMEOUT_MS) || 30000
const FETCH_RETRIES = Number.isFinite(Number(process.env.NOTION_FETCH_RETRIES))
  ? Number(process.env.NOTION_FETCH_RETRIES)
  : 1
const CALL_TIMEOUT_MS = Number(process.env.NOTION_CALL_TIMEOUT_MS) || 60000
const MIN_INTERVAL_MS =
  Number(process.env.NOTION_BUILD_RATE_MIN_INTERVAL_MS) || 1000
const LIMIT = Number(process.env.PREFETCH_LIMIT) || 10

process.env.NOTION_FETCH_TIMEOUT_MS = String(FETCH_TIMEOUT_MS)
process.env.NOTION_FETCH_RETRIES = String(FETCH_RETRIES)
process.env.NOTION_CALL_TIMEOUT_MS = String(CALL_TIMEOUT_MS)

const EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json']

function completePath(absPath) {
  if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) return absPath
  for (const ext of EXTENSIONS) {
    const candidate = absPath + ext
    if (fs.existsSync(candidate)) return candidate
  }
  for (const ext of EXTENSIONS) {
    const candidate = path.join(absPath, `index${ext}`)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

// `@/xxx` / `~/xxx` → 仓库根目录（与 tsconfig 的 paths 同口径）。CJS 依赖走这条路。
const originalResolveFilename = require('module')._resolveFilename
require('module')._resolveFilename = function (request, ...rest) {
  if (typeof request === 'string') {
    if (request.startsWith('@/')) request = path.join(ROOT, request.slice(2))
    else if (request.startsWith('~/'))
      request = path.join(ROOT, request.slice(2))
  }
  const completed =
    typeof request === 'string' && path.isAbsolute(request)
      ? completePath(request)
      : null
  return originalResolveFilename.call(this, completed || request, ...rest)
}

/**
 * 用 Next 自带的 SWC 把 ESM 文件转成 CommonJS 并执行，返回「像 import * as ns」的对象。
 * 关键处理：`exports.x = ...` 改写为 getter，这样转译后产生的「先声明后赋值」形态
 * （`exports.x = void 0; ... exports.x = fn`）也能拿到最终值，且解构取值发生在 import 方
 * 使用之时，循环依赖不至于拿到 undefined。
 */
function createEsmLoader() {
  // 注意：不能在 Next 的 require-hook 之后 import SWC —— 它会重新挂一个把
  // 相对路径交给 `require.resolve`（相对本目录解析）的钩子，导致应用模块里的
  // `require('.')` 之类相对路径解析到脚本目录。这里先把钩子卸掉再加载 SWC。
  const { transformSync } = require('next/dist/build/swc')
  const nsCache = new Map()

  const evalFile = filename => {
    if (nsCache.has(filename)) return nsCache.get(filename)
    const cache = {}
    const ns = {}
    nsCache.set(filename, ns)

    const raw = fs.readFileSync(filename, 'utf8')
    if (process.env.PREFETCH_DEBUG === 'symbols' && /\.fetch\(/.test(raw)) {
      for (const m of raw.matchAll(/^.*\.fetch\(.*$/gm)) {
        console.error(
          '[prefetch-raw]',
          path.basename(filename),
          ':',
          m[0].trim()
        )
      }
    }
    const isTs = /\.[cm]?tsx?$/.test(filename)
    const parsed = transformSync(raw, {
      filename,
      jsc: {
        parser: isTs
          ? { syntax: 'typescript', tsx: filename.endsWith('x') }
          : {
              syntax: 'ecmascript',
              jsx: !filename.endsWith('.mjs') && !filename.endsWith('.cjs')
            }
      },
      module: { type: 'commonjs' }
    })

    // 应用里有两种导出写法：`export const x = ...` 与 `module.exports = {...}`。
    // SWC 把前者转成「`_export(exports, { get x () {...}, get default () {...} })`」，
    // 后者原样保留。先收集 `_export` 块里的名字，再把所有 `exports.x = ` 改成 getter，
    // 这样「先声明 void 0、后赋值」的转译形态也能取到最终值。
    const exported = new Set()
    const lines = parsed.code.split('\n')
    let inExportMap = false
    let braceDepth = 0
    const EOL = '\u0000'
    const out = []
    for (const line of lines) {
      if (inExportMap) {
        const nameMatch =
          line.match(/^\s*(?:get|set)\s+([A-Za-z0-9_$]+)\s*\(/) ||
          line.match(/^\s*([A-Za-z0-9_$]+)\s*:/)
        if (nameMatch) exported.add(nameMatch[1])
        braceDepth += (line.match(/\{/g) || []).length
        braceDepth -= (line.match(/\}/g) || []).length
        if (braceDepth <= 0) inExportMap = false
        out.push(line)
        continue
      }
      if (/_export\(exports,\s*\{/.test(line)) {
        inExportMap = true
        braceDepth = 1
        out.push(line)
        continue
      }
      const rewritten = line.replace(
        /(^|[^A-Za-z0-9_$.])exports\.([A-Za-z0-9_$]+)\s*=\s*/g,
        (m, pre, name) => {
          exported.add(name)
          return `${pre}Object.defineProperty(exports, ${JSON.stringify(name)}, { enumerable: true, configurable: true, get: () => (${EOL}`
        }
      )
      out.push(
        rewritten.includes(EOL)
          ? rewritten.replace(EOL, ' ') + ' ) })'
          : rewritten
      )
    }
    const code = out.join('\n')

    const module = { exports: cache }
    const localRequire = spec => {
      let resolved = spec
      if (spec.startsWith('@/') || spec.startsWith('~/'))
        resolved = path.join(ROOT, spec.slice(2))
      else if (spec.startsWith('./') || spec.startsWith('../')) {
        resolved = path.resolve(path.dirname(filename), spec)
      }
      if (path.isAbsolute(resolved)) {
        const file = completePath(resolved)
        if (!file) throw new Error(`无法解析 ${spec}（来自 ${filename}）`)
        if (file.endsWith('.json'))
          return JSON.parse(fs.readFileSync(file, 'utf8'))
        return evalFile(file)
      }
      return require(spec)
    }

    if (process.env.PREFETCH_DEBUG) {
      console.error('[prefetch-debug] loading', path.relative(ROOT, filename))
    }
    // 应用里有 `import { x } from '.'`（目录自引用），转译后变成 `require('.')`。
    // 把它指向所在目录的 index 文件。
    const requireForModule = spec =>
      spec === '.' || spec === './' ? `./index` : spec

    const fn = new Function(
      'exports',
      'require',
      'module',
      '__filename',
      '__dirname',
      code
    )
    fn(
      cache,
      spec => localRequire(requireForModule(spec)),
      module,
      filename,
      path.dirname(filename)
    )

    // `exports` 对象可能被换成 `module.exports = {...}`（应用里两种写法混用）。
    const finalExports =
      module.exports && typeof module.exports === 'object'
        ? module.exports
        : cache
    for (const name of exported) ns[name] = finalExports[name]

    // 其余名字（含 `export { a as b } from './mod'` 的 re-export）按描述符原样搬，
    // 不能先读值再赋值——getter 还没轮到定义时读到的是 undefined，
    // 那会让 `_interop_require_default` 把 default 判成「有 __esModule 却没有 getPage」。
    for (const key of Object.getOwnPropertyNames(finalExports)) {
      if (key in ns) continue
      Object.defineProperty(
        ns,
        key,
        Object.getOwnPropertyDescriptor(finalExports, key)
      )
    }
    // 兼容 `import x from './mod'`：ESM 的 default 在转成 CJS 后可能落在
    // exports.default，也可能因为 `module.exports = obj` 而「不在里面」。
    if (!('default' in ns)) {
      ns.default =
        'default' in finalExports ? finalExports.default : finalExports
    }
    return ns
  }

  return { evalFile }
}

function withCallTimeout(promise, label) {
  const timeoutMs =
    Number(process.env.NOTION_CALL_TIMEOUT_MS) || CALL_TIMEOUT_MS
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} 超过 ${timeoutMs}ms 未返回`)),
      timeoutMs
    )
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function toDateKey(page) {
  const raw = page.publishDate || page.date || page.lastEditedDate || ''
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10)
}

/** 与 lib/build/prefetch.js 的 getPriorityPages 同一口径：默认前 5 + 最新 5，去重。 */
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
  const esm = createEsmLoader()
  const loadEsm = file => {
    const abs = completePath(path.join(ROOT, file))
    if (!abs) throw new Error(`找不到 ${file}`)
    return esm.evalFile(abs)
  }

  const BLOG = require(path.join(ROOT, 'blog.config.js'))
  if (process.env.PREFETCH_DEBUG) {
    const sp = loadEsm('lib/db/SiteDataApi.js')
    console.error(
      '[prefetch-debug] SiteDataApi keys:',
      Object.keys(sp),
      typeof sp.fetchGlobalAllData
    )
  }
  const { fetchGlobalAllData } = loadEsm('lib/db/SiteDataApi.js')
  const { fetchNotionPageBlocks } = loadEsm('lib/db/notion/getPostBlocks.js')
  const { getNotionCacheRoot, getNotionPageDataDir } = loadEsm(
    'lib/cache/build_session.js'
  )

  const pageId = process.env.NOTION_PAGE_ID || BLOG.NOTION_PAGE_ID
  if (!pageId) {
    console.error('[prefetch] 缺少 NOTION_PAGE_ID，无法预热')
    return 1
  }

  console.log(
    `[prefetch] 开始：pageId=${String(pageId).split(',')[0]} 单请求超时=${FETCH_TIMEOUT_MS}ms`
  )

  // 临时诊断：把缓存目录与落盘结果打出来，确认构建进程能不能看到同一个文件
  const pageDataDir = getNotionPageDataDir()
  console.log(
    `[prefetch] 块缓存=${getNotionCacheRoot()} 全站缓存=${pageDataDir} cwd=${ROOT}`
  )

  let allPages = []
  try {
    // from 用 slug-paths：与构建期首次取全站列表同一个缓存键，
    // 写进去之后 next build 直接命中，不必再各自去 Notion 拉一次。
    const data = await withCallTimeout(
      fetchGlobalAllData({ pageId, from: 'slug-paths' }),
      'fetchGlobalAllData(全站列表)'
    )
    allPages = Array.isArray(data?.allPages) ? data.allPages : []
  } catch (error) {
    console.error('[prefetch] 全站列表获取失败：', error?.message || error)
    return 1
  }

  const targets = pickPriorityPages(allPages, LIMIT)
  console.log(
    `[prefetch] 全站 ${allPages.length} 篇，选中 ${targets.length} 篇优先页预热`
  )
  if (targets.length === 0) {
    console.error('[prefetch] 没有可预热的优先页（allPages 为空？）')
    return 1
  }
  // 抓不到全站列表时，站点数据会退回 EmptyData（一篇 id=1 的「oops」占位文章），
  // 这里直接判失败，免得去抓那篇不存在的内容。
  const placeholder = targets.filter(
    page => page.slug === 'oops' && page.id === 1
  )
  if (placeholder.length > 0) {
    console.error(
      '[prefetch] 全站列表为空（返回了占位文章 oops），Notion 页面没取到'
    )
    return 1
  }

  let ok = 0
  const failedPages = []
  let lastRequestAt = 0
  const startedAt = Date.now()

  for (const page of targets) {
    const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastRequestAt))
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    lastRequestAt = Date.now()

    const label = `「${page.title || page.id}」`
    try {
      const block = await withCallTimeout(
        fetchNotionPageBlocks(page.id, 'prefetch', {
          cacheVersion: page.lastEditedDate
        }),
        `fetchNotionPageBlocks${label}`
      )
      if (block) {
        ok++
      } else {
        failedPages.push(page)
        console.error(`[prefetch] 正文为空 page:${page.id}${label}`)
      }
    } catch (error) {
      failedPages.push(page)
      console.error(
        `[prefetch] 失败 page:${page.id}${label}：`,
        error?.message || error
      )
    }
  }

  try {
    const { listFiles } = { listFiles: d => fs.readdirSync(d) }
    const cacheRoot = getNotionCacheRoot()
    console.log(
      `[prefetch] 落盘检查 blocks/data=${listFiles(path.join(cacheRoot, 'data')).length} 个，page-data=${listFiles(pageDataDir).length} 个`
    )
  } catch (error) {
    console.error('[prefetch] 落盘检查失败：', error?.message || error)
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(
    `[prefetch] 完成：成功 ${ok} / 失败 ${failedPages.length}，耗时 ${elapsed}s`
  )
  if (failedPages.length > 0) {
    console.error(
      '[prefetch] 有优先页正文没拿到。为避免把「旧正文」发布上线，本次构建按失败处理。'
    )
    return 1
  }
  return 0
}

main()
  .then(code => process.exit(code))
  .catch(error => {
    console.error('[prefetch] 未预期错误：', error?.stack || error)
    process.exit(1)
  })
