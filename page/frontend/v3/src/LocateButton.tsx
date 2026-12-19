// 定位按钮（docs/V3_ITEMS.md §29）：地图右下角那一列最上面的指南针。点开是一个小弹窗，一行一种（绿色火把、
// 流浪商人、宝库），点一行镜头直接飞到离你最近的那个，再点去下一个近的，转完一圈从头来。名单是 MapView 用
// 整局现算的（locate.ts）：挖完、卖完的不在里面；一样都没有时小弹窗里说一句。最下面是画面边上的箭头的开关。
import { atom, useAtom } from 'jotai'
import { useEffect, useRef, useState } from 'react'
import { ItemIcon } from '../../src/ItemIcon'
import { TraderFace } from './Faces'
import { nextTarget, TARGET_KINDS, TARGET_NAMES, type Target, type TargetKind, type Targets } from './locate'

const NO_SEEN: ReadonlySet<string> = new Set()

/** 画面边上的箭头（JP、绿色火把、NEW、商人）显不显示：记在这台设备上，默认显示。 */
const ARROWS_KEY = 'kddb:v3:arrows'
function readArrows() {
  try {
    return localStorage.getItem(ARROWS_KEY) !== '0'
  } catch {
    return true
  }
}
export const arrowsAtom = atom(readArrows())
function saveArrows(shown: boolean) {
  try {
    localStorage.setItem(ARROWS_KEY, shown ? '1' : '0')
  } catch {
    // 记不住就只管这一次
  }
}

/** 一种目标的图标（小弹窗的一行、画面边上的箭头共用）。 */
export function TargetIcon({ kind, size = 26 }: { kind: TargetKind; size?: number }) {
  if (kind === 'stall') return <TraderFace size={Math.round(size * 0.85)} />
  // 绿色火把的图标是细细一根，加一圈绿光才认得出
  return <ItemIcon kind={kind === 'torch' ? 'torch-green' : 'vault'} size={size} className={kind === 'torch' ? 'is-glow' : ''} />
}

export function LocateButton({ targets, here, onGo }: { targets: Targets; here: { x: number; y: number }; onGo: (target: Target) => void }) {
  const [open, setOpen] = useState(false)
  /** 这一次打开以后每种去过哪些；收起来就忘掉 */
  const [seen, setSeen] = useState<Partial<Record<TargetKind, ReadonlySet<string>>>>({})
  const box = useRef<HTMLDivElement>(null)
  const [arrows, setArrows] = useAtom(arrowsAtom)
  const kinds = TARGET_KINDS.filter(kind => targets[kind].length > 0)
  useEffect(() => {
    if (!open) {
      setSeen({})
      return
    }
    // 点地图、点别处就收起（那一下照常点到地图上，不用多点一次）
    const onDown = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])
  const go = (kind: TargetKind) => {
    const found = nextTarget(targets[kind], seen[kind] ?? NO_SEEN, here)
    if (!found) return
    setSeen(value => ({ ...value, [kind]: found.seen }))
    onGo(found.target)
  }
  return <div className="locate-float" ref={box}>
    {open ? <div className="locate-panel" role="dialog" aria-label="定位">
      {kinds.map(kind => <button key={kind} type="button" className="locate-row" onClick={() => go(kind)}
        aria-label={`${TARGET_NAMES[kind]}，${targets[kind].length} 个，点一下去离你最近的一个`}>
        <span className="locate-icon"><TargetIcon kind={kind} /></span>
        <span>{TARGET_NAMES[kind]}</span>
        <span className="locate-count">{targets[kind].length}</span>
      </button>)}
      {kinds.length > 0 ? <p className="locate-tip">再点一次去下一个</p>
        : <p className="locate-tip is-empty">绿色火把、流浪商人、能开的宝库出现时，会列在这里</p>}
      <label className="locate-switch"><input type="checkbox" checked={arrows} onChange={event => { setArrows(event.target.checked); saveArrows(event.target.checked) }} />显示画面边上的箭头</label>
    </div> : null}
    <button type="button" className="locate-toggle" aria-expanded={open} aria-label="定位" onClick={() => setOpen(value => !value)}>
      <ItemIcon kind="compass" size={24} />
    </button>
  </div>
}
