import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 导播台（v3/src/director/，docs/V3_ITEMS.md §26）：按第几挖拼地图、挑精彩、接推送。
let server
let data
let source
before(async () => {
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  data = await server.ssrLoadModule('/v3/src/director/data.ts')
  source = await server.ssrLoadModule('/v3/src/director/source.ts')
})
after(() => server?.close())

const T0 = Date.parse('2026-12-03T20:00:00+08:00')
const money = cents => (cents / 100).toFixed(2)
const rules = { difficulty: 'normal', smallReward: 10, tntPercent: 25, initialChances: 7, appleCap: 0, totemBonus: 3, bigMultiplier: 5 }

/** 一局：第 1 张卡 5×5，第 3 挖挖到珍珠长出第 2 张 */
function replayOf(digs, extra = {}) {
  return {
    v: 1, over: false, seq: digs.at(-1)?.s ?? 0, rules, pool: 10000, left: 9000, openedAt: T0, deadlineAt: null,
    stats: { digs: digs.length, players: 4, claimed: 0, claimedPoints: 0 },
    names: { 1: '老周', 2: 'kiko', 3: 'momo', 4: '阿土' },
    cards: [{ id: 1, x: 0, y: 0, size: 5, born: 0 }, { id: 2, x: 1, y: 0, size: 5, born: 3, burned: [[7, 'emerald', T0 + 4500]], closedAt: T0 + 9000 }],
    digs, ...extra,
  }
}
const dig = (s, u, c, i, k, more = {}) => ({ s, u, c, i, k, t: T0 + s * 1000, ...more })

test('第几挖时的地图：长出来以后才有那张卡；格子按挖的先后开；岩浆、监守者按时刻', () => {
  const replay = replayOf([dig(1, 1, 1, 0, 'emerald'), dig(2, 2, 1, 1, 'tnt'), dig(3, 3, 1, 2, 'pearl'), dig(4, 4, 2, 0, 'emerald'), dig(5, 1, 2, 1, 'diamond'), dig(9, 2, 2, 2, 'emerald')])
  assert.deepEqual([...data.cardsAt(replay, 2).keys()], [1])
  const at3 = data.cardsAt(replay, 3)
  assert.deepEqual([...at3.keys()], [1, 2])
  assert.equal(at3.get(1).card.cells[2].kind, 'pearl')
  assert.equal(at3.get(1).card.cells[3], null)
  assert.equal(at3.get(2).card.cells[7], null)
  const at5 = data.cardsAt(replay, 5)
  assert.equal(at5.get(2).card.cells[7].burn, 1)
  assert.equal(at5.get(2).opened[1].u, 1)
  assert.equal(at5.get(2).card.closed, undefined)
  assert.equal(data.cardsAt(replay, 6).get(2).card.closed, true)
})

test('快版拼地图和逐挖重拼的一样；没变的卡用上次那一份', () => {
  const replay = replayOf([dig(1, 1, 1, 0, 'emerald'), dig(2, 2, 1, 1, 'tnt'), dig(3, 3, 1, 2, 'pearl'), dig(4, 4, 2, 0, 'emerald'), dig(5, 1, 2, 1, 'diamond'), dig(9, 2, 2, 2, 'emerald')])
  const build = data.cardsBuilder(replay)
  for (const n of [0, 2, 3, 5, 6, 4, 1, 6]) {
    const slow = data.cardsAt(replay, n)
    const fast = build(n)
    assert.deepEqual([...fast.keys()], [...slow.keys()])
    for (const [id, entry] of slow) {
      assert.deepEqual(fast.get(id).card, entry.card)
      assert.deepEqual(fast.get(id).opened, entry.opened)
    }
  }
  assert.equal(build(6).get(1), build(5).get(1))
})

