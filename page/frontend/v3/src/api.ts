import { liveMessages } from './live'
import { RoundTrips } from './pace'
import { speed } from './speed'
import type { DigResult, Good, Live, LivePool, LiveStep, Me, Peek, Prize, PublicCard, Shape, State, Summary } from './types'

declare const __API_BASE__: string

/** 游戏站的接口：线上同源 /v3/api/，开发包里是本机的 wrangler dev。 */
const BASE = new URL(__API_BASE__, window.location.href)

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

/** 游戏站的票据管 2 小时（game/worker/auth.mjs TICKET_TTL_MS）：用了这么久的，实时连接重连前先换一张。 */
const TICKET_FRESH_MS = 110 * 60_000
/** 实时连接上办一件事最多等这么久，等不到就拿同一把钥匙走 HTTP 再说一遍（游戏站只办一次）。 */
export const ANSWER_WAIT_MS = 4000
/** 补漏可能带回整局（几千格的压缩后几十 KB），慢网上要下好几秒：多等一会儿再当连接不通。 */
export const SINCE_WAIT_MS = 15_000
/** 连上以后这么久一声没有（以前的游戏站）：照旧自己去补漏，办事走 HTTP。 */
export const READY_WAIT_MS = 2500
/** 说过 hi、还没说“可以办事了”：漏的正在路上，最多等这么久再自己去补漏。 */
export const READY_LONG_MS = 20_000
/** 闲了这么久才断的，是中间的代理掐断的：以后的连接发心跳（平台自动回，不叫醒房间）。 */
const IDLE_CUT_MS = 60_000
const LIVE_BEAT_MS = 50_000
/**
 * 走 HTTP 办一件事，每一遍最多等多久；没等到回答就隔一下再说一遍（带同一把钥匙，游戏站只办一次）。以前不设，
 * 网断了一直等到浏览器放弃，这段时间一格都挖不了。会带整局的（hello、state、since）不设：慢网上大局要下很久。
 */
export const TRY_MS = [5000, 5000, 8000]
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
/** 网页带来的 nonce 管两分钟（auth.mjs NONCE_TTL_MS），打开这么久以后就不用它了 */
const PAGE_NONCE_FRESH_MS = 90_000
/** 断了这么久还没接上才说（发版、换网络多半一两秒就接上了） */
export const LOST_AFTER_MS = 4000
/** 重连前认人失败，过这么久再试（不频繁去问红包站）。 */
const REHELLO_MS = 5 * 60_000

/**
 * 认人（docs/V3_MAP.md §4）：要一个 nonce → hb.identity → /hello 换游戏站的票据。
 * 之后的请求都带票据；票据过期（401）时再走一遍，不会再问他。
 */
export class GameApi {
  ticket: string | null = null
  /** 这张票据什么时候拿到的（本机时间） */
  ticketAt = 0
  uid: number | null = null

  constructor(readonly hongbao: string) {}

  url(path: string) {
    const url = new URL(path, BASE)
    url.searchParams.set('hb', this.hongbao)
    return url
  }

  /** 正在认人的那一次：两条连接一起要换票据时共用（不问两次红包站） */
  private helloing: Promise<State> | null = null

  hello(): Promise<State> {
    this.helloing ??= this.helloOnce().finally(() => {
      this.helloing = null
    })
    return this.helloing
  }

  /** 发网页时带来的 nonce（game/worker/page.mjs withPageNonce）：只用一次，快过期（两分钟）的不用。 */
  private pageNonce() {
    if (typeof document === 'undefined' || performance.now() > PAGE_NONCE_FRESH_MS) return null
    const meta = document.querySelector<HTMLMetaElement>('meta[name="kddb-nonce"]')
    meta?.remove()
    return meta?.content || null
  }

  private async helloOnce(): Promise<State> {
    const brought = this.pageNonce()
    if (brought) {
      try {
        return await this.helloWith(brought)
      } catch (error) {
        // 等他点“允许”超过两分钟、游戏站正在换版本：照旧要一个新的再来一次（不会再问他）
        if (!(error instanceof ApiError) || error.status !== 401 || !this.asked) throw error
      }
    }
    const { nonce } = await this.raw<{ nonce: string }>('GET', 'nonce')
    return this.helloWith(nonce)
  }

  /** 红包站给过令牌了（之后的 401 是游戏站说的，能换个 nonce 再来） */
  private asked = false

