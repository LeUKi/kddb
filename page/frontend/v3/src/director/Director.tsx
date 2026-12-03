// 导播台（docs/V3_ITEMS.md §26）：游戏里点「导播台」开的新标签页。进行中实时跟着看，也能拖回去重放；
// 结束后谁都能看（地址能转发），多每挖加减多少、没挖开的格子、种子；整局能下载。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { ItemIcon } from '../../../src/ItemIcon'
import { formatUnits } from '../types'
import { boomed, coordinate, cursorOf, exportOf, highlightsOf, playersAt, textOf, bigOf } from './data'
import type { Highlight, Replay, ReplayDig } from './data'
import { acceptCell, askTicket, connectLive, loadReplay, NeedTicket } from './source'
import { Stage } from './Stage'
import type { Focus } from './Stage'

const SPEEDS = [1, 10, 60] as const
/** 两挖之间的空档最多停这么久（秒），没人挖的时候不干等 */
const GAP_MAX_S = 1.5
/** 动态里最多列这么多条（更早的拖时间轴看） */
const FEED_MAX = 200
const TONE_COLOR: Record<Highlight['tone'], string> = { bad: 'var(--d-boom)', good: 'var(--d-gem)', gold: 'var(--d-gold)' }

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

type Phase = { kind: 'loading' } | { kind: 'ticket' } | { kind: 'error'; message: string } | { kind: 'ready' }

