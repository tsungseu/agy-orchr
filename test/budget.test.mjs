import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { baseDir, engine, fixture, git, out, simulated } from './fixture.mjs'
import { adapter, codexUsage, tokenUsage } from '../src/adapters.ts'
import {
  admit,
  budget,
  budgetWarnings,
  exhausted,
  forecast,
  recordUsage,
  reserveTurn,
  settleTurn,
} from '../src/budget.ts'
import { control, sendMessage } from '../src/control.ts'

function sample(settings = {}) {
  return {
    state: 'running',
    plan: { settings: { calls: 10, tokens: 50000, minutes: 10, ...settings } },
    elapsed: 0,
    calls: 0,
    tokens: 0,
    dispatches: [],
    tasks: ['dev', 'review', 'fix', 'verify'].map((kind) => ({ id: kind, kind, state: 'queued' })),
  }
}
function configured(t, settings = {}) {
  const f = fixture((v) => {
    v.settings = { rounds: 1, writers: 1, tokens: 2400000, ...settings }
  })
  t.after(f.cleanup)
  return f
}
function custom(f, handler) {
  const runner = engine(f.s, f.r.id)
  const start = (q) => ({
    result: Promise.resolve().then(() => handler(q)),
    send: async () => false,
    interrupt() {},
    cancel() {},
  })
  runner.opts.adapter = () => ({ start, resume: start, capabilities: { resume: true, steer: false } })
  return runner
}
const response = (q, usage, data = simulated('order')) => ({
  model: q.spec.model,
  usage,
  data,
  session: 'fixture-session',
})
const inspect = () => out({ kind: 'inspect', reads: [{ path: 'src/order.js', start: 1, lines: 2 }] })

// Synthetic historical counters, never a measurement of the current CLI.
function history(f, tokens, calls) {
  f.s.edit(f.r.id, (r) => {
    r.calls = calls
    r.tokens = tokens
    r.dispatches.push(
      { id: 'historical-1', task: 'order', started: 1, ended: 2, usage: tokens - 1000 },
      { id: 'historical-2', task: 'order', started: 3, ended: 4, usage: 1000 },
    )
  })
}

test('旧运行和旧快照在只读连接下兼容，多问逐项提示且不写库', async (t) => {
  const { Store } = await import('../src/store.ts')
  const { view, report } = await import('../src/view.ts')
  const { statusText } = await import('../src/line.ts')
  const { invoke } = await import('../src/api.ts')
  const { s, r, project } = configured(t)
  s.edit(r.id, (run) => {
    delete run.budget
    delete run.gates
    delete run.gateWait
    delete run.qualityBlocked
    run.calls = 1
    run.state = 'blocked'
    run.dispatches.push({ id: 'legacy', task: 'order', started: 1, ended: 2, usage: 0 })
    const order = run.tasks.find((v) => v.id === 'order')
    order.state = 'blocked'
    order.result = out({ kind: 'question', verdict: 'blocked' })
  })
  for (const id of ['q1', 'q2'])
    s.event(r.id, 'question', id, { id, task: 'order', sender: 'order', to: 'user', receipt: 'saved' })
  const file = path.join(s.dir, 'snapshot.json')
  const db = path.join(s.dir, 'orche.sqlite')
  const old = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const key of ['budgetPercent', 'pendingGates', 'budgetStop', 'gatesUntil']) delete old[key]
  fs.writeFileSync(file, JSON.stringify(old))
  const before = [fs.readFileSync(db), fs.readFileSync(file)]
  const doc = s.get()
  const events = s.events(r.id, 0, -1)
  s.db.exec('PRAGMA query_only=ON')
  const reader = Store.reader(project)
  assert.ok(reader)
  try {
    assert.equal(reader.db.prepare('PRAGMA query_only').get().query_only, 1)
    const detail = view(reader, { task: 'order' })
    assert.match(detail, /下一步.*replyTo=q1.*多个待答问题/)
    assert.match(detail, /replyTo=q2/)
    assert.match(detail, /CLI 报告用量（非账单）.*未报告/)
    assert.match(detail, /节省字节、省略清单与保真标记均未记录/)
    assert.equal(view(reader, { since: 0 }), view(s, { since: 0 }))
    assert.equal(await invoke('orchr_view', { project }), view(s))
    assert.equal(await invoke('orchr_report', { project }), report(s, doc))
    assert.match(statusText({ cwd: project }), /Orchr.*待处理/)
    assert.doesNotMatch(statusText({ cwd: project }), /预算|待决门|undefined|NaN/)
    assert.deepEqual(s.get(), doc)
    assert.deepEqual(s.events(r.id, 0, -1), events)
    assert.deepEqual([fs.readFileSync(db), fs.readFileSync(file)], before)
  } finally {
    reader.close()
  }
})

