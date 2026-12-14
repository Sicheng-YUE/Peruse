/**
 * localStorage 的安全包装：隐私窗口、禁用站点数据或测试环境下访问器可能抛错，
 * 所有读写都吞掉异常并回退到默认值，页面不依赖它也能正常渲染。
 */
export function safeGet(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch {
    return null
  }
}

export function safeSet(key: string, value: string): boolean {
  try {
    globalThis.localStorage?.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export function safeRemove(key: string): void {
  try {
    globalThis.localStorage?.removeItem(key)
  } catch {
    /* ignore */
  }
}

export function safeGetJson<T>(key: string, fallback: T): T {
  const raw = safeGet(key)
  if (raw == null) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function safeSetJson(key: string, value: unknown): boolean {
  let raw: string
  try {
    raw = JSON.stringify(value)
  } catch {
    return false
  }
  return safeSet(key, raw)
}

/**
 * 旧键迁移：键名加版本后，把旧键的值搬到新键并删除旧键。
 *  - 新键已有合法值：以新键为准，只删旧键；
 *  - 新键为空或是脏值、旧值合法：用旧值写新键（覆盖脏值）；
 *  - 旧值不通过 isValid：不迁移，只删旧键（读取方回到默认值）。
 * 可重复调用；存储不可用时什么也不做。
 */
export function migrateKey(oldKey: string, newKey: string, isValid: (raw: string) => boolean = () => true): void {
  const old = safeGet(oldKey)
  if (old === null) return
  const cur = safeGet(newKey)
  const curValid = cur !== null && isValid(cur)
  if (!curValid && isValid(old)) {
    if (!safeSet(newKey, old)) return // 写不进去就保留旧键，下次再试
  }
  safeRemove(oldKey)
}