export function Director() {
  const hongbao = useMemo(() => new URLSearchParams(window.location.search).get('hb') ?? '', [])
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const replayRef = useRef<Replay | null>(null)
  const [version, setVersion] = useState(0)
  const [n, setN] = useState(0)
  const nRef = useRef(0)
  nRef.current = n
  const [playing, setPlaying] = useState(false)
  const playingRef = useRef(false)
  playingRef.current = playing
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(10)
  const [follow, setFollow] = useState<number | null>(null)
  const [focus, setFocus] = useState<Focus>({ kind: 'fit' })
  const [tab, setTab] = useState<'feed' | 'people' | 'best'>('feed')
  const [reveal, setReveal] = useState(true)
  const [stepped, setStepped] = useState<{ dig: ReplayDig; bubble: boolean; id: number } | null>(null)
  const ticketRef = useRef<string | null>(null)
  const replay = replayRef.current
  const len = replay?.digs.length ?? 0

  const followRef = useRef(follow)
  followRef.current = follow
  const speedRef = useRef(speed)
  speedRef.current = speed

  const money = useCallback((cents: number) => formatUnits(cents, replayRef.current?.rules.step), [])

  // 往前走一挖：闪一下；跟着谁时只冒他的气泡，不跟人时 60× 只冒炸了、大奖、监守者
  const stepTo = useCallback((next: number) => {
    const data = replayRef.current
    if (!data) return
    const dig = data.digs[next - 1]
    setN(next)
    if (dig && next === nRef.current + 1) {
      const notable = boomed(dig) || bigOf(dig) || !!dig.x?.includes('监守者') || dig.k === 'eye'
      setStepped({ dig, bubble: followRef.current !== null ? dig.u === followRef.current : speedRef.current < 60 || notable, id: Date.now() })
    }
  }, [])

  // 读整局：先不带票据；进行中的局向游戏页要票据，再接推送
  useEffect(() => {
    if (!hongbao) {
      setPhase({ kind: 'error', message: '地址里没有红包编号，请从游戏里点「导播台」打开' })
      return
    }
    let stopLive = () => {}
    let cancelled = false
    let reconnected = false
    const reload = async () => {
      const fresh = await loadReplay(hongbao, ticketRef.current).catch(() => null)
      if (!fresh || cancelled) return
      const atEdge = nRef.current === (replayRef.current?.digs.length ?? 0)
      replayRef.current = fresh
      setVersion(value => value + 1)
      setN(value => atEdge && (playingRef.current || fresh.over) ? fresh.digs.length : Math.min(value, fresh.digs.length))
    }
    const start = (data: Replay) => {
      replayRef.current = data
      setN(data.digs.length)
      setPlaying(!data.over)
      setVersion(value => value + 1)
      setPhase({ kind: 'ready' })
      if (data.over) return
      stopLive = connectLive(hongbao, () => ticketRef.current, {
        cell: message => {
          const current = replayRef.current
          if (!current) return
          const before = current.digs.length
          const result = acceptCell(current, message)
          if (result === 'gap') return void reload()
          if (result !== 'ok') return
          setVersion(value => value + 1)
          // 在最新那一挖、正在放：跟着往前走
          if (nRef.current === before && playingRef.current) stepTo(before + 1)
          // 局结束了：过一会儿换成结束后的整份（底牌、每挖加减多少）
          if (current.over) setTimeout(() => {
            ticketRef.current = null
            stopLive()
            void reload()
          }, 3000)
        },
        open: () => {
          if (reconnected) void reload()
          reconnected = true
        },
        lost: () => {
          void askTicket(hongbao).then(ticket => {
            if (ticket) ticketRef.current = ticket
          })
        },
      })
    }
    ;(async () => {
      try {
        start(await loadReplay(hongbao, null))
      } catch (error) {
        if (!(error instanceof NeedTicket)) throw error
        const ticket = await askTicket(hongbao)
        if (cancelled) return
        if (!ticket) return setPhase({ kind: 'ticket' })
        ticketRef.current = ticket
        start(await loadReplay(hongbao, ticket))
      }
    })().catch(error => {
      if (!cancelled) setPhase({ kind: 'error', message: error instanceof Error ? error.message : '读不到这一局' })
    })
    return () => {
      cancelled = true
      stopLive()
    }
  }, [hongbao, stepTo])

  // 播放：按两挖之间真实的时间差除以倍速走，空档最多停 1.5 秒
  useEffect(() => {
    if (!playing || !replay || n >= len) return
    const gap = n === 0 ? 0.4 : Math.min((replay.digs[n].t - replay.digs[n - 1].t) / 1000 / speed, GAP_MAX_S)
    const timer = setTimeout(() => {
      stepTo(n + 1)
      if (replay.over && n + 1 >= len) setPlaying(false)
    }, gap * 1000)
    return () => clearTimeout(timer)
  }, [playing, n, len, speed, replay, stepTo, version])

  const goTo = useCallback((next: number) => {
    setPlaying(false)
    setN(next)
    const dig = replayRef.current?.digs[next - 1]
    if (dig) setStepped({ dig, bubble: true, id: Date.now() })
  }, [])
  const followPlayer = useCallback((uid: number | null) => {
    setFollow(uid)
    setFocus(uid === null ? { kind: 'fit' } : { kind: 'follow' })
  }, [])

  const highlights = useMemo(() => replay ? highlightsOf(replay, len, money) : [], [replay, len, version, money])

  // 键盘：空格播放、暂停；跟着谁时 ← → 是他的上一挖、下一挖，Esc 不跟了
  const mineRef = useRef<{ prev?: number; next?: number }>({})
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.('input, select, textarea, button')) return
      if (event.key === ' ') {
        event.preventDefault()
        setPlaying(value => !value)
      } else if (followRef.current !== null && event.key === 'ArrowLeft' && mineRef.current.prev) goTo(mineRef.current.prev)
      else if (followRef.current !== null && event.key === 'ArrowRight' && mineRef.current.next) goTo(mineRef.current.next)
      else if (event.key === 'Escape') followPlayer(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goTo, followPlayer])

  if (phase.kind !== 'ready' || !replay) {
    return <main className="d-page d-center">
      {phase.kind === 'loading' ? <div className="d-loading" aria-label="正在读这一局"><div className="d-sheen" /><div className="d-sheen is-short" /></div>
        : <div className="d-note"><h1>矿洞夺宝 · 导播台</h1><p>{phase.kind === 'ticket' ? '这一局还在进行，请回到游戏里点「导播台」打开。结束以后，这个地址谁都能直接看。' : phase.kind === 'error' ? phase.message : ''}</p></div>}
    </main>
  }

  const { at } = cursorOf(replay, n)
  const atLive = !replay.over && n === len
  const people = playersAt(replay, n)
  const behind = replay.over ? 0 : len - n
  const followName = follow !== null ? replay.names[follow] ?? String(follow) : ''
  const mine = follow !== null ? replay.digs.filter(dig => dig.u === follow) : []
  const upto = mine.filter((_, index) => mine[index].s <= (replay.digs[n - 1]?.s ?? 0))
  const current = upto.at(-1)
  mineRef.current = { prev: upto.length >= 2 ? replay.digs.indexOf(upto[upto.length - 2]) + 1 : undefined, next: (() => {
    const next = mine.find(dig => dig.s > (replay.digs[n - 1]?.s ?? 0))
    return next ? replay.digs.indexOf(next) + 1 : undefined
  })() }
  const indexOfSeq = (seq: number) => replay.digs.findIndex(dig => dig.s === seq) + 1

  const download = () => {
    const blob = new Blob([JSON.stringify(exportOf(replay, hongbao), null, 1)], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = replay.over ? `矿洞夺宝-${hongbao.slice(0, 8)}-整局.json` : `矿洞夺宝-${hongbao.slice(0, 8)}-到第${replay.digs.at(-1)?.s ?? 0}挖.json`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000)
  }

  const feed = replay.digs.slice(0, n).filter(dig => follow === null || dig.u === follow)
  const shownFeed = feed.slice(-FEED_MAX).reverse()

  return <main className="d-page">
    <section className="d-console">
      <header className="d-top">
        <div className="d-title"><b>矿洞夺宝 · 导播台</b><span>{replay.over ? '这一局结束了，地址可以直接转发' : '这一局还在进行'}</span></div>
        <span className={`d-pill${atLive ? ' is-live' : ''}`}>{replay.over ? '已结束' : atLive ? '实时' : '回看中'}</span>
        <span className="d-stats">已挖 {n} 格 · {people.length} 人 · 奖池还剩 {money(replay.left)}</span>
        <button type="button" className="d-btn" onClick={download}>下载数据</button>
      </header>
      <div className="d-body">
        <div className="d-map">
          <Stage replay={replay} n={n} version={version} reveal={replay.over && reveal} follow={follow} focus={focus} stepped={stepped}
            bottomSpace={follow !== null ? 118 : 0} onFocus={setFocus} onFollow={followPlayer} />
          <div className="d-tools">
            <label className="d-check d-pick">镜头跟着
              <select value={follow ?? ''} onChange={event => followPlayer(event.target.value ? Number(event.target.value) : null)} aria-label="镜头跟着谁">
                <option value="">不跟人</option>
                {[...people].sort((a, b) => b.digs - a.digs).map(player => <option key={player.uid} value={player.uid}>{player.name}</option>)}
              </select>
            </label>
            {replay.over ? <label className="d-check"><input type="checkbox" checked={reveal} onChange={event => setReveal(event.target.checked)} /> 显示没挖开的格子</label> : null}
            {focus.kind === 'card' || (focus.kind === 'free' && follow === null) ? <button type="button" className="d-btn" onClick={() => setFocus({ kind: 'fit' })}>看全图</button> : null}
          </div>
          {follow !== null ? <div className="d-follow">
            <div className="d-follow-head"><b>{followName}</b><span>{current ? `第 ${upto.length} / ${mine.length} 挖` : `还没挖到这里 · 一共 ${mine.length} 挖`}</span>
              <button type="button" className="d-close" onClick={() => followPlayer(null)} aria-label="不跟了">×</button></div>
            <div className="d-strip">
              {upto.slice(-8).map(dig => <button key={dig.s} type="button" className={`${boomed(dig) || dig.x?.includes('监守者') ? 'is-bad' : bigOf(dig) ? 'is-good' : ''}${dig === current ? ' is-now' : ''}`}
                onClick={() => goTo(indexOfSeq(dig.s))} title={`第 ${dig.s} 挖：${textOf(dig)}`} aria-label={`第 ${dig.s} 挖：${textOf(dig)}`}><ItemIcon kind={dig.k} size={18} /></button>)}
            </div>
            <div className="d-follow-nav">
              <button type="button" disabled={!mineRef.current.prev} onClick={() => mineRef.current.prev && goTo(mineRef.current.prev)}>上一挖</button>
              <button type="button" disabled={!mineRef.current.next} onClick={() => mineRef.current.next && goTo(mineRef.current.next)}>下一挖</button>
              {focus.kind === 'free' ? <button type="button" onClick={() => setFocus({ kind: 'follow' })}>镜头回到他</button> : null}
              {replay.over && current?.p !== undefined ? <span className="d-hand"><small>手上</small> {money(current.p)}</span> : null}
            </div>
          </div> : null}
        </div>
        <aside className="d-side" aria-label="动态、玩家和精彩">
          <div className="d-tabs" role="tablist">
            {(['feed', 'people', 'best'] as const).map(id => <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{id === 'feed' ? '动态' : id === 'people' ? '玩家' : '精彩'}</button>)}
          </div>
          <div className="d-tab" role="tabpanel">
            {tab === 'feed' ? <>
              {follow !== null ? <div className="d-only"><span>只看 <b>{followName}</b> 的 {feed.length} 挖</span><button type="button" onClick={() => followPlayer(null)}>看全部</button></div> : null}
              {shownFeed.length === 0 ? <p className="d-empty">还没有人挖</p> : shownFeed.map(dig => {
                const size = replay.cards.find(card => card.id === dig.c)?.size ?? 5
                return <div key={dig.s} className={`d-row${dig.s === replay.digs[n - 1]?.s ? ' is-now' : ''}`} onClick={() => goTo(indexOfSeq(dig.s))}>
                  <ItemIcon kind={dig.k} size={22} />
                  <span><p><button type="button" className="d-who" onClick={event => {
                    event.stopPropagation()
                    followPlayer(dig.u)
                  }}>{replay.names[dig.u] ?? dig.u}</button> {textOf(dig)}</p>
                  <span className="d-meta">第 {dig.s} 挖 · 第 {dig.c} 张 {coordinate(dig.i, size)} · {clock.format(dig.t)}</span></span>
                  {replay.over && dig.a ? <span className={`d-amount ${dig.a > 0 ? 'is-up' : dig.a < 0 ? 'is-down' : ''}`}>{dig.a > 0 ? '+' : dig.a < 0 ? '−' : ''}{money(Math.abs(dig.a))}</span> : <span />}
                </div>
              })}
              {feed.length > FEED_MAX ? <p className="d-empty">更早的 {feed.length - FEED_MAX} 挖拖时间轴看</p> : null}
            </> : tab === 'people' ? <>
              <table className="d-people"><thead><tr><th>玩家</th><th>挖了</th><th><ItemIcon kind="diamond" size={14} /> 钻石</th><th><ItemIcon kind="tnt" size={14} /> 被炸</th>{replay.over ? <th>手上</th> : null}</tr></thead>
                <tbody>{people.map(player => <tr key={player.uid} className={follow === player.uid ? 'is-following' : ''}>
                  <td><button type="button" className="d-who" onClick={() => followPlayer(player.uid)}>{player.name}</button></td>
                  <td>{player.digs}</td><td>{player.gems}</td><td>{player.booms}</td>{replay.over ? <td>{player.points === null ? '—' : money(player.points)}</td> : null}
                </tr>)}</tbody></table>
              {replay.over ? <p className="d-empty">“手上”是他最后一挖之后手上的（含末影箱）；“—”是更早来、没有逐格记录的人。</p> : <p className="d-empty">进行中不显示谁赚了多少，游戏里也不公开。</p>}
            </> : <>
              {highlights.length === 0 ? <p className="d-empty">还没有。连着被炸、刚中大奖就被炸、连中大奖、监守者醒了这些会列在这里。</p>
                : highlights.map(item => <button key={`${item.seq}-${item.title}`} type="button" className="d-hl" onClick={() => {
                  // 镜头跟着那个人，从他前两挖开始放
                  const index = indexOfSeq(item.seq)
                  const before = replay.digs.slice(0, index - 1).filter(dig => dig.u === item.uid).slice(-2)[0]
                  followPlayer(item.uid)
                  setN(before ? indexOfSeq(before.s) - 1 : Math.max(0, index - 3))
                  setPlaying(true)
                }}>
                  {item.icon === 'warden' ? <ItemIcon kind="sculk" size={24} /> : <ItemIcon kind={item.icon} size={24} />}
                  <span><b>{item.title}</b><span>{item.sub}</span></span>
                  <span className="d-meta">第 {item.seq} 挖<br />{clock.format(replay.digs[indexOfSeq(item.seq) - 1]?.t ?? 0)}</span>
                </button>)}
              {highlights.length > 0 ? <p className="d-empty">点一条，镜头跟着那个人，从他前两挖开始放。</p> : null}
            </>}
          </div>
        </aside>
      </div>
      <footer className="d-timeline">
        <button type="button" className="d-play" onClick={() => {
          if (!playing && replay.over && n >= len) setN(0)
          setPlaying(value => !value)
        }} aria-label={playing ? '暂停' : '播放'}>
          {playing ? <svg viewBox="0 0 16 16"><rect x="3" y="2" width="3.5" height="12" rx="1" /><rect x="9.5" y="2" width="3.5" height="12" rx="1" /></svg>
            : <svg viewBox="0 0 16 16"><path d="M4 2.5v11l10-5.5z" /></svg>}
        </button>
        <div className="d-seg d-speeds" role="group" aria-label="倍速">
          {SPEEDS.map(value => <button key={value} type="button" aria-pressed={speed === value} onClick={() => setSpeed(value)}>{value}×</button>)}
        </div>
        <div className="d-track">
          <div className={`d-ticks${follow !== null ? ' is-following' : ''}`}>
            {highlights.map(item => <i key={`${item.seq}-${item.title}`} className="d-tick" style={{ left: `${((indexOfSeq(item.seq) - 0.5) / Math.max(len, 1)) * 100}%`, background: TONE_COLOR[item.tone] }} />)}
            {mine.map(dig => <i key={dig.s} className="d-tick is-mine" style={{ left: `${((indexOfSeq(dig.s) - 0.5) / Math.max(len, 1)) * 100}%` }} />)}
          </div>
          <input type="range" min={0} max={len} value={n} aria-label="第几挖" style={{ '--p': `${(n / Math.max(len, 1)) * 100}%` } as CSSProperties}
            onChange={event => {
              setPlaying(false)
              setN(Number(event.target.value))
            }} />
        </div>
        <span className="d-now">{n === 0 ? <><b>开局</b> · {clock.format(replay.openedAt)}</> : <><b>第 {replay.digs[n - 1].s} 挖</b> · {clock.format(at)}</>}</span>
        {behind > 0 ? <button type="button" className="d-btn d-live" onClick={() => {
          setN(len)
          setPlaying(true)
        }}>回到实时（落后 {behind} 挖）</button> : null}
      </footer>
    </section>
  </main>
}