test('预算视图使用结构化软停与事前信号，状态栏只显示脱敏占比', async (t) => {
  const { view } = await import('../src/view.ts')
  const { statusText } = await import('../src/line.ts')
  const { s, r, project } = configured(t, { calls: 20, minutes: 10 })
  const edited = s.edit(r.id, (v) => {
    v.calls = 14
    v.tokens = 2364068
    v.elapsed = 540000
    v.dispatches.push(
      { id: 'previous', task: 'stock', started: 1, ended: 2, usage: 2148052 },
      { id: 'latest', task: 'order', started: 3, ended: 4, usage: 216016 },
    )
    budgetWarnings(v)
    assert.equal(
      admit(
        v,
        v.tasks.find((x) => x.id === 'order'),
      ),
      undefined,
    )
    v.reason = '另有待核实事项'
  })
  assert.equal(edited.budget.stop.dimension, 'tokens')
  s.db.exec('PRAGMA query_only=ON')
  assert.equal(s.db.prepare('PRAGMA query_only').get().query_only, 1)
  const run = s.get()
  assert.deepEqual(run, JSON.parse(JSON.stringify(edited)))
  assert.equal(run.budget.stop.dimension, 'tokens')
  const text = view(s)
  assert.match(text, /calls 70%.*tokens 90%.*minutes 90%/)
  assert.match(text, /35,932 tokens/)
  assert.match(text, /软停时.*前轮信号 216,016/)
  assert.match(text, /在途预留.*尾部预留/)
  assert.match(text, /下一步.*预算软停/)
  assert.doesNotMatch(text, /\/orchr resume/)
  const snap = JSON.parse(fs.readFileSync(path.join(s.dir, 'snapshot.json'), 'utf8'))
  assert.deepEqual(snap.budgetPercent, { calls: 70, tokens: 98, minutes: 90 })
  assert.equal(snap.pendingGates, 0)
  assert.doesNotMatch(JSON.stringify(snap), /216016|2364068|forecast|leaseTag|digest/)
  assert.match(statusText({ cwd: project }), /调用 70%.*实报 98%.*时长 90%.*软停.*待决门 0/)
  assert.deepEqual(s.get(), run)
})

test('终态用满最后一次合法调用不误报硬停，已记录的硬停仍可见', async (t) => {
  const { view, report } = await import('../src/view.ts')
  const { s, r } = configured(t, { calls: 1 })
  for (const state of ['blocked', 'delivered', 'stopped']) {
    const run = s.edit(r.id, (v) => {
      v.calls = 1
      v.state = state
      v.head = v.plan.base
    })
    for (const text of [view(s), report(s, run)]) {
      assert.match(text, /1\/1 回合（100%）/)
      if (state === 'blocked') assert.match(text, /预算状态\s+硬上限 calls/)
      else {
        assert.match(text, /预算状态\s+未记录预算停派/)
        assert.doesNotMatch(text, /硬上限 calls/)
      }
    }
  }
  const hard = s.edit(r.id, (v) => {
    v.budget = { stop: { kind: 'hard', dimension: 'calls', at: Date.now(), reason: '预算已用尽' } }
  })
  assert.match(report(s, hard), /预算状态\s+硬上限 calls/)
})

