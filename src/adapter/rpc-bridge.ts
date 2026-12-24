/**
 * 宿主端 RPC 桥 —— 把 ConnectionCardHostService 暴露给浏览器半。
 *
 * ## 为什么不用 ctx.connection.rpc.handle()
 *
 * DSH 的 Connection 通道看上去是官方入口，但它的 `register()` 内部执行
 * `owner.webServer.register(route)`，而 `owner` 是 **connection 服务自己的 ctx**，
 * 那个 ctx 并未注入 `webServer`，于是必然抛
 * `cannot get property "webServer" without inject`。
 * （实测：即使调用方把 webServer 加进 inject 也无效，因为 owner 不是调用方 ctx。）
 *
 * ## 实际做法
 *
 * 直接在 `ctx.webServer` 上注册一条 prefix 路由，自己实现 DSH 的标准信封：
 *  请求  { type: 'client-request', rpcId, method, payload }
 *  响应  { type: 'server-response', rpcId, result }   result = RpcResult<T>
 * 浏览器侧照常使用 `ctx.connection.rpc.call(channel, endpoint, payload)`，
 * 线上格式完全一致，无需自定义协议。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionCardHostService } from './stable-api.js'
import type { PermissionLevel, CardScope } from '../types/index.js'
import { RPC_CHANNEL, RPC_ENDPOINTS, type RpcResult } from '../types/rpc.js'
import { safeCtxGet } from '../safe-ctx.js'
import { dshHomeDir } from '../core/persistence.js'

const ok = (value: unknown): RpcResult<unknown> => ({ ok: true, value })

const fail = (message: string): RpcResult<unknown> => ({
  ok: false,
  error: { code: 'internal', message, details: {} },
})

/** 端点段允许的字符（与 DSH 的 ENDPOINT_SEGMENT_PATTERN 一致）。 */
const ENDPOINT_SEGMENT = /^[A-Za-z0-9_$.-]+$/

// ─── payload 取值助手（宿主侧不信任浏览器传入） ───

function str(payload: unknown, key: string): string {
  const value = (payload as Record<string, unknown> | null | undefined)?.[key]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`参数 ${key} 缺失或不是非空字符串`)
  }
  return value
}

function direction(payload: unknown): 'aToB' | 'bToA' {
  const value = str(payload, 'direction')
  if (value !== 'aToB' && value !== 'bToA') {
    throw new Error(`参数 direction 非法: ${value}`)
  }
  return value
}

/**
 * 取出并校验卡片的可见范围。
 * 非法值当作"没传"（回退到模板声明或默认 'both'），不抛错 ——
 * 这个参数是可选的，用户界面传了脏值不该让整个装载失败。
 */
function cardScopeOf(payload: unknown): CardScope | undefined {
  const raw = (payload as { scope?: unknown } | null | undefined)?.scope
  return raw === 'a' || raw === 'b' || raw === 'both' ? raw : undefined
}

function level(payload: unknown): PermissionLevel {
  const value = str(payload, 'level')
  if (value !== 'read' && value !== 'suggest' && value !== 'write') {
    throw new Error(`参数 level 非法: ${value}`)
  }
  return value
}

type Handler = (payload: unknown) => unknown | Promise<unknown>

