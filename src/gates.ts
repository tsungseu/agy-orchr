import { assert, hash, now, uid } from './common.ts'
import type { Store } from './store.ts'
import type { BudgetStop, DecisionGate, Dispatch, Result, Run, Task } from './types.ts'

// Only these data choices can enter a new dispatch. The worker supplies no labels or actions.
const catalog = new Map<string, [string, string, string, string, string]>([
  [
    'implementation=minimal|readable',
    ['原范围内的实现取向', 'minimal', '最小改动', 'readable', '可读性优先'],
  ],
  ['evidence=by-file|by-risk', ['证据的排列方式', 'by-file', '按文件', 'by-risk', '按风险']],
  ['summary=brief|detailed', ['任务总结的详略', 'brief', '简明', 'detailed', '详细']],
])

export function decisionRequests(messages: Result['messages'], readOnly: boolean) {
  const seen = new Set<string>()
  assert(messages.length > 0 && messages.length <= catalog.size, '决策请求数量无效')
  return messages.map((m) => {
    const spec = catalog.get(m.body)
    assert(
      m.to === 'user' &&
        m.type === 'question' &&
        spec &&
        !seen.has(m.body) &&
        !(readOnly && m.body.startsWith('implementation=')),
      '决策只允许未重复的固定选项，不能改变授权或执行条件',
    )
    seen.add(m.body)
    const [question, a, first, b, second] = spec
    return {
      question,
      options: [
        { id: a, label: first },
        { id: b, label: second },
      ],
    }
  })
}

export const approvalText = (text: string) => /(?:^|[\r\n])\s*ORCH[ER]\s+(?:OK|DECIDE)(?:\s|$)/i.test(text)

function seal(g: DecisionGate) {
  return hash(
    JSON.stringify([
      g.kind,
      g.run,
      g.task,
      g.dispatch,
      g.attempt,
      g.leaseTag,
      g.plan,
      g.code,
      g.question,
      g.options,
      g.expires,
      g.stopDigest,
      g.call,
    ]),
  )
}

export function taskBatch(r: Run, g: DecisionGate) {
  return (r.gates ?? []).filter((x) => x.kind === 'task' && x.task === g.task && x.dispatch === g.dispatch)
}

function batchDigest(batch: DecisionGate[]) {
  return hash(JSON.stringify(batch.map((g) => g.digest)))
}

function open(
  s: Store,
  r: Run,
  t: Task,
  request: Pick<DecisionGate, 'question' | 'options'>,
  stop?: BudgetStop,
) {
  assert(
    s.db.isTransaction &&
      r.owner?.pid === process.pid &&
      r.owner.nonce &&
      r.approved?.digest === r.hash &&
      ['running', 'pausing', 'blocked'].includes(r.state),
    '门控必须由当前执行租约在事务内创建',
  )
  const gates = (r.gates ??= [])
  let code = uid(6).toUpperCase()
  while (gates.some((g) => g.code === code) || r.gate?.code === code) code = uid(6).toUpperCase()
  const g: DecisionGate = {
    kind: stop ? 'budget' : 'task',
    run: r.id,
    task: t.id,
    dispatch: t.dispatch,
    attempt: t.attempts,
    leaseTag: hash(r.owner.nonce),
    plan: r.hash,
    code,
    question: request.question,
    options: [...request.options, { id: 'reject', label: stop ? '停止本次运行' : '拒绝并阻塞任务' }],
    expires: now() + 30 * 60000,
    status: 'pending',
    digest: '',
    stopDigest: stop ? hash(JSON.stringify(stop)) : undefined,
    call: stop ? r.calls + 1 : undefined,
  }
  g.digest = seal(g)
  gates.push(g)
  s.event(r.id, 'decision-open', g.question + ' · 到期 ' + new Date(g.expires).toISOString(), {
    task: t.id,
    dispatch: t.dispatch,
    to: 'user',
  })
  return g
}

export function openTaskGates(s: Store, r: Run, t: Task, d: Dispatch, result: Result) {
  assert(
    result.kind === 'decision' &&
      t.state === 'running' &&
      t.dispatch === d.id &&
      d.task === t.id &&
      r.dispatches.findLast((x) => x.task === t.id) === d &&
      r.owner &&
      d.leaseTag === hash(r.owner.nonce) &&
      !d.ended &&
      !d.retired &&
      d.pid === undefined &&
      d.turns?.at(-1)?.ended !== undefined &&
      !d.gateDigest &&
      !held(r, t.id),
    '决策所属派工或执行租约已过期',
  )
  const requests = decisionRequests(result.messages, t.readOnly || ['review', 'signoff'].includes(t.kind))
  const batch = requests.map((request) => open(s, r, t, request))
  d.gateDigest = batchDigest(batch)
  t.ended = d.ended = now()
  d.outcome = 'decision'
  t.state = 'blocked'
  t.error = '等待主会话决策，请查看 /orchr-view'
  delete t.result
  delete t.session
  delete t.inputClosed
}

