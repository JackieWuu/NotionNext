import { NotionAPI as NotionLibrary } from 'notion-client'
import BLOG from '@/blog.config'
import path from 'path'
import { RateLimiter } from './RateLimiter'
import {
  getNotionBuildRateMaxPerMinute,
  getNotionBuildRateMinIntervalMs,
  logBuildEnvSummary
} from '@/lib/build/buildEnv'

// 限流配置，打包编译阶段避免接口频繁，限制频率
const useRateLimiter = process.env.BUILD_MODE || process.env.EXPORT
const lockFilePath = path.resolve(process.cwd(), '.notion-api-lock')
const rateLimiter = new RateLimiter(
  getNotionBuildRateMaxPerMinute(),
  lockFilePath,
  getNotionBuildRateMinIntervalMs()
)
if (useRateLimiter) {
  logBuildEnvSummary()
}

const globalStore = { notion: null, inflight: new Map() }

// 单次 Notion 请求的硬超时与重试次数；挂死的请求要在几十秒内失败，不能把构建拖满。
function getNotionFetchTimeoutMs() {
  const value = Number(process.env.NOTION_FETCH_TIMEOUT_MS)
  return Number.isFinite(value) && value > 0 ? value : 60000
}

function getNotionFetchRetries() {
  const value = Number(process.env.NOTION_FETCH_RETRIES)
  return Number.isInteger(value) && value >= 0 ? value : 2
}

/**
 * notion-client 的构造函数只接受 ofetchOptions，并把它透传给 ofetch，自身不设超时；
 * 传进去的 timeout 会被请求级选项覆盖掉。这里重写 fetch，给每次请求补上
 * timeout + 有限重试：单请求超时 + 有限重试。所有 Notion 接口（含 syncRecordValuesMain）
 * 都要经过它，这样任何一个接口挂死都只会失败这一条请求，而不会静默卡住整次构建。
 */
class NotionClientWithTimeout extends NotionLibrary {
  async fetch(opts) {
    if (opts?.ofetchOptions) {
      const { ofetchOptions, ...rest } = opts
      const base = this._ofetchOptions ?? {}
      return super.fetch({
        ...rest,
        ofetchOptions: {
          ...base,
          ...ofetchOptions,
          timeout: ofetchOptions.timeout ?? base.timeout ?? getNotionFetchTimeoutMs(),
          retry: ofetchOptions.retry ?? base.retry ?? getNotionFetchRetries()
        }
      })
    }
    return super.fetch(opts)
  }
}

function getRawNotion() {
  if (!globalStore.notion) {
    globalStore.notion = new NotionClientWithTimeout({
      apiBaseUrl: BLOG.API_BASE_URL || 'https://www.notion.so/api/v3',
      activeUser: BLOG.NOTION_ACTIVE_USER || null,
      authToken: BLOG.NOTION_TOKEN_V2 || null,
      userTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ofetchOptions: {
        headers: {
          'User-Agent': 'NotionNext (+https://github.com/NotionNext/NotionNext)'
        }
      },
      kyOptions: {
        mode: 'cors',
        hooks: {
          beforeRequest: [
            (request) => {
              const url = request.url.toString()
              if (url.includes('/api/v3/syncRecordValues')) {
                return new Request(
                  url.replace('/api/v3/syncRecordValues', '/api/v3/syncRecordValuesMain'),
                  request
                )
              }
              return request
            }
          ]
        }
      },
      // 2026-12-06：构建期进程曾对 syncRecordValuesMain（全站文章列表）发出请求后
      // 十分钟无任何响应、也无异常，Next 子进程在文件锁上干等到超时，整次构建失败。
      // notion-client 的构造参数里没有 timeout，超时/重试靠下面子类重写 fetch 实现
      // （notion-client 只接受 fetchOptions；ofetchOptions 是它真正透传给 ofetch 的那个）。
      fetchOptions: {
        timeout: getNotionFetchTimeoutMs()
      }
    })
  }
  return globalStore.notion
}

async function callNotion(methodName, ...args) {
  const notion = getRawNotion()
  const original = notion[methodName]
  if (typeof original !== 'function') throw new Error(`${methodName} is not a function`)

  const key = `${methodName}-${JSON.stringify(args)}`

  if (globalStore.inflight.has(key)) return globalStore.inflight.get(key)

  // 注意：原函数已返回 Promise，不需要再 async 包一层
  const execute = () => withCallTimeout(original.apply(notion, args), methodName)
  const promise = useRateLimiter
    ? rateLimiter.enqueue(key, execute)
    : Promise.resolve().then(execute)

  globalStore.inflight.set(key, promise)
  // 始终把 inflight 清掉；即便上层不消费 reject 也不抛 unhandledRejection
  promise
    .catch(() => {})
    .finally(() => globalStore.inflight.delete(key))
  return promise
}

// 2026-12-06：构建卡死的直接形态是「请求发出后既不回、也不抛」。
// ofetch 的 timeout 只覆盖单次 HTTP 往返，重试或多段请求叠加时仍可能长时间无响应；
// 这里对整次调用再加一道硬上限，保证上层一定拿得到异常而不是永远挂着。
function getNotionCallTimeoutMs() {
  const value = Number(process.env.NOTION_CALL_TIMEOUT_MS)
  return Number.isFinite(value) && value > 0 ? value : 5 * 60 * 1000
}

function withCallTimeout(promise, methodName) {
  const timeoutMs = getNotionCallTimeoutMs()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `[Notion] ${methodName} 超过 ${timeoutMs}ms 未返回（NOTION_CALL_TIMEOUT_MS 可调）`
        )
      )
    }, timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export const notionAPI = {
  getPage: (...args) => callNotion('getPage', ...args),
  getBlocks: (...args) => callNotion('getBlocks', ...args),
  getSignedFileUrls: (...args) => callNotion('getSignedFileUrls', ...args),
  getUsers: (...args) => callNotion('getUsers', ...args),
  __call: callNotion
}

export default notionAPI