test('历史覆盖全部模型阶段，每代理每运行只累计一次审查轮数，路由仍用开发成败', async () => {
  const { history: aggregate } = await import('../src/plan.ts')
  const tasks = ['dev', 'dev', 'review', 'fix', 'signoff', 'test'].map((kind, i) => ({
    kind,
    id: String(i),
    agent: 'codex',
    state: 'done',
    round: 1,
    started: 1,
    ended: 3,
  }))
  const dispatches = tasks.map((v) => ({ task: v.id, started: 1, ended: 3, usage: 10 }))
  const run = { tasks, dispatches, state: 'delivered' }
  const stats = aggregate({ all: () => [run] }).codex
  assert.equal(stats.reviewRounds, 1)
  assert.equal(stats.ok, 2)
  assert.equal(stats.dispatches, 5)
  assert.equal(stats.tokens, 50)
  assert.equal(stats.ms, 10)
  assert.deepEqual(Object.keys(stats.stages), ['dev', 'review', 'fix', 'signoff'])
  tasks[3].state = 'failed'
  assert.equal(aggregate({ all: () => [run] }).codex.failed, 0)
})

test('three independent thresholds persist, including jumps across both thresholds', () => {
  const r = sample({ tokens: 1000 })
  Object.assign(r, { calls: 7, tokens: 699, elapsed: 419999 })
  assert.deepEqual(budgetWarnings(r), ['预算预警 · calls 已达到 70%'])
  Object.assign(r, { calls: 9, tokens: 900, elapsed: 540000 })
  const notices = budgetWarnings(r)
  assert.equal(notices.length, 5)
  for (const dimension of ['calls', 'tokens', 'minutes']) {
    for (const level of [70, 90]) assert.ok(r.budget.warned.includes(`${dimension}:${level}`))
  }
  assert.deepEqual(budgetWarnings(JSON.parse(JSON.stringify(r))), [])
  const old = sample({ calls: 1000, minutes: 1000, tokens: 20000000 })
  old.calls = 100
  assert.equal(exhausted(old), 'calls')
  assert.doesNotThrow(() => budget(old))
  old.tokens = 10000000
  assert.equal(exhausted(old), 'tokens')
  old.tokens = 0
  old.elapsed = 720 * 60000
  assert.equal(exhausted(old), 'minutes')
})

test('tail follows mandatory stages, exact call slots are usable, a small first call is legal', () => {
  const r = sample({ calls: 5 })
  const [dev, review, fix] = r.tasks
  assert.equal(forecast(r, dev).tailCalls, 3)
  r.calls = 1
  assert.ok(admit(r, dev))
  r.calls = 2
  assert.equal(admit(r, dev), undefined)
  assert.equal(r.budget.stop.kind, 'soft')
  assert.equal(r.budget.stop.dimension, 'calls')
  assert.equal(forecast(r, review).tailCalls, 2)
  review.state = 'done'
  assert.equal(forecast(r, fix).tailCalls, 1)
  fix.state = 'done'
  const sign = { id: 'signoff', kind: 'signoff', state: 'queued' }
  r.tasks.push(sign)
  assert.equal(forecast(r, sign).tailCalls, 0)
  assert.equal(forecast(r, sign).tailTokens, 0)
  assert.equal(forecast(r, sign).tailMs, 0)
  const tiny = sample({ calls: 1, tokens: 1, minutes: 1 })
  assert.ok(admit(tiny, tiny.tasks[0], 3000))
  const timed = sample()
  timed.calls = 1
  timed.elapsed = 599500
  assert.equal(admit(timed, timed.tasks[0]), undefined)
  assert.equal(timed.budget.stop.dimension, 'minutes')
})

