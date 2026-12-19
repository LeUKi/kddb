// 导播台的地图（docs/V3_ITEMS.md §26）：一块画布，卡用游戏里的 drawCard 画（每张卡按屏幕上的大小缓存一张
// 小画布），上面再画金边、没挖开的底牌、谁挖的气泡。镜头四种：全图、一张卡、跟着一个人、自己拖过的。
// 只在镜头在动、有闪一下的格子、有气泡时一帧帧画，闲着不画。
import { useEffect, useRef } from 'react'
import { CARD_BORDER, CARD_PX, GAP, PAD, SLOT_PX } from '../camera'
import { cellRect, drawCard, ICONS, image, whenImages } from '../thumb'
import { stallName } from '../shop'
import { BIOME_NAMES } from '../types'
import type { PublicCard } from '../types'
import { boomed, cardsBuilder, textOf } from './data'
import type { CardAt, Replay, ReplayDig } from './data'

export type Focus = { kind: 'fit' } | { kind: 'card'; id: number } | { kind: 'follow' } | { kind: 'free' }
interface Cam { x: number; y: number; scale: number }

export interface StageProps {
  replay: Replay
  /** 回放到第几挖（时间轴） */
  n: number
  /** 数据变了（实时加了一挖）时加一，好重画 */
  version: number
  reveal: boolean
  follow: number | null
  focus: Focus
  /** 刚往前走的那一挖：闪一下，按 bubble 决定冒不冒气泡 */
  stepped: { dig: ReplayDig; bubble: boolean; id: number } | null
  /** 跟着的人那块小卡有多高（镜头取景让开它） */
  bottomSpace: number
  onFocus: (focus: Focus) => void
  onFollow: (uid: number) => void
}

const OPEN_DIM = 'rgba(5, 9, 13, 0.42)'
const GOLD = '255, 227, 110'
const POP_MS = 380
const BOOM_MS = 650
const BUBBLE_MS = 1700
const CAMERA_MS = 520
const TORCH = 'textures/block/torch.png'

export function Stage(props: StageProps) {
  const wrap = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const bubbles = useRef<HTMLDivElement>(null)
  const latest = useRef(props)
  latest.current = props
  const engine = useRef<Engine | null>(null)

  useEffect(() => {
    const engineNow = new Engine(wrap.current!, canvas.current!, bubbles.current!, () => latest.current)
    engine.current = engineNow
    return () => engineNow.stop()
  }, [])

  useEffect(() => {
    engine.current?.update()
  }, [props.replay, props.n, props.version, props.reveal, props.follow, props.focus, props.bottomSpace])

  useEffect(() => {
    if (props.stepped) engine.current?.step(props.stepped.dig, props.stepped.bubble)
  }, [props.stepped])

  return <div className="d-stage" ref={wrap}>
    <canvas ref={canvas} className="d-canvas" aria-label="矿洞地图：拖动、滚轮或双指缩放；点挖开的格子跟着挖它的人，点卡放大这张卡" />
    <div className="d-bubbles" ref={bubbles} aria-live="polite" />
  </div>
}

/** 画布的事都在这里（不走 React，一帧帧画）。 */
class Engine {
  cam: Cam = { x: 0, y: 0, scale: 0.3 }
  from: Cam | null = null
  to: Cam | null = null
  moveStart = 0
  width = 0
  height = 0
  dpr = 1
  frame = 0
  cache = new Map<number, { key: string; px: number; canvas: HTMLCanvasElement }>()
  effects: { cardId: number; index: number; boom: boolean; start: number }[] = []
  live: { el: HTMLDivElement; cardId: number; index: number; start: number }[] = []
  cards = new Map<number, CardAt>()
  /** 按卡拼地图的（整局变了重建） */
  build: ((n: number) => Map<number, CardAt>) | null = null
  builtFor: Replay | null = null
  builtVersion = -1
  /** 镜头上一次对准的（换了才动镜头，不然拖过的会被拉回去） */
  aimed = ''
  pointers = new Map<number, { x: number; y: number }>()
  dragged = false
  pinch: { distance: number; scale: number } | null = null
  stopImages: () => void
  resize: ResizeObserver

