// 导播台的时间轴和收益曲线（docs/V3_ITEMS.md §26 第 2 版）：时间轴加厚，整条都能点、能拖，底下一条奖池曲线
// （放过的那段亮）；跟着的人在小卡里有一条手上多少的曲线（结束后才有）。
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { boomed } from './data'
import type { ReplayDig } from './data'

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

export interface TrackProps {
  len: number
  n: number
  /** 上面一排精彩刻度、下面一排跟着的人的点（已经排好的） */
  ticks: ReactNode
  curve: { line: string; area: string } | null
  onSeek: (n: number) => void
  /** 鼠标移上去时写的那句（第几挖、奖池还剩多少） */
  labelAt: (n: number) => string
}

export function Track({ len, n, ticks, curve, onSeek, labelAt }: TrackProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const dragging = useRef(false)
  const pending = useRef<number | null>(null)
  const frame = useRef(0)
  const at = (clientX: number) => {
    const rect = ref.current!.getBoundingClientRect()
    return Math.round(clamp((clientX - rect.left - 8) / Math.max(rect.width - 16, 1), 0, 1) * len)
  }
  // 拖的时候一帧最多跳一次（大局里每跳一次整页都要算）
  const seek = (value: number) => {
    pending.current = value
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      if (pending.current !== null) onSeek(pending.current)
      pending.current = null
    })
  }
  const share = (value: number) => (len ? value / len : 0)
  return <div ref={ref} className="d-track" role="slider" tabIndex={0} aria-label="第几挖" aria-valuemin={0} aria-valuemax={len} aria-valuenow={n}
    onPointerDown={event => {
      dragging.current = true
      event.currentTarget.setPointerCapture(event.pointerId)
      seek(at(event.clientX))
    }}
    onPointerMove={event => {
      const value = at(event.clientX)
      if (dragging.current) seek(value)
      if (event.pointerType === 'mouse') setHover(value)
    }}
    onPointerUp={() => { dragging.current = false }}
    onPointerCancel={() => { dragging.current = false }}
    onPointerLeave={() => setHover(null)}
    onKeyDown={event => {
      const step = event.shiftKey ? Math.max(1, Math.round(len / 100)) : 1
      const next = event.key === 'ArrowRight' ? n + step : event.key === 'ArrowLeft' ? n - step : event.key === 'Home' ? 0 : event.key === 'End' ? len : null
      if (next === null) return
      event.preventDefault()
      onSeek(clamp(next, 0, len))
    }}>
    {ticks}
    {curve ? <svg className="d-curve" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
      <defs><clipPath id="d-played"><rect x="0" y="-5" width={share(n) * 1000} height="110" /></clipPath></defs>
      <path d={curve.area} className="d-area is-later" />
      <path d={curve.line} className="d-line is-later" />
      <g clipPath="url(#d-played)">
        <path d={curve.area} className="d-area" />
        <path d={curve.line} className="d-line" />
      </g>
    </svg> : <div className="d-rail"><i style={{ width: `${share(n) * 100}%` }} /></div>}
    <div className="d-thumb" style={{ left: `calc(8px + (100% - 16px) * ${share(n)})` }} />
    {hover !== null ? <div className="d-hover" style={{ left: `calc(8px + (100% - 16px) * ${share(hover)})` }}><span>{labelAt(hover)}</span></div> : null}
  </div>
}

/** 跟着的人手上多少的曲线：横着是他的每一挖，高低是挖完手上多少；红点被炸、青点钻石，金圈是放到的那一挖。 */
export function Spark({ digs, upto, onPick }: { digs: ReplayDig[]; upto: number; onPick: (dig: ReplayDig) => void }) {
  const width = 300, height = 56, pad = 5
  const max = Math.max(1, ...digs.map(dig => dig.p ?? 0))
  const x = (index: number) => pad + (digs.length > 1 ? (index / (digs.length - 1)) * (width - pad * 2) : (width - pad * 2) / 2)
  const y = (value: number) => height - pad - (value / max) * (height - pad * 2)
  const path = (list: ReplayDig[]) => list.map((dig, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(dig.p ?? 0).toFixed(1)}`).join('')
  const current = upto > 0 ? digs[upto - 1] : null
  return <svg className="d-spark" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="他手上的分怎么变的（点一处跳过去）"
    onClick={event => {
      const rect = event.currentTarget.getBoundingClientRect()
      const index = Math.round(clamp((event.clientX - rect.left - (pad / width) * rect.width) / (rect.width * (1 - (pad * 2) / width)), 0, 1) * (digs.length - 1))
      onPick(digs[index])
    }}>
    <path d={path(digs)} className="d-spark-later" />
    {upto > 1 ? <path d={path(digs.slice(0, upto))} className="d-spark-line" /> : null}
    {digs.map((dig, index) => boomed(dig) || dig.k === 'diamond'
      ? <circle key={dig.s} cx={x(index)} cy={y(dig.p ?? 0)} r="2.6" className={boomed(dig) ? 'is-bad' : 'is-good'} opacity={index < upto ? 1 : 0.3} />
      : null)}
    {current ? <circle cx={x(upto - 1)} cy={y(current.p ?? 0)} r="5" className="d-spark-now" /> : null}
  </svg>
}