export function budgetGate(s: Store, r: Run, stop: BudgetStop) {
  if (stop.kind === 'hard') {
    for (const g of r.gates ?? []) {
      if (g.kind === 'budget' && g.status === 'pending') cancel(g)
    }
    if (r.budget) delete r.budget.permit
    delete r.gateWait
    return
  }
  const t = r.tasks.find((x) => x.id === stop.task)
  assert(
    r.owner &&
      t &&
      t.dispatch === stop.dispatch &&
      (t.state === 'queued' ||
        (t.state === 'running' &&
          r.dispatches.some(
            (d) =>
              d.id === t.dispatch &&
              d.task === t.id &&
              !d.ended &&
              !d.retired &&
              d.leaseTag === hash(r.owner!.nonce),
          ))),
    '预算软停所属派工已过期',
  )
  stop.ticket = uid(8)
  stop.leaseTag = hash(r.owner.nonce)
  open(
    s,
    r,
    t,
    {
      question: stop.reason + ' · ' + t.id + ' 第 ' + (r.calls + 1) + ' 次调用',
      options: [{ id: 'once', label: '在原硬上限内仅放行本次调用' }],
    },
    stop,
  )
  r.gateWait = true
}

// This predicate is also safe for a query-only view. No expiry is persisted here.
export function isPendingGate(r: Run, g: DecisionGate) {
  if (
    !['running', 'pausing', 'paused', 'blocked'].includes(r.state) ||
    g.status !== 'pending' ||
    !Number.isSafeInteger(g.expires) ||
    g.expires <= now() ||
    g.run !== r.id ||
    g.plan !== r.hash ||
    r.approved?.digest !== r.hash ||
    hash(JSON.stringify(r.plan)) !== r.hash ||
    !/^[0-9A-F]{12}$/.test(g.code) ||
    r.gates?.filter((x) => x.code === g.code).length !== 1 ||
    g.digest !== seal(g)
  )
    return false
  const t = r.tasks.find((x) => x.id === g.task)
  if (!t || t.dispatch !== g.dispatch || t.attempts !== g.attempt) return false
  const d = r.dispatches.findLast((x) => x.task === g.task)
  if (g.dispatch && (!d || d.id !== g.dispatch || d.retired || d.leaseTag !== g.leaseTag)) return false
  if (g.kind === 'budget') {
    const stop = r.budget?.stop
    return !!(
      stop?.kind === 'soft' &&
      stop.ticket &&
      stop.leaseTag === g.leaseTag &&
      stop.task === g.task &&
      stop.dispatch === g.dispatch &&
      hash(JSON.stringify(stop)) === g.stopDigest &&
      g.call === r.calls + 1 &&
      (g.dispatch
        ? d &&
          d.pid === undefined &&
          !d.turns?.some((turn) => turn.ended === undefined) &&
          ((t.state === 'running' && !d.ended) ||
            (t.state === 'blocked' && d.ended && d.outcome === 'paused'))
        : t.state === 'queued')
    )
  }
  const batch = taskBatch(r, g)
  return !!(
    g.kind === 'task' &&
    g.dispatch &&
    t.state === 'blocked' &&
    d?.ended &&
    d.outcome === 'decision' &&
    d.pid === undefined &&
    d.gateDigest === batchDigest(batch) &&
    batch.every(
      (x) =>
        x.digest === seal(x) &&
        ((x.status === 'pending' && x.expires > now()) ||
          (x.status === 'approved' && x.choice !== 'reject' && x.options.some((o) => o.id === x.choice))),
    )
  )
}

export function held(r: Run, task: string) {
  return !!r.gates?.some(
    (g) => g.kind === 'task' && g.task === task && ['pending', 'rejected', 'expired'].includes(g.status),
  )
}

export function gateReason(r: Run) {
  return r.gates?.some((g) => g.status === 'pending')
    ? '等待主会话决策，请查看 /orchr-view。拒绝或过期后请停止并重新规划。'
    : '决策已拒绝或过期，请停止本次运行并重新规划'
}

