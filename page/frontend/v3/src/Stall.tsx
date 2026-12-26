import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { motion } from 'motion/react'
import type { CSSProperties } from 'react'
import { useEffect, useRef, useState } from 'react'
import { ItemIcon } from '../../src/ItemIcon'
import { CARD_PX, SLOT_PX } from './camera'
import { TraderFace } from './Faces'
import { STALL_AWNING, STALL_DROP } from './paint'
import { armedWords, gainWords, GOOD_ICONS, GOOD_NAMES, GOOD_UNITS, haveOf, PRIZE_ICONS, rowBlocked, STALLS, ticketBlocked } from './shop'
import type { Scratch } from './state'
import { armedAtom, creeperShownAtom, gameAtom, heldAtom, meAtom, putDown, scratchAtom, store, toast, trade, tradedAtom, unveil, workingAtom } from './state'
import type { Good, Me, PublicCard, PublicShop, TradeRow } from './types'
import { money } from './types'

/**
 * 流浪商人的摊子（docs/V3_ITEMS.md §28、docs/ITEM_UX.md）：放大到这张卡时盖在卡上的几行（卡的外框、木板底、
 * 遮阳棚画在画布上，paint.ts）。杂货商、回收商、换货商是几行买卖：左边给出什么、箭头、右边得到什么、按钮；
 * 点一行是选中（顶上一行说“再点一次”，按钮变成“确认”），再点一次成交，点别处取消；不能成交的那一行在按钮的
 * 位置上写为什么。刮刮乐是一排刮刮卡，买下以后盖一层涂层，用手指刮开。
 * 放在地图里（跟着拖动、缩放走），尺寸是世界里的像素，和格子一样随镜头缩放。
 */
export function Stall({ card }: { card: PublicCard & { shop: PublicShop } }) {
  const me = useAtomValue(meAtom)
  const game = useAtomValue(gameAtom)
  const [armed, setArmed] = useAtom(armedAtom)
  const traded = useAtomValue(tradedAtom)
  const scratch = useAtomValue(scratchAtom)
  const { shop } = card
  const info = STALLS[shop.type]
  const on = armed?.cardId === card.id ? armed.index : null

  // 离开这张卡：选中的不算了；没刮开的刮刮卡说一句里面是什么（东西买下时就到手了）
  useEffect(() => () => {
    store.set(armedAtom, null)
    const open = store.get(scratchAtom)
    if (open?.cardId === card.id) {
      if (open.text) toast(open.text, 'good')
      store.set(scratchAtom, null)
      unveil()
    }
  }, [card.id])

  // 点别处取消选中（行、刮刮卡、顶上那一行自己不算）
  useEffect(() => {
    if (on === null) return
    const cancel = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.stall-row, .stall-ticket, .stall-bar')) return
      store.set(armedAtom, null)
    }
    document.addEventListener('pointerdown', cancel, true)
    return () => document.removeEventListener('pointerdown', cancel, true)
  }, [on])

  const working = useAtomValue(workingAtom)
  /** 点了确认、还没回音的那一行（那一张） */
  const waiting = working?.cardId === card.id && (working.item === 'trade' || working.item === 'scratch') ? working.index : null
  const tap = (index: number, blocked: string | null) => {
    if (waiting !== null) return
    if (!me || me.status !== 'playing') return toast('你已经领取了，不能再交易')
    if (blocked) return setArmed(null)
    if (on === index) return void trade(card.id, index, shop.type === 'scratch')
    putDown()
    setArmed({ cardId: card.id, index })
  }

  const style = {
    left: card.x * SLOT_PX - CARD_PX / 2,
    top: card.y * SLOT_PX - CARD_PX / 2,
    width: CARD_PX,
    height: CARD_PX,
    paddingTop: STALL_AWNING + STALL_DROP + 9,
    '--stall': info.color,
  } as CSSProperties
  const floating = traded && traded.cardId === card.id ? traded : null
  const opened = scratch?.cardId === card.id ? scratch : null
  return <div className={`stall is-${shop.type}`} style={style} role="group" aria-label={`流浪商人·${info.name}的摊子`}>
    <div className="stall-who">
      <TraderFace size={34} />
      <span>{info.who}</span>
      {shop.type === 'scratch' ? <b><ItemIcon kind="emerald" size={18} />每张 {money(shop.price)}</b> : null}
    </div>
    {shop.type === 'scratch'
      ? <div className={`stall-rack${shop.sold.length > 6 ? ' is-many' : ''}`}>
        {shop.sold.map((sold, index) => {
          const blocked = sold ? info.out : ticketBlocked(shop, me)
          // biome-ignore lint/suspicious/noArrayIndexKey: 刮刮卡只有位置，没有别的名字
          return sold ? <span key={index} className="stall-ticket is-gone">卖出了</span>
            // biome-ignore lint/suspicious/noArrayIndexKey: 同上
            : <button key={index} type="button" className={`stall-ticket${on === index ? ' is-on' : ''}${blocked ? ' is-off' : ''}`}
              aria-label={`第 ${index + 1} 张刮刮卡${blocked ? `，${blocked}` : ''}`} aria-disabled={!!blocked} onClick={() => tap(index, blocked)}>
              {blocked ? <small>{blocked}</small> : on === index ? <small className="is-sure">{waiting === index ? '稍等…' : '确认'}</small> : <b>?</b>}
            </button>
        })}
      </div>
      : <div className={`stall-rows${shop.rows.length < 4 ? ' is-few' : ''}`}>
        {shop.rows.map((row, index) => {
          const blocked = rowBlocked(shop, row, me, game?.rules ?? {})
          // biome-ignore lint/suspicious/noArrayIndexKey: 摊子上的行不会换位置
          return <button key={index} type="button" className={`stall-row${blocked ? ' is-off' : ''}${on === index ? ' is-on' : ''}`}
            aria-disabled={!!blocked} onClick={() => tap(index, blocked)}>
            <Thing pair={row.give} me={me} give />
            <i className="stall-arrow" aria-hidden="true" />
            <Thing pair={row.get} me={me} />
            <span className="stall-go">
              <span>{blocked ?? (waiting === index ? '稍等…' : on === index ? '确认' : info.verb)}</span>
              {row.left > 0 ? <small>{info.left} {row.left} {info.unit}</small> : null}
            </span>
            {floating?.index === index ? <span key={floating.at} className="stall-up" aria-hidden="true">{gainWords(floating)}</span> : null}
          </button>
        })}
      </div>}
    {opened ? <ScratchCard scratch={opened} /> : null}
  </div>
}