test('concurrent estimates reserve only unreported tokens and a call is charged once', () => {
  const r = sample()
  const dev = r.tasks[0]
  Object.assign(dev, { state: 'running', dispatch: 'a' })
  const d = { id: 'a', task: dev.id, usage: 0 }
  r.dispatches.push(d)
  const ticket = reserveTurn(r, dev, d, 90000)
  assert.equal(r.calls, 1)
  assert.equal(r.tokens, 0)
  assert.equal(d.turns[0].reported, null)
  assert.throws(() => reserveTurn(r, dev, d, 1), /尚未结算/)
  const other = { id: 'other', kind: 'dev', state: 'queued' }
  assert.equal(forecast(r, other).inFlightTokens, 30000)
  recordUsage(r, d, ticket.call, { total: 600, input: 500, output: 100 })
  recordUsage(r, d, ticket.call, { total: 600 })
  recordUsage(r, d, ticket.call, { total: 100 })
  assert.equal(r.tokens, 600)
  assert.equal(d.usage, 600)
  assert.equal(forecast(r, other).inFlightTokens, 29400)
  assert.equal(admit(r, other, 60000), undefined)
  assert.equal(r.budget.stop.dimension, 'tokens')
  assert.equal(r.calls, 1)
  settleTurn(d)
  assert.equal(forecast(r, other).inFlightTokens, 0)
  recordUsage(r, d, ticket.call, { total: 700 })
  assert.equal(r.tokens, 600)
  assert.equal(d.turns[0].reported.input, 500)
})

test('missing usage differs from zero and cumulative Codex frames use a fixed thread baseline', () => {
  assert.equal(tokenUsage(), undefined)
  assert.equal(tokenUsage({}), undefined)
  assert.equal(tokenUsage({ total_tokens: -1 }), undefined)
  assert.deepEqual(tokenUsage({ total_tokens: 0 }), { total: 0 })
  assert.equal(tokenUsage({ input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 4 }).total, 9)
  const first = codexUsage({ total: { totalTokens: 100, inputTokens: 80, outputTokens: 20 } })
  const frame = { total: { totalTokens: 160, inputTokens: 130, outputTokens: 30 } }
  const next = codexUsage(frame, first.cursor)
  assert.deepEqual(next.reported, { total: 60, input: 50, output: 10 })
  assert.deepEqual(codexUsage(frame, first.cursor), next)
  assert.equal(codexUsage(frame, next.cursor).reported.total, 0)
  assert.equal(codexUsage(frame, null).reported, undefined)
  const last = codexUsage({ last: { totalTokens: 10 } }, next.cursor)
  assert.equal(codexUsage({ total: { totalTokens: 190 } }, last.cursor).reported.total, 20)
  assert.equal(tokenUsage({ inputTokens: 8, outputTokens: 2, cachedInputTokens: 4 }).total, 10)
})

test('historical turn four stops before dispatching a predicted 216016 against 35932 remaining', async (t) => {
  const f = configured(t)
  history(f, 2148052, 2)
  let invocations = 0
  const end = await custom(f, (q) => {
    invocations++
    return response(q, 216016, inspect())
  }).run()
  assert.equal(invocations, 1)
  assert.equal(end.calls, 3)
  assert.equal(end.tokens, 2364068)
  assert.equal(end.plan.settings.tokens - end.tokens, 35932)
  assert.equal(end.state, 'blocked')
  assert.equal(end.budget.stop.kind, 'soft')
  assert.equal(end.budget.stop.forecast.previousTokens, 216016)
  assert.ok(end.budget.stop.forecast.nextTokens >= 216016)
  assert.equal(end.clock, undefined)
  assert.equal(end.owner, undefined)
  assert.ok(end.dispatches.at(-1).turns[0].ended)
  assert.equal(
    f.s.artifacts(end.id).some((a) => a.kind === 'patch'),
    false,
  )
  f.s.edit(end.id, (r) => {
    r.reason = '另一条并发错误'
  })
  assert.throws(() => control(f.s, 'resume', end.id, false), /预算/)
  assert.equal(f.s.get().calls, 3)
})

