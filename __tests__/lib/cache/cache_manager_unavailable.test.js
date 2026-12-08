import { isUsableCacheValue } from '@/lib/cache/cache_manager'

describe('isUsableCacheValue', () => {
  it('拒绝 Notion 不可用占位数据（EmptyData），避免坏缓存跨构建存活', () => {
    expect(isUsableCacheValue({ __notionDataUnavailable: true })).toBe(false)
  })

  it('拒绝空数组与空值', () => {
    expect(isUsableCacheValue([])).toBe(false)
    expect(isUsableCacheValue(null)).toBe(false)
    expect(isUsableCacheValue(undefined)).toBe(false)
  })

  it('正常对象与数组照常可缓存', () => {
    expect(isUsableCacheValue({ allPages: [{ id: 'x' }] })).toBe(true)
    expect(isUsableCacheValue([{ id: 'x' }])).toBe(true)
    expect(isUsableCacheValue('ok')).toBe(true)
  })
})
