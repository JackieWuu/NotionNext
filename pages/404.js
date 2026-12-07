import BLOG from '@/blog.config'
import { siteConfig } from '@/lib/config'
import { fetchGlobalAllData } from '@/lib/db/SiteDataApi'
import { DynamicLayout } from '@/themes/theme'
import { useRouter } from 'next/router'
import { useEffect } from 'react'

/**
 * 404
 * @param {*} props
 * @returns
 */
const NoFound = props => {
  const theme = siteConfig('THEME', BLOG.THEME, props.NOTION_CONFIG)
  const router = useRouter()
  // 兼容旧链接：静态导出下 /search/<关键词> 没有生成页面（会落到 404），
  // 这里在浏览器端把它换成 /search?s=<关键词>，免得分享出去的链接失效。
  useEffect(() => {
    const match = /^\/search\/(.+?)\/?$/.exec(router.asPath.split('?')[0])
    if (match && router.pathname !== '/search') {
      router.replace({ pathname: '/search', query: { s: decodeURIComponent(match[1]) } })
    }
  }, [router])
  return <DynamicLayout theme={theme} layoutName='Layout404' {...props} />
}

export async function getStaticProps(req) {
  const { locale } = req

  const props = (await fetchGlobalAllData({ from: '404', locale })) || {}
  delete props.allPages
  return { props }
}

export default NoFound