/** 端点 → 处理函数。返回值会被包进 RpcResult.value。 */
function buildEndpoints(
  service: ConnectionCardHostService,
  clientLog?: (msg: string) => void,
): Record<string, Handler> {
  return {
    [RPC_ENDPOINTS.health]: () => ({
      ready: true,
      connections: service.getAllConnections().length,
    }),

    // 浏览器半的诊断上报：浏览器里读不到 console，只能借这条通道落盘
    [RPC_ENDPOINTS.debugLog]: (p) => {
      const message = (p as { message?: unknown } | null)?.message
      if (typeof message === 'string') clientLog?.(message)
      return null
    },

    [RPC_ENDPOINTS.listConnections]: () => service.getAllConnections(),

    [RPC_ENDPOINTS.connectionsBySession]: (p) =>
      service.getConnectionsBySession(str(p, 'sessionId')),

    [RPC_ENDPOINTS.createConnection]: (p) =>
      service.createConnection(str(p, 'sessionA'), str(p, 'sessionB')),

    [RPC_ENDPOINTS.disconnect]: (p) => {
      service.disconnect(str(p, 'id'))
      return null
    },

    [RPC_ENDPOINTS.updatePermission]: (p) => {
      service.updatePermission(str(p, 'id'), direction(p), level(p))
      return null
    },

    [RPC_ENDPOINTS.requestPermissionUpgrade]: (p) =>
      service.requestPermissionUpgrade(str(p, 'id'), direction(p), level(p)),

    [RPC_ENDPOINTS.acceptPermissionUpgrade]: (p) =>
      service.acceptPermissionUpgrade(str(p, 'requestId'), str(p, 'acceptorId')),

    [RPC_ENDPOINTS.rejectPermissionUpgrade]: (p) => {
      service.rejectPermissionUpgrade(str(p, 'requestId'), str(p, 'rejectorId'))
      return null
    },

    [RPC_ENDPOINTS.loadCard]: (p) =>
      service.loadCard(str(p, 'templateId'), str(p, 'connectionId'), cardScopeOf(p)),

    [RPC_ENDPOINTS.setCardScope]: (p) => ({
      ok: service.setCardScope(str(p, 'instanceId'), cardScopeOf(p) ?? 'both'),
    }),

    [RPC_ENDPOINTS.installCard]: (p) => service.installCard(str(p, 'spec')),
    [RPC_ENDPOINTS.uninstallCard]: (p) => service.uninstallCard(str(p, 'cardId')),
    [RPC_ENDPOINTS.cardsRoot]: () => service.cardsRoot(),

    // 卡片给会话提供的能力 —— 此前 `registerTool` 注册进去**没人读**，
    // 这两个端点把工具表接通（会话侧走 `connection_card_tool` 工具）。
    [RPC_ENDPOINTS.listCardTools]: (p) => {
      const raw = p as { side?: unknown } | null
      return service.listCardTools(str(p, 'connectionId'), raw?.side === 'b' ? 'b' : 'a')
    },
    [RPC_ENDPOINTS.callCardTool]: (p) => {
      const raw = p as { side?: unknown; args?: unknown } | null
      return service.callCardTool(str(p, 'instanceId'), str(p, 'tool'), raw?.args ?? {}, raw?.side === 'b' ? 'b' : 'a')
    },

    // 卡片更新
    [RPC_ENDPOINTS.checkCardUpdate]: (p) => service.checkCardUpdate(str(p, 'cardId')),
    [RPC_ENDPOINTS.updateCard]: (p) => service.updateCard(str(p, 'cardId')),

    [RPC_ENDPOINTS.unloadCard]: async (p) => {
      await service.unloadCard(str(p, 'instanceId'))
      return null
    },

    [RPC_ENDPOINTS.reloadCard]: async (p) => {
      await service.reloadCard(str(p, 'instanceId'))
      return null
    },

    // connectionId 可选：不传就只列模板（loadedCount 全为 0）
    [RPC_ENDPOINTS.listCardTemplates]: (p) => {
      const connectionId = (p as { connectionId?: unknown } | null)?.connectionId
      return service.listCardTemplates(
        typeof connectionId === 'string' && connectionId ? connectionId : undefined,
      )
    },

    [RPC_ENDPOINTS.renderCardPanel]: (p) =>
      service.renderCardPanel(str(p, 'instanceId')),

    /**
     * UI 捕获用：把卡片的**客户端制品源码**送回浏览器。
     *
     * 浏览器够不到卡片目录（也不该给它文件系统访问），所以由宿主读文件、送**文本**过去 ——
     * 最小暴露面。面板拿到源码后临时换掉 `__ModuleLoader__` 捕获 factory，
     * 再把它的槽位注册渲染进面板（见 ui/capture-client.ts）。
     */
    [RPC_ENDPOINTS.readCardClientSource]: (p) =>
      service.readCardClientSource(str(p, 'instanceId')),

    // 调试：向连接发事件，手动触发卡片逻辑
    [RPC_ENDPOINTS.debugEmit]: (p) => {
      const event = str(p, 'event')
      const data = (p as { data?: unknown } | null)?.data
      service.emitConnectionEvent(str(p, 'connectionId'), event, data)
      return null
    },

    [RPC_ENDPOINTS.listUpgradeRequests]: (p) => {
      const connectionId = (p as { connectionId?: unknown } | null)?.connectionId
      return service.listPendingUpgrades(
        typeof connectionId === 'string' && connectionId ? connectionId : undefined,
      )
    },

    [RPC_ENDPOINTS.negotiateWhitelist]: (p) => {
      const raw = (p as { methods?: unknown } | null)?.methods
      const methods = Array.isArray(raw)
        ? raw
            .map((m) => {
              const entry = m as { method?: unknown; description?: unknown }
              return typeof entry?.method === 'string'
                ? {
                    method: entry.method,
                    description:
                      typeof entry.description === 'string' ? entry.description : '',
                  }
                : null
            })
            .filter((m): m is { method: string; description: string } => m !== null)
        : []
      service.negotiateWhitelist(str(p, 'connectionId'), methods)
      return methods.length
    },

    [RPC_ENDPOINTS.listMessages]: (p) => {
      const raw = p as { connectionId?: unknown; since?: unknown; limit?: unknown } | null
      const since = typeof raw?.since === 'number' ? raw.since : undefined
      const limit = typeof raw?.limit === 'number' ? raw.limit : undefined
      return service.listMessages(str(p, 'connectionId'), {
        ...(since !== undefined ? { since } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
    },

    [RPC_ENDPOINTS.clearMessages]: (p) =>
      // 清空是破坏性操作，但只影响我们自己的交流记录（连接本身不动）
      service.clearMessages(str(p, 'connectionId')),

    // ── 协作感知（面板用） ──
    [RPC_ENDPOINTS.connectionWork]: (p) => {
      const work = service.connectionWork(str(p, 'connectionId'))
      // 摘要文本要带上会话名，否则会渲染成空的【】。
      // 客户端其实用结构化字段，这个 summary 只作调试/兜底。
      const titles = new Map(service.listSessions().map((s) => [s.id, s.title || s.id]))
      const labelOf = (id: string): string =>
        titles.get(id) ?? id.replace(/^session-/, '').slice(0, 8)
      return {
        a: work.a
          ? { ...work.a, summary: service.peerWork(work.a.sessionId, labelOf(work.a.sessionId)) ?? '' }
          : null,
        b: work.b
          ? { ...work.b, summary: service.peerWork(work.b.sessionId, labelOf(work.b.sessionId)) ?? '' }
          : null,
      }
    },
    [RPC_ENDPOINTS.relayDiagnostics]: () => service.relayDiagnostics(),

    [RPC_ENDPOINTS.listConventions]: (p) =>
      service.listConventions(
        str(p, 'connectionId'),
        (p as { all?: unknown } | null)?.all === true,
      ),
    [RPC_ENDPOINTS.declareConvention]: (p) => {
      const raw = p as { by?: unknown; topic?: unknown; text?: unknown; supersedes?: unknown } | null
      // 面板来的默认是 'user'（人是第三方，不是 A 也不是 B）
      const byRaw = raw?.by
      const by: 'a' | 'b' | 'user' =
        byRaw === 'a' || byRaw === 'b' ? byRaw : 'user'
      const supersedes = typeof raw?.supersedes === 'string' ? raw.supersedes : undefined
      return service.declareConvention(
        str(p, 'connectionId'),
        by,
        typeof raw?.topic === 'string' ? raw.topic : '一般',
        str(p, 'text'),
        supersedes,
      )
    },
    [RPC_ENDPOINTS.removeConvention]: (p) => ({
      ok: service.removeConvention(str(p, 'connectionId'), str(p, 'id')),
    }),
    [RPC_ENDPOINTS.renderConventions]: (p) =>
      service.renderConventions(str(p, 'connectionId'), str(p, 'aLabel'), str(p, 'bLabel')),

    [RPC_ENDPOINTS.sendMessage]: (p) => {
      const raw = p as {
        from?: unknown
        kind?: unknown
        text?: unknown
        replyTo?: unknown
        urgency?: unknown
      } | null
      const from = raw?.from === 'b' ? 'b' : 'a'
      const kindRaw = raw?.kind
      const kind =
        kindRaw === 'ask' || kindRaw === 'reply' || kindRaw === 'system' ? kindRaw : 'say'
      const replyTo = typeof raw?.replyTo === 'string' ? raw.replyTo : undefined
      // 紧急度决定投递方式（排队/插话/只告知），默认排队。
      const urgency =
        raw?.urgency === 'quiet' || raw?.urgency === 'urgent' ? raw.urgency : 'normal'
      return service.sendMessage(str(p, 'connectionId'), from, kind, str(p, 'text'), {
        ...(replyTo ? { replyTo } : {}),
        urgency,
      })
    },

    [RPC_ENDPOINTS.relayCapabilities]: () => service.relayCapabilities(),

    // 调试：直接往某个会话投递，验证「A 说话 B 能感知」的最后一跳
    [RPC_ENDPOINTS.debugDeliver]: async (p) => {
      const raw = p as { urgency?: unknown; form?: unknown } | null
      // form 决定接收端怎么判断这条消息：mirror=信息，handoff=派活。
      // 默认 handoff —— 显式调用这个端点的人，本意就是"要对方处理"。
      const form = raw?.form === 'mirror' ? 'mirror' : 'handoff'
      const urgency =
        raw?.urgency === 'quiet' || raw?.urgency === 'urgent' ? raw.urgency : 'normal'
      return service.deliverToSession(str(p, 'sessionId'), str(p, 'text'), urgency, form)
    },

    [RPC_ENDPOINTS.listWhitelist]: (p) =>
      service.listWhitelistedMethods(str(p, 'connectionId')),

    [RPC_ENDPOINTS.listSessions]: () => service.listSessions(),
  }
}

// ─── 信任栅栏（对齐 DSH 的 api-request-trust 语义） ───

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'
}

/** 看起来像主机名（含点、有字母 ✓）—— 用来从**本机状态文件**里挑出主机名，不靠猜字段名 ✓。 */
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

/**
 * 从一个任意 JSON 值里**挖出所有像主机名的字符串** ✓。
 *
 * 为什么"挖"而不是读固定字段 ✗：`~/.dsh/tailscale.json` 的字段形状不属于我们的协议 ✓
 * —— 写死 `data.hostname` 等某个猜测字段，DSH 换个拼法就静默失效 ✗。
 * ⇒ 递归收集 ✓：裸主机名 ✓ / URL（`https://x.ts.net/…` ✓）都能认 ✓，全数字的（`1.0.0` ✗）不算 ✓。
 */
function hostnamesIn(value: unknown, depth = 0): string[] {
  if (depth > 5) return []
  if (typeof value === 'string') {
    const s = value.trim()
    if (s === '') return []
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      try {
        const u = new URL(s)
        const h = u.hostname.replace(/\.$/, '').toLowerCase()
        return HOSTNAME_RE.test(h) && /[a-z]/.test(h) ? [h] : []
      } catch {
        return []
      }
    }
    const h = s.replace(/\.$/, '').toLowerCase()
    return HOSTNAME_RE.test(h) && /[a-z]/.test(h) ? [h] : []
  }
  if (Array.isArray(value)) return value.flatMap((v) => hostnamesIn(v, depth + 1))
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).flatMap((v) => hostnamesIn(v, depth + 1))
  }
  return []
}

