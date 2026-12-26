// 导播台（docs/V3_ITEMS.md §26）的数据：游戏站 GET /v3/api/replay 给的整局（game/worker/replay.mjs），
// 和按时间轴上第几挖拼出来的地图、精彩、玩家、下载的文件。纯函数，页面和测试共用。
import { finishedOf } from '../live'
import type { Biome, Kind, PublicCard, PublicShop, RailShape, Rules, Stats, Torch } from '../types'
import { KIND_NAMES } from '../types'

/** 一挖：s 序号、u 谁、c 卡、i 格、k 挖出什么、t 时刻、v 道具、x 动态里那句话、l 挖完奖池还剩多少（新局才有）；结束后 a 加减多少、p 挖完手上多少、b 盾牌挡住了 */
export interface ReplayDig { s: number; u: number; c: number; i: number; k: Kind; t: number; v?: string; x?: string; l?: number; a?: number; p?: number; b?: 1 }
export interface ReplayCard {
  id: number; x: number; y: number; size: PublicCard['size']; kind?: Biome | 'shop'
  /** 流浪商人的摊子（docs/V3_ITEMS.md §28）：现在还剩多少（不随时间轴变）；结束后刮刮乐带每张里是什么 */
  shop?: PublicShop
  fixed?: PublicCard['fixed']; rails?: Record<string, RailShape>; fromEye?: true
  /** 第几挖长出来的（第一张是 0） */
  born: number
  /** 岩浆吞掉的格子：[格, 原来是什么, 时刻] */
  burned?: [number, Kind, number][]
  /** 监守者什么时候关了这张卡 */
  closedAt?: number
  /** 火把（大家都看得见）；t 是什么时候插的，没有的只在最新一挖画 */
  torches?: Torch[]
  /** 结束后才有：每一格是什么 */
  deck?: Kind[]
}
/** 一笔加注（§30）：加在第几挖之后（0 是第一挖以前）、谁（空着是不知道）、多少、什么时候 */
export interface ReplayRaise { s: number; name: string; amount: number; at: number }
export interface Replay {
  v: 1; over: boolean; seq: number; rules: Rules; pool: number; left: number
  openedAt: number; deadlineAt: number | null; stats: Stats
  names: Record<string, string>; cards: ReplayCard[]; digs: ReplayDig[]; seed?: string
  /** 能加注的红包才有（没人加过是空的）：进行中奖池分完了也不算结束。pool 是加完的 */
  raises?: ReplayRaise[]
  /** 红包站在哪（游戏站回答的 x-hb-origin，页面自己放进来；拼“红包页”的链接） */
  site?: string
}

/** 格子的名字，和游戏里一样：行是字母、列是数字（A1 在左上角） */
export const coordinate = (index: number, size: number) => `${String.fromCharCode(65 + Math.floor(index / size))}${(index % size) + 1}`

/** 炸了：TNT、末影水晶，盾牌挡住的不算 */
export const boomed = (dig: ReplayDig) => (dig.k === 'tnt' || dig.k === 'crystal') && !blockedOf(dig)
export function blockedOf(dig: ReplayDig) {
  if (dig.b) return true
  return dig.x ? dig.x.startsWith('用盾牌挡住') : false
}
/** 大奖：钻石，或附魔金苹果让奖励翻倍（动态那句话，或结束后按加减多少看出来） */
export function bigOf(dig: ReplayDig) {
  if (dig.k === 'diamond') return true
  if (dig.k !== 'apple') return false
  if (dig.x) return dig.x.includes('翻倍')
  return dig.a !== undefined && dig.p !== undefined && dig.a > 0 && dig.p - dig.a > 0
}

