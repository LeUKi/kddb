import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 加注（docs/V3_ITEMS.md §30）在网页这边：奖池变大、分完了接着开、顶上那句提示、导播台的动态和曲线。
let server
let live
let raise
let data
let source
let owner
before(async () => {
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  live = await server.ssrLoadModule('/v3/src/live.ts')
  raise = await server.ssrLoadModule('/v3/src/raise.ts')
  data = await server.ssrLoadModule('/v3/src/director/data.ts')
  source = await server.ssrLoadModule('/v3/src/director/source.ts')
  owner = await server.ssrLoadModule('/v3/src/ownerRules.ts')
})
after(async () => { await server?.close() })

const stats = { digs: 5, players: 1, claimed: 0, claimedPoints: 0 }
const game = fields => ({ seq: 5, rules: {}, pool: 1000, left: 0, deadlineAt: null, wrapUpAt: null, over: true, stats, cards: [], feed: [], ...fields })
const money = units => (units / 100).toFixed(2)

test('加注：奖池变大，分完了停下的局接着开；推送和问来的回答先后到，不会加两遍', () => {
  const push = { type: 'raise', seq: 5, name: '小明', amount: 500, at: 1, pool: 1500, left: 500, over: false, resumed: true }
  const pool = { type: 'pool', seq: 5, pool: 1500, left: 500, over: false }
  for (const messages of [[push, pool], [pool, push]]) {
    const { game: next } = live.mergeLive(game(), new Map(), messages)
    assert.deepEqual([next.pool, next.raised, next.left, next.over], [1500, 500, 500, false])
  }
})

test('手上已经更新时，晚到的只改奖池的总数，不改还剩多少；不认识的推送跳过', () => {
  const { game: next } = live.mergeLive(game({ seq: 7, left: 480, over: false, pool: 1500, raised: 500 }), new Map(), [
    { type: 'pool', seq: 5, pool: 1500, left: 500, over: false }, { type: '以后的' },
  ])
  assert.deepEqual([next.seq, next.pool, next.raised, next.left], [7, 1500, 500, 480])
})

test('红包页的奖池比游戏站的大才去问：按最小单位比；没公开数量的不问', () => {
  assert.equal(raise.raisedBeyond('15.00', game()), true)
  assert.equal(raise.raisedBeyond('10.00', game()), false)
  assert.equal(raise.raisedBeyond('10.10', game({ pool: 1010 })), false)
  assert.equal(raise.raisedBeyond('2000', game({ pool: 2000, rules: { step: '1' } })), false)
  assert.equal(raise.raisedBeyond(null, game()), false)
  assert.equal(raise.raisedBeyond('15.00', null), false)
})

test('顶上那句：谁加注了多少；几笔一起到合成一句；还能挖的人多一句', () => {
  const one = [{ name: 'xiaoming', amount: 5000 }]
  assert.equal(raise.raiseWords(one, money, '🐟', false), 'xiaoming 加注了 50.00 🐟')
  assert.equal(raise.raiseWords(one, money, '🐟', true), 'xiaoming 加注了 50.00 🐟，可以接着挖了')
  assert.equal(raise.raiseWords([{ name: '', amount: 100 }], money, '🐟', false), '有人加注了 1.00 🐟')
  assert.equal(raise.raiseWords([...one, { name: 'a', amount: 100 }], money, '🐟', false), 'xiaoming、a 一共加注了 51.00 🐟')
  assert.equal(raise.raiseWords([...one, { name: 'a', amount: 100 }, { name: 'b', amount: 100 }], money, '🐟', false), 'xiaoming、a 等 3 人一共加注了 52.00 🐟')
})

test('规则卡的奖池写上加注来的', () => {
  const rules = { difficulty: 'normal', smallReward: 29, tntPercent: 25, initialChances: 20, appleCap: 0, totemBonus: 3, bigMultiplier: 5 }
  assert.equal(owner.ruleRows(rules, 15000, '🐟', 5000).at(-1).value, '150.00 🐟（其中加注来的 50.00），绿宝石每颗 0.29')
})

const dig = (s, l) => ({ s, u: 1, c: 1, i: s, k: 'emerald', t: s * 1000, l })
const replay = fields => ({
  v: 1, over: false, seq: 3, rules: {}, pool: 1600, left: 1570, openedAt: 0, deadlineAt: null, stats, names: { 1: '老周' },
  cards: [{ id: 1, x: 0, y: 0, size: 5, born: 0 }], digs: [dig(1, 1090), dig(2, 1080), dig(3, 1570)],
  raises: [{ s: 0, name: 'a', amount: 100, at: 500 }, { s: 2, name: 'b', amount: 300, at: 2100 }, { s: 2, name: 'c', amount: 200, at: 2200 }], ...fields,
})

test('导播台的动态：加注插在它后面那一挖之前，拖回去就看不到以后的', () => {
  const words = (n, max = 120) => data.feedAt(replay(), n, max).map(item => item.raise?.name ?? item.dig.s)
  assert.deepEqual(words(3), [3, 'c', 'b', 2, 1, 'a'])
  assert.deepEqual(words(2), ['c', 'b', 2, 1, 'a'])
  assert.deepEqual(words(1), [1, 'a'])
  assert.deepEqual(words(0), ['a'])
  assert.deepEqual(words(3, 2), [3, 'c'])
  assert.deepEqual(data.feedAt(replay({ raises: undefined }), 3, 120).length, 3)
})

test('导播台的奖池：开局是没加注以前的，加注那一下涨上去；下载的文件带每一笔', () => {
  const one = replay()
  const series = data.poolSeries(one)
  assert.deepEqual([0, 1, 2, 3].map(n => data.poolAt(one, series, n).value), [1100, 1090, 1580, 1570])
  assert.ok(data.poolCurve(one, series).line.startsWith('M0.0,'))
  assert.deepEqual(data.exportOf(one, 'hb1').raises[1], { afterSeq: 2, at: new Date(2100).toISOString(), name: 'b', amount: 300 })
})

test('导播台接推送：记一笔、奖池变大；能加注的红包奖池分完了不算结束', () => {
  const one = replay({ raises: [], pool: 1000, left: 0 })
  const cell = seq => ({ type: 'cell', seq, cardId: 1, index: seq, cell: { kind: 'emerald', uid: 1, name: '老周', at: seq }, newCard: null, text: '', left: 0, over: true, stats })
  source.acceptCell(one, cell(4))
  assert.equal(one.over, false)
  source.acceptRaise(one, { type: 'raise', seq: 4, name: '小明', amount: 500, at: 9, pool: 1500, left: 500, over: false, resumed: true })
  assert.deepEqual([one.pool, one.left, one.raises], [1500, 500, [{ s: 4, name: '小明', amount: 500, at: 9 }]])
  const closed = replay({ raises: undefined })
  source.acceptCell(closed, cell(4))
  assert.equal(closed.over, true)
})
