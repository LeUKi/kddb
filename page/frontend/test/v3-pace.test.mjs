import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MineRoom } from '../../../game/worker/room.mjs'
import { EARLY_MS, onTime, RoundTrips, sendableAt } from '../v3/src/pace.ts'

const NOW = Date.parse('2026-12-26T12:00:00+08:00')
const info = { id: 'hb', status: 'active', paused: false, unit: 'LDC', pool: '100.00', params: { interval: 3, initialChances: 20, creeper: 0 }, openedAt: new Date(NOW - 1000).toISOString(), deadlineAt: null }
const memory = () => {
  const map = new Map()
  return { get: async key => structuredClone(map.get(key)), put: async entries => { for (const [k, v] of Object.entries(entries)) map.set(k, structuredClone(v)) }, list: async ({ prefix }) => new Map([...map].filter(([k]) => k.startsWith(prefix))), delete: async keys => keys.filter(k => map.delete(k)).length }
}
const room = () => new MineRoom(memory(), { seed: () => 'pace', sign: async () => '' })

test('提早量是最近几次里最快的来回；没量过不提早', () => {
  const trips = new RoundTrips()
  assert.equal(trips.lead, 0)
  for (const ms of [300, 260, 410, -1, 60_000]) trips.add(ms)
  assert.equal(trips.lead, 245)
  assert.equal(sendableAt(1000, 3000, trips.lead), 3755)
  assert.equal(sendableAt(1000, 0, trips.lead), 1000)
  // 网络变慢了：八次以后就不按以前那次快的算
  for (let n = 0; n < 8; n++) trips.add(500)
  assert.equal(trips.lead, 485)
  trips.clear()
  assert.equal(trips.lead, 0)
})

test('早到一点：等够了自己再发一次；早很多的、别人先挖了的照旧说，间隔一点没少', async () => {
  const mine = room()
  const { game } = await mine.state(info, 1, 'a', NOW)
  const [a, b, c] = game.cards[0].cells.map((_, index) => index).filter(index => !game.cards[0].fixed?.[index])
  await mine.dig(info, 1, 'a', { cardId: 1, index: a }, NOW, { compact: true })
  // 踩到蜘蛛网要多等：按游戏站说的还要等多久来
  const cooling = mine.me(info, mine.game, mine.players.get(1), NOW).coolingMs
  let at = NOW + cooling - 40, calls = 0
  const send = index => async () => { calls += 1; return (await mine.dig(info, 1, 'a', { cardId: 1, index }, at, { compact: true })).answer }
  const sleep = async ms => { at += ms }
  assert.equal((await onTime(send(b), sleep)).ok, true)
  assert.equal(calls, 2)
  assert.ok(at >= NOW + cooling)
  calls = 0
  assert.equal((await onTime(send(c), sleep)).ok, false)
  assert.equal(calls, 1)
  await mine.dig(info, 2, 'b', { cardId: 1, index: c }, at, { compact: true })
  at += 60_000
  calls = 0
  assert.equal((await onTime(send(c), sleep)).ok, false)
  assert.equal(calls, 1)
})

test('只量到一次很慢的：最多提早 EARLY_MS，早到了自己还能再发', () => {
  const trips = new RoundTrips()
  trips.add(1800)
  assert.equal(trips.lead, EARLY_MS)
})