  private async helloWith(nonce: string): Promise<State> {
    this.asked = false
    const askedAt = performance.now()
    const identity = await hb.identity({ nonce })
    speed.identified(performance.now() - askedAt)
    if (!identity.identified) throw new ApiError(401, identity.message ?? identityWords[identity.reason] ?? '身份确认失败，稍后再试')
    this.asked = true
    const answer = await this.raw<State & { ticket: string; uid: number; keyed?: true }>('POST', 'hello', undefined, `Bearer ${identity.token}`)
    this.ticket = answer.ticket
    this.ticketAt = Date.now()
    this.uid = answer.uid
    this.keyed = answer.keyed === true
    return answer
  }

  private async raw<T>(method: 'GET' | 'POST', path: string, body?: unknown, authorization?: string, timeoutMs?: number): Promise<T> {
    const lost = () => new ApiError(0, '连不上矿洞，检查一下网络')
    const abort = timeoutMs === undefined ? null : new AbortController()
    const timer = abort ? setTimeout(() => abort.abort(), timeoutMs) : undefined
    try {
      return await this.fetchJson<T>(method, path, body, authorization, abort?.signal, lost)
    } finally {
      clearTimeout(timer)
    }
  }

  private async fetchJson<T>(method: 'GET' | 'POST', path: string, body: unknown, authorization: string | undefined, signal: AbortSignal | undefined, lost: () => ApiError): Promise<T> {
    let response: Response
    try {
      response = await fetch(this.url(path), {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(authorization ? { authorization } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(signal ? { signal } : {}),
      })
    } catch {
      throw lost()
    }
    const data = await response.json().catch(() => {
      // 回答只收到一半：当没收到（以前当成空的回答，自己的数全清掉了）
      if (response.ok) throw lost()
      return {}
    }) as T & { message?: string }
    if (!response.ok) throw new ApiError(response.status, data.message ?? '矿洞出了点问题，稍后再试')
    return data
  }

  /** 游戏站认得钥匙（hello 说的）：同一件事说两遍只办一次，没等到回答可以放心再说。以前的游戏站不认。 */
  private keyed = false
  /** 一来一回要多久（挖、用道具第一遍就有回答的那些） */
  readonly trips = new RoundTrips()
  /** 没等到回答、正要再说一遍时叫一声 */
  onSlow: (() => void) | null = null
  /** 连上过的实时连接断了一会儿还没接上（true）、又接上了（false） */
  onLost: ((lost: boolean) => void) | null = null

  /** 能办事的那条实时连接（收到 ready 以后才有）。 */
  private line: { send: (text: string) => boolean; drop: () => void } | null = null
  private askId = 0
  private waiting = new Map<number, (answer: { status: number; out: unknown } | null) => void>()

  /** 在实时连接上说一件事，等它回答；没有连接、断了、等太久是 null（不知道办没办，走 HTTP 再说一遍）。 */
  private ask(name: string, body: object, k?: string): Promise<{ status: number; out: unknown } | null> {
    const line = this.line
    if (!line) return Promise.resolve(null)
    const id = ++this.askId
    return new Promise(resolve => {
      const done = (answer: { status: number; out: unknown } | null) => {
        clearTimeout(timer)
        this.waiting.delete(id)
        resolve(answer)
      }
      // 连接看着还开着，其实已经不通了：断开重连
      const timer = setTimeout(() => {
        done(null)
        if (this.line === line) line.drop()
      }, name === 'since' ? SINCE_WAIT_MS : ANSWER_WAIT_MS)
      this.waiting.set(id, done)
      if (!line.send(JSON.stringify({ id, ...(k ? { k } : {}), do: name, in: body }))) done(null)
    })
  }

  /** 连接断了：在等回答的都不等了。 */
  private hangUp() {
    this.line = null
    for (const done of [...this.waiting.values()]) done(null)
  }

  /**
   * 办一件事：实时连接通着就在上面说，不通、没等到回答就走 HTTP，两边带同一把钥匙（游戏站只办一次）。
   * 票据到期（401）：HTTP 那边会重新认人，再把新票据告诉这条连接。
   */
  private async act<T>(name: string, body: object, method: 'GET' | 'POST' = 'POST', path = name): Promise<T> {
    const k = method === 'POST' ? newKey() : undefined
    const sentAt = performance.now()
    const asked = this.line !== null
    const answer = await this.ask(name, body, k)
    if (answer && answer.status !== 401) {
      if (method === 'POST') this.trips.add(performance.now() - sentAt)
      if (name === 'dig') speed.answered(performance.now() - sentAt, false)
      if (answer.status >= 400) throw new ApiError(answer.status, (answer.out as { message?: string } | null)?.message ?? '矿洞出了点问题，稍后再试')
      return answer.out as T
    }
    if (method === 'GET') return this.call<T>(method, path)
    if (asked && !answer) this.onSlow?.()
    // 一格只能挖一次，再说一遍不会多挖；别的要游戏站认得钥匙才敢再说（不然药水会喝两瓶）
    const out = await this.insist<T>(path, { ...body, k }, name === 'dig' || this.keyed, asked && !answer)
    if (!asked && this.tries === 1) this.trips.add(performance.now() - sentAt)
    if (name === 'dig') speed.answered(performance.now() - sentAt, true)
    if (answer) void this.ask('auth', { ticket: this.ticket })
    return out
  }

  /** 上一次 insist 说了几遍 */
  private tries = 0

  /** 走 HTTP 说到有回答为止（最多三遍，again 是 false 时只说一遍）；回答是“不行”的照旧抛出去。said：在实时连接上说过一遍了。 */
  private async insist<T>(path: string, body: object | undefined, again: boolean, said = false): Promise<T> {
    for (let tries = 1; ; tries++) {
      try {
        // 道具再说一遍走另一个地址：退回以前的游戏站没有它，回 404，不会再用一次（挖和领取说几遍都一样）
        const repeat = path === 'use' && (said || tries > 1)
        const out = await this.call<T>('POST', repeat ? `again/${path}` : path, body, again ? TRY_MS[tries - 1] : undefined)
          .catch(error => { throw repeat && error instanceof ApiError && error.status === 404 ? new ApiError(-1, '连不上矿洞，检查一下网络') : error })
        this.tries = tries
        return out
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 0 || !again || tries >= TRY_MS.length) throw error
        this.onSlow?.()
        await sleep(300 * tries)
      }
    }
  }

