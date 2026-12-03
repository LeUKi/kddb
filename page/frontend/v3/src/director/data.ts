// 导播台（docs/V3_ITEMS.md §26）的数据：游戏站 GET /v3/api/replay 给的整局（game/worker/replay.mjs），
// 和按时间轴上第几挖拼出来的地图、精彩、玩家、下载的文件。纯函数，页面和测试共用。
import { finishedOf } from '../live'
import type { Biome, Kind, PublicCard, RailShape, Rules, Stats } from '../types'
import { BIOME_NAMES, KIND_NAMES } from '../types'

/** 一挖：s 序号、u 谁、c 卡、i 格、k 挖出什么、t 时刻、v 道具、x 动态里那句话；结束后 a 加减多少、p 挖完手上多少、b 盾牌挡住了 */
export interface ReplayDig { s: number; u: number; c: number; i: number; k: Kind; t: number; v?: string; x?: string; a?: number; p?: number; b?: 1 }
export interface ReplayCard {
  id: number; x: number; y: number; size: PublicCard['size']; kind?: Biome
  fixed?: PublicCard['fixed']; rails?: Record<string, RailShape>; fromEye?: true
  /** 第几挖长出来的（第一张是 0） */
  born: number
  /** 岩浆吞掉的格子：[格, 原来是什么, 时刻] */
  burned?: [number, Kind, number][]
  /** 监守者什么时候关了这张卡 */
  closedAt?: number
  /** 结束后才有：每一格是什么 */
  deck?: Kind[]
}
export interface Replay {
  v: 1; over: boolean; seq: number; rules: Rules; pool: number; left: number
  openedAt: number; deadlineAt: number | null; stats: Stats
  names: Record<string, string>; cards: ReplayCard[]; digs: ReplayDig[]; seed?: string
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
    byId.set(source.id, {
      card: {
        id: source.id, x: source.x, y: source.y, size: source.size,
        ...(source.kind ? { kind: source.kind } : {}), ...(source.fixed ? { fixed: source.fixed } : {}),
        ...(source.rails ? { rails: source.rails } : {}), ...(source.fromEye ? { fromEye: true as const } : {}),
        ...(closed ? { closed: true } : {}),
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
      const key = `${low}|${burned.length}|${closed ? 1 : 0}`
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
        ...(source.kind ? { kind: source.kind } : {}), ...(source.fixed ? { fixed: source.fixed } : {}),
        ...(source.rails ? { rails: source.rails } : {}), ...(source.fromEye ? { fromEye: true as const } : {}),
        ...(closed ? { closed: true } : {}),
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

/**
 * 精彩（§26）：只挑有故事的，单独挖到钻石不算；条数不限，同一挖只列一次（留更要紧的那条），按时间排。
 * 结束后才有的三条要看每挖加减多少。
 */
export function highlightsOf(replay: Replay, n: number, money: (cents: number) => string): Highlight[] {
  const digs = replay.digs.slice(0, n)
  const name = (uid: number) => replay.names[uid] ?? String(uid)
  const found: (Highlight & { rank: number })[] = []
  const add = (dig: ReplayDig, rank: number, tone: Tone, title: string, sub: string, icon: Highlight['icon'] = dig.k) =>
    found.push({ seq: dig.s, uid: dig.u, icon, tone, title, sub, rank })
  const mine = new Map<number, ReplayDig[]>()
  for (const dig of digs) {
    const list = mine.get(dig.u)
    if (list) list.push(dig)
    else mine.set(dig.u, [dig])
  }
  for (const [uid, list] of mine) {
    // 连着被炸：自己连着 4 挖里炸了 3 次以上
    for (let i = 0; i < list.length; i++) {
      const run = list.slice(i, i + 4)
      const hits = run.filter(boomed)
      if (boomed(run[0]) && hits.length >= 3) {
        add(run[0], 90, 'bad', '连着被炸', `${name(uid)} 连着 ${run.indexOf(hits[hits.length - 1]) + 1} 挖，炸了 ${hits.length} 次`)
        break
      }
    }
    // 刚中大奖就被炸：大奖的下一挖就炸了
    for (let i = 0; i + 1 < list.length; i++) {
      const [a, b] = [list[i], list[i + 1]]
      if (bigOf(a) && boomed(b)) {
        add(a, 85, 'bad', '刚中大奖就被炸', `${name(uid)} ${a.k === 'diamond' ? '挖到钻石' : '附魔金苹果刚翻倍'}，下一挖${boomWords(b)}${b.a ? `（${signed(b.a, money)}）` : ''}`)
        break
      }
    }
    // 连中大奖：自己连着 3 挖里中了 2 次以上
    for (let i = 0; i < list.length; i++) {
      const run = list.slice(i, i + 3)
      const bigs = run.filter(bigOf)
      if (bigOf(run[0]) && bigs.length >= 2) {
        const last = run.indexOf(bigs[bigs.length - 1])
        add(run[0], 80, 'good', '连中大奖', bigs.length === last + 1
          ? `${name(uid)} 连着 ${bigs.length} 挖都是${bigs.every(dig => dig.k === 'diamond') ? '钻石' : '大奖'}`
          : `${name(uid)} 连着 ${last + 1} 挖，中了 ${bigs.length} 次大奖`)
        break
      }
    }
  }
  const { at } = cursorOf(replay, n)
  for (const card of replay.cards) {
    if (card.closedAt === undefined || card.closedAt > at) continue
    // 吵醒监守者的那一挖：这张卡上在那一刻（或之前最近）的一挖
    const waker = [...digs].reverse().find(dig => dig.c === card.id && dig.t <= card.closedAt!)
    if (waker) add(waker, 100, 'bad', '监守者醒了', `${name(waker.u)} 吵醒了监守者，第 ${card.id} 张卡关了${waker.a ? `（${signed(waker.a, money)}）` : ''}`, 'warden')
  }
  for (const card of replay.cards) {
    if (!card.kind || card.kind === 'mine' || card.kind === 'trial') continue
    const opener = digs.find(dig => dig.s === card.born && dig.k === 'eye')
    if (opener) add(opener, 50, 'gold', `${BIOME_NAMES[card.kind]}开了`, `${name(opener.u)} 挖到了末影之眼`)
  }
  if (replay.over && digs.some(dig => dig.a !== undefined)) {
    const priced = digs.filter(dig => dig.a !== undefined)
    const worst = priced.reduce((a, b) => (b.a! < a.a! ? b : a))
    const best = priced.reduce((a, b) => (b.a! > a.a! ? b : a))
    if (worst.a! < 0) add(worst, 70, 'bad', '一挖亏最多', `${name(worst.u)} ${textOf(worst).split('，')[0]}，${signed(worst.a!, money)}`)
    // 盾牌挡下一大笔：挡下时手上的分按炸掉的比例算，比一颗钻石还多的里面最大的
    const diamond = (replay.rules.smallReward ?? 0) * (replay.rules.bigMultiplier ?? 0)
    let shield: { dig: ReplayDig; saved: number } | null = null
    for (const dig of priced) {
      if (!blockedOf(dig) || dig.p === undefined) continue
      const percent = dig.k === 'tnt' ? replay.rules.tntPercent : Math.min(100, replay.rules.tntPercent * 2)
      const saved = Math.floor((dig.p * percent) / 100)
      if (saved > diamond && (!shield || saved > shield.saved)) shield = { dig, saved }
    }
    if (shield) add(shield.dig, 60, 'good', '盾牌挡下一大笔', `${name(shield.dig.u)} ${textOf(shield.dig)}，少亏 ${money(shield.saved)}`)
    if (best.a! > 0) add(best, 55, 'good', '一挖赚最多', `${name(best.u)} ${textOf(best).split('，')[0]}，${signed(best.a!, money)}`)
  }
  found.sort((a, b) => b.rank - a.rank || a.seq - b.seq)
  const seen = new Set<number>()
  return found.filter(item => !seen.has(item.seq) && seen.add(item.seq)).sort((a, b) => a.seq - b.seq).map(({ rank: _rank, ...item }) => item)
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