  constructor(readonly wrap: HTMLDivElement, readonly canvas: HTMLCanvasElement, readonly bubbles: HTMLDivElement, readonly props: () => StageProps) {
    this.resize = new ResizeObserver(() => this.measure())
    this.resize.observe(wrap)
    this.stopImages = () => {}
    this.measure()
    canvas.addEventListener('pointerdown', this.down)
    canvas.addEventListener('pointermove', this.move)
    canvas.addEventListener('pointerup', this.up)
    canvas.addEventListener('pointercancel', this.up)
    canvas.addEventListener('wheel', this.wheel, { passive: false })
  }

  stop() {
    cancelAnimationFrame(this.frame)
    this.resize.disconnect()
    this.stopImages()
    this.canvas.removeEventListener('pointerdown', this.down)
    this.canvas.removeEventListener('pointermove', this.move)
    this.canvas.removeEventListener('pointerup', this.up)
    this.canvas.removeEventListener('pointercancel', this.up)
    this.canvas.removeEventListener('wheel', this.wheel)
  }

  measure() {
    const rect = this.wrap.getBoundingClientRect()
    this.width = rect.width
    this.height = rect.height
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    this.canvas.width = Math.round(rect.width * this.dpr)
    this.canvas.height = Math.round(rect.height * this.dpr)
    this.aimed = ''
    this.update(true)
  }

  /** 数据或镜头的要求变了：重拼地图，必要时动镜头，画一帧。 */
  update(instant = false) {
    const { replay, n, version } = this.props()
    if (!this.build || this.builtFor !== replay || this.builtVersion !== version) {
      this.build = cardsBuilder(replay)
      this.builtFor = replay
      this.builtVersion = version
    }
    this.cards = this.build(n)
    this.aim(instant)
    this.request()
  }

