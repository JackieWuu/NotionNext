#!/usr/bin/env node
/**
 * 静态导出产物里的「空正文文章」闸门。
 *
 * 背景：2026-12-01 生产构建里 Notion 接口被 429 限流，47/89 篇文章的 block 抓取失败，
 * 而构建链路只 warn 不中断，于是导出了「有标题、无正文」的静态页并发布上线。
 * 本脚本扫描 out/ 下所有页面，凡是 type=Post 但 blockMap 缺失/只有根块的，一律判失败。
 *
 * 用法：node scripts/check-empty-articles.mjs [outDir]
 * 退出码：0 = 全部有正文；1 = 存在空正文页（会列出路径与 slug）。
 */

import fs from 'fs'
import path from 'path'

const outDir = path.resolve(process.argv[2] || 'out')
const NEXT_DATA_RE =
  /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/

// 导出布局是 trailingSlash:false ⇒ 文章落在 out/article/<slug>.html（而不是 <slug>/index.html），
// 所以这里按「所有 .html」收集，不能只认 index.html，否则会扫到 0 篇文章而假通过。
function walkHtml(dir, acc = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '_next' || entry.name === 'images') continue
      walkHtml(full, acc)
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      acc.push(full)
    }
  }
  return acc
}

function blockCount(post) {
  const blocks = post?.blockMap?.block
  if (!blocks || typeof blocks !== 'object') return 0
  const selfId = post?.id
  return Object.keys(blocks).filter(id => id !== selfId).length
}

if (!fs.existsSync(outDir)) {
  console.error(`[check-empty-articles] 导出目录不存在: ${outDir}`)
  process.exit(1)
}

const files = walkHtml(outDir)
const posts = []
const empty = []
const unparsable = []

for (const file of files) {
  let html
  try {
    html = fs.readFileSync(file, 'utf8')
  } catch {
    continue
  }
  const match = html.match(NEXT_DATA_RE)
  if (!match) continue

  let data
  try {
    data = JSON.parse(match[1])
  } catch {
    unparsable.push(file)
    continue
  }

  const post = data?.props?.pageProps?.post
  if (!post || post.type !== 'Post') continue

  const count = blockCount(post)
  posts.push({ file, count })
  if (count <= 0) {
    empty.push({
      file: path.relative(outDir, file),
      slug: post.slug || '(unknown)',
      title: post.title || '(untitled)',
      id: post.id || ''
    })
  }
}

console.log(
  `[check-empty-articles] 扫描 ${files.length} 个页面，其中文章 ${posts.length} 篇`
)

// 兜底：一篇文章都没识别到，说明导出结构变了或产物异常——此时「全部有正文」是假通过。
if (posts.length === 0) {
  console.error(
    '[check-empty-articles] ❌ 没有识别到任何文章页（type=Post），' +
      '导出结构可能已变，请检查本脚本的页面收集逻辑'
  )
  process.exit(1)
}

if (unparsable.length) {
  console.warn(
    `[check-empty-articles] 有 ${unparsable.length} 个页面的 __NEXT_DATA__ 无法解析（已跳过）`
  )
}

if (empty.length === 0) {
  console.log('[check-empty-articles] ✅ 全部文章都有正文')
  process.exit(0)
}

console.error(
  `[check-empty-articles] ❌ 有 ${empty.length} 篇文章导出后没有正文（blockMap 缺失）：`
)
for (const item of empty) {
  console.error(`  - ${item.slug}  (id=${item.id})  ${item.file}`)
  console.error(`    标题：${item.title}`)
}

console.error(
  '[check-empty-articles] 多为构建期 Notion 接口被限流（429）后重试耗尽所致；' +
    '参见 docs/user-guide/deploy/build-tuning.md 调 BUILD_PREFETCH_* / NOTION_BUILD_RATE_* 后重跑。'
)
process.exit(1)
