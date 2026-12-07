import BLOG from '@/blog.config'
import { getOrSetDataWithCache } from '@/lib/cache/cache_manager'
import { fetchGlobalAllData } from '@/lib/db/SiteDataApi'
import { getPriorityPages, prefetchAllBlockMaps } from '@/lib/build/prefetch'
import { isExport } from '@/lib/utils/buildMode'

const inProcessAllPagesPromises = new Map()

function getStaticPathsCacheKey({ pageId = BLOG.NOTION_PAGE_ID, locale }) {
  const safePageId = String(pageId || BLOG.NOTION_PAGE_ID).replace(
    /[^a-z0-9,_:-]/gi,
    '_'
  )
  const safeLocale = String(locale || 'default').replace(/[^a-z0-9_-]/gi, '_')
  return `build_static_paths_all_pages_${safeLocale}_${safePageId}`
}

// 2026-12-06：全站列表请求曾在 GitHub 机房「发了不回」，进程一直挂着、连报错都没有，
// 构建直到被取消。这里给首次拉取一个可配置的硬上限，超时即抛错（上层会回落到只生成
// 优先页面的 fallback:'blocking' 路径），让失败可见、可重试。
function getStaticPathsTimeoutMs() {
  const value = Number(process.env.BUILD_STATIC_PATHS_TIMEOUT_MS)
  return Number.isFinite(value) && value > 0 ? value : 5 * 60 * 1000
}

function withStaticPathsTimeout(cacheKey, promise) {
  const timeoutMs = getStaticPathsTimeoutMs()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `[StaticPaths] ${cacheKey} 超过 ${timeoutMs}ms 未返回（BUILD_STATIC_PATHS_TIMEOUT_MS 可调）`
        )
      )
    }, timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function getSharedAllPages({
  from = 'slug-paths',
  pageId = BLOG.NOTION_PAGE_ID,
  locale
} = {}) {
  const cacheKey = getStaticPathsCacheKey({ pageId, locale })

  if (!inProcessAllPagesPromises.has(cacheKey)) {
    const promise = withStaticPathsTimeout(
      cacheKey,
      getOrSetDataWithCache(cacheKey, async () => {
        const { allPages = [] } = await fetchGlobalAllData({
          pageId,
          from,
          locale
        })
        if (!Array.isArray(allPages)) {
          throw new Error(
            `[StaticPaths] fetchGlobalAllData 返回的 allPages 不是数组（${cacheKey}）`
          )
        }
        // 2026-12-07：空数组在 JS 里是 truthy，会被照写进缓存（下一轮 restore 后
        // 仍取到空清单，表现为「预热全站 N 篇、路由 0 路径」）。这里宁可让构建失败
        // 并重试，也不把「没有页面」当成有效结果缓存下来。
        if (allPages.length === 0) {
          throw new Error(
            `[StaticPaths] fetchGlobalAllData 返回空的全站清单（${cacheKey}），拒绝写入缓存`
          )
        }
        return allPages
      })
    )
    promise.catch(() => {
      inProcessAllPagesPromises.delete(cacheKey)
    })
    inProcessAllPagesPromises.set(cacheKey, promise)
  }

  return inProcessAllPagesPromises.get(cacheKey)
}

// TEMP-DIAG 2026-12-07
function diagWrap(label, p) {
  const t = setTimeout(
    () => console.error(`[DIAG] ${label} 仍未返回（10s）`),
    10000
  )
  t.unref?.()
  return p.finally(() => clearTimeout(t))
}

export async function getStaticPathsBase({
  filterFn = () => true,
  mapPageToParams,
  from = 'slug-paths',
  pageId = BLOG.NOTION_PAGE_ID,
  locale
}) {
  const allPages = await diagWrap(
    'getSharedAllPages',
    getSharedAllPages({ from, pageId, locale })
  )

  if (isExport()) {
    // 2026-12-06：预热失败不再拖垮整个构建。
    // 原实现里 if (!isDone(doneFile)) {
    //   console.log(`[Prefetch][pid:${process.pid}] reuse warmed cache`)
    //   return
    // }
    // 预热是对全部页面的「全有或全无」等待：任何一页拉不下来，整次构建卡死到被取消。
    // 现在让预热在固定预算内尽力而为，超时或失败只影响单页（该页回落 fallback:'blocking'
    // 按需生成，空正文闸门仍会兜底），进度看 done/skipped 标记与 Prefetch 日志。
    // 2026-12-07：上游 4.11.x 对加锁页面（password）跳过预热——它们不产出正文，
    // 预热只会白抓一次 block。此处保留上游的过滤。
    await diagWrap(
      'prefetchAllBlockMaps',
      prefetchAllBlockMaps(allPages.filter(page => !page.password))
    )
    return {
      paths: allPages.filter(filterFn).map(mapPageToParams),
      fallback: false
    }
  }

  const priorityPages = getPriorityPages(allPages) || []
  return {
    paths: priorityPages.filter(filterFn).map(mapPageToParams),
    fallback: 'blocking'
  }
}
