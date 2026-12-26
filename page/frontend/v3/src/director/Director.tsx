// 导播台（docs/V3_ITEMS.md §26）：游戏里点「导播台」开的新标签页。进行中实时跟着看，也能拖回去重放；
// 结束后谁都能看（地址能转发），多每挖加减多少、没挖开的格子、种子；整局能下载。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ItemIcon } from '../../../src/ItemIcon'
import type { LiveCell } from '../types'
import { formatUnits } from '../types'
import { boomed, coordinate, cursorOf, exportOf, feedAt, highlightsOf, playersAt, poolAt, poolCurve, poolSeries, oneAtATime, textOf, bigOf } from './data'
import type { FeedEntry, Highlight, Replay, ReplayDig } from './data'
import { acceptCard, acceptCell, acceptHeld, acceptRaise, askTicket, connectLive, loadReplay, NeedTicket } from './source'
import { Stage } from './Stage'
import { Spark, Track } from './Track'
import type { Focus } from './Stage'

const SPEEDS = [1, 10, 60] as const
/** 两挖之间的空档最多停这么久（秒），没人挖的时候不干等 */
const GAP_MAX_S = 1.5
/** 动态里最多列这么多条（更早的拖时间轴看） */
const FEED_MAX = 120
const TONE_COLOR: Record<Highlight['tone'], string> = { bad: 'var(--d-boom)', good: 'var(--d-gem)', gold: 'var(--d-gold)' }

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