test('精彩：单独的钻石不算；连着被炸、刚中大奖就被炸、连中大奖、监守者醒了；同一挖只列一次', () => {
  const replay = replayOf([
    dig(1, 1, 1, 0, 'tnt'), dig(2, 1, 1, 1, 'tnt'), dig(3, 1, 1, 2, 'emerald'), dig(4, 1, 1, 3, 'tnt'),
    dig(5, 2, 1, 4, 'diamond'), dig(6, 2, 1, 5, 'tnt'),
    dig(7, 3, 1, 6, 'diamond'), dig(8, 3, 1, 7, 'diamond'),
    dig(9, 4, 2, 0, 'diamond'),
    // 盾牌挡住的不算炸
    dig(10, 4, 1, 8, 'tnt', { x: '用盾牌挡住了 TNT' }), dig(11, 4, 1, 9, 'tnt', { x: '用盾牌挡住了 TNT' }), dig(12, 4, 1, 10, 'tnt'),
  ])
  const list = data.highlightsOf(replay, replay.digs.length, money)
  assert.deepEqual(list.map(item => [item.seq, item.title]), [[1, '连着被炸'], [5, '刚中大奖就被炸'], [7, '连中大奖'], [9, '监守者醒了']])
  assert.equal(list[0].sub, '老周 连着 4 挖，炸了 3 次')
  assert.equal(list[2].sub, 'momo 连着 2 挖都是钻石')
  // 还没放到的不算
  assert.deepEqual(data.highlightsOf(replay, 4, money).map(item => item.title), ['连着被炸'])
})

test('精彩每种只留最极端的 10 条：越长越前；开了特殊区块不算', () => {
  const digs = []
  let s = 0
  // 15 个人各连着炸 3～7 挖（每人放在自己的卡格子上，格子随便），再有一个人挖到末影之眼开了末地宝藏
  for (let u = 1; u <= 15; u++) for (let k = 0; k < 3 + (u % 5); k++) digs.push(dig(++s, u, 1, s % 25, 'tnt'))
  digs.push(dig(++s, 99, 1, 0, 'eye'))
  const replay = replayOf(digs, { cards: [{ id: 1, x: 0, y: 0, size: 5, born: 0 }, { id: 2, x: 1, y: 0, size: 3, kind: 'end', born: s }] })
  replay.names = Object.fromEntries(Array.from({ length: 99 }, (_, i) => [i + 1, `p${i + 1}`]))
  const list = data.highlightsOf(replay, replay.digs.length, money)
  assert.equal(list.length, 10)
  assert.ok(list.every(item => item.title === '连着被炸'))
  // 连着 7 挖的 3 个人、6 挖的 3 个、5 挖的 3 个都在，4 挖的只剩 1 个（一样长时先来的）
  const lengths = list.map(item => Number(item.sub.match(/连着 (\d+) 挖/)[1])).sort((a, b) => b - a)
  assert.deepEqual(lengths, [7, 7, 7, 6, 6, 6, 5, 5, 5, 4])
})

