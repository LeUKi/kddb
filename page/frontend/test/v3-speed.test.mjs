import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { speedPoints } from '../../../game/worker/speed.mjs'

// 匿名的速度统计（docs/PERF.md §8）：什么时候发、发什么；发的东西游戏站要认得。
let server
let Speed
before(async () => {
  globalThis.__API_BASE__ = '/v3/api/'
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  ;({ Speed } = await server.ssrLoadModule('/v3/src/speed.ts'))
})
after(() => server.close())

const make = (about = { v: 'BZpyOHRz', phone: true, again: false }) => {
  const said = []
  return { said, speed: new Speed(text => said.push(JSON.parse(text)), () => about) }
}

test('打开：第一次画出来的时间，减得掉等他点“允许”的时间；只发一回', () => {
  const { speed, said } = make()
  speed.identified(400.4)
  speed.ready(2360.7)
  speed.ready(9000)
  speed.identified(5000)
  speed.flush()
  speed.flush()
  assert.deepEqual(said, [{ v: 'BZpyOHRz', phone: true, again: false, open: { all: 2361, ask: 400 } }])
})

test('还没画出来就切走：这一次打开不算，回来画出来也不发', () => {
  const { speed, said } = make()
  speed.flush()
  speed.ready(60_000)
  speed.flush()
  assert.deepEqual(said, [])
})

test('挖：几下、中位数、第九成、点下去到翻开；切走一次发一回新的', () => {
  const { speed, said } = make()
  for (const ms of [300, 320, 310, 900, 330]) speed.answered(ms, ms === 900)
  for (const ms of [1000, 1010, 1020]) speed.revealed(ms)
  speed.retried()
  speed.dropped()
  speed.flush()
  speed.flush()
  speed.answered(200, false)
  speed.flush()
  assert.deepEqual(said.map(one => one.dig), [
    { n: 5, mid: 320, slow: 900, click: 1010, http: 1, again: 1, lost: 1 },
    { n: 1, mid: 200, slow: 200, click: 0, http: 0, again: 0, lost: 0 },
  ])
})

test('一次打开最多发 20 回；认不出是哪一版的（开发包）不发', () => {
  const { speed, said } = make()
  for (let i = 0; i < 50; i++) {
    speed.answered(300, false)
    speed.flush()
  }
  assert.equal(said.length, 20)
  const kit = make(null)
  kit.speed.ready(1000)
  kit.speed.flush()
  assert.deepEqual(kit.said, [])
})

test('发的东西游戏站认得，除了版本、宽窄、缓存和几个数没有别的', () => {
  const { speed, said } = make()
  speed.ready(1500)
  speed.answered(320, false)
  speed.revealed(330)
  speed.flush()
  assert.deepEqual(Object.keys(said[0]).sort(), ['again', 'dig', 'open', 'phone', 'v'])
  assert.deepEqual(speedPoints(JSON.stringify(said[0])).map(point => point.blobs[0]), ['open', 'dig'])
})