/**
 * **除 loopback 之外，还可信的 Host 名**（issue #1：Tailscale 下 403）✓
 *
 * ## 背景
 *
 * 原来的围栏只认 loopback 四个名字 ✗ —— 而 DSH 可以**通过 Tailscale 的 HTTPS 域名**打开 ✓
 * （profile 把发布名写在 `~/.dsh/tailscale.json` ✓）。那时页面同源请求的 Host 就是那个域名 ✗
 * ⇒ 一律 403 ✓ ⇒ 面板在 Tailscale 下打不开 ✓。
 *
 * ## 来源必须是**本机状态**，而不是请求头 ✓
 *
 *   · `$DSH_HOME/tailscale.json` —— DSH 自己发布的 Tailscale 名 ✓
 *   · `$DSH_HOME/connection-cards/trusted-hosts.json` —— 用户显式白名单 ✓（数组，或 `{ hosts: [...] }` ✓）
 *
 * ⚠️ **绝不能**"信任请求里的 Host 因为它是同源的" ✗ —— 那正是 DNS rebinding 要防的 ✓
 * （攻击者的域名解析到 127.0.0.1 ⇒ Host 就是攻击者的域名 ✗）。
 * 这里放行的只是**用户自己机器上已有的名字** ✓。
 */
export function readTrustedHostnames(dshHome: string): string[] {
  const out = new Set<string>()
  try {
    const raw = JSON.parse(readFileSync(join(dshHome, 'tailscale.json'), 'utf8')) as unknown
    for (const h of hostnamesIn(raw)) out.add(h)
  } catch {
    /* 没有这个文件 / 读不了 ⇒ 就只是 Loopback ✓（行为回到修复前 ✓） */
  }
  try {
    const raw = JSON.parse(
      readFileSync(join(dshHome, 'connection-cards', 'trusted-hosts.json'), 'utf8'),
    ) as unknown
    const arr = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { hosts?: unknown }).hosts)
        ? (raw as { hosts: unknown[] }).hosts
        : []
    for (const h of arr) {
      if (typeof h === 'string' && h.trim() !== '') out.add(h.trim().replace(/\.$/, '').toLowerCase())
    }
  } catch {
    /* 同上 ✓ */
  }
  return [...out]
}

