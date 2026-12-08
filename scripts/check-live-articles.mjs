#!/usr/bin/env node
/**
 * 部署后线上核验：每篇文章的正文块与配图是否都还在。
 *
 * 为什么要这个脚本（2026-12-02 两次真实事故）：
 *  1. 构建期 Notion 429 → 47/89 篇导出成「有标题、没正文」的空壳页，构建退出码却是 0；
 *  2. 反代把图片地址解码后转给 Notion → 1549 张旧图床配图线上全 404。
 * 两次都是「本地导出看着像成功、线上才发现坏了」，且老文章受影响最重。所以每次部署后
 * 必须直接读线上页面，而不是相信构建日志。老文章要特别看：读者发现的往往是它们。
 *
 * 用法：
 *   node scripts/check-live-articles.mjs                                  # 默认 https://www.jackiewu.top
 *   node scripts/check-live-articles.mjs --base https://jackiewu-blog.pages.dev
 *   node scripts/check-live-articles.mjs --sample 3 --concurrency 5 --max-image-fail-ratio 0.1
 *
 * 判据：
 *  - 硬失败：sitemap 里任一 /article/ 页面取不到 __NEXT_DATA__、没有 post、
 *            blockMap 块数为 0、wordCount 为 0（＝今天的「空正文」事故）
 *  - 硬失败：抽样配图的失败比例超过 --max-image-fail-ratio（默认 10%）
 *            （＝今天的「配图大面积 404」事故；零星失效的外部图不拦，只报警）
 *  - 软告警：个别配图 404/400（多是外部站点自己删了图），逐条列出入报告
 *  - 图标（favicon/.ico）不计入配图失败率：它们是文章引用的外部站点图标或 Notion 旧
 *    图床里早已失效的 collection 图标（2026-12-02 定为外部欠账），会单独计数列在报告里
 *
 *  - 取 sitemap 遇 5xx / 网络错误重试 3 次（间隔 5s）；4xx 是确定性失败，立即判失败不白等
 *    （2026-12-08：部署完成 1.3s 后 Pages 边缘回了一次瞬时 500，把整条流水线判红）
 *
 * 退出码：0 通过（可能带告警）；1 有硬失败。
 */

