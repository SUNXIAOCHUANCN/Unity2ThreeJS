/**
 * 命名与指纹：文件夹 slug 化、防撞、内容哈希（幂等复用已有模型的依据）。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** 模型/场景文件夹名：仅 a-z0-9-；非拉丁字符（中文等）剔除后为空则退到稳定短哈希 */
export function slugify(name, fallbackPrefix = 'm') {
  const raw = String(name ?? '').trim()
  const s = raw
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (s) return s
  const h = createHash('sha1').update(raw || 'x').digest('hex').slice(0, 6)
  return `${fallbackPrefix}-${h}`
}

/** 在 taken 集合内防撞：chair → chair-2 → chair-3 */
export function uniqueSlug(base, taken) {
  let s = base
  let i = 2
  while (taken.has(s)) s = `${base}-${i++}`
  taken.add(s)
  return s
}

export function sha1File(path) {
  return createHash('sha1').update(readFileSync(path)).digest('hex')
}

export function sha1Text(text) {
  return createHash('sha1').update(text).digest('hex')
}
