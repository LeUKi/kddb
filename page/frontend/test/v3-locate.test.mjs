import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 定位（docs/V3_ITEMS.md §29）：哪些算能去的地方、点一行去哪个、画面边上的箭头放在哪。
let server
let locate
before(async () => {
  globalThis.window = { location: { href: 'https://game.test/v3/' }, matchMedia: () => ({ matches: true }) }
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  globalThis.__API_BASE__ = '/v3/api/'
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  locate = await server.ssrLoadModule('/v3/src/locate.ts')
})
after(async () => { await server?.close() })

const open = { kind: 'ore', uid: 1, name: 'a', at: 1 }
/** 5×5 的卡：dug 是挖开的格子 */
const card = (id, x, y, dug = [], extra = {}) => ({ id, x, y, size: 5, cells: Array.from({ length: 25 }, (_, index) => (dug.includes(index) ? open : null)), finished: false, ...extra })
const green = (at, t) => ({ at, level: 0, name: 'a', v: 2, ...(t ? { t } : {}) })
const sell = left => ({ type: 'sell', rows: [{ give: ['money', 10], get: ['dig', 1], left }] })
const me = (key = 0, vaultsOpened = []) => ({ items: { torch: 0, map: 0, potion: 0, ender: 0, table: 0, key, pick: { h: 0, v: 0, x: 0 } }, vaultsOpened })

test('绿色火把：只算第 2 版的绿色、周围还有能挖的格子；挖完、卡关了就不算', () => {
  // 插在正中（12），周围 8 格都没挖
  const one = card(1, 0, 0, [12], { torches: [green(12, 100)] })
  assert.equal(locate.greenLeft(one, one.torches[0]), 8)
  // 角上（0）只有 3 格邻居；其中一格是固定的（装饰），一格挖开了
  const corner = card(2, 1, 0, [0, 1], { torches: [green(0)], fixed: { 5: 'deco' } })
  assert.equal(locate.greenLeft(corner, corner.torches[0]), 1)
  // 黄色的、第 1 版的（插在角上）不算
  assert.equal(locate.greenLeft(one, { at: 12, level: 1, name: 'a', v: 2 }), 0)
  assert.equal(locate.greenLeft(one, { at: 12, level: 0, name: 'a' }), 0)
  // 周围都挖开了、卡关了
  const done = card(3, 2, 0, [6, 7, 8, 11, 12, 13, 16, 17, 18], { torches: [green(12)] })
  assert.equal(locate.greenLeft(done, done.torches[0]), 0)
  assert.equal(locate.greenLeft({ ...one, closed: true }, one.torches[0]), 0)
  const targets = locate.targetsOf([one, corner, done], me())
  assert.deepEqual(targets.torch.map(target => [target.key, target.left, target.t]), [['torch:1:12', 8, 100], ['torch:2:0', 1, undefined]])
})

test('流浪商人只算还有货的；宝库只在手里有试炼钥匙时列，开过的、开完的不算', () => {
  const cards = [card(1, 0, 0, [], { kind: 'shop', shop: sell(3) }), card(2, 1, 0, [], { kind: 'shop', shop: sell(0) }),
    card(3, 0, 1, [], { kind: 'shop', shop: { type: 'scratch', price: 5, sold: [1, 0, 1] } }),
    card(4, 2, 2, [], { kind: 'trial', fixed: { 6: 'vault', 8: 'vault', 12: 'vault' }, vaults: { 6: 2, 8: 0, 12: 1 } })]
  const none = locate.targetsOf(cards, me())
  assert.deepEqual(none.stall.map(target => [target.cardId, target.left]), [[1, 3], [3, 1]])
  assert.deepEqual(none.vault, [])
  assert.deepEqual(locate.targetsOf(cards, me(1)).vault.map(target => [target.cardId, target.left]), [[4, 2]])
  assert.deepEqual(locate.targetsOf(cards, me(1, ['4:6'])).vault.map(target => target.left), [1])
  assert.deepEqual(locate.targetsOf(cards, me(1, ['4:6', '4:12'])).vault, [])
  assert.deepEqual(locate.targetsOf([{ ...cards[3], closed: true }], me(1)).vault, [])
  // 名单没变就是一样的（按钮不重画）；少了一份就不一样
  assert.equal(locate.sameTargets(none, locate.targetsOf(cards.map(item => ({ ...item })), me())), true)
  assert.equal(locate.sameTargets(none, locate.targetsOf([{ ...cards[0], shop: sell(2) }, ...cards.slice(1)], me())), false)
})

