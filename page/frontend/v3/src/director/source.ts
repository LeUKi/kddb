// 导播台从哪拿整局（docs/V3_ITEMS.md §26）：先不带票据要；进行中的局游戏站说要票据，就向打开这一页的
// 游戏页要（postMessage，只认同源），票据不进地址。进行中再接游戏原有的推送，每来一格往后加；
// 序号接不上、断了、局结束了，就重新要一份整局。不轮询。
import { liveMessages } from '../live'
import type { LiveCard, LiveCell, LiveRaise, PublicCard } from '../types'
import type { Replay, ReplayCard } from './data'

declare const __API_BASE__: string
/** 游戏站的接口（用到时才算：测试里没有 window） */
const base = () => new URL(__API_BASE__, window.location.href)

/** 进行中的局要票据；site 是红包站在哪（打开红包页用） */
export class NeedTicket extends Error {
  constructor(readonly site: string | null) {
    super('need ticket')
  }
}

/** 向打开这一页的游戏页要这一局的票据；没有游戏页、它不答，就是 null。 */
export function askTicket(hongbao: string): Promise<string | null> {
  const opener = window.opener as Window | null
  if (!opener) return Promise.resolve(null)
  return new Promise(resolve => {
    const done = (ticket: string | null) => {
      window.removeEventListener('message', listen)
      clearTimeout(timer)
      resolve(ticket)
    }
    const listen = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; hb?: unknown; ticket?: unknown } | null
      if (event.origin !== window.location.origin || event.source !== opener || data?.type !== 'kddb-ticket' || data.hb !== hongbao) return
      done(typeof data.ticket === 'string' ? data.ticket : null)
    }
    window.addEventListener('message', listen)
    const timer = setTimeout(() => done(null), 8000)
    try {
      opener.postMessage({ type: 'kddb-director-ticket', hb: hongbao }, window.location.origin)
    } catch {
      done(null)
    }
  })
}

/** 要一份整局：结束了的不用票据（边缘缓存里有）；进行中的给票据，没有票据就抛 NeedTicket。 */
export async function loadReplay(hongbao: string, ticket: string | null): Promise<Replay> {
  const url = new URL('replay', base())
  url.searchParams.set('hb', hongbao)
  const response = await fetch(url, ticket ? { headers: { Authorization: `Ticket ${ticket}` } } : {})
  const site = response.headers.get('x-hb-origin')
  if (response.status === 401) throw new NeedTicket(site)
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string } | null
    throw new Error(body?.message ?? `游戏站暂时读不到（${response.status}）`)
  }
  const replay = await response.json() as Replay
  if (site) replay.site = site
  return replay
}

/** 推送里长出来的卡，换成导播台要的样子。 */
function cardFrom(card: PublicCard, born: number): ReplayCard {
  return {
    id: card.id, x: card.x, y: card.y, size: card.size, born,
    ...(card.kind ? { kind: card.kind } : {}), ...(card.shop ? { shop: card.shop } : {}), ...(card.fixed ? { fixed: card.fixed } : {}),
    ...(card.rails ? { rails: card.rails } : {}), ...(card.fromEye ? { fromEye: true as const } : {}),
  }
}

/**
 * 推送来的一格放进整局（原地改）。返回 'ok' 放上了、'gap' 序号接不上（要重新要一份整局）、'skip' 不是新的一挖。
 */
export function acceptCell(replay: Replay, message: LiveCell): 'ok' | 'gap' | 'skip' {
  const last = replay.digs.at(-1)?.s ?? 0
  if (message.seq <= last) return 'skip'
  if (message.seq !== last + 1) return 'gap'
  const { cell } = message
  replay.names[cell.uid] = cell.name
  replay.digs.push({ s: message.seq, u: cell.uid, c: message.cardId, i: message.index, k: cell.kind, t: cell.at, ...(message.text ? { x: message.text } : {}), l: message.left })
  replay.seq = message.seq
  replay.left = message.left
  replay.stats = message.stats
  if (message.newCard && !replay.cards.some(card => card.id === message.newCard!.id)) replay.cards.push(cardFrom(message.newCard, message.seq))
  const card = replay.cards.find(each => each.id === message.cardId)
  if (card) {
    if (message.torches) card.torches = message.torches
    for (const burned of message.burned ?? []) (card.burned ??= []).push([burned.index, burned.kind, cell.at])
    if (message.closed && card.closedAt === undefined) card.closedAt = message.wokeBy?.at ?? cell.at
  }
  // 能加注的红包奖池分完了还可能接着挖（§30），等红包结束才算结束
  if (message.over && !replay.raises) replay.over = true
  return 'ok'
}

/** 整局没读到：攒着的推送先接在手上这份后面，接不上的退回来，留着等下一次读。 */
export function acceptHeld(replay: Replay, held: LiveCell[]) {
  return held.filter(message => acceptCell(replay, message) === 'gap')
}

/** 推送来的一笔加注（§30）：记下，奖池变大。 */
export function acceptRaise(replay: Replay, message: LiveRaise) {
  replay.raises = [...(replay.raises ?? []), { s: message.seq, name: message.name, amount: message.amount, at: message.at }]
  replay.pool = message.pool
  replay.left = message.left
}

/** 推送来的整张卡（插了火把、开了宝库）：换上它的火把。返回变没变。 */
export function acceptCard(replay: Replay, message: LiveCard) {
  const card = replay.cards.find(each => each.id === message.card.id)
  if (!card) return false
  card.torches = message.card.torches ?? []
  if (message.left !== undefined) replay.left = message.left
  return true
}

/**
 * 接游戏原有的推送（第 2 版，只有变了的那一格）。断了按 2、4、8…最多 30 秒重连；票据过期（连不上）时
 * onClosed 让页面再要一张。返回关掉的函数。
 */
export function connectLive(hongbao: string, ticket: () => string | null, on: { cell: (message: LiveCell) => void; card: (message: LiveCard) => void; raise: (message: LiveRaise) => void; open: () => void; lost: () => void }) {
  let socket: WebSocket | null = null
  let stopped = false
  let wait = 2000
  let timer = 0
  const open = () => {
    const current = ticket()
    if (stopped || !current) return
    const url = new URL('live', base())
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('hb', hongbao)
    url.searchParams.set('ticket', current)
    url.searchParams.set('v', '2')
    socket = new WebSocket(url)
    socket.onopen = () => {
      wait = 2000
      on.open()
    }
    socket.onmessage = event => {
      if (typeof event.data !== 'string') return
      for (const message of liveMessages(event.data)) {
        if (message.type === 'cell') on.cell(message)
        else if (message.type === 'card') on.card(message)
        else if (message.type === 'raise') on.raise(message)
      }
    }
    socket.onclose = () => {
      socket = null
      if (stopped) return
      on.lost()
      timer = window.setTimeout(open, wait)
      wait = Math.min(wait * 2, 30_000)
    }
  }
  open()
  return () => {
    stopped = true
    clearTimeout(timer)
    socket?.close()
  }
}
