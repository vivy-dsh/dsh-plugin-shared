import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/* `surfchannel` 是通道层自己的组件名（2026-12-08 起）。
   `surfcore-adapter` 保留在名单里直到它退役：名单里有、但没人注册的名字不会造成任何行为，
   而提前删掉会让仍在跑旧版本的那一侧在启动时炸在「Unknown component」上。 */
const names = new Set(['memory', 'voice', 'asr', 'mempalace', 'surfcore-adapter', 'surfchannel', 'evolution', 'laputa', 'harness'])
/** Domain error codes stay readable to the caller, but only for the component that owns the prefix. */
// A component missing from this table has its domain codes rewritten to
// COMPONENT_REQUEST_FAILED. `voice` is deliberately absent: its IPC surface (`internal.mjs`)
// answers with plain messages and emits no domain codes, so anything VOICE_*-shaped arriving
// here did not come from that handler. Its HTTP surface has its own codes and its own mapper.
const errorCodes = { memory: /^(?:MEMORY_|SUBJECT_|ACTMEM_)/, asr: /^ASR_/, mempalace: /^MEMPALACE_/, 'surfcore-adapter': /^SURFCORE_ADAPTER_/, surfchannel: /^SURFCHANNEL_/, evolution: /^EVOLUTION_/, laputa: /^(?:LAPUTA_|PERSONA_)/, harness: /^(?:HARNESS_|SKILL_)/ }
function validName(name) { if (!names.has(name)) throw new Error('Unknown component'); return name }
function loopback(input) {
  let url
  try { url = new URL(input) } catch { throw new Error('Component URL must be loopback HTTP') }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Component URL must be loopback HTTP')
  return url.origin
}
function equalToken(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right)
}
/**
 * 原样（非 JSON）响应的标记。组件要吐音频这类字节时用它，而不是自己写 header。
 *
 * 为什么要这个口子：这条通道原先恒写 `application/json`，于是「把一段声音交给
 * 另一个进程」只能靠 base64 塞进 JSON——请求体上限 512KiB、还要多付 33% 膨胀，
 * 一段十秒的 24k 单声道 WAV 就已经塞不下了。字节走字节，语义走语义。
 */
const RAW_MARKER = '__componentRaw'
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]+$/

/** 请求头里不允许出现的：能改浏览器状态的那些。内部通道不该有能力种 cookie。 */
const FORBIDDEN_HEADERS = new Set(['set-cookie', 'set-cookie2'])

/**
 * 包一个非 JSON 响应。
 *
 * @param {Uint8Array|string} body  字节（或文本，按 UTF-8 编码）
 * @param {{status?: number, headers?: Record<string, string>}} [options]
 */
export function rawResponse(body, { status = 200, headers = {} } = {}) {
  if (!(body instanceof Uint8Array) && typeof body !== 'string') throw new Error('Raw component response must be bytes or a string')
  if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error('Raw component response needs an HTTP status code')
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) throw new Error('Raw component response headers must be an object')
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  const normalized = {}
  for (const [key, value] of Object.entries(headers)) {
    const name = String(key).toLowerCase()
    if (!HEADER_NAME.test(name)) throw new Error(`Raw component response header name is invalid: ${name}`)
    if (FORBIDDEN_HEADERS.has(name)) throw new Error(`Raw component responses may not set ${name}`)
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new Error(`Raw component response header ${name} must be a single-line string`)
    normalized[name] = value
  }
  // 长度由我们算：调用方少写一个 header 不该让响应一直挂在那等 close。
  if (normalized['content-length'] === undefined) normalized['content-length'] = String(bytes.length)
  if (normalized['cache-control'] === undefined) normalized['cache-control'] = 'no-store'
  return { [RAW_MARKER]: true, status, headers: normalized, body: bytes }
}