test('点一行：去离你最近的、这一圈没去过的；转完一圈从头来；挖完的跳过，新出现的排进来；你在的这张先不算', () => {
  const at = (key, x, y) => ({ kind: 'stall', key, cardId: Number(key), x, y, left: 1 })
  const list = [at('1', 0, 0), at('2', 3, 0), at('3', 1, 0), at('4', 0, 5)]
  // 你在 (0,0) 那个摊子上：先去别的里最近的
  let step = locate.nextTarget(list, new Set(), { x: 0, y: 0 })
  assert.equal(step.target.key, '3')
  step = locate.nextTarget(list, step.seen, { x: 1, y: 0 })
  assert.equal(step.target.key, '1')
  step = locate.nextTarget(list, step.seen, { x: 0, y: 0 })
  assert.equal(step.target.key, '2')
  // 第 4 个卖完了，名单里没有了；又多了一个新的，排进这一圈
  const changed = [...list.slice(0, 3), at('5', 3, 1)]
  step = locate.nextTarget(changed, step.seen, { x: 3, y: 0 })
  assert.equal(step.target.key, '5')
  // 都去过了：从头再来一圈，不去你正在的这个
  step = locate.nextTarget(changed, step.seen, { x: 3, y: 1 })
  assert.equal(step.target.key, '2')
  assert.deepEqual([...step.seen], ['2'])
  // 只有一个、你就在它那儿：还是它；一个都没有
  assert.equal(locate.nextTarget([at('1', 0, 0)], new Set(['1']), { x: 0, y: 0 }).target.key, '1')
  assert.equal(locate.nextTarget([], new Set(), { x: 0, y: 0 }), null)
})

test('箭头指最新插的绿色火把；刚插上的（和上一份比）才响一声', () => {
  const old = card(1, 0, 0, [12], { torches: [green(12, 100)] })
  const targets = locate.targetsOf([old, card(2, 1, 0, [12], { torches: [green(12, 300)] }), card(3, 2, 0, [12], { torches: [green(12, 200)] })], me())
  assert.equal(locate.newestTorch(targets.torch).key, 'torch:2:12')
  assert.equal(locate.newestTorch([]), null)
  assert.equal(locate.leftWords(targets.torch[0]), '还有 8 格')
  const was = new Map([[1, old], [4, card(4, 3, 0, [12])]])
  // 没变的卡不算；新插的绿色算；新插的黄色不算；上一份里没有的卡（新长出来的）不算
  const after = [old, card(4, 3, 0, [12], { torches: [green(12, 400), { at: 7, level: 1, name: 'a', v: 2, t: 401 }] }), card(5, 4, 0, [12], { torches: [green(12, 402)] })]
  assert.deepEqual(locate.freshTorches(was, after).map(target => target.key), ['torch:4:12'])
  // 以前就有的那个火把旁边被人挖了一格：不是新插的
  assert.deepEqual(locate.freshTorches(new Map([[1, old]]), [card(1, 0, 0, [12, 13], { torches: [green(12, 100)] })]), [])
})

test('画面边上的箭头：不压在正在挖的卡上（挪到卡上方，放不下就下方），互相不叠，都在画面里', () => {
  const bounds = { left: 0, top: 0, right: 375, bottom: 480 }
  const box = { left: 16, top: 70, right: 359, bottom: 413 }
  const half = locate.MARKER_HALF
  const onCard = at => at.x + half.w > box.left && at.x - half.w < box.right && at.y + half.h > box.top && at.y - half.h < box.bottom
  // 贴在右边、和卡一样高的地方：挪到卡上方，横向夹在画面里
  const [right] = locate.layoutMarkers([{ x: 331, y: 240, angle: 0 }], bounds, box)
  assert.equal(onCard(right), false)
  assert.ok(right.y < box.top && right.x + half.w <= bounds.right && right.angle === 0, JSON.stringify(right))
  // 三个都指右边：都不压卡、互相不叠、都在画面里
  const three = locate.layoutMarkers([{ x: 331, y: 240 }, { x: 311, y: 250 }, { x: 331, y: 260 }], bounds, box)
  for (const [index, marker] of three.entries()) {
    assert.equal(onCard(marker), false, JSON.stringify(three))
    assert.ok(marker.x - half.w >= bounds.left && marker.x + half.w <= bounds.right && marker.y - half.h >= bounds.top && marker.y + half.h <= bounds.bottom, JSON.stringify(three))
    for (const other of three.slice(index + 1)) assert.ok(Math.abs(other.x - marker.x) >= half.w * 2 || Math.abs(other.y - marker.y) >= half.h * 2, JSON.stringify(three))
  }
  // 上方放不下（卡顶着画面上沿）：去下方
  const low = { left: 16, top: 10, right: 359, bottom: 353 }
  const [below] = locate.layoutMarkers([{ x: 331, y: 200 }], bounds, low)
  assert.ok(below.y - half.h >= low.bottom, JSON.stringify(below))
  // 没放大到单张卡（不用让）、本来就不压的：原地不动；没在指的还是 null
  assert.deepEqual(locate.layoutMarkers([{ x: 331, y: 240 }, null], bounds, null), [{ x: 331, y: 240 }, null])
  assert.deepEqual(locate.layoutMarkers([{ x: 190, y: 30 }], bounds, box), [{ x: 190, y: 30 }])
})
