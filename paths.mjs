import { accessSync, constants, existsSync, mkdirSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

/** The project-local DSH home is the only default root components may use. */
export function projectHome(env = process.env, label = 'DSH_HOME') {
  const home = env.DSH_HOME
  if (!home || !isAbsolute(home)) throw new Error(`${label} 必须是绝对路径（当前 ${label}=${JSON.stringify(home ?? '')}）；请用项目启动器运行或设置 ${label}`)
  return resolve(home)
}

/**
 * Resolve a component's path, preferring an explicit env override.
 *
 * The env value is the operator's decision and may point anywhere absolute (that is what an
 * override is for). The `fallback`, by contrast, is chosen by the caller and must live inside
 * the project home — every call site passes `join(home, ...)` for exactly this reason. This
 * function only enforces the shape (absolute, non-empty); the placement rule is a caller
 * convention, pinned by the tests rather than by a runtime check.
 */
export function resolveComponentPath(env, name, fallback, { label = name } = {}) {
  const value = env[name] ?? fallback
  if (typeof value !== 'string' || !value || !isAbsolute(value)) throw new Error(`${label} 必须是绝对路径；请设置 ${name} 或 DSH_HOME`)
  return resolve(value)
}

export function prepareStateDir(dir, label = '组件状态目录') {
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`${label} 不是目录：${dir}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { accessSync(dir, constants.W_OK) } catch { throw new Error(`${label} 不可写：${dir}`) }
  return dir
}
