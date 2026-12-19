// 定位（docs/V3_ITEMS.md §29）：玩家可能要找的三样在哪张卡上——绿色火把（周围还有没挖开的格子）、
// 流浪商人（还有货）、宝库（你手里有试炼钥匙、这个宝库你还没开过）。用页面里已有的整局现算，不问游戏站。
// 纯函数，网页（Locate.tsx、MapView.tsx 的箭头、state.ts 的音效）和测试共用。
import type { Me, PublicCard } from './types'
import { torchArea } from './items'
import { stallLeft } from './shop'

export type TargetKind = 'torch' | 'stall' | 'vault'
/** 排在小弹窗里的先后 */
export const TARGET_KINDS: TargetKind[] = ['torch', 'stall', 'vault']
export const TARGET_NAMES: Record<TargetKind, string> = { torch: '绿色火把', stall: '流浪商人', vault: '宝库' }

/**
 * 一个能去的地方。key 每个不一样（卡号加格子）；left 是还剩多少：绿色火把周围还没挖开的格子、摊子上还剩几份、
 * 这张卡上你还能开几个宝库；t 是火把什么时候插的（箭头指最新的那个）。
 */
export interface Target { kind: TargetKind; key: string; cardId: number; x: number; y: number; left: number; t?: number }

/** 这一格还能挖：没挖开，不是固定的格子。 */
const canDig = (card: PublicCard, index: number) => card.cells[index] === null && card.fixed?.[index] === undefined

/** 绿色火把（第 2 版，插下时定的颜色）周围 3×3 里还能挖几格；卡关了、不是绿色的是 0。 */
export function greenLeft(card: PublicCard, torch: NonNullable<PublicCard['torches']>[number]) {
  if (torch.v !== 2 || torch.level !== 0 || card.closed || card.finished) return 0
  return torchArea(card.size, torch.at).filter(index => canDig(card, index)).length
}

/** 一张卡上的绿色火把和摊子（和“我”没有关系的两样）；卡没变就用上次算好的（别人每挖一下整局换一份，卡大多没变）。 */
const shared = new WeakMap<PublicCard, Target[]>()
const NONE: Target[] = []
function sharedOf(card: PublicCard) {
  let list = shared.get(card)
  if (list) return list
  list = NONE
  if (card.shop) {
    const left = stallLeft(card.shop)
    if (left > 0) list = [{ kind: 'stall', key: `stall:${card.id}`, cardId: card.id, x: card.x, y: card.y, left }]
  } else if (card.torches?.length) {
    const found: Target[] = []
    for (const torch of card.torches) {
      const left = greenLeft(card, torch)
      if (left > 0) found.push({ kind: 'torch', key: `torch:${card.id}:${torch.at}`, cardId: card.id, x: card.x, y: card.y, left, ...(torch.t ? { t: torch.t } : {}) })
    }
    if (found.length > 0) list = found
  }
  shared.set(card, list)
  return list
}

/** 这张卡上你还能开几个宝库（每人每个宝库只能开一次）。 */
export function vaultsFor(card: PublicCard, me: Pick<Me, 'vaultsOpened'> | null) {
  if (card.closed || !card.vaults) return 0
  let count = 0
  for (const [index, left] of Object.entries(card.vaults)) if (left > 0 && !me?.vaultsOpened?.includes(`${card.id}:${index}`)) count += 1
  return count
}

export type Targets = Record<TargetKind, Target[]>

/**
 * 整局里能去的地方，按种类分。挖完的绿色火把、卖完的摊子、开完的宝库不在里面；宝库只在手里有试炼钥匙时才列。
 * 已经领取、镐子和附魔镐都用完的人照样能看（去摊子卖东西、看别人挖）。
 */
export function targetsOf(cards: PublicCard[], me: Pick<Me, 'items' | 'vaultsOpened'> | null): Targets {
  const targets: Targets = { torch: [], stall: [], vault: [] }
  const keys = (me?.items?.key ?? 0) > 0
  for (const card of cards) {
    for (const target of sharedOf(card)) targets[target.kind].push(target)
    if (keys && card.vaults) {
      const left = vaultsFor(card, me)
      if (left > 0) targets.vault.push({ kind: 'vault', key: `vault:${card.id}`, cardId: card.id, x: card.x, y: card.y, left })
    }
  }
  return targets
}

/** 两份名单是不是一样（每种的每一个、还剩多少都一样）：一样就不用重画。 */
export function sameTargets(a: Targets, b: Targets) {
  return TARGET_KINDS.every(kind => a[kind].length === b[kind].length && a[kind].every((target, index) => target.key === b[kind][index].key && target.left === b[kind][index].left))
}

/**
 * 点一行去哪个：离你（from，你在的那张卡的格位）最近的、这一圈还没去过的；都去过了就从头再来一圈（seen 清掉）。
 * 你在的这张卡上的先不算（已经在这儿了，点了不动会像没反应），除非只有它。
 * 名单是现算的：挖完的已经不在里面，新出现的没去过，会排进这一圈。
 * 返回去哪个和新的“去过的”。
 */
