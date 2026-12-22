/**
 * 内部鉴权（loopback service token）：宿主内其它插件调用 `/orchestrator/api/*` 时用的共享凭据。
 *
 * 0.2 靠 `connection.requestRejection` 放行「本机内部调用」；0.3 换成 `webserver/authorize`
 * 钩子后，没有面板 cookie 的内部请求会被统一拦成 401。这里约定一份**本机服务令牌**：
 *
 * - 令牌由 `plugins/dsh-internal-auth` 在宿主启动时生成，落在
 *   `$DSH_HOME/state/internal-auth/token`（目录 0700、文件 0600），跨重启持久；
 * - 内部调用方读同一个文件，把令牌放进 `x-dsh-internal-token` 头；
 * - 钩子只对「loopback Host + 该路径前缀 + 令牌正确」放行，浏览器拿不到这个文件，
 *   因此面板仍走 cookie；
 * - 边界：能读写该 DSH_HOME 的同用户进程都能拿到令牌（与 Docker socket 的模型相同），
 *   不是「任意本机进程」；令牌泄漏时删掉文件并重启宿主即轮换。
 * @module dsh-assistant/shared/internal-auth
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 内部调用方与钩子约定的请求头。 */
export const INTERNAL_TOKEN_HEADER = 'x-dsh-internal-token'

/** 令牌文件相对 DSH_HOME 的位置（生成端与读取端必须一致）。 */
export const INTERNAL_TOKEN_PATH = join('state', 'internal-auth', 'token')

/**
 * 令牌文件路径；没有 DSH_HOME 时返回 undefined。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {string|undefined}
 */
export function internalTokenPath(env = process.env) {
  const home = env?.DSH_HOME
  return typeof home === 'string' && home !== '' ? join(home, INTERNAL_TOKEN_PATH) : undefined
}

/**
 * 读取本机服务令牌；文件不存在/不可读时返回空串（调用方照旧不带这个头）。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {string}
 */
export function readInternalToken(env = process.env) {
  const path = internalTokenPath(env)
  if (path === undefined || !existsSync(path)) return ''
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

/**
 * 内部调用要带的鉴权头；没有令牌时返回空对象，行为与 0.2 一致。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {Record<string, string>}
 */
export function internalAuthHeaders(env = process.env) {
  const token = readInternalToken(env)
  return token === '' ? {} : { [INTERNAL_TOKEN_HEADER]: token }
}