type Phase = { kind: 'loading' } | { kind: 'ticket'; site: string | null } | { kind: 'error'; message: string } | { kind: 'ready' }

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
    const forward = next > nRef.current
    nRef.current = next
    setN(next)
    // 一次走了好几挖（60× 时一帧里可能好几挖）：只闪最后那一挖
    if (dig && forward) {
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
    // 同一时间只读一份整局：读的时候来的推送先攒着，读回来按序号接上；又有别的要重读的，读完再读一次。以前每条接
    // 不上的推送各读一份，人多时读回来又旧了，停不下来（2026-12-17 一个导播台 90 分钟读了 6 千份、1.2 GB）
    let held: LiveCell[] = []
    /** 连着几次没读到整局 */
    let misses = 0
    const reload = oneAtATime(async () => {
      const fresh = await loadReplay(hongbao, ticketRef.current).catch(() => null)
      const queue = held
      held = []
      if (cancelled) return false
      if (!fresh) {
        const current = replayRef.current
        if (!current) return false
        const { over } = current
        const before = current.digs.length
        held = acceptHeld(current, queue)
        if (current.digs.length > before) {
          setVersion(value => value + 1)
          if (nRef.current === before && playingRef.current) stepTo(current.digs.length)
        }
        if (current.over && !over) finish()
        // 还差几挖、或者差结束后的整份：过几秒再读，不等下一条推送（可能没有下一条了）
        else if ((held.length > 0 || current.over) && misses++ < 5) setTimeout(() => { if (!cancelled) void reload.go() }, 5000)
        return false
      }
      misses = 0
      const atEdge = nRef.current === (replayRef.current?.digs.length ?? 0)
      const { over } = fresh
      const gap = queue.map(message => acceptCell(fresh, message)).includes('gap')
      replayRef.current = fresh
      setVersion(value => value + 1)
      setN(value => atEdge && (playingRef.current || fresh.over) ? fresh.digs.length : Math.min(value, fresh.digs.length))
      if (fresh.over && !over) finish()
      // 攒着的还接不上（中间真的漏了）：隔一秒再读
      if (gap) await new Promise(resolve => setTimeout(resolve, 1000))
      return gap && !cancelled
    })
    // 局结束了：过一会儿换成结束后的整份（底牌、每挖加减多少）
    const finish = () => setTimeout(() => {
      ticketRef.current = null
      stopLive()
      void reload.go()
    }, 3000)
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
          if (reload.running()) return void held.push(message)
          const before = current.digs.length
          const result = acceptCell(current, message)
          if (result === 'gap') {
            held.push(message)
            return void reload.go()
          }
          if (result !== 'ok') return
          setVersion(value => value + 1)
          // 在最新那一挖、正在放：跟着往前走
          if (nRef.current === before && playingRef.current) stepTo(before + 1)
          if (current.over) finish()
        },
        // 插了火把（整张卡推一条）：换上这张卡的火把
        card: message => {
          const current = replayRef.current
          if (current && acceptCard(current, message)) setVersion(value => value + 1)
        },
        // 有人加注（§30）：动态多一条，奖池变大
        raise: message => {
          const current = replayRef.current
          if (!current) return
          acceptRaise(current, message)
          setVersion(value => value + 1)
        },
        open: () => {
          if (reconnected) void reload.go()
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
        if (!ticket) return setPhase({ kind: 'ticket', site: error.site })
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

  // 播放：跟着屏幕刷新走。虚拟时钟按真实时间乘倍速往前走，过了几挖就一次走几挖（60× 时一帧里常有好几挖），
  // 页面每帧最多更新一次；两挖之间的空档最多停 1.5 秒。数据打开时已经全在手上，不等请求
  useEffect(() => {
    if (!playing) return
    let frame = 0
    let last = performance.now()
    let cursor = nRef.current
    let time = replayRef.current?.digs[cursor - 1]?.t ?? replayRef.current?.openedAt ?? 0
    const tick = (now: number) => {
      const data = replayRef.current
      if (!data) return
      const dt = Math.max(0, now - last)
      last = now
      // 别处改了第几挖（拖时间轴、点精彩、实时来了一挖）：从那里接着放
      if (nRef.current !== cursor) {
        cursor = nRef.current
        time = data.digs[cursor - 1]?.t ?? data.openedAt
      }
      const total = data.digs.length
      if (cursor >= total) {
        if (data.over) return setPlaying(false)
        // 实时：在最新那一挖等下一挖
        time = data.digs[total - 1]?.t ?? time
        frame = requestAnimationFrame(tick)
        return
      }
      time += dt * speedRef.current
      const wait = GAP_MAX_S * 1000 * speedRef.current
      if (data.digs[cursor].t - time > wait) time = data.digs[cursor].t - wait
      let next = cursor
      while (next < total && data.digs[next].t <= time) next += 1
      if (next !== cursor) {
        cursor = next
        stepTo(next)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, stepTo])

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

  // 几万挖的局：按序号查第几挖、他的每一挖、时间轴刻度、精彩列表，只在整局变了（或跟的人变了）时重算
  const seqIndex = useMemo(() => new Map((replayRef.current?.digs ?? []).map((dig, index) => [dig.s, index + 1])), [version])
  // 第 n 挖时有几个人挖过（每人第一挖的位置排好，二分数）；下拉里的人按整局挖了多少排；每张卡多大
  const firstDigs = useMemo(() => {
    const seen = new Set<number>()
    const list: number[] = []
    ;(replayRef.current?.digs ?? []).forEach((dig, index) => {
      if (!seen.has(dig.u)) {
        seen.add(dig.u)
        list.push(index)
      }
    })
    return list
  }, [version])
  const everyone = useMemo(() => replayRef.current ? playersAt(replayRef.current, replayRef.current.digs.length).sort((a, b) => b.digs - a.digs) : [], [version])
  const cardSize = useMemo(() => new Map((replayRef.current?.cards ?? []).map(card => [card.id, card.size])), [version])
  const mineAll = useMemo(() => follow !== null ? (replayRef.current?.digs ?? []).filter(dig => dig.u === follow) : [], [follow, version])
  const ticks = useMemo(() => {
    const total = Math.max(len, 1)
    const left = (seq: number) => `${(((seqIndex.get(seq) ?? 0) - 0.5) / total) * 100}%`
    return <>
      <div className={`d-ticks${mineAll.length ? ' is-following' : ''}`}>
        {highlights.map(item => <i key={`${item.seq}-${item.title}`} className="d-tick" style={{ left: left(item.seq), background: TONE_COLOR[item.tone] }} />)}
        {/* 加注（§30）：在它后面那一挖之前 */}
        {(replayRef.current?.raises ?? []).map((raise, index) => <i key={`raise-${index}`} className="d-tick" style={{ left: `${((seqIndex.get(raise.s) ?? 0) / total) * 100}%`, background: TONE_COLOR.gold }} />)}
      </div>
      <div className="d-dots">{mineAll.map(dig => <i key={dig.s} className="d-dot" style={{ left: left(dig.s) }} />)}</div>
    </>
  }, [highlights, mineAll, seqIndex, len, version])
  // 奖池：每一挖之后还剩多少、时间轴上的曲线（整局变了才重算）
  const pool = useMemo(() => {
    const data = replayRef.current
    if (!data) return null
    const series = poolSeries(data)
    return { series, curve: poolCurve(data, series) }
  }, [version])
  const seekTo = useCallback((value: number) => {
    setPlaying(false)
    setN(value)
  }, [])
  const highlightList = useMemo(() => highlights.map(item => {
    const index = seqIndex.get(item.seq) ?? 0
    return <button key={`${item.seq}-${item.title}`} type="button" className="d-hl" onClick={() => {
      // 镜头跟着那个人，从他前两挖开始放
      const digs = replayRef.current?.digs ?? []
      const before = digs.slice(0, index - 1).filter(dig => dig.u === item.uid).slice(-2)[0]
      followPlayer(item.uid)
      setN(before ? (seqIndex.get(before.s) ?? 1) - 1 : Math.max(0, index - 3))
      setPlaying(true)
    }}>
      {item.icon === 'warden' ? <ItemIcon kind="sculk" size={24} /> : <ItemIcon kind={item.icon} size={24} />}
      <span><b>{item.title}</b><span>{item.sub}</span></span>
      <span className="d-meta">第 {item.seq} 挖<br />{clock.format(replayRef.current?.digs[index - 1]?.t ?? 0)}</span>
    </button>
  }), [highlights, seqIndex, followPlayer])

  // 键盘：空格播放、暂停；跟着谁时 ← → 是他的上一挖、下一挖，Esc 不跟了
  const mineRef = useRef<{ prev?: number; next?: number }>({})
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.('input, select, textarea, button, [role="slider"]')) return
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
        : <div className="d-note"><h1>矿洞夺宝 · 导播台</h1><p>{phase.kind === 'ticket' ? '这一局还在进行，请回到游戏里点「导播台」打开。结束以后，这个地址谁都能直接看。' : phase.kind === 'error' ? phase.message : ''}</p>
          {phase.kind === 'ticket' && phase.site ? <a className="d-btn d-note-link" href={`${phase.site}/%F0%9F%A7%A7/${hongbao}`}>打开红包页</a> : null}</div>}
    </main>
  }

  const { at } = cursorOf(replay, n)
  // 顶上的奖池跟着时间轴：以前结束的局是估的，写“约”；以前还在进行的局拖回去时不知道，不写
  const poolNow = pool ? poolAt(replay, pool.series, n) : null
  const labelAt = (value: number) => {
    const left = pool ? poolAt(replay, pool.series, value) : null
    return `第 ${value} 挖${left ? ` · 奖池${left.approx ? '约' : ''} ${money(left.value)}` : ''}`
  }
  const atLive = !replay.over && n === len
  let playerCount = 0
  for (let low = 0, high = firstDigs.length; low < high;) {
    const mid = (low + high) >> 1
    if (firstDigs[mid] < n) low = playerCount = mid + 1
    else high = mid
  }
  // 玩家表要数到第 n 挖，只在开着那一栏时算
  const people = tab === 'people' ? playersAt(replay, n) : []
  const behind = replay.over ? 0 : len - n
  const followName = follow !== null ? replay.names[follow] ?? String(follow) : ''
  const mine = mineAll
  const upto = mine.filter((_, index) => mine[index].s <= (replay.digs[n - 1]?.s ?? 0))
  const current = upto.at(-1)
  const indexOfSeq = (seq: number) => seqIndex.get(seq) ?? 0
  mineRef.current = { prev: upto.length >= 2 ? indexOfSeq(upto[upto.length - 2].s) : undefined, next: (() => {
    const next = mine.find(dig => dig.s > (replay.digs[n - 1]?.s ?? 0))
    return next ? indexOfSeq(next.s) : undefined
  })() }

  const download = () => {
    const blob = new Blob([JSON.stringify(exportOf(replay, hongbao), null, 1)], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = replay.over ? `矿洞夺宝-${hongbao.slice(0, 8)}-整局.json` : `矿洞夺宝-${hongbao.slice(0, 8)}-到第${replay.digs.at(-1)?.s ?? 0}挖.json`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000)
  }

  // 动态：从第 n 挖往回取最近的几条（不把整局切一遍）
  const shownFeed: FeedEntry[] = follow === null ? feedAt(replay, n, FEED_MAX) : upto.slice(-FEED_MAX).reverse().map(dig => ({ dig }))
  const feedCount = follow === null ? n : upto.length

  return <main className="d-page">
    <section className="d-console">
      <header className="d-top">
        <div className="d-title"><b>矿洞夺宝 · 导播台</b><span>{replay.over ? '这一局结束了，地址可以直接转发' : '这一局还在进行'}</span></div>
        <span className={`d-pill${atLive ? ' is-live' : ''}`}>{replay.over ? '已结束' : atLive ? '实时' : '回看中'}</span>
        <span className="d-stats">已挖 {n} 格 · {playerCount} 人{poolNow ? <> · 奖池还剩{poolNow.approx ? '约' : ''} <b>{money(poolNow.value)}</b></> : null}</span>
        {replay.site ? <a className="d-btn" href={`${replay.site}/%F0%9F%A7%A7/${hongbao}`} target="_blank" rel="noopener">红包页 ↗</a> : null}
        <button type="button" className="d-btn" onClick={download}>下载数据</button>
      </header>
      <div className="d-body">
        <div className="d-map">
          <Stage replay={replay} n={n} version={version} reveal={replay.over && reveal} follow={follow} focus={focus} stepped={stepped}
            bottomSpace={follow !== null ? 118 : 0} onFocus={setFocus} onFollow={followPlayer} />
          <div className="d-tools">
            <div className="d-check d-pick"><span>镜头跟着</span>
              <select value={follow ?? ''} onChange={event => followPlayer(event.target.value ? Number(event.target.value) : null)} aria-label="镜头跟着谁">
                <option value="">不跟人</option>
                {everyone.map(player => <option key={player.uid} value={player.uid}>{player.name}</option>)}
              </select>
              {/* 跟着人时旁边一个 ×：不用再打开下拉选“不跟人” */}
              {follow !== null ? <button type="button" className="d-pick-clear" onClick={() => followPlayer(null)} aria-label="不跟了" title="不跟了">×</button> : null}
            </div>
            {replay.over ? <label className="d-check"><input type="checkbox" checked={reveal} onChange={event => setReveal(event.target.checked)} /> 显示没挖开的格子</label> : null}
            {/* 一直在：拖乱了、放大了、跟着人时都能一下回到全图（跟着的人照旧跟着，小卡里能回到他） */}
            <button type="button" className="d-btn" onClick={() => setFocus({ kind: 'fit' })} aria-pressed={focus.kind === 'fit'}>看全图</button>
          </div>
          {/* 落后实时时的按钮放在地图右下角：放在时间轴那一行，它一出一没播放条就跟着伸缩、滑块会跳 */}
          {behind > 0 ? <button type="button" className="d-btn d-live" onClick={() => {
            setN(len)
            setPlaying(true)
          }}>回到实时（落后 {behind} 挖）</button> : null}
          {follow !== null ? <div className="d-follow">
            <div className="d-follow-head"><b>{followName}</b><span>{current ? `第 ${upto.length} / ${mine.length} 挖` : `还没挖到这里 · 一共 ${mine.length} 挖`}</span>
              <button type="button" className="d-close" onClick={() => followPlayer(null)} aria-label="不跟了">×</button></div>
            {/* 结束后小卡里是他手上多少的曲线；进行中（不公开）还是最近 8 挖的图标 */}
            {replay.over && mine.length > 0 && mine.every(dig => dig.p !== undefined)
              ? <Spark digs={mine} upto={upto.length} onPick={dig => goTo(indexOfSeq(dig.s))} />
              : <div className="d-strip">
                {upto.slice(-8).map(dig => <button key={dig.s} type="button" className={`${boomed(dig) || dig.x?.includes('监守者') ? 'is-bad' : bigOf(dig) ? 'is-good' : ''}${dig === current ? ' is-now' : ''}`}
                  onClick={() => goTo(indexOfSeq(dig.s))} title={`第 ${dig.s} 挖：${textOf(dig)}`} aria-label={`第 ${dig.s} 挖：${textOf(dig)}`}><ItemIcon kind={dig.k} size={18} /></button>)}
              </div>}
            <div className="d-follow-nav">
              <button type="button" disabled={!mineRef.current.prev} onClick={() => mineRef.current.prev && goTo(mineRef.current.prev)}>上一挖</button>
              <button type="button" disabled={!mineRef.current.next} onClick={() => mineRef.current.next && goTo(mineRef.current.next)}>下一挖</button>
              {focus.kind !== 'follow' ? <button type="button" onClick={() => setFocus({ kind: 'follow' })}>镜头回到他</button> : null}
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
              {follow !== null ? <div className="d-only"><span>只看 <b>{followName}</b> 的 {feedCount} 挖</span><button type="button" onClick={() => followPlayer(null)}>看全部</button></div> : null}
              {shownFeed.length === 0 ? <p className="d-empty">还没有人挖</p> : shownFeed.map(({ dig, raise }) => {
                if (raise) return <div key={`raise-${raise.s}-${raise.at}-${raise.name}`} className="d-row" onClick={() => goTo(indexOfSeq(raise.s))}>
                  <ItemIcon kind="emerald" size={22} />
                  <span><p><b>{raise.name || '有人'}</b> 加注了</p><span className="d-meta">{raise.s > 0 ? `第 ${raise.s} 挖之后` : '第 1 挖之前'} · {clock.format(raise.at)}</span></span>
                  <span className="d-amount is-up">+{money(raise.amount)}</span>
                </div>
                const size = cardSize.get(dig.c) ?? 5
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
              {feedCount > FEED_MAX ? <p className="d-empty">更早的 {feedCount - FEED_MAX} 挖拖时间轴看</p> : null}
            </> : tab === 'people' ? <>
              <table className="d-people"><thead><tr><th>玩家</th><th>挖了</th><th><ItemIcon kind="diamond" size={14} /> 钻石</th><th><ItemIcon kind="tnt" size={14} /> 被炸</th>{replay.over ? <th>手上</th> : null}</tr></thead>
                <tbody>{people.map(player => <tr key={player.uid} className={follow === player.uid ? 'is-following' : ''}>
                  <td><button type="button" className="d-who" onClick={() => followPlayer(player.uid)}>{player.name}</button></td>
                  <td>{player.digs}</td><td>{player.gems}</td><td>{player.booms}</td>{replay.over ? <td>{player.points === null ? '—' : money(player.points)}</td> : null}
                </tr>)}</tbody></table>
              {replay.over ? <p className="d-empty">“手上”是他最后一挖之后手上的（含末影箱）；“—”是更早来、没有逐格记录的人。</p> : <p className="d-empty">进行中不显示谁赚了多少，游戏里也不公开。</p>}
            </> : <>
              {highlights.length === 0 ? <p className="d-empty">还没有。连着被炸、刚中大奖就被炸、连中大奖、监守者醒了这些会列在这里。</p>
                : highlightList}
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
        <Track len={len} n={n} ticks={ticks} curve={pool?.curve ?? null} onSeek={seekTo} labelAt={labelAt} />
        <span className="d-now">{n === 0 ? <><b>开局</b> · {clock.format(replay.openedAt)}</> : <><b>第 {replay.digs[n - 1].s} 挖</b> · {clock.format(at)}</>}</span>
      </footer>
    </section>
  </main>
}