export function nextTarget(list: Target[], seen: ReadonlySet<string>, from: { x: number; y: number }): { target: Target; seen: Set<string> } | null {
  if (list.length === 0) return null
  const here = (target: Target) => target.x === from.x && target.y === from.y
  let next = new Set(seen)
  let rest = list.filter(target => !next.has(target.key) && !here(target))
  if (rest.length === 0) {
    next = new Set()
    rest = list.filter(target => !here(target))
    if (rest.length === 0) rest = list
  }
  let best = rest[0]
  let far = Infinity
  for (const target of rest) {
    const distance = (target.x - from.x) ** 2 + (target.y - from.y) ** 2
    if (distance < far) {
      best = target
      far = distance
    }
  }
  next.add(best.key)
  return { target: best, seen: next }
}

/** 最新插的那个绿色火把（箭头指它）；它挖完了就不在名单里，箭头跟着灭，不往回找更早的。 */
export function newestTorch(list: Target[], since = 0): Target | null {
  let best: Target | null = null
  for (const target of list) if ((target.t ?? 0) > since && (!best || (target.t ?? 0) > (best.t ?? 0))) best = target
  return best
}

/**
 * 刚插上的绿色火把（和上一份整局比，was 是上一份按卡号查的表）：这张卡上以前没有的、周围还有格子能挖的。
 * 给音效用；上一份里没有的卡（新长出来的、第一次读到的）不算。
 */
export function freshTorches(was: ReadonlyMap<number, PublicCard>, after: PublicCard[]): Target[] {
  const found: Target[] = []
  for (const card of after) {
    const old = was.get(card.id)
    if (!old || old === card || !card.torches?.length) continue
    for (const target of sharedOf(card)) {
      if (target.kind !== 'torch') continue
      const at = Number(target.key.split(':')[2])
      if (!old.torches?.some(torch => torch.at === at)) found.push(target)
    }
  }
  return found
}

/** 箭头上、小弹窗里写的“还剩多少”：绿色火把是格子，摊子是份（刮刮乐是张，统一说“还有货”不写数），宝库是个。 */
export function leftWords(target: Pick<Target, 'kind' | 'left'>) {
  return target.kind === 'torch' ? `还有 ${target.left} 格` : target.kind === 'vault' ? `能开 ${target.left} 个` : '还有货'
}

export interface Box { left: number; top: number; right: number; bottom: number }
/** 箭头大约多大（中心到边）：最宽的是“还有 5 格”“杂货商”那两种 */
export const MARKER_HALF = { w: 58, h: 18 }
/** 挪到卡上面、下面时离卡多远：让开卡上下那一行字 */
const CLEAR = 30

/**
 * 画面边上的几个箭头最后放在哪（docs/V3_ITEMS.md §29）。两条规矩：
 * 1. 不压在正在挖的那张卡的格子上（avoid；手机上单张卡几乎占满宽度，贴在左右边上的箭头会盖住最外一列，
 *    点不到）：压住了就挪到卡的上方，上方放不下就下方，再不行才往左右挪；箭头朝哪不变。
 * 2. 互相不叠：按给的先后放（前面的不动），和前面的叠住了就横着或竖着让开一个身位。
 * 都在 bounds 里面。没在指的传 null，原样返回 null。
 */
export function layoutMarkers<T extends { x: number; y: number }>(markers: (T | null)[], bounds: Box, avoid: Box | null, half = MARKER_HALF): (T | null)[] {
  const clampX = (x: number) => Math.min(Math.max(x, bounds.left + half.w), Math.max(bounds.left + half.w, bounds.right - half.w))
  const clampY = (y: number) => Math.min(Math.max(y, bounds.top + half.h), Math.max(bounds.top + half.h, bounds.bottom - half.h))
  const onCard = (at: { x: number; y: number }) => !!avoid && at.x + half.w > avoid.left && at.x - half.w < avoid.right && at.y + half.h > avoid.top && at.y - half.h < avoid.bottom
  const placed: { x: number; y: number }[] = []
  const taken = (at: { x: number; y: number }) => placed.some(other => Math.abs(other.x - at.x) < half.w * 2 && Math.abs(other.y - at.y) < half.h * 2)
  return markers.map(marker => {
    if (!marker) return null
    const first = { x: marker.x, y: marker.y }
    const spots = [first]
    if (avoid && onCard(first)) {
      const x = clampX(marker.x)
      const y = clampY(marker.y)
      spots.push(
        { x, y: clampY(Math.min(avoid.top - half.h - CLEAR, avoid.top - half.h)) }, { x, y: clampY(avoid.top - half.h) },
        { x, y: clampY(avoid.bottom + half.h + CLEAR) }, { x, y: clampY(avoid.bottom + half.h) },
        { x: clampX(avoid.left - half.w), y }, { x: clampX(avoid.right + half.w), y },
      )
    }
    // 每个位置连同它横着、竖着让开一个身位的四个位置
    const all = spots.flatMap(spot => [spot,
      { x: clampX(spot.x + half.w * 2 + 4), y: spot.y }, { x: clampX(spot.x - half.w * 2 - 4), y: spot.y },
      { x: spot.x, y: clampY(spot.y + half.h * 2 + 2) }, { x: spot.x, y: clampY(spot.y - half.h * 2 - 2) }])
    const at = all.find(spot => !onCard(spot) && !taken(spot)) ?? all.find(spot => !onCard(spot)) ?? first
    placed.push(at)
    return { ...marker, x: at.x, y: at.y }
  })
}
