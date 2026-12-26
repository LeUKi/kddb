// 挖一格的快慢（docs/PERF.md §3）：能提早多久发下一格，早到了一点怎么办。纯的，测试直接用。

/** 只记最近几次；取最快的一次，网络变了也跟得上。 */
const KEEP = 8
/** 比最快的那次再少提早一点，差几毫秒也不会早到。 */
const MARGIN_MS = 15

/**
 * 一来一回要多久。游戏站从它收到那一刻数间隔，网页以前从“收到回答”再数一整段，每一下白等一个来回。提早“最近
 * 最快的一次来回”发：这次回答在路上的时间加下一次请求在路上的时间一般不比它短，到游戏站正好过点。
 */
export class RoundTrips {
  private list: number[] = []

  add(ms: number) {
    if (ms > 0 && ms <= 10_000) this.list = [...this.list, ms].slice(-KEEP)
  }

  clear() {
    this.list = []
  }

  /** 能提早多少毫秒；还没量到就不提早。最多提早 EARLY_MS：只量到一次很慢的时，早到了 onTime 还能自己再发一次。 */
  get lead() {
    return this.list.length === 0 ? 0 : Math.min(EARLY_MS, Math.max(0, Math.min(...this.list) - MARGIN_MS))
  }
}

/** 本机时间：什么时候可以把下一格发出去。 */
export const sendableAt = (receivedAt: number, coolingMs: number, lead: number) => receivedAt + Math.max(0, coolingMs - lead)

/** 早到了一点（网络忽快忽慢，间隔还差这么多以内）：等够了自己再发一次，不用他再点。 */
export const EARLY_MS = 600

/** 发一件要等间隔的事；早到了一点就等到点再发一次（只再发一次）。 */
export async function onTime<T extends { ok: boolean; me: { coolingMs?: number } }>(send: () => Promise<T>, sleep: (ms: number) => Promise<unknown>): Promise<T> {
  const answer = await send()
  const left = answer.me?.coolingMs ?? 0
  if (answer.ok || !(left > 0 && left <= EARLY_MS)) return answer
  await sleep(left + MARGIN_MS)
  return send()
}
