import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 步骤条只有一行（docs/ITEM_UX.md §3.3）：每一句在最窄的手机（320）上都放得下，不折行、不省略。
let server
let items
let aim
before(async () => {
  // 页面上才有的几样（state.ts 一加载就要用）
  globalThis.window = { location: { href: 'https://game.test/v3/' }, matchMedia: () => ({ matches: true }) }
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  globalThis.__API_BASE__ = '/v3/api/'
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  items = await server.ssrLoadModule('/v3/src/items.ts')
  aim = await server.ssrLoadModule('/v3/src/aim.ts')
})
after(async () => { await server?.close() })

/** 大概多宽：汉字、全角标点一个字宽，别的算半个 */
const widthOf = text => [...text].reduce((sum, char) => sum + (/[\u2e80-\uffef]/.test(char) ? 1 : 0.56), 0)
/** 320 宽的手机上留给字的地方：296 减去边框内边距 16、图标 22、问号 28、取消 47、三个间隔 18，12.5 像素一个字 */
const ROOM = (296 - 16 - 22 - 28 - 47 - 18) / 12.5

const opened = { kind: 'emerald', uid: 1, name: 'a', at: 1 }
const card = (over = {}) => ({ id: 1, x: 0, y: 0, size: 5, cells: Array(25).fill(null), finished: false, fixed: {}, ...over })
const me = { peeks: [{ cardId: 1, index: 3, kind: 'tnt' }], vaultsOpened: ['1:7'] }

test('步骤条的每一句都放得下一行', () => {
  const dug = card()
  dug.cells[6] = opened
  const torched = card({ cells: dug.cells, torches: [{ at: 6, level: 0, v: 2 }] })
  const all = card({ cells: Array(25).fill(opened) })
  const vaults = card({ fixed: { 7: 'vault', 8: 'vault', 9: 'vault' }, vaults: { 7: 2, 8: 0, 9: 3 } })
  const says = [
    ...['torch', 'spyglass', 'key', 'pick-h'].flatMap(held => [items.aimWhat(held, 1), items.aimWhat(held, 2)]),
    ...[
      ['torch', dug, 6, 2], ['torch', dug, 0, 2], ['torch', torched, 6, 2], ['torch', all, 6, 2], ['torch', dug, 6, 1], ['torch', all, 6, 1], ['torch', torched, 6, 1],
      ['spyglass', dug, 0, 2], ['spyglass', dug, 6, 2], ['spyglass', dug, 3, 2],
      ['key', vaults, 9, 2], ['key', vaults, 8, 2], ['key', vaults, 7, 2], ['key', vaults, 0, 2],
      ['pick-h', dug, 6, 2], ['pick-x', dug, 12, 2], ['pick-v', all, 12, 2],
    ].map(([held, on, at, version]) => {
      const info = aim.aimInfo(held, on, at, me, version)
      return info.ok ? `${info.words}，${items.confirmWords(false)}` : info.words
    }),
  ]
  // 手机上点亮着的火把说的那句也是一行（短提示没有按钮，地方宽些；名字很长时折成两行）
  for (const level of [0, 1, 2, 3]) {
    const text = aim.torchBrief({ at: 6, level, v: 2, name: '' })
    assert.ok(widthOf(text) <= (304 - 26) / 13, `「${text}」${widthOf(text).toFixed(1)} 个字宽`)
  }
  for (const text of says) assert.ok(widthOf(text) <= ROOM, `「${text}」${widthOf(text).toFixed(1)} 个字宽，只放得下 ${ROOM.toFixed(1)}`)
})
