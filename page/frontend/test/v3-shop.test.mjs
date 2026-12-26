import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 流浪商人的摊子（docs/V3_ITEMS.md §28，docs/ITEM_UX.md §7）：用词、每一行能不能成交、打火石的预览。
let server
let shop
let aim
let items
before(async () => {
  // 页面上才有的几样（aim.ts 带着 state.ts，一加载就要用）
  globalThis.window = { location: { href: 'https://game.test/v3/' }, matchMedia: () => ({ matches: true }) }
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  globalThis.__API_BASE__ = '/v3/api/'
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  shop = await server.ssrLoadModule('/v3/src/shop.ts')
  aim = await server.ssrLoadModule('/v3/src/aim.ts')
  items = await server.ssrLoadModule('/v3/src/items.ts')
})
after(async () => { await server?.close() })

const me = (extra = {}) => ({ chances: 3, shield: false, shields: 0, spyglasses: 0, points: 100, digs: 0, peeks: [], status: 'playing', lastResult: null, coal: 0, stick: 0,
  items: { torch: 0, map: 0, potion: 0, ender: 0, table: 0, key: 0, flint: 0, pick: { h: 0, v: 0, x: 0 } }, ...extra })
const rules = { items: 2 }
const sell = { type: 'sell', rows: [{ give: ['money', 66], get: ['torch', 2], left: 4 }, { give: ['money', 300], get: ['shield', 1], left: 1 }, { give: ['money', 57], get: ['dig', 1], left: 0 }] }
const buy = { type: 'buy', rows: [{ give: ['dig', 1], get: ['money', 15], left: 4 }, { give: ['flint', 1], get: ['money', 45], left: 2 }] }
const swap = { type: 'swap', rows: [{ give: ['shield', 1], get: ['dig', 1], left: 2 }, { give: ['stick', 2], get: ['coal', 1], left: 0 }] }
const scratch = { type: 'scratch', price: 55, sold: [1, 0, 0, 1, 0] }

test('东西的名字、单位和游戏站的一样', async () => {
  const game = await import('../../../game/shared/rules.mjs')
  assert.deepEqual(shop.GOOD_NAMES, game.GOOD_NAMES)
  assert.deepEqual(shop.GOOD_UNITS, game.GOOD_UNITS)
  for (const type of game.SHOP_TYPES) assert.equal(shop.STALLS[type].name, game.SHOP_NAMES[type])
  assert.equal(shop.goodWords(['torch', 2]), game.goodWords(['torch', 2]))
})

test('绿宝石多便宜时只有换货商，和游戏站的一样', async () => {
  const game = await import('../../../game/shared/rules.mjs')
  assert.equal(shop.SHOP_MIN_REWARD, game.SHOP_MIN_REWARD)
  for (const smallReward of [1, 4, 5, 6]) assert.equal(shop.swapOnly({ smallReward }), game.swapOnly({ smallReward }))
})

test('卡上面那一行：名字、还剩多少，都没了是收摊了', () => {
  assert.equal(shop.stallName(sell), '流浪商人·杂货商')
  assert.equal(shop.stallSummary(sell), '还剩 5 份')
  assert.equal(shop.stallSummary(buy), '还收 6 份')
  assert.equal(shop.stallSummary(swap), '还能换 2 次')
  assert.equal(shop.stallSummary(scratch), '还剩 3 张')
  assert.equal(shop.stallSummary({ type: 'scratch', price: 55, sold: [1, 1] }), '收摊了')
  assert.equal(shop.stallSummary({ type: 'swap', rows: [{ give: ['stick', 2], get: ['coal', 1], left: 0 }] }), '收摊了')
  // 远处画在卡上的小图标：还有货的那几样，回收商画他收的
  assert.deepEqual(shop.stallGoods(sell), ['torch', 'shield'])
  assert.deepEqual(shop.stallGoods(buy), ['pickaxe', 'flint'])
  assert.deepEqual(shop.stallGoods(scratch), [])
})

test('一行现在为什么不能成交：按钮的位置上写的', () => {
  assert.equal(shop.rowBlocked(sell, sell.rows[0], me(), rules), null)
  assert.equal(shop.rowBlocked(sell, sell.rows[0], me({ points: 39 }), rules), '差 0.27')
  assert.equal(shop.rowBlocked(sell, sell.rows[2], me(), rules), '卖完了')
  // 盾牌带满 3 面买不了，钱不够先说带满了
  assert.equal(shop.rowBlocked(sell, sell.rows[1], me({ points: 500, shield: true, shields: 3 }), rules), '带满了')
  assert.equal(shop.rowBlocked(sell, sell.rows[1], me({ points: 500, shield: true, shields: 2 }), rules), null)
  assert.equal(shop.rowBlocked(buy, buy.rows[0], me(), rules), null)
  assert.equal(shop.rowBlocked(buy, buy.rows[1], me(), rules), '你的不够')
  assert.equal(shop.rowBlocked(buy, { ...buy.rows[0], left: 0 }, me(), rules), '收够了')
  assert.equal(shop.rowBlocked(swap, swap.rows[0], me(), rules), '你的不够')
  assert.equal(shop.rowBlocked(swap, swap.rows[0], me({ shield: true, shields: 1 }), rules), null)
  assert.equal(shop.rowBlocked(swap, swap.rows[1], me({ stick: 2 }), rules), '换完了')
  assert.equal(shop.ticketBlocked(scratch, me()), null)
  assert.equal(shop.ticketBlocked(scratch, me({ points: 50 })), '差 0.05')
  // 没登录、还没读到自己的：什么都没有
  assert.equal(shop.rowBlocked(sell, sell.rows[0], null, rules), '差 0.66')
})

test('选中以后顶上那一行说再点一次会怎样；成交以后飘到手的', () => {
  assert.equal(shop.armedWords(sell, 0), '再点一次：花 0.66 买火把 2 个')
  assert.equal(shop.armedWords(buy, 0), '再点一次：卖镐子 1 次，得 0.15')
  assert.equal(shop.armedWords(swap, 0), '再点一次：盾牌 1 面换镐子 1 次')
  assert.equal(shop.armedWords(scratch, 1), '再点一次：花 0.55 买这张')
  assert.equal(shop.armedWords(sell, 9), '')
  assert.equal(shop.gainWords(sell.rows[0]), '+火把 2 个')
  assert.equal(shop.gainWords(buy.rows[0]), '+0.15')
})

test('打火石：点没挖开的格子，预览是那一格和它周围；手里的打火石算还能挖', () => {
  const card = { id: 1, x: 0, y: 0, size: 5, cells: Array(25).fill(null), left: {}, finished: false }
  card.cells[0] = { kind: 'emerald', uid: 1, name: 'a', at: 1 }
  const closed = aim.aimInfo('flint', card, 12, me(), 2)
  assert.equal(closed.ok, true)
  assert.equal(closed.words, '点燃这一格')
  assert.deepEqual([...closed.cells].sort((a, b) => a - b), [6, 7, 8, 11, 12, 13, 16, 17, 18])
  const opened = aim.aimInfo('flint', card, 0, me(), 2)
  assert.equal(opened.ok, false)
  assert.equal(opened.words, '要点没挖开的格子')
  const last = me({ chances: 0, items: { torch: 0, map: 0, potion: 0, ender: 0, table: 0, key: 0, flint: 1, pick: { h: 0, v: 0, x: 0 } } })
  assert.equal(items.outOfPicks(last), false)
  assert.equal(items.isLastDig(last, 'flint'), true)
  assert.equal(items.outOfPicks(me({ chances: 0 })), true)
})
