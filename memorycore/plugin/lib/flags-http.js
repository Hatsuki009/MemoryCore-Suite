// dsh-memorycore / flags-http.js —— 给会话窗口那两个开关用的本地 HTTP 端点
//
// ── 为什么要开一个 HTTP 端点（而不是 remote / typert）──
//
//   客户端要读写"这个会话的开关"，只有三条路：
//     ① typert Remote：本机这套是按契约生成的（dsh-typert / dsh-api-*），
//        第三方插件加一个命名空间要走生成链 —— 那需要构建工具（pnpm），主人明令不跑。
//     ② 会话命令（ctx.remote.commands.execute）：能写不能读。开关控件要显示"现在是开还是关"，
//        只有命令的话界面只能自己猜，而"猜出来的状态"正是这套开关最不能出的错。
//     ③ webServer 路由 + 同源 fetch：**宿主自己的插件就这么做**。
//        参照 Xsdsh-purge（lib/routes/http.js + lib/routes/hooks-deny.js，它的注释里写着
//        "为什么走 webServer 而不是 typert/@Remote：本包刻意保持零外部依赖"）。
//   所以走 ③。路由只挂在本机 DSH 的 webServer 上，且带同源守卫 —— 不经过 QQ 桥接、
//   不经过 SnowLuma，跟主人的硬前提一致。
//
// ── 为什么 GET/POST 都放同一路径 ──
//
//   一个资源一条路径，方法区分读/写/删。少一条路径就少一处拼错的机会。

import { readSession, setSession, clearSession, flagsPath, normalizeSessionId } from './session-flags.js'

/** 路由路径。客户端 plugin/client.js 里写死了同一个常量，改这里要一起改。 */
export const SESSION_FLAGS_PATH = '/memorycore/session-flags'

/** 取请求头（header 名大小写不定，Node 会归一成小写，但代理可能不归）。 */
function headerOf(request, name) {
  const headers = request?.headers
  if (!headers) return ''
  const value = headers[name] ?? headers[String(name).toLowerCase()]
  if (Array.isArray(value)) return String(value[0] || '')
  return String(value || '')
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(payload))
}

/**
 * 跨站守卫：只服务本机同源页面。
 *
 * 为什么要它：这个端点是**能改状态**的（关掉采集/注入）。浏览器里任何一个网页都能
 * 向 127.0.0.1 发 POST，不设防就等于把开关交给随便一个标签页。
 * 判据（与宿主的插件路由同一套口径）：
 *   · `sec-fetch-site: cross-site` → 拒
 *   · `origin: null`（沙箱 iframe / file://）→ 拒
 *   · 有 origin 就必须和 Host 头同 host（同源）
 * @returns {boolean} true = 放行
 */
function allowSameOrigin(request, response) {
  const site = headerOf(request, 'sec-fetch-site').toLowerCase()
  const deny = () => {
    sendJson(response, 403, { ok: false, error: 'cross-origin blocked' })
    return false
  }
  if (site === 'cross-site') return deny()
  const origin = headerOf(request, 'origin').trim()
  if (origin === 'null') return deny()
  if (!origin) return true
  let originHost = ''
  try {
    originHost = new URL(origin).host
  } catch {
    return deny()
  }
  const host = headerOf(request, 'host').trim()
  if (!host || originHost.toLowerCase() !== host.toLowerCase()) return deny()
  return true
}

/** 读请求体（限长，防把进程读爆）。 */
async function readJsonBody(request, maxBytes = 16 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error('request body too large')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object')
  return parsed
}

/** 统一回包：把状态摊平成客户端好用的形状。 */
function payloadFor(sid, row) {
  return { ok: true, sessionId: sid, collect: row.collect, inject: row.inject, known: row.known, updatedAt: row.updatedAt ?? null }
}

/**
 * 注册路由，返回 disposer。
 *
 * @param {{register: Function}} webServer 宿主 webServer 服务
 * @param {string} root 库根（memoryRoot()）
 * @param {{log?: (msg: string) => void}} [opts]
 * @returns {() => void} 撤销注册
 */
export function registerSessionFlagsRoutes(webServer, root, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  if (!webServer || typeof webServer.register !== 'function') {
    // 没有 webServer（CLI / headless / 单测）不是错误：工具和文件通道照样能用，
    // 只是界面上的开关点不到。这一点必须**只记日志、不抛** —— 抛出去整包装不上。
    log('没有 webServer，会话开关的界面通道未注册（工具与文件通道照常可用）')
    return () => {}
  }

  const handler = async (request, response) => {
    if (!allowSameOrigin(request, response)) return
    const method = String(request?.method ?? 'GET').toUpperCase()
    try {
      if (method === 'GET') {
        const url = new URL(String(request?.url ?? ''), 'http://localhost')
        const sid = normalizeSessionId(String(url.searchParams.get('sessionId') ?? ''))
        if (!sid) {
          sendJson(response, 400, { ok: false, error: 'sessionId is required' })
          return
        }
        sendJson(response, 200, payloadFor(sid, readSession(root, sid)))
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(request)
        const sid = normalizeSessionId(String(body?.sessionId ?? ''))
        if (!sid) {
          sendJson(response, 400, { ok: false, error: 'sessionId is required' })
          return
        }
        const patch = {}
        for (const key of ['collect', 'inject']) {
          if (typeof body?.[key] === 'boolean') patch[key] = body[key]
        }
        if (!Object.keys(patch).length) {
          sendJson(response, 400, { ok: false, error: 'collect / inject: at least one boolean is required' })
          return
        }
        const out = setSession(root, sid, patch)
        if (!out.ok) {
          sendJson(response, 500, { ok: false, error: out.error })
          return
        }
        sendJson(response, 200, payloadFor(sid, out.state))
        return
      }
      if (method === 'DELETE') {
        const url = new URL(String(request?.url ?? ''), 'http://localhost')
        const sid = normalizeSessionId(String(url.searchParams.get('sessionId') ?? ''))
        if (!sid) {
          sendJson(response, 400, { ok: false, error: 'sessionId is required' })
          return
        }
        const out = clearSession(root, sid)
        if (!out.ok) {
          sendJson(response, 500, { ok: false, error: out.error })
          return
        }
        sendJson(response, 200, { ...payloadFor(sid, out.state), removed: out.removed })
        return
      }
      response.writeHead(405, { allow: 'GET, POST, DELETE', 'cache-control': 'no-store' })
      response.end()
    } catch (e) {
      try {
        sendJson(response, 500, { ok: false, error: String(e?.message ?? e) })
      } catch { /* 响应已送出就没办法了 */ }
    }
  }

  try {
    const dispose = webServer.register({ kind: 'exact', path: SESSION_FLAGS_PATH, handler })
    log(`会话开关端点已挂上：${SESSION_FLAGS_PATH} → ${flagsPath(root)}`)
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (e) {
    // 重复路径会抛（宿主按 (kind,path) 去重）。装不上只记日志，不挡插件。
    log(`会话开关端点没挂上：${e?.message ?? e}`)
    return () => {}
  }
}