function cancel(g: DecisionGate) {
  if (g.status !== 'pending') return
  g.status = 'cancelled'
  g.settled = now()
}

export function cancelGates(r: Run) {
  for (const g of r.gates ?? []) cancel(g)
  if (r.budget) delete r.budget.permit
  delete r.gateWait
}

export function blockTaskGate(r: Run, g: DecisionGate) {
  const t = r.tasks.find((x) => x.id === g.task)
  if (!t || t.dispatch !== g.dispatch || t.state !== 'blocked') return
  t.error = '决策已拒绝或过期，请停止本次运行并重新规划'
  for (const other of taskBatch(r, g)) cancel(other)
  if (r.gateWait && !r.budget?.stop) r.reason = gateReason(r)
}

export function expireGates(s: Store, r: Run) {
  for (const g of r.gates ?? []) {
    if (g.status !== 'pending' || (Number.isSafeInteger(g.expires) && g.expires > now())) continue
    g.status = 'expired'
    g.settled = now()
    if (g.kind === 'task') blockTaskGate(r, g)
    else if (r.budget?.stop?.kind === 'soft') r.reason = '预算决策已过期，请停止并重新规划'
    s.event(r.id, 'decision-expired', '决策过期，请停止并重新规划', {
      task: g.task,
      dispatch: g.dispatch,
      to: 'user',
    })
  }
}

export function requeue(t: Task) {
  t.state = 'queued'
  delete t.error
  delete t.ended
  delete t.dispatch
  delete t.inputClosed
  delete t.session
}

export function hasWork(r: Run) {
  const done = new Set(r.tasks.filter((t) => t.state === 'done').map((t) => t.id))
  const permit = r.budget?.permit
  return r.tasks.some(
    (t) =>
      t.state === 'ready' ||
      (t.state === 'queued' &&
        !held(r, t.id) &&
        (!permit || permit.task === t.id) &&
        t.dependsOn.every((id) => done.has(id))),
  )
}

// Called by the owner at its exit boundary or by the hook after proving there is no live owner.
export function wakeGated(s: Store, r: Run) {
  if (
    r.state !== 'blocked' ||
    !r.gateWait ||
    r.budget?.stop ||
    r.qualityBlocked ||
    r.dispatches.some((d) => !d.ended || d.pid !== undefined || d.turns?.some((v) => !v.ended))
  )
    return
  if (r.budget?.permit) {
    for (const t of r.tasks) {
      if (t.state !== 'blocked' || held(r, t.id)) continue
      const d = r.dispatches.find((x) => x.id === t.dispatch)
      if (d?.outcome !== 'paused') continue
      if (
        t.result?.kind === 'question' &&
        (s.questions(r.id, t.id, 1).length || !s.hasPendingReply(r.id, t.id))
      )
        return
      requeue(t)
    }
  }
  if (!hasWork(r)) return
  r.state = 'running'
  delete r.reason
  delete r.gateWait
  delete r.report
}

// A preview may inspect the permission. Only reserveTurn consumes it, in the charging transaction.
export function permittedGate(r: Run, t: Task) {
  const p = r.budget?.permit
  if (!p || p.task !== t.id) return
  const g = r.gates?.find((x) => x.digest === p.digest)
  if (
    !g ||
    g.kind !== 'budget' ||
    g.status !== 'approved' ||
    g.choice !== 'once' ||
    g.used !== undefined ||
    g.run !== r.id ||
    g.task !== t.id ||
    g.plan !== r.hash ||
    r.approved?.digest !== r.hash ||
    g.digest !== seal(g) ||
    g.call !== r.calls + 1 ||
    p.stop.kind !== 'soft' ||
    p.stop.ticket !== p.dispatch ||
    p.stop.task !== t.id ||
    p.stop.leaseTag !== g.leaseTag ||
    hash(JSON.stringify(p.stop)) !== g.stopDigest
  )
    return
  const d = r.dispatches.find((x) => x.id === p.dispatch)
  if (t.state === 'queued' && !t.dispatch && !d && t.attempts === g.attempt) return g
  if (
    t.state === 'running' &&
    t.attempts === g.attempt + 1 &&
    t.dispatch === p.dispatch &&
    d?.task === t.id &&
    !d.ended &&
    !d.retired &&
    !d.turns?.length &&
    r.owner &&
    d.leaseTag === hash(r.owner.nonce)
  )
    return g
}