  /** 镜头该看哪：全图、一张卡、跟着的人最近一挖的卡（四周留一圈）；自己拖过的不动。 */
  aim(instant: boolean) {
    const { focus, follow, replay, n, bottomSpace } = this.props()
    if (focus.kind === 'free' || !this.width) return
    let box: { x: number; y: number; w: number; h: number; max: number }
    let key: string
    const cardBox = (id: number, around: number, max: number) => {
      const card = this.cards.get(id)!
      const left = card.card.x * SLOT_PX - CARD_PX / 2 - around
      const top = card.card.y * SLOT_PX - CARD_PX / 2 - around
      return { x: left, y: top, w: CARD_PX + around * 2, h: CARD_PX + around * 2, max }
    }
    let target: number | null = null
    if (focus.kind === 'follow' && follow !== null) {
      for (let i = n - 1; i >= 0; i--) if (replay.digs[i].u === follow) {
        target = replay.digs[i].c
        break
      }
    }
    if (focus.kind === 'follow' && target !== null && this.cards.has(target)) {
      box = cardBox(target, CARD_PX * 0.35, 1.5)
      key = `follow:${target}`
    } else if (focus.kind === 'card' && this.cards.has(focus.id)) {
      box = cardBox(focus.id, 20, 2)
      key = `card:${focus.id}`
    } else {
      const shown = [...this.cards.values()].map(entry => entry.card)
      if (shown.length === 0) return
      const xs = shown.map(card => card.x)
      const ys = shown.map(card => card.y)
      const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys)
      box = { x: minX * SLOT_PX - CARD_PX / 2, y: minY * SLOT_PX - CARD_PX / 2, w: (maxX - minX) * SLOT_PX + CARD_PX, h: (maxY - minY) * SLOT_PX + CARD_PX, max: 1 }
      key = `fit:${minX},${maxX},${minY},${maxY}`
    }
    key += `:${this.width}x${this.height}:${bottomSpace}`
    if (key === this.aimed) return
    this.aimed = key
    const top = 48, side = 20, bottom = 16 + bottomSpace
    const scale = Math.max(0.02, Math.min((this.width - side * 2) / box.w, (this.height - top - bottom) / box.h, box.max))
    const next = {
      scale,
      x: (this.width - box.w * scale) / 2 - box.x * scale,
      y: top + (this.height - top - bottom - box.h * scale) / 2 - box.y * scale,
    }
    if (instant || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.cam = next
      this.to = null
    } else {
      this.from = { ...this.cam }
      this.to = next
      this.moveStart = performance.now()
    }
  }

  /** 往前走了一挖：那一格闪一下（炸的是一圈红），按要求冒气泡。 */
  step(dig: ReplayDig, bubble: boolean) {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
    if (!reduce) this.effects.push({ cardId: dig.c, index: dig.i, boom: boomed(dig), start: performance.now() })
    if (bubble) {
      const el = document.createElement('div')
      const bad = boomed(dig) || dig.x?.includes('监守者')
      el.className = `d-bubble${bad ? ' is-bad' : dig.k === 'diamond' || dig.x?.includes('翻倍') ? ' is-good' : ''}`
      const who = document.createElement('b')
      who.textContent = this.props().replay.names[dig.u] ?? ''
      const what = document.createElement('span')
      what.textContent = textOf(dig)
      el.append(who, what)
      // 同时只留一个气泡（连着挖的两格挨着，两个气泡会叠在一起）
      while (this.live.length > 0) this.live.shift()!.el.remove()
      this.bubbles.appendChild(el)
      this.live.push({ el, cardId: dig.c, index: dig.i, start: performance.now() })
    }
    this.request()
  }

  request() {
    if (!this.frame) this.frame = requestAnimationFrame(this.draw)
  }

  /** 世界坐标里一张卡左上角在屏幕上的位置、卡在屏幕上多大 */
  place(card: PublicCard) {
    const { x, y, scale } = this.cam
    const size = CARD_PX * scale
    return { left: (card.x * SLOT_PX - CARD_PX / 2) * scale + x, top: (card.y * SLOT_PX - CARD_PX / 2) * scale + y, size, scale }
  }

  draw = (now: number) => {
    this.frame = 0
    let busy = false
    if (this.to && this.from) {
      // 这一帧的时刻可能比定下镜头的那一刻还早一点：小于 0 的算 0（不然缩放会算成负的）
      const t = Math.min(1, Math.max(0, (now - this.moveStart) / CAMERA_MS))
      const ease = 1 - (1 - t) ** 3
      this.cam = {
        x: this.from.x + (this.to.x - this.from.x) * ease,
        y: this.from.y + (this.to.y - this.from.y) * ease,
        scale: this.from.scale + (this.to.scale - this.from.scale) * ease,
      }
      if (t >= 1) this.to = this.from = null
      else busy = true
    }
    const context = this.canvas.getContext('2d')!
    const { replay, reveal, follow, n } = this.props()
    context.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    context.clearRect(0, 0, this.width, this.height)
    let missing = false
    const drawn = new Set<number>()
    // 跟着的人最近 3 挖：越近越亮
    const trail = new Map<number, number>()
    if (follow !== null) {
      let count = 0
      for (let i = n - 1; i >= 0 && count < 3; i--) if (replay.digs[i].u === follow) trail.set(replay.digs[i].s, ++count)
    }
    const lastSeq = replay.digs[n - 1]?.s ?? -1
    const deckOf = new Map(replay.cards.map(card => [card.id, card.deck]))
    for (const { card, opened, key } of this.cards.values()) {
      const { left, top, size, scale } = this.place(card)
      if (left > this.width || top > this.height || left + size < 0 || top + size < 0) continue
      drawn.add(card.id)
      // 卡：屏幕上大于 200 像素直接画，小的画进缓存的小画布再贴（几百张卡时省得每帧都画格子）
      if (!(size > 0)) continue
      if (size > 200) {
        if (!drawCard(context, card, left, top, scale)) missing = true
      } else {
        const px = Math.max(48, Math.min(256, 2 ** Math.ceil(Math.log2(size * this.dpr))))
        let kept = this.cache.get(card.id)
        if (!kept || kept.key !== key || kept.px !== px) {
          const surface = kept?.px === px ? kept.canvas : document.createElement('canvas')
          surface.width = surface.height = px
          const own = surface.getContext('2d')!
          own.clearRect(0, 0, px, px)
          const complete = drawCard(own, card, 0, 0, px / CARD_PX)
          if (!complete) missing = true
          kept = { key: complete ? key : '', px, canvas: surface }
          this.cache.set(card.id, kept)
        }
        context.imageSmoothingEnabled = size < px
        context.drawImage(kept.canvas, left, top, size, size)
      }
      // 卡上面写第几张、什么区块；监守者醒了也写
      if (size >= 70) {
        context.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
        context.fillStyle = '#9aa8b4'
        context.textBaseline = 'bottom'
        context.fillText(`第 ${card.id} 张${card.shop ? ` · ${stallName(card.shop)}` : card.kind && card.kind !== 'shop' ? ` · ${BIOME_NAMES[card.kind]}` : ''}${card.closed ? ' · 监守者醒了，关了' : ''}`, left, top - 4)
      }
      const inset = (PAD + CARD_BORDER) * scale
      // 离近了在插着火把的地方画火把（光点 drawCard 已经画了）：第 2 版在格子正中，第 1 版在四格相交的角上
      if (card.torches?.length) {
        const torchImg = image(TORCH)
        if (!torchImg) missing = true
        for (const torch of card.torches) {
          const rect = cellRect(card.size, torch.at, scale)
          if (!torchImg || rect.side < 14) continue
          const icon = rect.side * (torch.v === 2 ? 0.5 : 0.36)
          const cx = left + inset + rect.x + (torch.v === 2 ? rect.side / 2 : -GAP * scale / 2)
          const cy = top + inset + rect.y + (torch.v === 2 ? rect.side / 2 : -GAP * scale / 2)
          context.drawImage(torchImg, cx - icon / 2, cy - icon / 2, icon, icon)
        }
      }
      const deck = deckOf.get(card.id)
      card.cells.forEach((cell, index) => {
        const rect = cellRect(card.size, index, scale)
        const x = left + inset + rect.x
        const y = top + inset + rect.y
        const side = rect.side
        const dig = opened[index]
        // 结束后：没挖开的格子里是什么，淡淡地画出来
        if (!cell && reveal && deck && !card.fixed?.[index] && side >= 8) {
          const kind = deck[index]
          const path = ICONS[kind === 'totem' ? 'pickaxe' : kind]
          const img = path ? image(path) : null
          if (img) {
            context.globalAlpha = 0.45
            const icon = side * 0.56
            context.drawImage(img, x + (side - icon) / 2, y + (side - icon) / 2, icon, icon)
            context.globalAlpha = 1
          } else if (path) missing = true
        }
        if (!dig) return
        if (follow !== null) {
          if (dig.u !== follow) {
            context.fillStyle = OPEN_DIM
            context.fillRect(x, y, side, side)
            return
          }
          const rank = trail.get(dig.s)
          const alpha = rank === 1 ? 1 : rank === 2 ? 0.75 : rank === 3 ? 0.55 : 0.35
          ring(context, x, y, side, `rgba(${GOLD}, ${alpha})`, rank === 1 ? 10 : 0)
        } else if (dig.s === lastSeq) ring(context, x, y, side, `rgb(${GOLD})`, 10)
      })
    }
    // 不在画面里的大缓存放掉（几百张卡都留着大的会占很多内存）
    for (const [id, kept] of this.cache) if (!drawn.has(id) && kept.px > 96) this.cache.delete(id)
    // 闪一下：开的那一格亮一下；炸的是一圈红往外扩
    this.effects = this.effects.filter(effect => now - effect.start < (effect.boom ? BOOM_MS : POP_MS))
    for (const effect of this.effects) {
      const entry = this.cards.get(effect.cardId)
      if (!entry) continue
      const { left, top, scale } = this.place(entry.card)
      const rect = cellRect(entry.card.size, effect.index, scale)
      const inset = (PAD + CARD_BORDER) * scale
      const x = left + inset + rect.x, y = top + inset + rect.y
      const t = (now - effect.start) / (effect.boom ? BOOM_MS : POP_MS)
      if (effect.boom) {
        const grow = rect.side * 0.9 * t
        context.strokeStyle = `rgba(255, 90, 74, ${0.85 * (1 - t)})`
        context.lineWidth = 3
        context.strokeRect(x - grow, y - grow, rect.side + grow * 2, rect.side + grow * 2)
      } else {
        context.fillStyle = `rgba(255, 255, 255, ${0.55 * (1 - t)})`
        context.fillRect(x, y, rect.side, rect.side)
      }
      busy = true
    }
    // 气泡跟着格子走
    this.live = this.live.filter(bubble => {
      if (now - bubble.start > BUBBLE_MS) {
        bubble.el.remove()
        return false
      }
      return true
    })
    for (const bubble of this.live) {
      const entry = this.cards.get(bubble.cardId)
      if (!entry) continue
      const { left, top, scale } = this.place(entry.card)
      const rect = cellRect(entry.card.size, bubble.index, scale)
      const inset = (PAD + CARD_BORDER) * scale
      const half = bubble.el.offsetWidth / 2 + 6
      const x = Math.min(Math.max(left + inset + rect.x + rect.side / 2, half), this.width - half)
      const y = Math.max(top + inset + rect.y, bubble.el.offsetHeight + 12)
      bubble.el.style.transform = `translate(${x}px, ${y}px) translate(-50%, calc(-100% - 8px))`
      busy = true
    }
    if (missing) {
      this.stopImages()
      this.stopImages = whenImages(() => {
        for (const kept of this.cache.values()) kept.key = ''
        this.request()
      })
    }
    if (busy) this.request()
  }

  /** 屏幕上一点是哪张卡的哪一格 */
  hit(px: number, py: number) {
    for (const { card, opened } of this.cards.values()) {
      const { left, top, size, scale } = this.place(card)
      if (px < left || py < top || px > left + size || py > top + size) continue
      const inset = (PAD + CARD_BORDER) * scale
      for (let index = 0; index < card.cells.length; index++) {
        const rect = cellRect(card.size, index, scale)
        const x = left + inset + rect.x, y = top + inset + rect.y
        if (px >= x && py >= y && px <= x + rect.side && py <= y + rect.side) return { card, dig: opened[index] }
      }
      return { card, dig: null }
    }
    return null
  }

  local(event: PointerEvent | WheelEvent) {
    const rect = this.canvas.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  zoomAt(x: number, y: number, factor: number) {
    const scale = Math.max(0.02, Math.min(3, this.cam.scale * factor))
    const k = scale / this.cam.scale
    this.cam = { scale, x: x - (x - this.cam.x) * k, y: y - (y - this.cam.y) * k }
    this.to = this.from = null
    this.free()
    this.request()
  }

  free() {
    if (this.props().focus.kind !== 'free') this.props().onFocus({ kind: 'free' })
    this.aimed = 'free'
  }

  down = (event: PointerEvent) => {
    this.canvas.setPointerCapture(event.pointerId)
    this.pointers.set(event.pointerId, this.local(event))
    if (this.pointers.size === 1) this.dragged = false
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()]
      this.pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), scale: this.cam.scale }
      this.dragged = true
    }
  }

  move = (event: PointerEvent) => {
    const before = this.pointers.get(event.pointerId)
    if (!before) return
    const point = this.local(event)
    this.pointers.set(event.pointerId, point)
    if (this.pointers.size === 2 && this.pinch) {
      const [a, b] = [...this.pointers.values()]
      const distance = Math.hypot(a.x - b.x, a.y - b.y)
      this.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, (this.pinch.scale * (distance / this.pinch.distance)) / this.cam.scale)
      return
    }
    const dx = point.x - before.x, dy = point.y - before.y
    if (!this.dragged && Math.hypot(dx, dy) < 4) {
      this.pointers.set(event.pointerId, before)
      return
    }
    this.dragged = true
    this.cam = { ...this.cam, x: this.cam.x + dx, y: this.cam.y + dy }
    this.to = this.from = null
    this.free()
    this.request()
  }

  up = (event: PointerEvent) => {
    const point = this.pointers.get(event.pointerId)
    this.pointers.delete(event.pointerId)
    if (this.pointers.size < 2) this.pinch = null
    if (!point || this.dragged || event.type === 'pointercancel') return
    // 点一下：挖开的格子跟着挖它的人；别处放大这张卡，再点一下看全图
    const found = this.hit(point.x, point.y)
    const { focus, onFocus, onFollow } = this.props()
    if (found?.dig) onFollow(found.dig.u)
    else if (found) onFocus(focus.kind === 'card' && focus.id === found.card.id ? { kind: 'fit' } : { kind: 'card', id: found.card.id })
  }

  wheel = (event: WheelEvent) => {
    event.preventDefault()
    const { x, y } = this.local(event)
    this.zoomAt(x, y, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)))
  }
}

function ring(context: CanvasRenderingContext2D, x: number, y: number, side: number, color: string, glow: number) {
  context.save()
  context.strokeStyle = color
  context.lineWidth = Math.max(1.5, Math.min(3, side / 14))
  if (glow) {
    context.shadowColor = `rgba(${GOLD}, 0.8)`
    context.shadowBlur = glow
  }
  context.strokeRect(x + 1, y + 1, side - 2, side - 2)
  context.restore()
}
