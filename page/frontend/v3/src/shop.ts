// 流浪商人的摊子（docs/V3_ITEMS.md §28）：四种商人叫什么、摊子上的话、每一行现在能不能成交。
// 纯函数，网页（Stall.tsx、画布、缩略图）和测试共用；名字、单位、能不能成交和 game/shared/rules.mjs 一样。
import type { IconKind } from '../../src/game'
import type { Good, Me, Prize, PublicCard, PublicShop, Rules, TradeRow } from './types'
import { money } from './types'

export type StallType = PublicShop['type']
type Thing = Exclude<Good, 'money'>

/**
 * 每种商人：名字、遮阳棚的颜色、摊主旁边那句话、一行上的按钮、卡上面那一行（还剩几份）、这一行没了时说什么。
 */
export const STALLS: Record<StallType, { name: string; color: string; dark: string; who: string; verb: string; left: string; sum: string; unit: string; out: string }> = {
  sell: { name: '杂货商', color: '#3f6fb5', dark: '#16233a', who: '用待领取的买', verb: '买', left: '剩', sum: '还剩', unit: '份', out: '卖完了' },
  buy: { name: '回收商', color: '#3d8a4b', dark: '#152b1a', who: '把用不上的卖给他', verb: '卖', left: '还收', sum: '还收', unit: '份', out: '收够了' },
  swap: { name: '换货商', color: '#c9792c', dark: '#35220f', who: '拿东西换东西', verb: '换', left: '剩', sum: '还能换', unit: '次', out: '换完了' },
  scratch: { name: '刮刮乐', color: '#8a4fc2', dark: '#27173a', who: '挑一张刮开', verb: '买', left: '剩', sum: '还剩', unit: '张', out: '卖出了' },
}

export const GOOD_NAMES: Record<Thing, string> = {
  dig: '镐子', torch: '火把', coal: '煤炭', stick: '木棍', spyglass: '望远镜', map: '藏宝图', shield: '盾牌',
  key: '试炼钥匙', table: '附魔台', flint: '打火石', ender: '末影箱', potion: '急迫药水',
}
export const GOOD_UNITS: Record<Thing, string> = {
  dig: '次', torch: '个', coal: '块', stick: '根', spyglass: '个', map: '张', shield: '面', key: '把', table: '个', flint: '个', ender: '个', potion: '瓶',
}
export const GOOD_ICONS: Record<Thing, IconKind> = {
  dig: 'pickaxe', torch: 'torch', coal: 'coal', stick: 'stick', spyglass: 'spyglass', map: 'map', shield: 'shield',
  key: 'key', table: 'table', flint: 'flint', ender: 'ender', potion: 'potion',
}

/** “镐子 1 次”“火把 2 个”；钱是金额。 */
export const goodWords = ([good, count]: [Good, number]) => (good === 'money' ? money(count) : `${GOOD_NAMES[good]} ${count} ${GOOD_UNITS[good]}`)

/** 绿宝石不到这么多个最小单位的局，流浪商人只有换货商（同 rules.mjs 的 SHOP_MIN_REWARD，docs/V3_ITEMS.md §31）。 */
export const SHOP_MIN_REWARD = 5
export const swapOnly = (rules: Pick<Rules, 'smallReward'>) => rules.smallReward < SHOP_MIN_REWARD

/** 流浪商人的卡。 */
export const isStall = (card: Pick<PublicCard, 'shop'>): card is PublicCard & { shop: PublicShop } => !!card.shop
/** 卡上面那一行的名字。 */
export const stallName = (shop: PublicShop) => `流浪商人·${STALLS[shop.type].name}`

/** 摊子上还剩几份（刮刮乐是几张）。 */
export function stallLeft(shop: PublicShop) {
  if (shop.type === 'scratch') return shop.sold.filter(sold => !sold).length
  return shop.rows.reduce((sum, row) => sum + Math.max(0, row.left), 0)
}

/** 卡上面右边那一行：“还剩 6 份”“收摊了”。 */
export function stallSummary(shop: PublicShop) {
  const left = stallLeft(shop)
  const info = STALLS[shop.type]
  return left > 0 ? `${info.sum} ${left} ${info.unit}` : '收摊了'
}

/** 手里有几个（钱是待领取的）。 */
export function haveOf(me: Me | null, good: Good) {
  if (!me) return 0
  switch (good) {
    case 'money': return me.points
    case 'dig': return me.chances
    case 'coal': return me.coal ?? 0
    case 'stick': return me.stick ?? 0
    case 'spyglass': return me.spyglasses ?? 0
    case 'shield': return me.shields ?? (me.shield ? 1 : 0)
    default: return me.items?.[good] ?? 0
  }
}

/** 盾牌最多带几面（和游戏站的 shieldCap 一样）。 */
const shieldCap = (rules: Pick<Rules, 'items'>) => (rules.items ? 3 : 1)

/**
 * 这一行现在为什么不能成交（按钮的位置上写的）；能成交是 null。
 * 卖完了、收够了、换完了；待领取的不够写差多少；手里的东西不够；盾牌带满了。
 */
export function rowBlocked(shop: PublicShop, row: TradeRow, me: Me | null, rules: Pick<Rules, 'items'>): string | null {
  if (row.left <= 0) return STALLS[shop.type].out
  const [give, giving] = row.give
  const [get, getting] = row.get
  const have = haveOf(me, give)
  if (get === 'shield' && haveOf(me, 'shield') + getting > shieldCap(rules)) return '带满了'
  if (have < giving) return give === 'money' ? `差 ${money(giving - have)}` : '你的不够'
  return null
}

/** 买刮刮卡现在为什么不行：待领取的不够。 */
export function ticketBlocked(shop: Extract<PublicShop, { type: 'scratch' }>, me: Me | null): string | null {
  const have = haveOf(me, 'money')
  return have < shop.price ? `差 ${money(shop.price - have)}` : null
}

/** 点了一行以后顶上那一行说的（再点一次才成交）。 */
export function armedWords(shop: PublicShop, index: number) {
  if (shop.type === 'scratch') return `再点一次：花 ${money(shop.price)} 买这张`
  const row = shop.rows[index]
  if (!row) return ''
  if (shop.type === 'sell') return `再点一次：花 ${goodWords(row.give)} 买${goodWords(row.get)}`
  if (shop.type === 'buy') return `再点一次：卖${goodWords(row.give)}，得 ${goodWords(row.get)}`
  return `再点一次：${goodWords(row.give)}换${goodWords(row.get)}`
}

/** 成交以后在那一行上飘的字：到手的那一样。 */
export const gainWords = (row: Pick<TradeRow, 'get'>) => (row.get[0] === 'money' ? `+${money(row.get[1])}` : `+${goodWords(row.get)}`)

/** 刮刮卡里的东西：图标和名字（cash 是 5 份小奖，金额另外写）。 */
export const PRIZE_ICONS: Record<Prize, IconKind> = {
  coal: 'coal', torch: 'torch', spyglass: 'spyglass', map: 'map', dig: 'pickaxe', shield: 'shield', table: 'table', flint: 'flint', cash: 'emerald',
}

/** 摊子上摆着哪几样（远处、没放大时画在卡上的小图标）。 */
export function stallGoods(shop: PublicShop): IconKind[] {
  if (shop.type === 'scratch') return []
  const goods = shop.rows.filter(row => row.left > 0).map(row => (shop.type === 'buy' ? row.give[0] : row.get[0]))
  return [...new Set(goods)].filter((good): good is Thing => good !== 'money').map(good => GOOD_ICONS[good])
}