/** 小缓存：RPC 调用可能很密 ✓，不必每请求读两次文件 ✗。10 秒过期 ✓。 */
let trustedCache: { key: string; at: number; hosts: string[] } | undefined

export function trustedHostnames(dshHome: string): string[] {
  const now = Date.now()
  if (trustedCache && trustedCache.key === dshHome && now - trustedCache.at < 10_000) {
    return trustedCache.hosts
  }
  const hosts = readTrustedHostnames(dshHome)
  trustedCache = { key: dshHome, at: now, hosts }
  return hosts
}

/** 信任判定的输入（只取我们看的那三个头 ✓）—— 纯函数，可测 ✓。 */
export interface TrustHeaders {
  host?: string
  origin?: string
  'sec-fetch-site'?: string
}

/**
 * 纯函数版的信任判定 ✓（导出供测试 ✓）。
 *
 * 规则（顺序不变 ✓，只是 Host 的允许集合扩大了 ✓）：
 *   1. 必须有 Host ✓
 *   2. Host 的 hostname ∈ loopback ∪ extraHosts ✓
 *   3. `sec-fetch-site: cross-site` ⇒ 拒绝 ✓
 *   4. 有 Origin ⇒ 必须与 Host **同源**（`URL.host` 相同 ✓）
 */
export function isTrustedRequest(headers: TrustHeaders, extraHosts: readonly string[] = []): boolean {
  const host = headers.host
  if (typeof host !== 'string' || host === '') return false

  let hostUrl: URL
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  const h = hostUrl.hostname.toLowerCase()
  if (!isLoopbackHostname(h) && !extraHosts.includes(h)) return false

  if (headers['sec-fetch-site'] === 'cross-site') return false

  const origin = headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/**
 * 只接受**本机或本机已发布的域名**来源的请求。
 * 对齐 DSH：Host 必须是 loopback 或本机 Tailscale 名；拒绝跨站标记；Origin 若存在必须与 Host 同源。
 * 诚实说明：这是反 DNS-rebinding / 反跨站的护栏，不是认证层。
 */
function isTrusted(req: IncomingMessage): boolean {
  const raw = req.headers as Record<string, string | string[] | undefined>
  const one = (v: string | string[] | undefined): string | undefined =>
    Array.isArray(v) ? v[0] : v
  return isTrustedRequest(
    {
      host: one(raw.host),
      origin: one(raw.origin),
      'sec-fetch-site': one(raw['sec-fetch-site']),
    },
    trustedHostnames(dshHomeDir()),
  )
}

// ─── HTTP 辅助 ───

async function readJsonBody(req: IncomingMessage, limitBytes = 1_000_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/** 从请求 URL 中取出通道相对的端点；不合法返回 undefined。 */
function endpointFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined
  const pathname = url.split('?', 1)[0]
  if (!pathname.startsWith(`${RPC_CHANNEL}/`)) return undefined
  const endpoint = pathname.slice(RPC_CHANNEL.length + 1)
  const segments = endpoint.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..' || !ENDPOINT_SEGMENT.test(s))) {
    return undefined
  }
  return endpoint
}

