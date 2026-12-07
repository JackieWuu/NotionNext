import BLOG from '@/blog.config'
import { siteConfig } from '@/lib/config'
import { fetchGlobalAllData } from '@/lib/db/SiteDataApi'
import { DynamicLayout } from '@/themes/theme'
import { useRouter } from 'next/router'

/**
 * 搜索路由
 * @param {*} props
 * @returns
 */
const Search = props => {
  const { posts } = props

  const router = useRouter()
  // 兼容 ?s= 与 ?q=；中文关键词可能以数组形式出现
  const rawKeyword = router?.query?.s ?? router?.query?.q
  const keyword = (Array.isArray(rawKeyword) ? rawKeyword[0] : rawKeyword) || ''
  // 静态导出下 query 在首屏为空，等路由就绪再过滤，避免闪一下「没有找到」
  const ready = router.isReady

  let filteredPosts
  // 静态过滤
  if (ready && keyword) {
    filteredPosts = posts.filter(post => {
      // category/tags 可能是字符串或数组，统一拍平；字段缺失不能拼出 "undefined"
      const searchContent = toSearchText(
        post?.title,
        post?.summary,
        post?.tags,
        post?.category
      )
      return searchContent.includes(String(keyword).toLowerCase())
    })
  } else {
    filteredPosts = []
  }

  props = {
    ...props,
    posts: filteredPosts,
    postCount: filteredPosts.length,
    keyword,
    ready
  }

  const theme = siteConfig('THEME', BLOG.THEME, props.NOTION_CONFIG)
  return <DynamicLayout theme={theme} layoutName='LayoutSearch' {...props} />
}

/**
 * 把任意字段拍平成小写检索文本（数组按空格连接，null/undefined 跳过）
 */
function toSearchText(...values) {
  const text = values
    .map(value => {
      if (value === null || value === undefined) return ''
      if (Array.isArray(value)) return value.join(' ')
      if (typeof value === 'object') return Object.values(value).join(' ')
      return String(value)
    })
    .join(' ')
  return text.toLowerCase()
}

/**
 * 浏览器前端搜索
 */
export async function getStaticProps({ locale }) {
  const props = await fetchGlobalAllData({
    from: 'search-props',
    locale
  })
  const { allPages } = props
  props.posts = allPages?.filter(
    page => page.type === 'Post' && page.status === 'Published'
  )
  delete props.allPages
  return {
    props,
    revalidate: process.env.EXPORT
      ? undefined
      : siteConfig(
          'NEXT_REVALIDATE_SECOND',
          BLOG.NEXT_REVALIDATE_SECOND,
          props.NOTION_CONFIG
        )
  }
}

export default Search