/** 一行里的一样东西：钱是金额（得到的带加号）；道具是图标、几个、名字和“你有几个”。 */
function Thing({ pair: [good, count], me, give = false }: { pair: TradeRow['give']; me: Me | null; give?: boolean }) {
  if (good === 'money') return <span className="stall-thing is-money"><ItemIcon kind="emerald" size={22} /><span>{give ? '' : '+'}{money(count)}</span></span>
  return <span className="stall-thing">
    <span className="stall-item"><ItemIcon kind={GOOD_ICONS[good]} size={24} /><b>{count}</b></span>
    <span>{GOOD_NAMES[good]}<small>你有 {haveOf(me, good)}</small></span>
  </span>
}

/** 刮刮卡里的东西怎么说：“煤炭 1 块”“5 份小奖 +0.50”“盾牌带满了，换成 +0.10”。 */
function prizeWords(scratch: Scratch) {
  if (scratch.full) return `盾牌带满了，换成 +${money(scratch.amount ?? 0)}`
  if (scratch.kind === 'cash') return `${scratch.count} 份小奖 +${money(scratch.amount ?? 0)}`
  const good = scratch.kind as Exclude<Good, 'money'>
  return `${GOOD_NAMES[good]} ${scratch.count} ${GOOD_UNITS[good]}`
}

/** 涂层刮掉多少算刮开了：横 10 竖 6 的 60 格里碰过 33 格（和设计稿一样） */
const SCRATCH_COLS = 10
const SCRATCH_ROWS = 6
const SCRATCH_ENOUGH = 33

/**
 * 买下的刮刮卡：盖着一层涂层，用手指（鼠标按着）刮开，刮掉一半多就全开；也能点“直接刮开”。刮开以后点“收下”。
 * 东西买下时就到手了，这里只是看；刮开以前道具栏和待领取先不显示它（state.ts 的 veil）。在涂层上拖动不带着地图走。
 */
