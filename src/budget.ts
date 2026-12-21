import { assert, now } from './common.ts'
import { usedTime } from './store.ts'
import { permittedGate } from './gates.ts'
import type { BudgetForecast, BudgetStop, Dispatch, Run, Task, TokenUsage } from './types.ts'

const exhaustedText = '预算已用尽，请检查用量并重新确认后续方案'
const minute = 60000

// The approved settings are immutable. The policy ceilings also apply to old records.
function limits(r: Run) {
  const s = r.plan.settings
  return {
    calls: Math.min(100, s.calls),
    tokens: Math.min(10000000, s.tokens),
    minutes: Math.min(720, s.minutes) * minute,
  }
}

export function exhausted(r: Run, nextModel = true): BudgetStop['dimension'] | undefined {
  const cap = limits(r)
  if (!Number.isSafeInteger(r.tokens) || r.tokens < 0 || !(r.tokens < cap.tokens)) return 'tokens'
  const elapsed = usedTime(r)
  if (!(elapsed >= 0 && elapsed < cap.minutes)) return 'minutes'
  // A paid-for call can still finish, merge and run local verification at exactly the call cap.
  if (!Number.isSafeInteger(r.calls) || r.calls < 0 || !(r.calls + Number(nextModel) <= cap.calls))
    return 'calls'
}

export function budget(r: Run, model = false) {
  const stop = r.budget?.stop
  assert(
    !exhausted(r, model) &&
      !(stop?.kind === 'hard' && (model || stop.dimension !== 'calls')) &&
      !(model && stop),
    exhaustedText,
  )
  return Math.max(1, Math.min((model ? 20 : 10) * minute, limits(r).minutes - usedTime(r)))
}

// Called from the same Store.owned transaction as accounting or a worker heartbeat.
export function budgetWarnings(r: Run) {
  const state = (r.budget ??= {})
  const warned = (state.warned ??= [])
  const values = { calls: r.calls, tokens: r.tokens, minutes: usedTime(r) }
  const cap = limits(r)
  const messages: string[] = []
  for (const dimension of ['calls', 'tokens', 'minutes'] as const) {
    for (const percent of [70, 90]) {
      const key = dimension + ':' + percent
      if (values[dimension] * 100 < cap[dimension] * percent || warned.includes(key)) continue
      warned.push(key)
      messages.push('预算预警 · ' + dimension + ' 已达到 ' + percent + '%')
    }
  }
  return messages
}

function block(r: Run, stop: BudgetStop) {
  const state = (r.budget ??= {})
  const old = state.stop
  if (old && (stop.kind === 'soft' || (old.kind === 'hard' && old.dimension !== 'calls'))) return
  state.stop = stop
  if (r.state === 'stopping' || r.state === 'stopped' || r.state === 'delivered') return
  r.state = 'blocked'
  if (!r.reason) r.reason = stop.reason
  else if (!r.reason.includes(stop.reason)) r.reason += '\n' + stop.reason
}

export function enforceHardLimit(r: Run) {
  const dimension = exhausted(r, false)
  if (dimension) block(r, { kind: 'hard', dimension, at: now(), reason: exhaustedText })
}

// Reserve only stages that still need a model. A conditional second review becomes
// mandatory when reviewCycle actually appends it. Signoff may not have been queued yet.
function tailStages(r: Run, task: Task) {
  if (task.kind === 'signoff') return 0
  const pending = r.tasks.filter(
    (t) =>
      t.id !== task.id &&
      ['review', 'fix', 'signoff'].includes(t.kind) &&
      ['queued', 'failed', 'blocked'].includes(t.state),
  )
  return pending.length + Number(!r.tasks.some((t) => t.kind === 'signoff'))
}

