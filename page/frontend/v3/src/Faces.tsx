import type { CSSProperties } from 'react'

// 原版生物的脸（docs/V3_ITEMS.md §23）：苦力怕、监守者没有道具图标，用它们的实体贴图里正面那一块
// （苦力怕 creeper.png 64×32 的 8,8 起 8×8；监守者 warden.png 128×128 的 10,42 起 16×16，
// 和屏幕边上探头的苦力怕、“监守者醒了”里的脸是同一块）。贴图路径在 App.tsx 设的 CSS 变量里。

export type Face = 'creeper' | 'warden'

/**
 * 流浪商人的脸（docs/V3_ITEMS.md §28）：实体贴图 wandering_trader.png（64×64）正面的头，8,8 起 8×10（带兜帽），
 * 鼻子 26,2 起 2×4，从头的第 7 行垂到头下面一行。size 是高，宽是高的 0.8。
 */
export function TraderFace({ size }: { size: number }) {
  const unit = size / 10
  const sheet = `${unit * 64}px ${unit * 64}px`
  return <span className="trader-face" style={{ width: unit * 8, height: size, backgroundImage: 'var(--trader)', backgroundSize: sheet, backgroundPosition: `${-unit * 8}px ${-unit * 8}px` }} aria-hidden="true">
    <i style={{ left: unit * 3, top: unit * 7, width: unit * 2, height: unit * 4, backgroundImage: 'var(--trader)', backgroundSize: sheet, backgroundPosition: `${-unit * 26}px ${-unit * 2}px` }} />
  </span>
}

/** 一张脸，size 见方；样式和道具图标一样（.item-icon），收益图上的小图标、评语的图标都用它。 */
export function FaceIcon({ who, size }: { who: Face; size: number }) {
  const style: CSSProperties = who === 'creeper'
    ? { width: size, height: size, backgroundImage: 'var(--creeper)', backgroundSize: `${size * 8}px ${size * 4}px`, backgroundPosition: `${-size}px ${-size}px` }
    : { width: size, height: size, backgroundImage: 'var(--warden)', backgroundSize: `${size * 8}px ${size * 8}px`, backgroundPosition: `${(-size * 10) / 16}px ${(-size * 42) / 16}px` }
  return <span className="item-icon face-icon" style={style} aria-hidden="true" />
}
