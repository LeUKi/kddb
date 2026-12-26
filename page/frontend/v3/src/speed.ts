// 匿名的速度统计（docs/PERF.md §8，2026-12-27 用户同意加）：这一次打开用了多久、挖一下多久有回答。只发几个数和
// 网页是哪一版、触屏还是鼠标、脚本是不是缓存里的；不带是谁、哪个红包、票据、设备名字。离开网页时发，不进房间。

/** 一次打开最多发几回（切走一次发一回） */
const MOST = 20

/** 从小到大排第 share 处的那个；没有是 0 */
const at = (list: number[], share: number) => {
  const sorted = [...list].sort((a, b) => a - b)
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0)
}

export class Speed {
  /** 等红包站认人的时间（里面有他看弹窗、点“允许”的时间），打开用时里要能减掉 */
  private asked = 0
  private open: { all: number; ask: number } | null = null
  /** 地图画出来了，或者中间切走过（后台不画图，量出来的不算数） */
  private opened = false
  private answers: number[] = []
  private clicks: number[] = []
  private http = 0
  private slow = 0
  private lost = 0
  private sent = 0
  /** 上一次切走的时候：从那以前等到回来的，量的是他离开了多久，不算 */
  private leftAt = -1

  constructor(private readonly tell: (text: string) => void, private readonly about: () => { v: string; touch: boolean; again: boolean } | null, private readonly now = () => performance.now()) {}

  /** 红包站认人用了多久 */
  identified(ms: number) {
    if (!this.opened) this.asked += ms
  }

  /** 当前那张卡带着贴图画出来了：now 是打开网页以来的毫秒 */
  ready(now: number) {
    if (this.opened) return
    this.opened = true
    this.open = { all: Math.round(now), ask: Math.round(this.asked) }
  }

  /** 这一次打开不算了：停在出错、没认出来的那一页，等他自己点“再试一次” */
  skipOpen() {
    this.opened = true
  }

  /** 挖一下：发出去到有回答；http 是没走（或者没走成）实时连接的 */
  answered(ms: number, http: boolean) {
    if (this.now() - ms < this.leftAt) return
    this.answers.push(ms)
    if (http) this.http++
  }

  /** 挖一下：点下去到翻开（里面有等间隔的时间） */
  revealed(ms: number) {
    if (this.now() - ms >= this.leftAt) this.clicks.push(ms)
  }

  /** 没等到回答，又说了一遍 */
  retried() {
    this.slow++
  }

  /** 实时连接断了一会儿还没接上 */
  dropped() {
    this.lost++
  }

  /** 离开、切走：有新的就发一回 */
  flush() {
    const open = this.open
    this.opened = true
    this.leftAt = this.now()
    // 一下都没挖成、只有重说和断线的也发：最糟的那些不能漏
    const dug = this.answers.length > 0 || this.slow > 0 || this.lost > 0
    if ((!open && !dug) || this.sent >= MOST) return
    const about = this.about()
    if (!about) return
    this.sent++
    this.tell(JSON.stringify({
      ...about,
      ...(open ? { open } : {}),
      ...(!dug ? {} : {
        dig: {
          n: this.answers.length, mid: at(this.answers, 0.5), slow: at(this.answers, 0.9), click: at(this.clicks, 0.5),
          http: this.http, again: this.slow, lost: this.lost,
        },
      }),
    }))
    this.open = null
    this.answers = []
    this.clicks = []
    this.http = this.slow = this.lost = 0
  }
}

declare const __API_BASE__: string

/** 网页是哪一版（脚本名字里的散列）；开发包里没有，不发 */
function about() {
  const script = document.querySelector<HTMLScriptElement>('script[src*="/assets/main-"]')?.src
  const v = script?.match(/\/main-([\w-]{4,16})\.js$/)?.[1]
  if (!script || !v) return null
  const loaded = performance.getEntriesByName(script)[0] as PerformanceResourceTiming | undefined
  // 不看宽度：电脑上网页也开在一个手机宽的弹窗里
  return { v, touch: window.matchMedia('(pointer: coarse)').matches, again: loaded?.transferSize === 0 }
}

export const speed = new Speed(text => { navigator.sendBeacon?.(new URL(`${__API_BASE__}speed`, window.location.href), text) }, about)

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  // 在后台打开的：等他切过来才画，这一次打开不算
  if (document.visibilityState === 'hidden') speed.flush()
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') speed.flush() })
  globalThis.addEventListener?.('pagehide', () => speed.flush())
}