function ScratchCard({ scratch }: { scratch: Scratch }) {
  const setScratch = useSetAtom(scratchAtom)
  const [done, setDone] = useState(false)
  const coat = useRef<HTMLCanvasElement>(null)
  const keep = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const canvas = coat.current
    if (!canvas || done) return
    const width = canvas.offsetWidth
    const height = canvas.offsetHeight
    const ratio = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = width * ratio
    canvas.height = height * ratio
    const context = canvas.getContext('2d')
    if (!context) return
    context.scale(ratio, ratio)
    const silver = context.createLinearGradient(0, 0, width, height)
    silver.addColorStop(0, '#d9dee3')
    silver.addColorStop(0.55, '#8d949c')
    silver.addColorStop(1, '#c2c8ce')
    context.fillStyle = silver
    context.fillRect(0, 0, width, height)
    context.fillStyle = '#3d444b'
    context.font = '700 18px sans-serif'
    context.textAlign = 'center'
    context.textBaseline = 'middle'
    context.fillText('刮开看看', width / 2, height / 2)
    const seen = new Set<string>()
    let last: [number, number] | null = null
    let down = false
    const rub = (event: PointerEvent) => {
      // 摊子跟着镜头缩放：屏幕上的位置换回涂层自己的像素
      const rect = canvas.getBoundingClientRect()
      const px = ((event.clientX - rect.left) / rect.width) * width
      const py = ((event.clientY - rect.top) / rect.height) * height
      context.globalCompositeOperation = 'destination-out'
      context.lineWidth = 34
      context.lineCap = 'round'
      context.beginPath()
      context.moveTo(...(last ?? [px, py]))
      context.lineTo(px + 0.01, py)
      context.stroke()
      last = [px, py]
      for (let dx = -1; dx < 2; dx++) for (let dy = -1; dy < 2; dy++) {
        const col = Math.floor((px + dx * 12) / (width / SCRATCH_COLS))
        const row = Math.floor((py + dy * 12) / (height / SCRATCH_ROWS))
        if (col >= 0 && col < SCRATCH_COLS && row >= 0 && row < SCRATCH_ROWS) seen.add(`${col},${row}`)
      }
      if (seen.size >= SCRATCH_ENOUGH) setDone(true)
    }
    const onDown = (event: PointerEvent) => {
      // 不让地图跟着拖
      event.stopPropagation()
      down = true
      last = null
      canvas.setPointerCapture?.(event.pointerId)
      rub(event)
    }
    const onMove = (event: PointerEvent) => {
      event.stopPropagation()
      if (down) rub(event)
    }
    const onUp = () => {
      down = false
      last = null
    }
    canvas.addEventListener('pointerdown', onDown)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointercancel', onUp)
    return () => {
      canvas.removeEventListener('pointerdown', onDown)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
    }
  }, [done])

  useEffect(() => {
    if (!done) return
    unveil()
    keep.current?.focus({ preventScroll: true })
  }, [done])

  return <div className="stall-scratch" role="dialog" aria-label="刮刮卡">
    <div className="stall-card">
      刮刮卡
      <div className="stall-window">
        <ItemIcon kind={PRIZE_ICONS[scratch.kind]} size={52} />
        <span>{prizeWords(scratch)}</span>
        {done ? null : <canvas ref={coat} aria-label="涂层，用手指刮开" />}
      </div>
    </div>
    {done ? <button type="button" ref={keep} className="is-gold" onClick={() => setScratch(null)}>收下</button>
      : <><p>用手指刮开</p><button type="button" onClick={() => setDone(true)}>直接刮开</button></>}
  </div>
}

/**
 * 选中了摊子上的一行（或一张刮刮卡）时，地图顶上的那一行：再点一次会怎样、取消。和步骤条在同一个位置、一样高。
 * 苦力怕来了、手里拿着道具时让开。
 */
export function StallBar() {
  const [armed, setArmed] = useAtom(armedAtom)
  const game = useAtomValue(gameAtom)
  const held = useAtomValue(heldAtom)
  const creeper = useAtomValue(creeperShownAtom)
  const shop = armed ? game?.cards.find(card => card.id === armed.cardId)?.shop : undefined
  if (!armed || !shop || held || creeper) return null
  return <motion.div key={`${armed.cardId}:${armed.index}`} className="item-tip top-hint step-bar stall-bar is-ready" role="status"
    initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.16 }}>
    <TraderFace size={22} />
    <p><span>{armedWords(shop, armed.index)}</span></p>
    <button type="button" onClick={() => setArmed(null)}>取消</button>
  </motion.div>
}