export interface RpcBridgeOptions {
  /** 日志（缺省 console）。 */
  logger?: { info?(msg: string): void; warn?(msg: string): void }
  /** 审计/诊断落盘（可选）。 */
  audit?(msg: string): void
  /** 浏览器半的诊断上报落盘（可选）。 */
  clientLog?(msg: string): void
}

/**
 * 在 webServer 上注册 RPC 路由。
 *
 * 需要调用方 ctx 已注入 `webServer`；否则返回 undefined。
 *
 * @returns 注销函数；webServer 不可用时返回 undefined。
 */
export function registerRpcBridge(
  ctx: Context,
  service: ConnectionCardHostService,
  options: RpcBridgeOptions = {},
): (() => void) | undefined {
  const logger = options.logger ?? console
  const audit = options.audit ?? (() => {})

  const webServer = safeCtxGet<{ register(route: unknown): () => void }>(ctx, 'webServer')
  const canRegister = typeof webServer?.register === 'function'
  audit(`bridge: ctx.webServer=${canRegister ? 'ready' : 'absent'}`)

  if (!canRegister || !webServer) {
    logger.warn?.('[connection-card-host] ctx.webServer 不可用；浏览器端将无法访问宿主服务')
    return undefined
  }

  const endpoints = buildEndpoints(service, options.clientLog)

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isTrusted(req)) {
      /**
       * 拒绝文案要说清"**下一步该做什么**" ✓ —— 以前只写"仅接受本机同源请求" ✗：
       * 通过 Tailscale 域名打开的人看到这句，会以为"只能在本机用" ✓
       * （而其实**本机已发布的域名**是允许的 ✓，issue #1 就是这个误会 ✓）。
       */
      sendJson(
        res,
        403,
        fail(
          '来源不受信任（仅接受 localhost / 127.0.0.1，或本机已发布的 Tailscale 域名，且必须同源）',
        ),
      )
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, fail('仅支持 POST'))
      return
    }

    const mediaType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType !== 'application/json') {
      sendJson(res, 415, fail('content-type 必须为 application/json'))
      return
    }

    const endpoint = endpointFromUrl(req.url)
    if (endpoint === undefined) {
      sendJson(res, 404, fail('未知端点'))
      return
    }

    let envelope: { rpcId?: unknown; method?: unknown; payload?: unknown }
    try {
      const parsed = await readJsonBody(req)
      if (!parsed || typeof parsed !== 'object') throw new Error('body 不是对象')
      envelope = parsed as typeof envelope
    } catch (e) {
      sendJson(res, 400, fail(`请求体解析失败: ${e instanceof Error ? e.message : String(e)}`))
      return
    }

    const rpcId = typeof envelope.rpcId === 'string' ? envelope.rpcId : ''
    if (!rpcId) {
      sendJson(res, 400, fail('缺少 rpcId'))
      return
    }
    if (envelope.method !== undefined && envelope.method !== endpoint) {
      sendJson(res, 400, { type: 'server-response', rpcId, result: fail('method 与端点不一致') })
      return
    }

    const fn = endpoints[endpoint]
    if (!fn) {
      sendJson(res, 200, {
        type: 'server-response',
        rpcId,
        result: fail(`未知端点: ${endpoint}`),
      })
      return
    }

    let result: RpcResult<unknown>
    try {
      result = ok(await fn(envelope.payload))
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      logger.warn?.(`[connection-card-host] ${endpoint} 失败: ${message}`)
      result = fail(message)
    }

    sendJson(res, 200, { type: 'server-response', rpcId, result })
  }

  try {
    const dispose = webServer.register({
      kind: 'prefix',
      path: RPC_CHANNEL,
      handler,
    })
    audit(`bridge: 路由已注册 ${RPC_CHANNEL}（${Object.keys(endpoints).length} 个端点）`)
    logger.info?.(`[connection-card-host] RPC 路由已注册: ${RPC_CHANNEL}`)
    return dispose
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    // 热重载时旧路由可能尚未释放；duplicate 视为已就绪（幂等）
    if (message.includes('duplicate')) {
      audit(`bridge: 路由已存在，跳过重复注册 ${RPC_CHANNEL}`)
      return undefined
    }
    audit(`bridge: 注册失败 ${message}`)
    logger.warn?.(`[connection-card-host] RPC 路由注册失败: ${message}`)
    return undefined
  }
}
