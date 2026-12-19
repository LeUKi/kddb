import type { PublicCard } from './types'

// 末影之眼和它开出来的特殊区块（docs/V3_MAP.md §5、docs/V3_ITEMS.md §17）：每第 eyeEvery 张普通卡藏一颗眼，
// 挖到它远处开出一张特殊区块（以前开的局只有末地宝藏；2026-11-12 起开的局是末地宝藏、深暗之域或下界）。
// 底栏的一行和 JP 提示都看这里。

export type EyeStatus =
  /** 这一局不开末影之眼（参数 0，或开局时还没有这个参数） */
  | { kind: 'off' }
  /** 有特殊区块还没挖完：最要紧，先说它（最新开的那张） */
  | { kind: 'special'; card: PublicCard }
  /** 有一颗眼还没挖到 */
  | { kind: 'eye'; card: PublicCard }
  /** 再长几张普通卡出下一颗眼 */
  | { kind: 'coming'; cards: number }

export const isTreasure = (card: Pick<PublicCard, 'kind'>) => card.kind === 'end'
/** 末影之眼开出来的特殊区块：末地宝藏一直是；新局的深暗之域、下界带 fromEye（旧局的是末影珍珠长的，不算） */
export const isSpecial = (card: Pick<PublicCard, 'kind' | 'fromEye'>) => card.kind === 'end' || !!card.fromEye
/** 还开着的特殊区块（没挖完，深暗之域没关） */
export const openSpecial = (card: PublicCard) => isSpecial(card) && !card.finished && !card.closed

/** 离 (x, y) 最近的还开着的特殊区块（JP 指它）；一样近取新开的 */
export function nearestSpecial(cards: PublicCard[], x: number, y: number) {
  let best: PublicCard | null = null
  let far = Infinity
  for (const card of cards) {
    if (!openSpecial(card)) continue
    const distance = (card.x - x) ** 2 + (card.y - y) ** 2
    if (distance <= far) {
      best = card
      far = distance
    }
  }
  return best
}

/** 末影水晶扣还没领的奖励的百分之几：TNT 的两倍，最多 100（和 game/shared/rules.mjs 一样）。 */
export const crystalPercent = (rules: { tntPercent: number }) => Math.min(100, rules.tntPercent * 2)

/**
 * 还藏着末影之眼的卡（卡号）。游戏站发了余量就看余量；余量提示不显示时（卡上没有 left，docs/V3_ITEMS.md §25）
 * 按公开的规矩算，和游戏站放眼的办法一样：珍珠长的卡（末地宝藏、末影之眼开的区块不算）每第 eyeEvery 张藏一颗，
 * 那张卡上还没挖出眼就还在（岩浆吞不掉眼）。
 */
export function eyeCardsOf(cards: PublicCard[], eyeEvery: number | undefined): Set<number> {
  const eyes = new Set<number>()
  if (!eyeEvery) return eyes
  let nth = 0
  for (const card of [...cards].sort((a, b) => a.id - b.id)) {
    // 流浪商人的卡没有格子，游戏站数第几张时也不算它（docs/V3_ITEMS.md §28）
    if (isSpecial(card) || card.kind === 'shop') continue
    nth += 1
    if (card.left ? (card.left.eye ?? 0) > 0 : nth % eyeEvery === 0 && !card.cells.some(cell => cell?.kind === 'eye')) eyes.add(card.id)
  }
  return eyes
}

export function eyeStatus(cards: PublicCard[], eyeEvery: number | undefined): EyeStatus {
  if (!eyeEvery) return { kind: 'off' }
  const special = [...cards].reverse().find(openSpecial)
  if (special) return { kind: 'special', card: special }
  const eyes = eyeCardsOf(cards, eyeEvery)
  const eye = cards.find(card => eyes.has(card.id))
  if (eye) return { kind: 'eye', card: eye }
  const normal = cards.filter(card => !isSpecial(card) && card.kind !== 'shop').length
  return { kind: 'coming', cards: eyeEvery - (normal % eyeEvery) }
}