export function forecast(r: Run, task: Task, promptBytes = 0): BudgetForecast {
  const cap = limits(r)
  const at = now()
  let inFlightTokens = 0,
    inFlightMs = 0,
    latestAt = -1,
    ownAt = -1,
    lastMs = 0
  let latest: number | undefined, own: number | undefined
  function previous(d: Dispatch, ended: number, tokens: number, ms: number) {
    if (ended >= latestAt) {
      latestAt = ended
      latest = tokens
      lastMs = ms
    }
    if (d.task === task.id && ended >= ownAt) {
      ownAt = ended
      own = tokens
    }
  }
  for (const d of r.dispatches) {
    // A legacy aggregate is a conservative signal only. Never add it to r.tokens again.
    if (!d.turns?.length && d.usage > 0) previous(d, d.ended ?? d.started, d.usage, 0)
    for (const turn of d.turns ?? []) {
      if (turn.ended === undefined) {
        inFlightTokens += Math.max(0, turn.estimate - (turn.reported?.total ?? 0))
        // Concurrent workers consume wall time in parallel.
        inFlightMs = Math.max(inFlightMs, turn.durationEstimate - Math.max(0, at - turn.started))
      } else if (turn.reported) {
        previous(d, turn.ended, turn.reported.total, Math.max(0, turn.ended - turn.started))
      }
    }
  }
  const previousTokens =
    own === undefined && latest === undefined
      ? r.calls > 0 && r.tokens > 0
        ? Math.ceil(r.tokens / r.calls)
        : undefined
      : Math.max(own ?? 0, latest ?? 0)
  const stages = tailStages(r, task)
  const slots = Math.max(8, cap.calls)
  const tokenShare = Math.floor(cap.tokens / slots)
  const timeShare = Math.floor(cap.minutes / slots)
  // Prompt size is an estimate. Neither a reservation nor an estimate is CLI usage.
  const nextTokens = Math.max(previousTokens ?? 0, Math.ceil(promptBytes / 3), Math.min(1024, tokenShare))
  const nextMs = Math.min(20 * minute, Math.max(1000, lastMs))
  return {
    previousTokens,
    nextTokens,
    inFlightTokens,
    tailTokens: stages * Math.min(tokenShare, Math.max(4096, previousTokens ?? 0)),
    tailCalls: cap.calls > stages ? stages : 0,
    nextMs,
    inFlightMs,
    tailMs: stages * Math.min(timeShare, nextMs),
  }
}

// Preview at dispatch and re-evaluate inside the final admission transaction with the actual prompt.
export function admit(r: Run, task: Task, promptBytes = 0): BudgetForecast | undefined {
  if (r.state !== 'running') return
  if (r.budget?.stop || r.qualityBlocked) {
    r.state = 'blocked'
    r.reason ??= r.budget?.stop?.reason ?? '质量检查未通过'
    return
  }
  const hard = exhausted(r)
  if (hard) {
    block(r, { kind: 'hard', dimension: hard, at: now(), task: task.id, reason: exhaustedText })
    return
  }
  const f = forecast(r, task, promptBytes)
  if (r.budget?.permit) {
    if (r.budget.permit.task !== task.id) return
    assert(permittedGate(r, task), '预算单次放行与待发回合不匹配或已失效')
    return f
  }
  // Permit the first observation even for a very small plan. Hard limits always win.
  if (!r.calls && !r.tokens && !f.inFlightTokens && f.previousTokens === undefined) return f
  const cap = limits(r)
  let dimension: BudgetStop['dimension'] | undefined
  if (r.calls + 1 + f.tailCalls > cap.calls) dimension = 'calls'
  else if (r.tokens + f.inFlightTokens + f.nextTokens + f.tailTokens >= cap.tokens) dimension = 'tokens'
  else if (usedTime(r) + Math.max(f.nextMs, f.inFlightMs) + f.tailMs >= cap.minutes) dimension = 'minutes'
  if (!dimension) return f
  block(r, {
    kind: 'soft',
    dimension,
    at: now(),
    task: task.id,
    dispatch: task.dispatch,
    forecast: f,
    reason: '预算软停 · ' + dimension + ' 下一轮预计触及上限或侵占后续阶段预留',
  })
}

export function reserveTurn(r: Run, task: Task, d: Dispatch, promptBytes: number) {
  assert(task.dispatch === d.id && d.task === task.id && !d.ended && !d.retired, '过期的派工')
  const last = d.turns?.at(-1)
  assert(!last || last.ended !== undefined, '上一回合尚未结算')
  const estimate = admit(r, task, promptBytes)
  if (!estimate) return
  const timeout = budget(r, true)
  if (r.budget?.permit) {
    const gate = permittedGate(r, task)
    assert(
      gate && !last && r.budget.permit.dispatch === d.id && r.dispatches.includes(d),
      '预算放行只能用于绑定的派工首轮',
    )
    gate.used = now()
    delete r.budget.permit
  }
  // The call is charged here once. Only its outstanding token estimate remains reserved.
  const call = ++r.calls
  const turns = (d.turns ??= [])
  turns.push({
    call,
    started: now(),
    estimate: estimate.nextTokens,
    durationEstimate: estimate.nextMs,
    reported: null,
  })
  return { call, timeout }
}

// Each notification is a snapshot for one invocation, including the final response.
export function recordUsage(r: Run, d: Dispatch, call: number, usage: TokenUsage) {
  const turn = d.turns?.at(-1)
  if (!turn || turn.call !== call || turn.ended !== undefined || d.retired || d.ended) return
  if (!Number.isSafeInteger(usage.total) || usage.total < 0) return
  const delta = usage.total - (turn.reported?.total ?? 0)
  if (delta < 0) return
  turn.reported = { ...turn.reported, ...usage }
  r.tokens += delta
  d.usage += delta
}

// Only the process settlement path and recovery after a verified exit release a reservation.
export function settleTurn(d: Dispatch) {
  const turn = d.turns?.at(-1)
  if (turn && turn.ended === undefined) turn.ended = now()
}