/** 动态里那句话：新局记了原话；以前的局按挖出什么写（结束后看得出盾牌挡住、苹果翻倍）。 */
export function textOf(dig: ReplayDig) {
  if (dig.x) return dig.x
  const blocked = blockedOf(dig)
  switch (dig.k) {
    case 'emerald': return '挖到了绿宝石'
    case 'diamond': return '挖到了钻石大奖'
    case 'apple': return bigOf(dig) ? '附魔金苹果让奖励翻倍' : '挖到了附魔金苹果'
    case 'totem': return '挖到了双铁镐'
    case 'tnt': return blocked ? '用盾牌挡住了 TNT' : '踩中了 TNT'
    case 'crystal': return blocked ? '用盾牌挡住了末影水晶' : '引爆了末影水晶'
    case 'cobweb': return '被蜘蛛网缠住了'
    case 'spawner': return '挖开了刷怪笼，中毒了'
    case 'minecart': return '打开了箱子矿车'
    case 'spyglass': case 'map': case 'potion': case 'key': case 'ender': return `捡到了${KIND_NAMES[dig.k]}`
    default: return `挖到了${KIND_NAMES[dig.k]}`
  }
}

/** 每一挖之后加注了多少（0 是第一挖以前） */
function raisedAfter(replay: Replay) {
  const after = new Map<number, number>()
  for (const raise of replay.raises ?? []) after.set(raise.s, (after.get(raise.s) ?? 0) + raise.amount)
  return after
}

/** 开局时的奖池：减掉后来加注的 */
export const openingPool = (replay: Replay) => (replay.raises ?? []).reduce((pool, raise) => (raise.s > 0 ? pool - raise.amount : pool), replay.pool)

/** 动态里的一条：一挖，或者一笔加注 */
export type FeedEntry = { dig: ReplayDig; raise?: undefined } | { raise: ReplayRaise; dig?: undefined }

/** 动态：从第 n 挖往回取最近的几条，加注插在它后面那一挖之前（同一挖之后的几笔，后加的在上） */
export function feedAt(replay: Replay, n: number, max: number): FeedEntry[] {
  const out: FeedEntry[] = []
  const raises = replay.raises ?? []
  const seq = replay.digs[n - 1]?.s ?? 0
  let at = raises.length - 1
  while (at >= 0 && raises[at].s > seq) at -= 1
  for (let i = n - 1; out.length < max; i--) {
    while (at >= 0 && raises[at].s >= (replay.digs[i]?.s ?? 0) && out.length < max) out.push({ raise: raises[at--] })
    if (i < 0) break
    if (out.length < max) out.push({ dig: replay.digs[i] })
  }
  return out
}

/**
 * 每一挖之后奖池还剩多少（§26 第 2 版）：新局每挖记了 l，是准的；以前结束的局按“奖池减去每人当时手上的”估
 * （approx：不领的人后来被苦力怕炸掉的会回奖池，越往后越偏）；以前还在进行的局没有，是 NaN。
 */
export function poolSeries(replay: Replay) {
  const after = raisedAfter(replay)
  const count = replay.digs.length
  const values = new Float64Array(count).fill(Number.NaN)
  const approx = new Uint8Array(count)
  const last = new Map<number, number>()
  let held = 0
  replay.digs.forEach((dig, index) => {
    if (dig.p !== undefined) {
      held += dig.p - (last.get(dig.u) ?? 0)
      last.set(dig.u, dig.p)
    }
    // 这一挖和下一挖之间有人加注：算在这一挖之后
    if (dig.l !== undefined) values[index] = dig.l + (after.get(dig.s) ?? 0)
    else if (replay.over) {
      values[index] = replay.pool - held
      approx[index] = 1
    }
  })
  return { values, approx }
}

/** 第 n 挖时奖池还剩多少；开局是整个奖池，最新（或最后）一挖是游戏站给的准数；不知道的是 null */
export function poolAt(replay: Replay, series: ReturnType<typeof poolSeries>, n: number): { value: number; approx: boolean } | null {
  if (n <= 0) return { value: openingPool(replay), approx: false }
  if (n >= replay.digs.length) return { value: replay.left, approx: false }
  const value = series.values[n - 1]
  return Number.isNaN(value) ? null : { value, approx: series.approx[n - 1] === 1 }
}