test('结束后：一挖亏最多（和别的一条说的是同一挖时不单列）、一挖赚最多、盾牌挡下一大笔；苹果按加减多少看出有没有翻倍', () => {
  const replay = replayOf([
    dig(1, 1, 1, 0, 'emerald', { a: 10, p: 10 }), dig(2, 1, 1, 1, 'apple', { a: 10, p: 20 }), dig(3, 1, 1, 2, 'tnt', { a: -5, p: 15 }),
    dig(4, 2, 1, 3, 'diamond', { a: 50, p: 50 }), dig(5, 2, 1, 4, 'emerald', { a: 10, p: 60 }),
    dig(6, 3, 1, 5, 'apple', { a: 300, p: 600 }), dig(7, 3, 1, 6, 'tnt', { a: 0, p: 600, b: 1 }),
  ], { over: true, cards: [{ id: 1, x: 0, y: 0, size: 5, born: 0 }] })
  assert.equal(data.bigOf(replay.digs[1]), true)
  assert.equal(data.bigOf(replay.digs[5]), true)
  assert.equal(data.textOf(replay.digs[6]), '用盾牌挡住了 TNT')
  const titles = data.highlightsOf(replay, replay.digs.length, money).map(item => `${item.seq} ${item.title} ${item.sub}`)
  assert.deepEqual(titles, [
    // 一挖亏最多正是这一下：不再单列
    '2 刚中大奖就被炸 老周 附魔金苹果刚翻倍，下一挖踩中了 TNT（−0.05）',
    '6 一挖赚最多 momo 附魔金苹果让奖励翻倍，+3.00',
    '7 盾牌挡下一大笔 momo 用盾牌挡住了 TNT，少亏 1.50',
  ])
  const people = data.playersAt(replay, replay.digs.length)
  assert.deepEqual(people.map(player => [player.name, player.points]), [['momo', 600], ['kiko', 60], ['老周', 15]])
  const file = data.exportOf(replay, 'hb1')
  assert.equal(file.digs[2].cell, 'A3')
  assert.equal(file.digs[2].amount, -5)
})

test('推送：接着的放上，长出的卡记第几挖，接不上的要重新要整局，旧的不要', () => {
  const replay = replayOf([dig(1, 1, 1, 0, 'emerald')])
  const cell = (seq, more = {}) => ({ type: 'cell', seq, cardId: 1, index: seq, cell: { kind: 'pearl', uid: 3, name: 'momo', at: T0 + seq * 1000 }, newCard: null, text: '末影珍珠长出了一张新卡', left: 8000, over: false, stats: replay.stats, ...more })
  assert.equal(source.acceptCell(replay, cell(1)), 'skip')
  assert.equal(source.acceptCell(replay, cell(3)), 'gap')
  assert.equal(source.acceptCell(replay, cell(2, { newCard: { id: 3, x: 0, y: 1, size: 6, cells: [], finished: false } })), 'ok')
  assert.deepEqual(replay.digs.at(-1), { s: 2, u: 3, c: 1, i: 2, k: 'pearl', t: T0 + 2000, x: '末影珍珠长出了一张新卡', l: 8000 })
  assert.deepEqual(replay.cards.at(-1), { id: 3, x: 0, y: 1, size: 6, born: 2 })
  assert.equal(replay.left, 8000)
  assert.equal(source.acceptCell(replay, cell(3, { over: true })), 'ok')
  assert.equal(replay.over, true)
})

test('整局没读到：攒着的先接在手上这份后面，接不上的留着', () => {
  const replay = replayOf([dig(1, 1, 1, 0, 'emerald')])
  const cell = (seq, more = {}) => ({ type: 'cell', seq, cardId: 1, index: seq, cell: { kind: 'emerald', uid: 3, name: 'momo', at: T0 + seq * 1000 }, newCard: null, text: '', left: 8000, over: false, stats: replay.stats, ...more })
  assert.deepEqual(source.acceptHeld(replay, [cell(1), cell(2), cell(3), cell(5)]).map(message => message.seq), [5])
  assert.equal(replay.digs.length, 3)
  assert.deepEqual(source.acceptHeld(replay, [cell(4, { over: true })]), [])
  assert.equal(replay.over, true)
})