function send(res, status, body) {
  if (body !== null && typeof body === 'object' && body[RAW_MARKER] === true) {
    res.writeHead(body.status, body.headers)
    res.end(body.body)
    return
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
async function readBody(req) {
  const chunks = []; let size = 0
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk)
    if (size > 512 * 1024) throw new Error('Component request is too large')
    chunks.push(Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

/** Register a loopback-only endpoint and publish a private, ephemeral discovery file. */
export function registerComponentInternal(ctx, { home, name, handle }) {
  validName(name)
  if (!home || !isAbsolute(home)) throw new Error('A project-local DSH_HOME is required')
  const port = Number(ctx.webServer.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Component web server port is unavailable')
  const dir = join(home, name)
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw new Error('Component state directory must not be a symlink')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString('hex')
  const file = join(dir, 'runtime.json')
  if (existsSync(file) && !lstatSync(file).isFile()) throw new Error('Component discovery path is not a file')
  const prefix = `/dsh-${name}/internal`
  const disposeRoute = ctx.webServer.register({ kind: 'prefix', path: prefix, handler: async (req, res) => {
    const fail = (status, code, message, hint = '检查插件是否已启用并重试') => send(res, status, { ok: false, code, error: message, hint })
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(String(req.headers.host ?? '').toLowerCase()) || req.headers.origin) return fail(403, 'COMPONENT_ORIGIN', '只允许本机内部调用')
    if (!equalToken(req.headers['x-component-token'], token)) return fail(401, 'COMPONENT_AUTH', '内部调用认证失败')
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (!url.pathname.startsWith(`${prefix}/`)) return fail(404, 'NOT_FOUND', '未知接口')
      const body = req.method === 'GET' ? {} : await readBody(req)
      return send(res, 200, await handle({ method: req.method, path: url.pathname.slice(prefix.length), query: url.searchParams, body }))
    } catch (error) {
      const known = errorCodes[name]?.test(String(error?.code ?? ''))
      const code = known ? error.code : 'COMPONENT_REQUEST_FAILED'
      // An upstream/dependency fault is not the caller's fault: answer 5xx so the caller retries
      // instead of rewriting a request that was fine. `error.status` wins when the thrower set one.
      const upstream = /_(?:UNAVAILABLE|NETWORK|TIMEOUT|HTTP|CREATE_FAILED|MISMATCH)$/.test(code)
      const status = typeof error?.status === 'number' ? error.status : upstream ? 503 : 400
      return fail(status, code, String(error?.message ?? error), error?.hint)
    }
  } })
  try {
    const temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, `${JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token })}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } catch (error) { disposeRoute(); throw error }
  return () => {
    disposeRoute()
    try { if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file) } catch {}
  }
}

/** 一次内部调用最远能读回多少字节：够一段几分钟的音频，又不会把调用方拖死。 */
const RAW_RESPONSE_MAX_BYTES = 20 * 1024 * 1024

/**
 * 发现 + 认证 + 发请求。`callComponent` 与 `callComponentRaw` 共用这一段，
 * 免得两套鉴权各写一遍、迟早对不上。
 * @returns {Promise<Response>}
 */
async function openComponent({ home, name, path, body, fetchImpl = fetch, timeoutMs = 65000 }) {
  validName(name)
  if (!home || !isAbsolute(home) || !/^\/[a-z0-9/-]+$/.test(String(path))) throw new Error('Invalid component request')
  let discovery
  try { discovery = JSON.parse(readFileSync(join(home, name, 'runtime.json'), 'utf8')) }
  catch { throw new Error(`${name} component is unavailable`) }
  const base = loopback(discovery.baseUrl)
  if (typeof discovery.token !== 'string' || !/^[a-f0-9]{64}$/.test(discovery.token)) throw new Error(`${name} component is unavailable`)
  let response
  const longRefresh = name === 'memory' && path === '/bili/refresh'
  const signal = AbortSignal.timeout(Math.max(1000, Math.min(longRefresh ? 600000 : 130000, Number(timeoutMs) || 65000)))
  try {
    response = await fetchImpl(`${base}/dsh-${name}/internal${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-component-token': discovery.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal,
    })
  } catch { if (longRefresh && signal.aborted) throw new Error('B站记忆刷新等待超时；后台任务可能仍在运行，请稍后查看记忆状态')
    throw new Error(`${name} component is unavailable`) }
  return response
}

/** 把错误信封（`{ok:false,code,error,hint}`）装配成带 code 的 Error。 */
function componentError(data, name, fallbackCode = 'COMPONENT_REQUEST_FAILED') {
  const error = new Error(data?.error || `${name} component request failed`)
  error.code = data?.code || fallbackCode
  if (typeof data?.hint === 'string') error.hint = data.hint
  return error
}

/** 有上限地读完响应体：流式读，超了立刻取消，不把整段读进内存再判断。 */
async function readBoundedBody(response, maxBytes) {
  const rawLength = response.headers.get('content-length')
  if (rawLength && /^\d+$/.test(rawLength) && BigInt(rawLength) > BigInt(maxBytes)) throw new Error('Component response is too large')
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        try { void reader.cancel().catch(() => {}) } catch {}
        throw new Error('Component response is too large')
      }
      chunks.push(Buffer.from(value))
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks, size)
}

/** A disconnected or disabled component fails explicitly; no fallback writes to legacy data. */
export async function callComponent(request) {
  const response = await openComponent(request)
  const data = await response.json()
  if (!response.ok || data.ok === false) throw componentError(data, request.name)
  return data
}

/**
 * 同上，但按字节回。给「组件要把音频交给别人」这类场景用。
 *
 * 失败时仍然按 JSON 解析错误信封——只有成功响应的 body 才是字节。
 * @returns {Promise<{status:number, headers:Headers, bytes:Buffer}>}
 */
export async function callComponentRaw(request) {
  const response = await openComponent(request)
  if (!response.ok) {
    // 错误路径必须是 JSON；对端真吐了个非 JSON 的错，也别让 JSON.parse 的语法错误盖掉状态码。
    const data = await response.json().catch(() => null)
    throw componentError(data, request.name, `COMPONENT_HTTP_${response.status}`)
  }
  const bytes = await readBoundedBody(response, RAW_RESPONSE_MAX_BYTES)
  return { status: response.status, headers: response.headers, bytes }
}