const args = process.argv.slice(2)
const getArg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const BASE = getArg('base', 'https://www.jackiewu.top').replace(/\/$/, '')
const IMG_SAMPLE = Number(getArg('sample', '3'))
const CONCURRENCY = Number(getArg('concurrency', '5'))
const MAX_IMG_FAIL_RATIO = Number(getArg('max-image-fail-ratio', '0.1'))
const RETRY_WAIT_MS = Number(getArg('retry-wait', '15000'))
const SITEMAP_ATTEMPTS = Math.max(1, Number(getArg('sitemap-attempts', '3')))
const SITEMAP_RETRY_WAIT_MS = Number(getArg('sitemap-retry-wait', '5000'))
const UA = 'notionnext-live-check/1.0 (+https://www.jackiewu.top)'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const cacheBust = () => `_cb=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const withBust = url => `${url}${url.includes('?') ? '&' : '?'}${cacheBust()}`

async function fetchWithTimeout (url, opts = {}, timeout = 45000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, redirect: 'follow' })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 取 sitemap：5xx / 网络错误重试，4xx 立即判失败。
 *
 * 2026-12-08 run 48077256249：部署步骤 14:08:15.64Z 打印 Deployment complete，
 * 核验 14:08:16.9Z 请求 /sitemap.xml 拿到 500（香港 NPM 日志显示该 500 来自上游
 * jackiewu-blog.pages.dev），约 1 分钟后同一地址 200。属 Pages 切部署的传播窗口，
 * 不该让整条流水线红着报警。4xx 则是路径或发布配置真的不对，重试只会拖时间。
 */
async function fetchSitemap () {
  let last = { ok: false, detail: '未发起请求' }
  for (let attempt = 1; attempt <= SITEMAP_ATTEMPTS; attempt++) {
    try {
      const res = await fetchWithTimeout(`${BASE}/sitemap.xml`, { headers: { 'user-agent': UA } })
      if (res.status === 200) return { ok: true, res }
      last = { ok: false, detail: `HTTP ${res.status}` }
      if (res.status >= 400 && res.status < 500) return last
    } catch (e) {
      last = { ok: false, detail: `请求异常：${String((e && e.message) || e)}` }
    }
    if (attempt < SITEMAP_ATTEMPTS) {
      console.log(`sitemap 第 ${attempt}/${SITEMAP_ATTEMPTS} 次失败（${last.detail}），${SITEMAP_RETRY_WAIT_MS / 1000}s 后重试…`)
      await sleep(SITEMAP_RETRY_WAIT_MS)
    }
  }
  return last
}

async function probeImage (url) {
  try {
    const res = await fetchWithTimeout(withBust(url), {
      headers: { 'user-agent': UA, accept: 'image/*,*/*' }
    })
    const buf = await res.arrayBuffer()
    return {
      ok: res.status >= 200 && res.status < 300 && /^image\//i.test(res.headers.get('content-type') || '') && buf.byteLength > 0,
      status: res.status,
      type: res.headers.get('content-type') || '',
      bytes: buf.byteLength
    }
  } catch (e) {
    return { ok: false, status: 0, type: String((e && e.message) || e), bytes: 0 }
  }
}

function parseSitemap (xml) {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map(m => m[1].trim())
    .filter(u => u.includes('/article/'))
}

function extractImageUrls (html) {
  const found = new Set()
  // 页面里有两处 URL 来源：HTML 属性（&amp; 转义）和 __NEXT_DATA__ JSON（\u0026 转义）。
  // 不先还原就会在 & 处截断，拿到的 URL 缺 id 参数，探测必然 400——2026-12-07 实测。
  const normalized = html
    .replace(/\\u0026/g, '&')
    .replace(/\\u003d/g, '=')
  for (const m of normalized.matchAll(/\/notion-image\/[^"'\\\s>]+/g)) {
    let u = m[0].replace(/&amp;/g, '&')
    if (u.startsWith('/')) u = BASE + u
    if (u.startsWith('http')) found.add(u)
  }
  return [...found]
}

// 图标不是正文配图：favicon.ico 多是文章里引用的外部站点图标，或 Notion 旧图床里
// 早已失效的 collection 图标（Notion 侧已删/返回 400）。2026-12-02 已定为外部欠账、
// 按软告警处理；若把它们计入配图失败率，会让（正确的）构建因为几个旧图标被判红。
function isIconImage (url) {
  return /favicon|\.ico(\?|$)/i.test(url)
}

async function checkArticle (url) {
  const bodyProblems = []
  let page
  try {
    const res = await fetchWithTimeout(withBust(url), {
      headers: { 'user-agent': UA, accept: 'text/html' }
    })
    page = { status: res.status, body: await res.text() }
  } catch (e) {
    return { url, bodyProblems: [`取页失败：${e.message}`], imageResults: [] }
  }
  if (page.status !== 200) bodyProblems.push(`HTTP ${page.status}`)

  const m = page.body.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  if (!m) {
    bodyProblems.push('页面里没有 __NEXT_DATA__')
    return { url, bodyProblems, imageResults: [] }
  }

  let data
  try {
    data = JSON.parse(m[1])
  } catch (e) {
    bodyProblems.push(`__NEXT_DATA__ 解析失败：${e.message}`)
    return { url, bodyProblems, imageResults: [] }
  }

  const post = data?.props?.pageProps?.post
  if (!post) {
    bodyProblems.push('页面没有 post 数据')
    return { url, bodyProblems, imageResults: [] }
  }
  if (post.type !== 'Post') bodyProblems.push(`post.type=${post.type}（期望 Post）`)
  const blockCount = Object.keys(post.blockMap?.block || {}).filter(k => k !== post.id).length
  if (blockCount <= 0) bodyProblems.push('正文块数为 0（空正文）')
  if (!post.wordCount || post.wordCount <= 0) bodyProblems.push(`wordCount=${post.wordCount}`)

  const allImages = extractImageUrls(page.body)
  const images = allImages.filter(u => !isIconImage(u))
  // 抽样优先取正文插图（/notion-image/image/），封面占位图排后面
  const ranked = [
    ...images.filter(u => u.includes('/notion-image/image/')),
    ...images.filter(u => !u.includes('/notion-image/image/'))
  ].slice(0, Math.max(0, IMG_SAMPLE))

  const imageResults = []
  for (const img of ranked) {
    const r = await probeImage(img)
    imageResults.push({ url: img, ...r })
  }

  return { url, bodyProblems, imageResults, blockCount, wordCount: post.wordCount || 0, imageCount: images.length, iconCount: allImages.length - images.length }
}

async function runPool (items, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.max(1, CONCURRENCY) }, async () => {
    while (cursor < items.length) {
      const i = cursor++
      results[i] = await worker(items[i], i)
    }
  })
  await Promise.all(runners)
  return results
}

function summarize (results) {
  const badBody = results.filter(r => r.bodyProblems.length)
  const imgs = results.flatMap(r => r.imageResults || [])
  const badImgs = imgs.filter(i => !i.ok)
  const goodArticles = results.length - badBody.length
  return { badBody, imgs, badImgs, goodArticles }
}

async function main () {
  console.log(`线上核验起点：${BASE}`)
  const sm = await fetchSitemap()
  if (!sm.ok) {
    console.error(`❌ 取 sitemap 失败（最多尝试 ${SITEMAP_ATTEMPTS} 次）：${sm.detail}`)
    process.exit(1)
  }
  const urls = parseSitemap(await sm.res.text())
  if (!urls.length) {
    console.error('❌ sitemap 里没有文章页，判失败')
    process.exit(1)
  }
  console.log(`sitemap 里 ${urls.length} 个文章页（含老文章）\n`)

  let results = await runPool(urls, checkArticle)

  // 有问题的给一次重试机会：Pages/缓存传播偶有秒级延迟，避免误报
  let s = summarize(results)
  if (s.badBody.length || s.badImgs.length) {
    const toRetry = results.filter(r => r.bodyProblems.length || (r.imageResults || []).some(i => !i.ok))
    console.log(`\n首轮有 ${toRetry.length} 篇/图异常，${RETRY_WAIT_MS / 1000}s 后重查…`)
    await sleep(RETRY_WAIT_MS)
    const retried = await runPool(toRetry.map(r => r.url), checkArticle)
    const map = new Map(retried.map(r => [r.url, r]))
    results = results.map(r => map.get(r.url) || r)
    s = summarize(results)
  }

  const { badBody, imgs, badImgs } = s
  const ratio = imgs.length ? badImgs.length / imgs.length : 0
  const fmtPct = x => `${(x * 100).toFixed(1)}%`
  const iconCount = results.reduce((n, r) => n + (r.iconCount || 0), 0)

  console.log(`正文：${results.length - badBody.length}/${results.length} 篇正常；图片探活：${imgs.length - badImgs.length}/${imgs.length} 张可访问（失败率 ${fmtPct(ratio)}）`)
  if (iconCount) console.log(`（另有 ${iconCount} 个 favicon/.ico 图标类请求，按外部欠账跳过，不计入配图失败率）`)

  let failed = false
  if (badBody.length) {
    failed = true
    console.log(`\n❌ 有 ${badBody.length} 篇文章正文不完整：`)
    for (const b of badBody) console.log(`  ${b.url.replace(BASE, '')} → ${b.bodyProblems.join('；')}`)
  }
  if (badImgs.length) {
    const label = ratio > MAX_IMG_FAIL_RATIO ? '❌' : '⚠️'
    console.log(`\n${label} ${badImgs.length} 张配图不可访问${ratio > MAX_IMG_FAIL_RATIO ? `（失败率 ${fmtPct(ratio)} > 阈值 ${fmtPct(MAX_IMG_FAIL_RATIO)}，判失败）` : '（零星失效，多为外部站点删图，仅告警）'}：`)
    for (const i of badImgs.slice(0, 20)) {
      console.log(`  ${i.status} ${i.type || '?'} ${i.url.replace(BASE, '').slice(0, 150)}`)
    }
    if (badImgs.length > 20) console.log(`  …另有 ${badImgs.length - 20} 张`)
    if (ratio > MAX_IMG_FAIL_RATIO) failed = true
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const fs = await import('node:fs')
    const lines = [
      failed ? '## ❌ 部署后线上核验失败' : '## ✅ 部署后线上核验通过',
      '',
      `- 文章：${results.length - badBody.length}/${results.length} 篇正文完整`,
      `- 配图探活：${imgs.length - badImgs.length}/${imgs.length} 张可访问（失败率 ${fmtPct(ratio)}）`
    ]
    for (const b of badBody) lines.push(`- 空正文：\`${b.url.replace(BASE, '')}\`（${b.bodyProblems.join('；')}）`)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n')
  }

  if (failed) {
    console.log('\n❌ 线上核验失败')
    process.exit(1)
  }
  console.log('\n✅ 线上核验通过：正文完整，配图可用')
}

main().catch(e => {
  console.error('❌ 核验脚本异常：', e)
  process.exit(1)
})