  /** 带票据的请求；票据过期就重新认人再来一次。 */
  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    if (!this.ticket) await this.hello()
    try {
      return await this.raw<T>(method, path, body, `Ticket ${this.ticket}`, timeoutMs)
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error
      await this.hello()
      return this.raw<T>(method, path, body, `Ticket ${this.ticket}`, timeoutMs)
    }
  }

  state() {
    return this.call<State>('GET', 'state')
  }

  /** 收益卡：自己的逐格记录和数，全场前几名。 */
  summary() {
    return this.act<Summary>('summary', {}, 'GET')
  }

  /**
   * 挖一格（v: 2：回答里的 update 是第 2 版，只有这一格）。没挖成时带着那张卡现在的样子；
   * blocked 是挖完以后为什么不能再挖（能挖时 null，不算间隔）。
   */
  dig(cardId: number, index: number) {
    return this.act<
      | { ok: true; result: DigResult; me: Me; claimNow: boolean; update: LiveStep; blocked?: string | null }
      // 上一遍已经办成、游戏站又重启过：没有结果，按序号补一次就看得到
      | { ok: true; again: true; result?: undefined; me: Me; claimNow: boolean; blocked?: string | null }
      | { ok: false; message: string; me: Me; card?: PublicCard; blocked?: string | null }
    >('dig', { cardId, index, v: 2 })
  }

  /**
   * 用道具（docs/V3_ITEMS.md §4）。附魔镐挖开的格子在 updates 里（一格一条，第 2 版）、每格的结果
   * 在 results 里；望远镜、藏宝图看到的在 peek 里；火把、宝库变了的那张卡在 card 里。没用成时
   * 带着那张卡现在的样子。
   */
  use(body: { item: string; cardId?: number; index?: number; choice?: Shape }) {
    return this.act<
      | {
        ok: true; again?: true; me: Me; blocked?: string | null; text?: string; claimNow?: boolean; left?: number
        updates?: LiveStep[]; results?: DigResult[]; peek?: Peek; card?: PublicCard
        reward?: { kind: 'small' | 'diamond' | 'table' | 'shield'; amount: number }
        /** 打火石没点着（那一格不是 TNT，docs/V3_ITEMS.md §28）：哪一格 */
        miss?: true; cardId?: number; index?: number
        /** 和流浪商人成交的一笔（made：煤炭和木棍做成了几个火把） */
        trade?: { give: [Good, number]; get: [Good, number]; left: number; made?: number }
        /** 买下的刮刮卡里是什么（amount：5 份小奖是多少钱；full：盾牌带满了，转成了一份小奖） */
        prize?: { kind: Prize; count: number; good?: Good; amount?: number; made?: number; full?: true }
      }
      | { ok: false; message: string; me: Me; card?: PublicCard; blocked?: string | null }
    >('use', body)
  }

  /** 苦力怕倒数完了：游戏站核对时间，扣掉手上的 20%（lost 是扣了多少）。 */
  creeper() {
    return this.act<{ ok: true; me: Me; lost: number; left?: number } | { ok: false; message: string; me: Me }>('creeper', {})
  }

  /** 手上到第 seq 条，后面漏了：游戏站给漏的那几条，或者（太多、刚重启）给整局。 */
  since(seq: number) {
    return this.act<{ messages: Live[] } | { state: State }>('since', { seq }, 'GET', `since?seq=${seq}`)
  }

  /** 红包页上的奖池变大了（有人加注）：请游戏站重新读一次红包信息，回现在的奖池（docs/V3_ITEMS.md §30）。 */
  raised() {
    return this.call<LivePool>('POST', 'raised')
  }

  /** 领取照旧走 HTTP；凭证签一次就存下，再要还是同一张，没等到回答可以再要。 */
  claim() {
    return this.insist<
      | { ok: true; voucher: string; points: number; me: Me }
      | { ok: false; message: string; me: Me }
    >('claim', undefined, true)
  }

  /**
   * 实时推送：断了就退避重连，连上时 onOpen（网页借机按序号补上断开时漏的）。票据快过期了（页面开着
   * 快 2 小时，比如游戏站发版时连接断了）先重新认人换一张：以前拿着过期票据每 30 秒重连一次，一直 401，
   * 要等自己挖一下才好（2026-11-11 生产上看到 3 个人这样）。认人失败（不在红包页、没登录）5 分钟后再试。
   */
  live(onMessage: (message: Live) => void, catchUp: () => void, { seq, onState }: { seq?: () => number | null; onState?: (state: State) => void } = {}) {
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    let lostTimer: ReturnType<typeof setTimeout> | undefined
    const found = () => {
      clearTimeout(lostTimer)
      lostTimer = undefined
      this.onLost?.(false)
    }
    const line = {
      send: (text: string) => conn.send(text),
      drop: () => {
        this.hangUp()
        conn.drop()
      },
    }
    let opened = false
    let stopped = false
    // rpc=1：这条连接上还要办事；seq：手上到第几条，漏的由房间直接发下来（连上以后不用再问一次）
    const conn = this.socket('live', () => {
      const at = seq?.()
      return { v: '2', rpc: '1', ...(at === null || at === undefined ? {} : { seq: String(at) }) }
    }, text => {
      if (text.startsWith('{"re":')) {
        const answer = JSON.parse(text) as { re: number; status: number; out: unknown }
        this.waiting.get(answer.re)?.(answer)
        return
      }
      for (const message of liveMessages(text)) {
        const { type } = message as { type: string }
        if (type === 'hi') {
          // 房间在了、正在读漏的那些：慢网上要下好几秒，别急着自己再要一份整局
          this.keyed = true
          clearTimeout(readyTimer)
          readyTimer = setTimeout(catchUp, READY_LONG_MS)
        } else if (type === 'state') onState?.((message as unknown as { state: State }).state)
        else if (type === 'ready') {
          clearTimeout(readyTimer)
          this.line = line
          this.keyed = true
          // 换了一条路：以前量的来回（HTTP 的）不算数了
          this.trips.clear()
          if ((message as unknown as { behind?: true }).behind || !seq || seq() === null) catchUp()
        } else onMessage(message)
      }
    }, () => {
      opened = true
      found()
      clearTimeout(readyTimer)
      readyTimer = setTimeout(() => {
        // 不会在连接上办事的游戏站（退回以前那一版了）：它不认钥匙，道具别再说第二遍
        this.keyed = false
        catchUp()
      }, READY_WAIT_MS)
    }, () => {
      clearTimeout(readyTimer)
      this.hangUp()
      // 从来没连上过的（网络不让用 WebSocket）不说：他一直走 HTTP，挖得好好的
      if (opened && !stopped) lostTimer ??= setTimeout(() => this.onLost?.(true), LOST_AFTER_MS)
    }, 0, true)
    return () => {
      stopped = true
      found()
      clearTimeout(readyTimer)
      this.hangUp()
      conn.close()
    }
  }

  /**
   * 在场（docs/V3_ITEMS.md §20）：指针、谁在看、表情走另一个房间，和挖格子的推送分开。25 秒一次心跳
   * （游戏站的平台自动回，不叫醒房间），90 秒没有心跳的算走了。send 在没连上时返回 false。
   */
  presence(onText: (text: string) => void, onOpen: () => void, onClose: () => void) {
    return this.socket('presence', () => ({}), onText, onOpen, onClose, HEARTBEAT_MS)
  }

  /**
   * 一条实时连接：断了退避重连；票据旧了先换；可以带心跳。learn：平时不发心跳，闲着的时候被掐断过才发
   * （2026-12 生产上十来个标签页每 3 分钟断一次、重连一次，占了四成多的重连）。
   */
  private socket(path: string, params: () => Record<string, string>, onText: (text: string) => void, onOpen: () => void, onClose?: () => void, heartbeat = 0, learn = false) {
    let socket: WebSocket | null = null
    let closed = false
    let delay = 1000
    let timer: ReturnType<typeof setTimeout> | undefined
    let beat: ReturnType<typeof setInterval> | undefined
    /** 正等着重连、可以提前（认人失败在等 5 分钟的不行：每认一次，红包站可能就再问他一次） */
    let eager = false
    /** 平台回过心跳：之后发了没回音就是断了（以前的游戏站在这条连接上不回） */
    let ponged = false
    let silent = false
    const retry = (after = Math.round(delay * (0.5 + Math.random() / 2)), early = true) => {
      eager = early
      // 游戏站发版时大家一起断：重连错开，不挤在同一秒
      timer = setTimeout(() => void open(), after)
      delay = Math.min(delay * 2, 30_000)
    }
    /** 网络恢复、回到前台：正等着重连的马上连，不等退避（最多 30 秒）数完 */
    const wake = () => {
      if (closed || !eager || globalThis.document?.visibilityState === 'hidden') return
      clearTimeout(timer)
      delay = 1000
      void open()
    }
    globalThis.addEventListener?.('online', wake)
    globalThis.document?.addEventListener?.('visibilitychange', wake)
    const open = async () => {
      eager = false
      if (closed) return
      if (!this.ticket || Date.now() - this.ticketAt > TICKET_FRESH_MS) {
        try {
          await this.hello()
        } catch (error) {
          // 只是网络不通、游戏站出错：照常退避；认不出人才等 5 分钟
          if (error instanceof ApiError && error.status !== 401 && error.status !== 403) return retry()
          return retry(REHELLO_MS, false)
        }
        if (closed) return
      }
      const ticket = this.ticket
      if (!ticket) return retry(REHELLO_MS, false)
      const url = this.url(path)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('ticket', ticket)
      for (const [key, value] of Object.entries(params())) url.searchParams.set(key, value)
      const current = new WebSocket(url)
      socket = current
      let heardAt = Infinity
      /** 断了（浏览器说的，或者心跳没回音）：不等关完，马上按断了算 */
      const gone = () => {
        if (socket !== current) return
        socket = null
        clearInterval(beat)
        if (learn && !heartbeat && Date.now() - heardAt >= IDLE_CUT_MS) heartbeat = LIVE_BEAT_MS
        onClose?.()
        if (!closed) retry()
      }
      drop = () => {
        current.close()
        gone()
      }
      current.onopen = () => {
        heardAt = Date.now()
        delay = 1000
        silent = false
        // 每条连接各看各的：游戏站可能退回了不回心跳的那一版
        ponged = false
        if (heartbeat) beat = setInterval(() => {
          if (ponged && silent) return drop()
          silent = true
          current.send('ping')
        }, heartbeat)
        onOpen()
      }
      current.onmessage = event => {
        heardAt = Date.now()
        silent = false
        const text = String(event.data)
        if (text === 'pong') ponged = true
        else onText(text)
      }
      current.onclose = gone
    }
    /** 不通了：断开，照常重连 */
    let drop = () => {}
    void open()
    return {
      send: (text: string) => {
        if (socket?.readyState !== 1) return false
        socket.send(text)
        return true
      },
      drop: () => drop(),
      close: () => {
        closed = true
        globalThis.removeEventListener?.('online', wake)
        globalThis.document?.removeEventListener?.('visibilitychange', wake)
        clearTimeout(timer)
        clearInterval(beat)
        socket?.close()
      },
    }
  }
}

/** 一件事的钥匙（随机 16 字节）：同一件事走两条路说两遍，游戏站只办一次。 */
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

/** 在场那条连接的心跳。 */
const HEARTBEAT_MS = 25_000

const identityWords: Record<string, string> = {
  login: '登录以后才能挖',
  denied: '需要允许矿洞夺宝确认你的身份，才能记录奖励',
  away: '回到红包页再试一次',
  busy: '红包页正忙，稍后再试',
  unavailable: '暂时无法确认身份，稍后再试',
  error: '身份确认失败，稍后再试',
}