test('奖池跟着时间轴：新局每挖记了的是准的；以前结束的局按手上的估（约）；以前还在进行的局拖回去不知道', () => {
  // 新局：每挖带 l
  const exact = replayOf([dig(1, 1, 1, 0, 'emerald', { l: 9990 }), dig(2, 2, 1, 1, 'emerald', { l: 9980 })], { left: 9980 })
  const s1 = data.poolSeries(exact)
  assert.deepEqual(data.poolAt(exact, s1, 1), { value: 9990, approx: false })
  assert.deepEqual(data.poolAt(exact, s1, 0), { value: 10000, approx: false })
  // 以前结束的局：奖池减去每人当时手上的；最后一挖写游戏站的准数
  const old = replayOf([dig(1, 1, 1, 0, 'emerald', { a: 10, p: 10 }), dig(2, 2, 1, 1, 'diamond', { a: 50, p: 50 }), dig(3, 1, 1, 2, 'tnt', { a: -3, p: 7 })], { over: true, left: 9950 })
  const s2 = data.poolSeries(old)
  assert.deepEqual(data.poolAt(old, s2, 1), { value: 9990, approx: true })
  assert.deepEqual(data.poolAt(old, s2, 2), { value: 9940, approx: true })
  assert.deepEqual(data.poolAt(old, s2, 3), { value: 9950, approx: false })
  // 以前还在进行的局：中间的不知道，最新一挖写现在的
  const running = replayOf([dig(1, 1, 1, 0, 'emerald'), dig(2, 2, 1, 1, 'emerald'), dig(3, 3, 1, 2, 'emerald', { l: 9970 })], { left: 9970 })
  const s3 = data.poolSeries(running)
  assert.equal(data.poolAt(running, s3, 1), null)
  assert.deepEqual(data.poolAt(running, s3, 3), { value: 9970, approx: false })
  // 曲线：有数的才画，没数的那段断开
  assert.ok(data.poolCurve(old, s2).line.startsWith('M'))
  assert.equal(data.poolCurve(running, s3), null)
})

test('火把：记了时刻的到那时才插上；没记时刻的只在最新一挖；卡关了不画；推送来的整张卡换上它的火把', () => {
  const replay = replayOf([dig(1, 1, 1, 0, 'emerald'), dig(2, 2, 1, 1, 'emerald'), dig(3, 3, 1, 2, 'emerald')], {
    cards: [{ id: 1, x: 0, y: 0, size: 5, born: 0, torches: [{ at: 0, level: 1, name: '老周', v: 2, t: T0 + 2500 }, { at: 1, level: 0, name: 'kiko', v: 2 }] }],
  })
  const torchesAt = n => (data.cardsAt(replay, n).get(1).card.torches ?? []).map(torch => torch.at)
  assert.deepEqual(torchesAt(2), [])
  assert.deepEqual(torchesAt(3), [0, 1])
  const build = data.cardsBuilder(replay)
  assert.deepEqual((build(2).get(1).card.torches ?? []).map(torch => torch.at), [])
  assert.deepEqual(build(3).get(1).card.torches.map(torch => torch.at), [0, 1])
  // 推送：插了一个新的
  assert.equal(source.acceptCard(replay, { type: 'card', card: { id: 1, torches: [{ at: 0, level: 1, name: '老周', v: 2, t: T0 + 2500 }, { at: 4, level: 3, name: 'momo', v: 2, t: T0 + 9000 }] }, left: 7000 }), true)
  assert.equal(replay.left, 7000)
  assert.deepEqual(data.cardsBuilder(replay)(3).get(1).card.torches.map(torch => torch.at), [0, 4])
  // 卡关了不画
  replay.cards[0].closedAt = T0 + 2600
  assert.equal(data.cardsAt(replay, 3).get(1).card.torches, undefined)
})

test('重读整局：同一时间只读一份；读着的时候又要的不丢，读完再读一次', async () => {
  let runs = 0
  const gates = []
  const reload = data.oneAtATime(() => new Promise(resolve => { runs += 1; gates.push(resolve) }))
  const turn = () => new Promise(resolve => setImmediate(resolve))
  void reload.go()
  void reload.go()
  void reload.go()
  assert.deepEqual([runs, reload.running()], [1, true])
  gates[0](false)
  await turn()
  assert.equal(runs, 2)
  // 接不上：自己说还要再读
  gates[1](true)
  await turn()
  assert.equal(runs, 3)
  gates[2](false)
  await turn()
  assert.deepEqual([runs, reload.running()], [3, false])
})