for (const usage of [35932, 271313]) {
  test(`unexpected ${usage} at 2364068 charges usage and rejects all output`, async (t) => {
    const f = configured(t)
    history(f, 2364068, 3)
    const packet = sendMessage(f.s, { task: 'order', body: '保留指令' })
    const end = await custom(f, (q) => {
      q.onUsage({ total: usage, input: usage - 10, output: 10 })
      return response(q, usage, {
        ...simulated('order'),
        messages: [{ type: 'note', to: 'user', body: '超限结果不得发送' }],
      })
    }).run()
    const task = end.tasks.find((x) => x.id === 'order')
    const d = end.dispatches.at(-1)
    assert.equal(end.state, 'blocked')
    assert.equal(end.calls, 4)
    assert.equal(end.tokens, 2364068 + usage)
    assert.equal(d.usage, usage)
    assert.equal(d.turns[0].reported.output, 10)
    assert.equal(end.budget.stop.kind, 'hard')
    assert.equal(end.budget.stop.dimension, 'tokens')
    assert.equal(task.commit, undefined)
    assert.equal(task.session, undefined)
    assert.equal(task.result, undefined)
    assert.equal(git(task.tree, 'rev-parse', 'HEAD'), task.base)
    assert.equal(git(task.tree, 'status', '--porcelain'), '')
    assert.ok(!f.s.artifacts(end.id).some((a) => ['patch', 'result'].includes(a.kind)))
    assert.ok(!f.s.events(end.id, 0, -1).some((e) => e.text === '超限结果不得发送'))
    assert.equal(f.s.inbox(end.id, 'order')[0].id, packet.id)
    assert.equal(f.s.inbox(end.id, 'order')[0].receipt, 'delivered')
    f.s.edit(end.id, (r) => {
      delete r.budget
      delete r.reason
    })
    assert.throws(() => control(f.s, 'resume', end.id, false), /预算/)
  })
}

test('soft stop drains the admitted parallel turn before stopping the clock', async (t) => {
  const f = configured(t, { calls: 4, writers: 2 })
  const seen = []
  let during
  const end = await engine(f.s, f.r.id, async (id) => {
    seen.push(id)
    await new Promise((resolve) => setImmediate(resolve))
    during = f.s.get()
    return simulated(id)
  }).run()
  assert.deepEqual(seen, ['order'])
  assert.equal(during.budget.stop.kind, 'soft')
  assert.equal(during.budget.stop.task, 'stock')
  assert.ok(during.clock)
  assert.ok(during.dispatches[0].turns[0].estimate > 0)
  assert.equal(during.dispatches[0].turns[0].ended, undefined)
  assert.equal(end.tokens, 10)
  assert.ok(end.tasks.find((x) => x.id === 'order').commit)
  assert.equal(end.tasks.find((x) => x.id === 'stock').attempts, 0)
  assert.ok(end.dispatches[0].turns[0].ended)
  assert.equal(end.clock, undefined)
  assert.equal(end.state, 'blocked')
})

test('pause stops an inspection continuation and retains its delivered correction', async (t) => {
  const f = configured(t)
  const saved = sendMessage(f.s, { task: 'order', body: '不要删除注释' })
  let calls = 0
  const end = await engine(f.s, f.r.id, () => {
    calls++
    control(f.s, 'pause', f.r.id, false)
    return inspect()
  }).run()
  assert.equal(calls, 1)
  assert.equal(end.state, 'paused')
  assert.equal(end.clock, undefined)
  assert.equal(f.s.inbox(end.id, 'order')[0].id, saved.id)
  assert.equal(f.s.inbox(end.id, 'order')[0].receipt, 'delivered')
})

