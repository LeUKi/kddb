// 加注（docs/V3_ITEMS.md §30）在网页这边的判断和用词：纯函数，state.ts 和测试共用。
import type { LiveRaise, PublicGame } from './types'
import { stepMinor } from './types'

/** 红包页上的奖池（"150.00"）比游戏站的大：有人加注，游戏站还没读到。红包没公开数量时没有 pool，等游戏站自己读。 */
export function raisedBeyond(pool: string | null | undefined, game: Pick<PublicGame, 'pool' | 'rules'> | null) {
  if (!pool || !game) return false
  return Math.round((Number(pool) * 100) / stepMinor(game.rules.step)) > game.pool
}

/**
 * 顶上那句提示：“小明 加注了 50.00 🐟”。一起到的几笔合成一句；分完了又接着开、他还能挖时（goOn）加一句。
 */
export function raiseWords(raises: Pick<LiveRaise, 'name' | 'amount'>[], money: (units: number) => string, unit: string, goOn: boolean) {
  const names = [...new Set(raises.map(raise => raise.name).filter(Boolean))]
  const total = `${money(raises.reduce((sum, raise) => sum + raise.amount, 0))} ${unit}`
  const who = names.length === 0 ? '有人' : names.length <= 2 ? `${names.join('、')} ` : `${names.slice(0, 2).join('、')} 等 ${names.length} 人`
  return `${who}${names.length > 1 ? '一共' : ''}加注了 ${total}${goOn ? '，可以接着挖了' : ''}`
}