/** 时间轴上的奖池曲线（SVG 0–1000 × 0–100）：最多取 600 个点，没有数的地方断开；越低挖走得越多 */
export function poolCurve(replay: Replay, series: ReturnType<typeof poolSeries>) {
  const count = replay.digs.length
  if (count < 2) return null
  const steps = Math.min(600, count - 1)
  // 横着和滑块对齐：第 n 挖之后的那一点在 n / 总挖数；开局（整个奖池）在最左边
  const points: [number, number][] = [[0, openingPool(replay)]]
  for (let step = 0; step <= steps; step++) {
    const index = Math.round((step * (count - 1)) / steps)
    points.push([((index + 1) / count) * 1000, index === count - 1 ? replay.left : series.values[index]])
  }
  const known = points.filter(([, value]) => !Number.isNaN(value)).map(([, value]) => value)
  if (known.length < 2) return null
  const low = Math.min(...known)
  const top = Math.max(...known)
  const bottom = low - Math.max((top - low) * 0.15, 1)
  const y = (value: number) => (100 - ((value - bottom) / (top - bottom)) * 100).toFixed(1)
  let line = ''
  let area = ''
  let segment: [number, number][] = []
  const flush = () => {
    if (segment.length >= 2) {
      const path = segment.map(([x, value], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y(value)}`).join('')
      line += path
      area += `${path}L${segment[segment.length - 1][0].toFixed(1)},100L${segment[0][0].toFixed(1)},100Z`
    }
    segment = []
  }
  for (const point of points) {
    if (Number.isNaN(point[1])) flush()
    else segment.push(point)
  }
  flush()
  return line ? { line, area } : null
}

/** 第 n 挖时插着的火把：记了时刻的到那时插了的；没记时刻的（以前的局）只在最新一挖；卡关了不画 */
export function torchesAt(replay: Replay, source: ReplayCard, n: number, at: number, closed: boolean) {
  if (closed || !source.torches?.length) return []
  const latest = n >= replay.digs.length
  return source.torches.filter(torch => latest || (torch.t !== undefined && torch.t <= at))
}

/** 第 n 挖（看到的最后一挖）时的序号和时刻；0 是开局 */
export function cursorOf(replay: Replay, n: number) {
  const last = replay.digs[n - 1]
  return { seq: last?.s ?? 0, at: last?.t ?? replay.openedAt }
}

/**
 * 第 n 挖时地图上的卡（drawCard 要的样子）：长出来了的卡，开了的格子（谁、什么时候），岩浆吞掉的，
 * 监守者关了的。opened 是每一格是第几挖挖开的（画金边、找谁挖的用）。
 */
export function cardsAt(replay: Replay, n: number) {
  const { seq, at } = cursorOf(replay, n)
  const byId = new Map<number, { card: PublicCard; opened: (ReplayDig | null)[] }>()
  for (const source of replay.cards) {
    if (source.born > seq) continue
    const count = source.size * source.size
    const cells: PublicCard['cells'] = Array(count).fill(null)
    for (const [index, kind, when] of source.burned ?? []) if (when <= at) cells[index] = { kind, uid: 0, name: '', at: when, burn: 1 }
    const closed = source.closedAt !== undefined && source.closedAt <= at
    const torches = torchesAt(replay, source, n, at, closed)
    byId.set(source.id, {
      card: {
        id: source.id, x: source.x, y: source.y, size: source.size,
        ...(source.kind ? { kind: source.kind } : {}), ...(source.shop ? { shop: source.shop } : {}), ...(source.fixed ? { fixed: source.fixed } : {}),
        ...(source.rails ? { rails: source.rails } : {}), ...(source.fromEye ? { fromEye: true as const } : {}),
        ...(closed ? { closed: true } : {}), ...(torches.length ? { torches } : {}),
        cells, finished: false,
      },
      opened: Array(count).fill(null),
    })
  }
  for (let i = 0; i < n; i++) {
    const dig = replay.digs[i]
    const entry = byId.get(dig.c)
    if (!entry) continue
    entry.card.cells[dig.i] = { kind: dig.k, uid: dig.u, name: replay.names[dig.u] ?? '', at: dig.t }
    entry.opened[dig.i] = dig
  }
  for (const { card } of byId.values()) card.finished = finishedOf(card, card.cells)
  return byId
}

/** 一张卡在第 n 挖时的样子；key 变了才要重画（开了几格、岩浆吞了几格、关没关） */
export interface CardAt { card: PublicCard; opened: (ReplayDig | null)[]; key: string }

/**
 * cardsAt 的快版（几万挖、几千张卡的局，§26）：先按卡记下每张卡上的每一挖，之后每次只数到第 n 挖
 * 开了几格（二分），没变的卡用上次拼好的。整局变了（实时加了一挖）要重新建一个。
 */
export function cardsBuilder(replay: Replay) {
  const perCard = new Map<number, number[]>()
  replay.digs.forEach((dig, index) => {
    const list = perCard.get(dig.c)
    if (list) list.push(index)
    else perCard.set(dig.c, [index])
  })
  const kept = new Map<number, CardAt>()
  return (n: number) => {
    const { seq, at } = cursorOf(replay, n)
    const out = new Map<number, CardAt>()
    for (const source of replay.cards) {
      if (source.born > seq) continue
      const list = perCard.get(source.id) ?? []
      // 这张卡上第 n 挖之前的有几挖（list 是按先后排的下标）
      let low = 0, high = list.length
      while (low < high) {
        const mid = (low + high) >> 1
        if (list[mid] < n) low = mid + 1
        else high = mid
      }
      const burned = (source.burned ?? []).filter(([, , when]) => when <= at)
      const closed = source.closedAt !== undefined && source.closedAt <= at
      const torches = torchesAt(replay, source, n, at, closed)
      const key = `${low}|${burned.length}|${closed ? 1 : 0}|${torches.length}`
      const before = kept.get(source.id)
      if (before && before.key === key) {
        out.set(source.id, before)
        continue
      }
      const count = source.size * source.size
      const cells: PublicCard['cells'] = Array(count).fill(null)
      const opened: (ReplayDig | null)[] = Array(count).fill(null)
      for (const [index, kind, when] of burned) cells[index] = { kind, uid: 0, name: '', at: when, burn: 1 }
      for (let i = 0; i < low; i++) {
        const dig = replay.digs[list[i]]
        cells[dig.i] = { kind: dig.k, uid: dig.u, name: replay.names[dig.u] ?? '', at: dig.t }
        opened[dig.i] = dig
      }
      const card: PublicCard = {
        id: source.id, x: source.x, y: source.y, size: source.size,
        ...(source.kind ? { kind: source.kind } : {}), ...(source.shop ? { shop: source.shop } : {}), ...(source.fixed ? { fixed: source.fixed } : {}),
        ...(source.rails ? { rails: source.rails } : {}), ...(source.fromEye ? { fromEye: true as const } : {}),
        ...(closed ? { closed: true } : {}), ...(torches.length ? { torches } : {}),
        cells, finished: false,
      }
      card.finished = finishedOf(card, cells)
      const entry = { card, opened, key }
      kept.set(source.id, entry)
      out.set(source.id, entry)
    }
    return out
  }
}

export interface Player { uid: number; name: string; digs: number; gems: number; booms: number; points: number | null }

/** 到第 n 挖为止每人挖了几格、几颗钻石、炸了几次；结束后加手上多少（他最后一挖之后的） */
export function playersAt(replay: Replay, n: number) {
  const players = new Map<number, Player>()
  for (let i = 0; i < n; i++) {
    const dig = replay.digs[i]
    let player = players.get(dig.u)
    if (!player) players.set(dig.u, (player = { uid: dig.u, name: replay.names[dig.u] ?? String(dig.u), digs: 0, gems: 0, booms: 0, points: null }))
    player.digs += 1
    if (dig.k === 'diamond') player.gems += 1
    if (boomed(dig)) player.booms += 1
    if (dig.p !== undefined) player.points = dig.p
  }
  return [...players.values()].sort((a, b) => replay.over ? (b.points ?? -1) - (a.points ?? -1) || b.digs - a.digs : b.digs - a.digs)
}

export type Tone = 'bad' | 'good' | 'gold'
export interface Highlight { seq: number; uid: number; icon: Kind | 'warden'; tone: Tone; title: string; sub: string }

const signed = (cents: number, money: (cents: number) => string) => cents > 0 ? `+${money(cents)}` : cents < 0 ? `−${money(-cents)}` : '0'
const boomWords = (dig: ReplayDig) => dig.k === 'tnt' ? '踩中了 TNT' : '引爆了末影水晶'

/** 每种精彩最多列几条（最极端的那几条，§26：你定的 10） */
export const HIGHLIGHTS_EACH = 10

/** 按分数从大到小比（分数是几个数，前面的先比） */
function byScore(a: { score: number[]; seq: number }, b: { score: number[]; seq: number }) {
  for (let i = 0; i < Math.max(a.score.length, b.score.length); i++) {
    const diff = (b.score[i] ?? 0) - (a.score[i] ?? 0)
    if (diff) return diff
  }
  return a.seq - b.seq
}

/**
 * 精彩（§26）：只挑有故事的，单独挖到钻石、开了特殊区块都不算。每种只留最极端的 10 条，同一挖只列一次，
 * 按时间排。几种：
 * - 连着被炸：每人最长的一段连着炸（盾牌挡住的不算）；连着 3 挖以上，或者连着 4 挖里炸 3 次。越长越前，一样长看亏得多。
 * - 连中大奖：每人最长的一段连着中大奖（钻石，或附魔金苹果让奖励翻倍）；连着 2 挖以上，或者连着 3 挖里中 2 次。
 * - 刚中大奖就被炸：大奖的下一挖就炸了，每一次都算；亏得越多越前（进行中看不到亏多少：末影水晶在前）。
 * - 监守者醒了：被抢走得越多越前。
 * - 结束后另有一挖亏最多、盾牌挡下一大笔（比一颗钻石还多的里面最大的）、一挖赚最多，各一条。
 */
export function highlightsOf(replay: Replay, n: number, money: (cents: number) => string): Highlight[] {
  const digs = replay.digs.slice(0, n)
  const name = (uid: number) => replay.names[uid] ?? String(uid)
  const lost = (dig: ReplayDig) => (dig.a !== undefined && dig.a < 0 ? -dig.a : 0)
  const gained = (dig: ReplayDig) => (dig.a !== undefined && dig.a > 0 ? dig.a : 0)
  /** covers：这一条说到的那几挖（同一挖已经在别的一条里说过，就不再单列） */
  type Found = Highlight & { score: number[]; covers: number[] }
  const make = (dig: ReplayDig, tone: Tone, title: string, sub: string, score: number[], covers: number[] = [dig.s], icon: Highlight['icon'] = dig.k): Found =>
    ({ seq: dig.s, uid: dig.u, icon, tone, title, sub, score, covers })
  const mine = new Map<number, ReplayDig[]>()
  for (const dig of digs) {
    const list = mine.get(dig.u)
    if (list) list.push(dig)
    else mine.set(dig.u, [dig])
  }

  /** 一个人最长的一段连着 hit 的；没有连着 minRun 挖的，看 window 挖里有没有 need 次 */
  const longest = (list: ReplayDig[], hit: (dig: ReplayDig) => boolean, minRun: number, window: number, need: number, weight: (dig: ReplayDig) => number) => {
    let best: { start: number; length: number; hits: number; sum: number } | null = null
    for (let i = 0; i < list.length;) {
      if (!hit(list[i])) {
        i += 1
        continue
      }
      let j = i
      let sum = 0
      while (j < list.length && hit(list[j])) sum += weight(list[j++])
      if (!best || j - i > best.length || (j - i === best.length && sum > best.sum)) best = { start: i, length: j - i, hits: j - i, sum }
      i = j
    }
    if (best && best.length >= minRun) return best
    for (let i = 0; i < list.length; i++) {
      const run = list.slice(i, i + window)
      const hits = run.filter(hit)
      if (hit(run[0]) && hits.length >= need) return { start: i, length: run.indexOf(hits[hits.length - 1]) + 1, hits: hits.length, sum: hits.reduce((total, dig) => total + weight(dig), 0) }
    }
    return null
  }

  const streakBoom: Found[] = []
  const streakBig: Found[] = []
  const bigBoom: Found[] = []
  for (const [uid, list] of mine) {
    const booms = longest(list, boomed, 3, 4, 3, lost)
    if (booms) {
      const all = booms.hits === booms.length
      streakBoom.push(make(list[booms.start], 'bad', '连着被炸',
        `${name(uid)} ${all ? `连着 ${booms.length} 挖都炸了` : `连着 ${booms.length} 挖，炸了 ${booms.hits} 次`}${booms.sum ? `（${signed(-booms.sum, money)}）` : ''}`,
        [booms.hits, all ? 1 : 0, booms.sum], list.slice(booms.start, booms.start + booms.length).map(dig => dig.s)))
    }
    const bigs = longest(list, bigOf, 2, 3, 2, gained)
    if (bigs) {
      const all = bigs.hits === bigs.length
      const run = list.slice(bigs.start, bigs.start + bigs.length).filter(bigOf)
      streakBig.push(make(list[bigs.start], 'good', '连中大奖',
        `${name(uid)} ${all ? `连着 ${bigs.length} 挖都是${run.every(dig => dig.k === 'diamond') ? '钻石' : '大奖'}` : `连着 ${bigs.length} 挖，中了 ${bigs.hits} 次大奖`}${bigs.sum ? `（${signed(bigs.sum, money)}）` : ''}`,
        [bigs.hits, all ? 1 : 0, bigs.sum], list.slice(bigs.start, bigs.start + bigs.length).map(dig => dig.s)))
    }
    for (let i = 0; i + 1 < list.length; i++) {
      const [a, b] = [list[i], list[i + 1]]
      if (bigOf(a) && boomed(b))
        bigBoom.push(make(a, 'bad', '刚中大奖就被炸', `${name(uid)} ${a.k === 'diamond' ? '挖到钻石' : '附魔金苹果刚翻倍'}，下一挖${boomWords(b)}${b.a ? `（${signed(b.a, money)}）` : ''}`,
          [lost(b), b.k === 'crystal' ? 1 : 0], [a.s, b.s]))
    }
  }
  const wardens: Found[] = []
  const { at } = cursorOf(replay, n)
  for (const card of replay.cards) {
    if (card.closedAt === undefined || card.closedAt > at) continue
    // 吵醒监守者的那一挖：这张卡上在那一刻（或之前最近）的一挖；被抢走多少：结束后看加减，进行中看动态那句话
    let waker: ReplayDig | undefined
    for (let i = digs.length - 1; i >= 0; i--) if (digs[i].c === card.id && digs[i].t <= card.closedAt) {
      waker = digs[i]
      break
    }
    if (!waker) continue
    const said = Number(waker.x?.match(/抢走一半（-([\d.]+)）/)?.[1] ?? 0)
    wardens.push(make(waker, 'bad', '监守者醒了', `${name(waker.u)} 吵醒了监守者，第 ${card.id} 张卡关了${waker.a ? `（${signed(waker.a, money)}）` : ''}`, [lost(waker) || said], [waker.s], 'warden'))
  }
  const singles: Found[] = []
  if (replay.over && digs.some(dig => dig.a !== undefined)) {
    const priced = digs.filter(dig => dig.a !== undefined)
    const worst = priced.reduce((a, b) => (b.a! < a.a! ? b : a))
    const best = priced.reduce((a, b) => (b.a! > a.a! ? b : a))
    if (worst.a! < 0) singles.push(make(worst, 'bad', '一挖亏最多', `${name(worst.u)} ${textOf(worst).split('，')[0]}，${signed(worst.a!, money)}`, []))
    // 盾牌挡下一大笔：挡下时手上的分按炸掉的比例算，比一颗钻石还多的里面最大的
    const diamond = (replay.rules.smallReward ?? 0) * (replay.rules.bigMultiplier ?? 0)
    let shield: { dig: ReplayDig; saved: number } | null = null
    for (const dig of priced) {
      if (!blockedOf(dig) || dig.p === undefined) continue
      const percent = dig.k === 'tnt' ? replay.rules.tntPercent : Math.min(100, replay.rules.tntPercent * 2)
      const saved = Math.floor((dig.p * percent) / 100)
      if (saved > diamond && (!shield || saved > shield.saved)) shield = { dig, saved }
    }
    if (shield) singles.push(make(shield.dig, 'good', '盾牌挡下一大笔', `${name(shield.dig.u)} ${textOf(shield.dig)}，少亏 ${money(shield.saved)}`, []))
    if (best.a! > 0) singles.push(make(best, 'good', '一挖赚最多', `${name(best.u)} ${textOf(best).split('，')[0]}，${signed(best.a!, money)}`, []))
  }
  // 同一挖只列一次（先来的那种留下：监守者、连着被炸、刚中大奖就被炸、连中大奖）；结束后的单项说的那一挖
  // 已经在哪一条里说过（比如一挖亏最多正是刚中大奖就被炸的那一下），就不再单列
  const heads = new Set<number>()
  const told = new Set<number>()
  const out: Highlight[] = []
  for (const group of [wardens, streakBoom, bigBoom, streakBig, singles]) {
    for (const { score: _score, covers, ...item } of group.sort(byScore).slice(0, HIGHLIGHTS_EACH)) {
      if (group === singles ? covers.some(seq => told.has(seq)) : heads.has(item.seq)) continue
      heads.add(item.seq)
      for (const seq of covers) told.add(seq)
      out.push(item)
    }
  }
  return out.sort((a, b) => a.seq - b.seq)
}

/** 下载的文件（读得懂的键名）：结束后多每格的底牌、每挖加减多少、种子。 */
export function exportOf(replay: Replay, hongbao: string) {
  const cardSize = new Map(replay.cards.map(card => [card.id, card.size]))
  return {
    format: 'kddb-replay-1',
    hongbao,
    over: replay.over,
    upToSeq: replay.digs.at(-1)?.s ?? 0,
    rules: replay.rules,
    pool: replay.pool,
    ...(replay.raises?.length ? { raises: replay.raises.map(raise => ({ afterSeq: raise.s, at: new Date(raise.at).toISOString(), name: raise.name || null, amount: raise.amount })) } : {}),
    openedAt: new Date(replay.openedAt).toISOString(),
    players: Object.entries(replay.names).map(([uid, name]) => ({ uid: Number(uid), name })),
    cards: replay.cards.map(card => ({
      id: card.id, x: card.x, y: card.y, size: card.size, kind: card.kind ?? null, bornAtSeq: card.born,
      ...(card.fixed ? { fixed: card.fixed } : {}),
      ...(card.closedAt ? { closedAt: new Date(card.closedAt).toISOString() } : {}),
      ...(card.deck ? { deck: card.deck } : {}),
    })),
    digs: replay.digs.map(dig => ({
      seq: dig.s, at: new Date(dig.t).toISOString(), uid: dig.u, name: replay.names[dig.u] ?? null,
      card: dig.c, cell: coordinate(dig.i, cardSize.get(dig.c) ?? 5), kind: dig.k, text: textOf(dig),
      ...(dig.v ? { item: dig.v } : {}),
      ...(dig.a !== undefined ? { amount: dig.a, after: dig.p } : {}),
    })),
    ...(replay.seed ? { seed: replay.seed, seedNote: '每张卡的底牌由种子决定：randomOf(seed, "card:<编号>")，见 github.com/LeUKi/kddb 的 game/shared/rules.mjs' } : {}),
  }
}

/**
 * 同一时间只跑一次：跑着的时候又要的不另跑一份，也不丢，跑完再跑一次。run 返回 true 也是再跑一次。
 */
export function oneAtATime(run: () => Promise<boolean>) {
  let running = false
  let again = false
  return {
    running: () => running,
    async go() {
      again = true
      if (running) return
      running = true
      try {
        while (again) {
          again = false
          if (await run()) again = true
        }
      } finally {
        running = false
      }
    },
  }
}