test('failed patch preserves input across a fresh dispatch until completion commits', async (t) => {
  const f = configured(t)
  const { s, r } = f
  const message = sendMessage(s, { task: 'order', body: '保留原注释', messageId: 'retry-input' })
  const failed = await engine(s, r.id, () =>
    out({ edits: [{ path: 'src/order.js', find: 'missing unique original', replace: 'changed' }] }),
  ).run()
  assert.equal(failed.state, 'blocked')
  const old = failed.tasks.find((x) => x.id === 'order').dispatch
  assert.equal(s.inbox(r.id, 'order')[0].receipt, 'delivered')
  assert.equal(s.inbox(r.id, 'order')[0].receivedBy, old)
  control(s, 'resume', r.id, false)
  let seen = false,
    transactional = false
  const ack = s.ack.bind(s)
  s.ack = (run, ids, state, dispatch) => {
    if (state === 'processed' && ids.includes(message.id)) transactional = s.db.isTransaction
    return ack(run, ids, state, dispatch)
  }
  const end = await engine(s, r.id, (id, data) => {
    if (id === 'order') seen = data.mail.some((m) => JSON.parse(m).id === message.id)
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.ok(seen && transactional)
  const task = end.tasks.find((x) => x.id === 'order')
  assert.notEqual(task.dispatch, old)
  assert.ok(task.commit)
  const row = s.events(r.id, 0, -1).find((m) => m.id === message.id)
  assert.equal(row.receipt, 'processed')
  assert.equal(row.receivedBy, task.dispatch)
})

test('calls one permits the paid call, its merge and local tests before the next model is denied', async (t) => {
  const f = fixture((v) => {
    v.settings = { calls: 1, writers: 1, rounds: 1 }
    v.tasks = v.tasks.slice(0, 1)
    v.tasks[0].paths.push('src/stock.js')
  })
  t.after(f.cleanup)
  const end = await engine(f.s, f.r.id, () =>
    out({ edits: [...simulated('order').edits, ...simulated('stock').edits] }),
  ).run()
  assert.equal(end.state, 'blocked')
  assert.match(end.reason, /预算已用尽/)
  assert.equal(end.calls, 1)
  assert.equal(end.tokens, 10)
  assert.equal(end.budget.stop.dimension, 'calls')
  assert.ok(end.tasks.find((x) => x.id === 'order').merged)
  assert.equal(end.tasks.find((x) => x.kind === 'test').state, 'done')
  assert.equal(end.tasks.find((x) => x.kind === 'review').attempts, 0)
  const events = f.s.events(end.id, 0, -1).filter((e) => e.type === 'budget-warning')
  assert.equal(events.filter((e) => e.text.includes('calls')).length, 2)
  assert.throws(() => control(f.s, 'resume', end.id, false), /预算/)
})

test('failed and stopped calls preserve observed usage without accepting a result', async (t) => {
  for (const stop of [false, true]) {
    const f = configured(t)
    const end = await custom(f, (q) => {
      q.onUsage({ total: 15, input: 12, output: 3 })
      q.onUsage({ total: 15 })
      if (!stop) throw Error('fixture transport failure')
      control(f.s, 'stop', f.r.id, false)
      return response(q, 15)
    }).run()
    assert.equal(end.state, stop ? 'stopped' : 'blocked')
    assert.equal(end.tokens, 15)
    assert.equal(end.calls, 1)
    assert.equal(end.dispatches[0].turns[0].reported.input, 12)
    assert.ok(end.dispatches[0].turns[0].ended)
    assert.equal(end.tasks.find((x) => x.id === 'order').result, undefined)
  }
})

test('native Codex cumulative-only frames survive interruption without counting the previous turn', async () => {
  const script = path.join(baseDir, 'budget-frames.mjs')
  fs.writeFileSync(
    script,
    [
      "import readline from 'node:readline'",
      'const lines = readline.createInterface({ input: process.stdin })',
      "const send = v => process.stdout.write(JSON.stringify(v) + '\\n')",
      'let resume = false',
      'for await (const line of lines) {',
      '  const v = JSON.parse(line)',
      '  if (v.id === 1) send({ id: 1, result: {} })',
      '  if (v.id === 2) {',
      "    resume = v.method === 'thread/resume'",
      "    send({ id: 2, result: { model: 'model', thread: { id: 'same' }, sandbox: { type: 'readOnly' } } })",
      '  }',
      '  if (v.id === 3) {',
      "    send({ id: 3, result: { turn: { id: 'turn' } } })",
      '    const total = { totalTokens: resume ? 150 : 100, inputTokens: resume ? 120 : 80 }',
      "    for (let i = 0; i < 2; i++) send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total } } })",
      "    send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: '{}' } } })",
      "    send({ method: 'turn/completed', params: { turn: { id: 'turn', status: resume ? 'interrupted' : 'completed' } } })",
      '  }',
      '}',
    ].join('\n'),
  )
  const seen = []
  const q = {
    cwd: baseDir,
    spec: { agent: 'codex', model: 'model', source: 'local-test', path: script, effort: '' },
    prompt: 'fixture',
    schema: {},
    timeout: 10000,
    emit() {},
    onUsage: (usage) => seen.push(usage),
  }
  const cli = adapter('codex')
  const first = await cli.start(q).result
  assert.equal(first.usage, 100)
  await assert.rejects(cli.resume(q, first.session).result, /interrupted/)
  assert.deepEqual(seen.at(-1), { total: 50, input: 40 })
})

test('recovery retains live and unknown reservations, retires only a confirmed exit', (t) => {
  const f = configured(t)
  const { s, r } = f
  s.edit(r.id, (run) => {
    run.calls = 1
    const task = run.tasks.find((x) => x.id === 'order')
    Object.assign(task, { state: 'running', dispatch: 'lost' })
    run.dispatches.push({
      task: task.id,
      id: 'lost',
      started: Date.now(),
      usage: 0,
      turns: [{ call: 1, started: Date.now(), estimate: 500, durationEstimate: 1000, reported: null }],
    })
  })
  for (const pid of [undefined, -1, process.pid]) {
    s.edit(r.id, (run) => {
      run.dispatches[0].pid = pid
    })
    assert.throws(() => control(s, 'resume', r.id, false), /PID/)
    assert.equal(s.get().dispatches[0].turns[0].ended, undefined)
  }
  s.edit(r.id, (run) => {
    run.dispatches[0].pid = 199999999
  })
  const recovered = control(s, 'resume', r.id, false)
  assert.ok(recovered.dispatches[0].turns[0].ended)
  assert.equal(recovered.dispatches[0].outcome, 'lost')
  assert.equal(recovered.calls, 1)
  assert.equal(recovered.tokens, 0)
})

test('resume rejects numerical exhaustion, structured quality state and multiline legacy reasons', (t) => {
  const f = configured(t)
  const { s, r } = f
  for (const fields of [
    { calls: r.plan.settings.calls },
    { tokens: r.plan.settings.tokens },
    { elapsed: r.plan.settings.minutes * 60000 },
    { qualityBlocked: true, reason: '并发任务失败' },
    { reason: '其他原因\n质量检查未通过，缺少证据' },
    { reason: '其他原因\r\n预算已用尽，请检查用量' },
  ]) {
    s.edit(r.id, (run) => {
      Object.assign(run, {
        state: 'blocked',
        calls: 0,
        tokens: 0,
        elapsed: 0,
        qualityBlocked: undefined,
        reason: undefined,
        budget: undefined,
        ...fields,
      })
    })
    assert.throws(() => control(s, 'resume', r.id, false), /验收未通过|预算/)
  }
})
