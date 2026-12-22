import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { baseDir, engine, fixture, out, root, simulated } from './fixture.mjs'
import { invoke, tools } from '../src/api.ts'
import { admit, reserveTurn } from '../src/budget.ts'
import { hash, minimalEnv } from '../src/common.ts'
import { resultFor, resultSchema } from '../src/contract.ts'
import { control, decide, decisionInput, sendMessage } from '../src/control.ts'
import { readyTasks } from '../src/engine.ts'
import { held, isPendingGate } from '../src/gates.ts'
import { current } from '../src/store.ts'

const codes = ['implementation=minimal|readable', 'evidence=by-file|by-risk', 'summary=brief|detailed']
const request = (count = 1) =>
  out({
    kind: 'decision',
    verdict: 'blocked',
    messages: codes.slice(0, count).map((body) => ({ to: 'user', type: 'question', body })),
  })
const payload = (f, gate, choice = 'minimal') => ({
  hookEventName: 'PreInvocation',
  cwd: f.project,
  conversationId: 'root-user',
  rootConversationId: 'root-user',
  lastUserInput: `ORCHR DECIDE ${gate.code} ${choice}`,
})
const choose = (f, gate, option) => decide(f.s, payload(f, gate, option))
const task = (r, id = 'order') => r.tasks.find((t) => t.id === id)
function setup(t, settings = {}) {
  const f = fixture((v) => {
    v.settings = { rounds: 1, ...settings }
  })
  t.after(f.cleanup)
  return f
}
function hook(input, worker = false) {
  const env = {
    ...minimalEnv(),
    PLUGIN_DATA: process.env.PLUGIN_DATA,
    PLUGIN_ROOT: process.env.PLUGIN_ROOT,
    ORCHR_WORKER: worker ? '1' : undefined,
  }
  const result = execFileSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(root, 'src', 'hook.ts')],
    {
      input: JSON.stringify(input),
      encoding: 'utf8',
      windowsHide: true,
      env,
    },
  )
  return JSON.parse(result)
}

async function paused(t, count = 1) {
  const f = setup(t, { writers: 1 })
  const end = await engine(f.s, f.r.id, () => {
    control(f.s, 'pause', f.r.id, false)
    return request(count)
  }).run()
  assert.equal(end.state, 'paused', end.reason)
  assert.equal(end.owner, undefined)
  assert.equal(end.clock, undefined)
  assert.equal(end.gates.length, count)
  return f
}

test('确认码大小写变体在事件与证据落库前脱敏，消息编号拒收且不误伤其他编号', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const { s, r } = f
  s.edit(r.id, (run) => {
    run.gate.code = 'ABCDEF123456'
  })
  const mask = '·'.repeat(12)
  for (const code of ['abcdef123456', 'aBcDeF123456', 'ABCDEF123456']) {
    const text = `引用 ${code} / ${code}`
    const expected = `引用 ${mask} / ${mask}`
    assert.equal(s.event(r.id, 'note', text).text, expected)
    const ref = s.artifact(r.id, { id: 'plan' }, 'test', text)
    assert.equal(s.read(r.id, ref), expected)
    const id = 'msg-' + code
    assert.throws(() => s.event(r.id, 'send', '普通内容', { id }), /消息编号不能包含确认码/)
    assert.ok(!s.events(r.id, 0, -1).some((e) => e.id === id))
  }
  const other = 'fedcba654321'
  const row = s.event(r.id, 'note', other, { id: other })
  assert.equal(row.id, other)
  assert.equal(row.text, other)
})

test('普通审批与补验过期时只读隐藏确认码，报告及时间线不提供授权语', async (t) => {
  const { view, report } = await import('../src/view.ts')
  const { approval } = await import('../src/plan.ts')
  const { readFileSync } = await import('node:fs')
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const { s, r } = f
  const code = r.gate.code
  assert.ok(view(s).includes('ORCHR OK ' + code))
  assert.match(view(s), /在途预留.*尾部预留.*软停/)
  assert.ok(!report(s, s.get()).includes(code))
  assert.ok(!view(s, { since: 0 }).includes(code))
  const invalid = structuredClone(r)
  invalid.gate.digest = 'wrong'
  assert.ok(!approval(invalid).includes(code))
  const stale = s.edit(r.id, (run) => {
    run.gate.expires = Date.now() - 30000
  })
  const file = path.join(s.dir, 'snapshot.json')
  const snap = readFileSync(file)
  s.db.exec('PRAGMA query_only=ON')
  assert.match(view(s), /方案确认已过期/)
  assert.ok(!view(s).includes(code))
  const supplement = structuredClone(stale)
  supplement.gate.supplement = true
  assert.match(approval(supplement), /补验确认已过期/)
  assert.ok(!approval(supplement).includes(code))
  assert.deepEqual(s.get(), stale)
  assert.deepEqual(readFileSync(file), snap)
  assert.ok(!snap.toString().includes(code))
})

test('任务门仅在有效待办展示单行选择，首决、冲突和内存过期均可核对', async (t) => {
  const { view, report } = await import('../src/view.ts')
  const { statusText } = await import('../src/line.ts')
  const { readFileSync } = await import('node:fs')
  const f = await paused(t, 2)
  const { s, r, project } = f
  const [first, second] = s.get().gates
  const file = path.join(s.dir, 'snapshot.json')
  const dashboard = view(s, { task: 'order' })
  assert.match(dashboard, /待决.*任务决策门.*截止/)
  assert.match(dashboard, /冻结选项.*minimal.*readable.*reject/)
  assert.ok(dashboard.split('\n').includes(payload(f, first).lastUserInput))
  assert.match(statusText({ cwd: project }), /待决门 2/)
  for (const gate of [first, second]) {
    assert.ok(!view(s, { since: 0 }).includes(gate.code))
    assert.ok(!view(s, { task: 'stock' }).includes(gate.code))
    assert.ok(!report(s, s.get()).includes(gate.code))
    assert.ok(!readFileSync(file, 'utf8').includes(gate.code))
  }
  s.event(r.id, 'control', '引用 ' + second.code)
  assert.ok(!JSON.stringify(s.events(r.id, 0, -1)).includes(second.code))
  choose(f, first)
  assert.equal(choose(f, first).replay, true)
  assert.throws(() => choose(f, first, 'readable'), /冲突/)
  const partial = view(s, { task: 'order', limit: 1 })
  assert.match(partial, /已结算.*minimal/)
  assert.match(partial, /决策冲突，已保留首次选择/)
  assert.ok(!partial.includes(first.code))
  assert.ok(partial.includes(second.code))
  const stale = s.edit(r.id, (run) => {
    run.gates[1].expires = Date.now() - 1
    run.reason = '旧记录引用 ' + second.code
  })
  const events = s.events(r.id, 0, -1)
  const before = readFileSync(file)
  s.db.exec('PRAGMA query_only=ON')
  assert.equal(stale.gates[1].status, 'pending')
  assert.match(view(s), /已过期（只读判定）/)
  assert.ok(!view(s).includes(second.code))
  assert.ok(!report(s, s.get()).includes(second.code))
  assert.equal(JSON.parse(before).pendingGates, 0)
  assert.deepEqual(s.get(), stale)
  assert.deepEqual(s.events(r.id, 0, -1), events)
  assert.deepEqual(readFileSync(file), before)
})

test('运行级软停门只显示绑定的一次放行和停止，持久化内容不含确认码', async (t) => {
  const { view, report } = await import('../src/view.ts')
  const { readFileSync } = await import('node:fs')
  const f = setup(t, { writers: 2, calls: 4 })
  const { s, r } = f
  const waiting = await engine(s, r.id).run()
  const gate = waiting.gates.find((g) => g.kind === 'budget')
  const live = view(s)
  assert.match(live, /运行级预算软停门/)
  assert.deepEqual(
    live.split('\n').filter((line) => line.startsWith('ORCHR DECIDE ')),
    ['once', 'reject'].map((option) => payload(f, gate, option).lastUserInput),
  )
  assert.ok(!report(s, waiting).includes(gate.code))
  assert.ok(!readFileSync(path.join(s.dir, 'snapshot.json'), 'utf8').includes(gate.code))
  assert.ok(!JSON.stringify(s.events(r.id, 0, -1)).includes(gate.code))
  assert.ok(!view(s, { since: 0 }).includes(gate.code))
})

test('seven keys, fixed data choices, no approval message or MCP tool', async (t) => {
  const f = setup(t)
  const target = task(f.s.get())
  assert.deepEqual(resultSchema.required, [
    'kind',
    'summary',
    'verdict',
    'edits',
    'findings',
    'reads',
    'messages',
  ])
  assert.equal(resultSchema.additionalProperties, false)
  assert.deepEqual(resultSchema.properties.kind.enum, ['result', 'inspect', 'question', 'decision'])
  assert.deepEqual(resultSchema.properties.messages.items.properties.type.enum, [
    'question',
    'note',
    'reply',
  ])
  assert.equal(resultFor(request(3), target).messages.length, 3)
  const message = request().messages[0]
  for (const patch of [
    { extra: true },
    { verdict: 'pass' },
    { edits: simulated('order').edits },
    { reads: [{ path: 'src/order.js', start: 1, lines: 1 }] },
    { messages: [] },
    { messages: [message, message] },
    { messages: [{ ...message, to: 'stock' }] },
    { messages: [{ ...message, type: 'approve' }] },
    { messages: [{ ...message, type: 'note' }] },
    { messages: [{ ...message, options: ['more'] }] },
    ...['files=src/other', 'command=node', 'model=other', 'calls=100', 'once', codes[0] + '\n'].map(
      (body) => ({ messages: [{ ...message, body }] }),
    ),
  ])
    assert.throws(() => resultFor({ ...request(), ...patch }, target))
  assert.throws(() => resultFor(request(), { ...target, readOnly: true }))
  assert.throws(() => resultFor(out({ messages: [{ ...message, type: 'approve' }] }), target))
  for (const type of ['note', 'reply'])
    assert.throws(() =>
      resultFor(
        out({
          messages: [{ type, to: 'user', body: ['ORCHR', 'DECIDE', '123456ABCDEF', 'once'].join(' ') }],
        }),
        target,
      ),
    )
  assert.equal(tools.length, 9)
  assert.ok(!tools.some((x) => /approve|decide/.test(x.name)))
  for (const name of ['orchr_approve', 'orchr_decide'])
    await assert.rejects(() => invoke(name, { project: f.project }), /未知工具/)
  await assert.rejects(() => invoke('orchr_control', { project: f.project, action: 'decide' }))
  assert.equal(f.s.get().gates, undefined)
})

test('only the gated branch sleeps, last approval queues once and preserves the original mail', async (t) => {
  const f = setup(t)
  const { s, r } = f
  const packet = sendMessage(s, { task: 'order', body: '保留分支注释' })
  const waiting = await engine(s, r.id, (id) => (id === 'order' ? request(2) : simulated(id))).run()
  assert.equal(waiting.state, 'blocked', waiting.reason)
  assert.match(waiting.reason, /决策/)
  assert.doesNotMatch(waiting.reason, /依赖关系|后台提前退出/)
  assert.equal(waiting.gateWait, true)
  assert.equal(waiting.clock, undefined)
  assert.equal(waiting.owner, undefined)
  assert.equal(task(waiting).state, 'blocked')
  assert.equal(task(waiting).commit, undefined)
  assert.equal(task(waiting, 'stock').state, 'done')
  assert.ok(task(waiting, 'stock').merged)
  assert.equal(task(waiting, 'review-1').attempts, 0)
  assert.deepEqual(readyTasks(waiting), [])
  assert.equal(s.inbox(r.id, 'order')[0].id, packet.id)
  assert.equal(s.inbox(r.id, 'order')[0].receipt, 'delivered')
  assert.equal(s.questions(r.id).length, 0)
  assert.equal(waiting.hash, hash(JSON.stringify(r.plan)))
  const [a, b] = waiting.gates
  assert.notEqual(a.code, b.code)
  for (const g of waiting.gates) {
    assert.match(g.code, /^[A-F0-9]{12}$/)
    assert.ok(isPendingGate(waiting, g))
    assert.ok(g.expires > Date.now())
    assert.equal(g.run, r.id)
    assert.equal(g.plan, r.hash)
    assert.equal(g.dispatch, task(waiting).dispatch)
    assert.ok(g.options.some((o) => o.id === 'reject'))
  }
  assert.throws(() => current(waiting, 'order', a.dispatch), /过期/)
  assert.throws(() => control(s, 'resume', r.id, false), /决策/)
  assert.equal(choose(f, a, 'minimal').wake, false)
  assert.equal(choose(f, a, 'minimal').replay, true)
  assert.throws(() => choose(f, a, 'readable'), /冲突/)
  assert.throws(() => choose(f, b, 'once'), /选项/)
  assert.equal(task(s.get()).settledDecisions, undefined)
  assert.equal(task(s.get()).state, 'blocked')
  assert.equal(s.get().gates[0].choice, 'minimal')
  assert.ok(s.events(r.id, 0, -1).some((e) => e.type === 'decision-ignored' && /冲突/.test(e.text)))
  const final = choose(f, b, 'by-risk')
  assert.equal(final.wake, true)
  assert.equal(final.run.state, 'running')
  assert.equal(task(final.run).state, 'queued')
  assert.equal(task(final.run).dispatch, undefined)
  assert.equal(choose(f, b, 'by-risk').wake, false)
  assert.equal(task(s.get()).settledDecisions.length, 2)
  assert.equal(s.events(r.id, 0, -1).filter((e) => e.type === 'decision').length, 2)
  let observed
  const end = await engine(s, r.id, (id, data) => {
    if (id === 'order') observed = data
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(observed.contextMode, 'full')
  assert.deepEqual(observed.settledDecisions, task(final.run).settledDecisions)
  assert.match(observed.mail.join(' '), /保留分支注释/)
  assert.equal(task(end).attempts, 2)
  assert.equal(task(end, 'stock').attempts, 1)
  assert.equal(s.inbox(r.id, 'order').length, 0)
  for (const gate of waiting.gates) {
    assert.ok(!JSON.stringify(observed).includes(gate.code))
    assert.ok(!JSON.stringify(s.events(r.id, 0, -1)).includes(gate.code))
  }
})

test('a root decision while another branch runs leaves the current worker in charge', async (t) => {
  const f = setup(t)
  let choice, owner
  const runner = engine(f.s, f.r.id, async (id, data) => {
    if (id === 'order' && !data.settledDecisions) return request()
    if (id === 'stock') {
      await new Promise((resolve) => setImmediate(resolve))
      const run = f.s.get()
      owner = run.owner.nonce
      choice = choose(f, run.gates[0], 'readable')
    }
    if (id === 'order' && data.settledDecisions) control(f.s, 'pause', f.r.id, false)
    return simulated(id)
  })
  const end = await runner.run()
  assert.equal(end.state, 'paused', end.reason)
  assert.equal(choice.wake, false)
  assert.equal(choice.run.owner.nonce, owner)
  assert.equal(task(end).attempts, 2)
  assert.match(task(end).settledDecisions[0].decision, /readable/)
})

test('exit-boundary release is re-read before the old worker parks', async (t) => {
  const f = setup(t)
  const { s, r } = f
  const runner = engine(s, r.id, (id, data) => {
    if (id === 'order' && !data.settledDecisions) return request()
    if (id === 'order') control(s, 'pause', r.id, false)
    return simulated(id)
  })
  const owned = s.owned.bind(s)
  let injected = false
  s.owned = (...args) => {
    const run = s.get()
    if (!injected && run.gates?.[0]?.status === 'pending' && task(run, 'stock').state === 'done') {
      injected = true
      assert.equal(choose(f, run.gates[0], 'minimal').wake, false)
    }
    return owned(...args)
  }
  const end = await runner.run()
  assert.ok(injected)
  assert.equal(end.state, 'paused', end.reason)
  assert.equal(task(end).attempts, 2)
  assert.equal(end.gates[0].status, 'approved')
})

test('方案与补验确认拒绝非用户来源和强制转换的输入，不消费待批门', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const { s, r } = f
  const input = { ...payload(f, r.gate), lastUserInput: 'ORCHR OK ' + r.gate.code }
  const before = s.get()
  const events = s.events(r.id, 0, -1)
  assert.equal(decisionInput(input), undefined)
  for (const diff of [
    { role: 'assistant' },
    { sender: 'model' },
    { message: { role: 'assistant' } },
    { inputSource: 'mcp' },
    { worker: true },
    { isSubagent: true },
    { isSynthetic: true },
    { isUser: false },
    { conversationId: ' ', rootConversationId: ' ' },
    { lastUserInput: [input.lastUserInput] },
  ]) {
    assert.throws(() => decisionInput({ ...input, ...diff }), /根会话用户/)
  }
  const response = JSON.stringify(hook({ ...input, isSynthetic: true }))
  assert.match(response, /根会话用户/)
  assert.ok(!response.includes(r.gate.code))
  assert.deepEqual(s.get(), before)
  assert.deepEqual(s.events(r.id, 0, -1), events)
})

test('strict PreInvocation is the only decision channel and a manual pause is preserved', async (t) => {
  const f = await paused(t)
  const { s, r } = f
  const g = s.get().gates[0]
  const input = payload(f, g)
  const line = input.lastUserInput
  for (const diff of [
    { hookEventName: 'PostInvocation' },
    { conversationId: 'child' },
    { conversationId: '', rootConversationId: '' },
    { conversationId: ' ', rootConversationId: ' ' },
    { conversationId: 1, rootConversationId: 1 },
    { role: 'assistant' },
    { sender: 'model' },
    { message: { role: 'assistant' } },
    { inputSource: 'mcp' },
    { worker: true },
    { lastUserInput: [line] },
    ...[
      ' ' + line,
      line + ' ',
      line + '\n',
      'quoted ' + line,
      line + '\n' + line,
      line.toLowerCase(),
      line.replace('DECIDE ', 'DECIDE  '),
    ].map((lastUserInput) => ({ lastUserInput })),
  ]) {
    assert.equal(decisionInput({ ...input, ...diff }), undefined)
    assert.throws(() => decide(s, { ...input, ...diff }))
  }
  assert.throws(() => decide(s, { ...input, cwd: baseDir }), /当前项目/)
  assert.throws(() => choose(f, { code: '000000000000' }, 'once'))
  assert.throws(() => sendMessage(s, { task: 'order', body: line }), /审批/)
  assert.throws(() => sendMessage(s, { task: 'order', body: '同意', replyTo: g.code }), /问题编号/)
  assert.throws(() => sendMessage(s, { task: 'order', body: '同意', type: 'approve' }))
  await assert.rejects(() => invoke('orchr_send', { project: f.project, task: 'order', body: line }))
  assert.deepEqual(hook(input, true), {})
  assert.deepEqual(hook({ ...input, conversationId: 'child' }), {})
  assert.deepEqual(hook({ ...input, lastUserInput: line + '\n' }), {})
  assert.equal(s.get().gates[0].status, 'pending')
  assert.ok(hook(input).injectSteps)
  const saved = s.get()
  assert.equal(saved.state, 'paused')
  assert.equal(saved.owner, undefined)
  assert.equal(saved.clock, undefined)
  assert.equal(saved.gates[0].status, 'approved')
  assert.equal(task(saved).state, 'queued')
  assert.equal(control(s, 'resume', r.id, false).state, 'running')
})

test('stale dispatch, lease, frozen options and failed audit cannot release the gate', async (t) => {
  const f = await paused(t, 2)
  const { s, r } = f
  const original = s.get()
  const [g] = original.gates
  for (const alter of [
    (run) => {
      task(run).dispatch = 'old'
    },
    (run) => {
      run.dispatches[0].retired = true
    },
    (run) => {
      run.dispatches[0].leaseTag = 'wrong'
    },
    (run) => {
      run.gates[0].run = 'another'
    },
    (run) => {
      run.gates[0].options[0].label = '变更选项'
    },
    (run) => {
      run.gates.pop()
    },
  ]) {
    s.edit(r.id, alter)
    assert.throws(() => choose(f, g, 'minimal'), /派工|摘要/)
    assert.equal(s.get().gates[0].status, 'pending')
    s.edit(r.id, (run) => Object.assign(run, structuredClone(original)))
  }
  s.db.exec(
    "CREATE TEMP TRIGGER fail_decision BEFORE INSERT ON events WHEN NEW.type='decision' BEGIN SELECT RAISE(ABORT,'audit denied'); END",
  )
  assert.throws(() => choose(f, g, 'minimal'), /audit denied/)
  assert.equal(s.get().gates[0].status, 'pending')
  s.db.exec('DROP TRIGGER fail_decision')
  choose(f, g, 'minimal')
  const stopped = control(s, 'stop', r.id, false)
  assert.deepEqual(
    stopped.gates.map((x) => x.status),
    ['approved', 'cancelled'],
  )
  assert.equal(task(stopped).settledDecisions, undefined)
  assert.throws(() => choose(f, original.gates[1], 'by-file'))
})

for (const outcome of ['rejected', 'expired']) {
  test(`${outcome} cancels only sibling gates and recovery still runs an independent branch`, async (t) => {
    const f = await paused(t, 3)
    const { s, r } = f
    const [a, b, c] = s.get().gates
    choose(f, a, 'minimal')
    if (outcome === 'expired') {
      const stale = s.edit(r.id, (run) => {
        run.gates[1].expires = Date.now() - 1
      })
      assert.equal(isPendingGate(stale, stale.gates[1]), false)
      assert.throws(() => choose(f, b, 'by-file'), /过期/)
    } else {
      assert.equal(choose(f, b, 'reject').wake, false)
      assert.equal(choose(f, b, 'reject').replay, true)
      assert.throws(() => choose(f, b, 'by-file'), /冲突/)
    }
    assert.throws(() => choose(f, c, 'brief'))
    const blocked = s.get()
    assert.deepEqual(
      blocked.gates.map((g) => g.status),
      ['approved', outcome, 'cancelled'],
    )
    assert.ok(held(blocked, 'order'))
    assert.equal(task(blocked).settledDecisions, undefined)
    const resumed = control(s, 'resume', r.id, false)
    assert.deepEqual(
      readyTasks(resumed).map((x) => x.id),
      ['stock'],
    )
    const seen = []
    const end = await engine(s, r.id, (id) => {
      seen.push(id)
      return simulated(id)
    }).run()
    assert.deepEqual(seen, ['stock'])
    assert.equal(end.state, 'blocked')
    assert.equal(task(end).attempts, 1)
    assert.equal(task(end, 'stock').state, 'done')
    assert.match(end.reason, /重新规划/)
    assert.throws(() => control(s, 'resume', r.id, false), /决策/)
    assert.equal(control(s, 'stop', r.id, false).gates[1].status, outcome)
  })
}

test('dead owner recovery preserves pending gates and unknown PID prevents a second worker', async (t) => {
  const f = await paused(t)
  const { s, r } = f
  const g = s.get().gates[0]
  const ownerPid = 199999999
  const childPid = 199999998
  for (const pid of [ownerPid, childPid]) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
  s.edit(r.id, (run) => {
    run.state = 'running'
    run.owner = { pid: ownerPid, nonce: 'lost', heartbeat: Date.now() - 60000 }
  })
  const recovered = control(s, 'resume', r.id, false)
  assert.equal(task(recovered).dispatch, g.dispatch)
  assert.equal(task(recovered).state, 'blocked')
  assert.ok(isPendingGate(recovered, recovered.gates[0]))
  s.edit(r.id, (run) => {
    run.owner = { pid: ownerPid, nonce: 'lost-again', heartbeat: Date.now() - 60000 }
    const stock = task(run, 'stock')
    stock.state = 'running'
    stock.dispatch = 'uncertain'
    run.dispatches.push({ id: stock.dispatch, task: stock.id, started: Date.now(), pid: -1, usage: 0 })
  })
  assert.equal(choose(f, g, 'minimal').wake, false)
  assert.throws(() => control(s, 'resume', r.id, false), /PID/)
  const unbound = s.edit(r.id, (run) => {
    run.dispatches.at(-1).pid = childPid
    delete task(run, 'stock').dispatch
  })
  assert.equal(unbound.gates[0].status, 'approved')
  assert.equal(task(unbound).dispatch, undefined)
  assert.throws(() => control(s, 'resume', r.id, false), /PID/)
  assert.deepEqual(s.get(), unbound)
  const ambiguous = s.edit(r.id, (run) => {
    const dispatch = run.dispatches.at(-1).id
    task(run, 'stock').dispatch = dispatch
    task(run).dispatch = dispatch
  })
  assert.throws(() => control(s, 'resume', r.id, false), /PID/)
  assert.deepEqual(s.get(), ambiguous)
  s.edit(r.id, (run) => {
    delete task(run).dispatch
  })
  assert.equal(control(s, 'resume', r.id, false).state, 'running')
  assert.equal(s.get().dispatches.at(-1).outcome, 'lost')
  assert.equal(task(s.get(), 'stock').state, 'queued')
  assert.deepEqual(s.get().gates[0], unbound.gates[0])
})

test('budget permission survives preview, binds one future call and cannot cross a hard ceiling', async (t) => {
  const f = setup(t, { writers: 2, calls: 4 })
  const { s, r } = f
  const waiting = await engine(s, r.id).run()
  const gate = waiting.gates.find((g) => g.kind === 'budget')
  assert.equal(waiting.budget.stop.kind, 'soft')
  assert.equal(gate.task, 'stock')
  assert.ok(isPendingGate(waiting, gate))
  assert.equal(gate.call, 2)
  assert.deepEqual(
    gate.options.map((o) => o.id),
    ['once', 'reject'],
  )
  assert.throws(() => control(s, 'resume', r.id, false), /预算/)
  assert.throws(() => choose(f, gate, 'minimal'), /选项/)
  const accepted = choose(f, gate, 'once')
  assert.ok(accepted.wake)
  const preview = structuredClone(accepted.run)
  const stock = task(preview, 'stock')
  const permit = structuredClone(preview.budget.permit)
  assert.equal(admit(preview, task(preview)), undefined)
  assert.ok(admit(preview, stock))
  assert.ok(admit(preview, stock, 90000))
  assert.deepEqual(preview.budget.permit, permit)
  assert.equal(preview.calls, 1)
  for (const alter of [
    (v) => {
      v.calls++
    },
    (v) => {
      v.budget.permit.stop.at++
    },
    (v) => {
      v.budget.permit.dispatch = 'substituted'
    },
    (v) => {
      v.gates[0].choice = 'reject'
    },
  ]) {
    const copy = structuredClone(preview)
    alter(copy)
    assert.throws(() => admit(copy, task(copy, 'stock')), /失效/)
  }
  const hard = structuredClone(preview)
  hard.tokens = hard.plan.settings.tokens
  assert.equal(admit(hard, task(hard, 'stock')), undefined)
  assert.equal(hard.budget.stop.kind, 'hard')
  assert.equal(hard.calls, 1)
  const rec = { id: 'different', task: 'stock', started: Date.now(), usage: 0 }
  stock.state = 'running'
  stock.dispatch = rec.id
  stock.attempts++
  preview.dispatches.push(rec)
  assert.throws(() => reserveTurn(preview, stock, rec, 100), /失效/)
  assert.equal(preview.calls, 1)
  const end = await engine(s, r.id).run()
  assert.equal(end.calls, 2)
  assert.equal(end.state, 'blocked', end.reason)
  assert.equal(end.budget.permit, undefined)
  assert.ok(end.gates[0].used)
  const designated = end.dispatches.find((d) => d.id === permit.dispatch)
  assert.equal(designated.task, 'stock')
  assert.equal(designated.turns[0].call, gate.call)
  assert.equal(end.plan.settings.calls, 4)
  assert.equal(end.budget.stop.kind, 'soft')
  assert.equal(choose(f, gate, 'once').replay, true)
  assert.equal(s.get().budget.permit, undefined)
  const next = end.gates.find((g) => g.status === 'pending')
  assert.notEqual(next.code, gate.code)
  const stopped = choose(f, next, 'reject')
  assert.equal(stopped.wake, false)
  assert.equal(stopped.run.state, 'stopped')
  assert.equal(stopped.run.owner, undefined)
  assert.equal(stopped.run.clock, undefined)
  assert.equal(stopped.run.gates[0].status, 'approved')
})

test('soft stop during inspection binds the retired conversation to a fresh authorized dispatch', async (t) => {
  const f = setup(t, { writers: 1, calls: 4 })
  const { s, r } = f
  const waiting = await engine(s, r.id, () =>
    out({ kind: 'inspect', reads: [{ path: 'src/order.js', start: 1, lines: 1 }] }),
  ).run()
  const gate = waiting.gates[0]
  assert.equal(gate.dispatch, task(waiting).dispatch)
  assert.equal(waiting.dispatches.at(-1).outcome, 'paused')
  assert.ok(isPendingGate(waiting, gate))
  const { run, wake } = choose(f, gate, 'once')
  assert.ok(wake)
  assert.equal(task(run).state, 'queued')
  assert.notEqual(run.budget.permit.dispatch, gate.dispatch)
  let context
  const end = await engine(s, r.id, (id, data) => {
    context = data
    return simulated(id)
  }).run()
  assert.equal(context.contextMode, 'full')
  assert.equal(end.calls, 2)
  assert.ok(end.gates[0].used)
  assert.equal(end.budget.stop.task, 'stock')
})

test('a budget release during drain does not spawn a second owner or lose its wakeup', async (t) => {
  const f = setup(t, { writers: 2, calls: 4 })
  let accepted
  const seen = []
  const end = await engine(f.s, f.r.id, (id) => {
    seen.push(id)
    if (id === 'order') {
      const during = f.s.get()
      accepted = choose(f, during.gates[0], 'once')
    }
    return simulated(id)
  }).run()
  assert.equal(accepted.wake, false)
  assert.ok(accepted.run.owner)
  assert.equal(accepted.run.state, 'blocked')
  assert.deepEqual(seen, ['order', 'stock'])
  assert.equal(end.calls, 2)
  assert.ok(end.gates[0].used)
  assert.equal(end.owner, undefined)
  assert.equal(end.clock, undefined)
})

test('ambiguous questions require an explicit thread and duplicate peer answers stay idempotent', (t) => {
  const f = setup(t)
  const { s, r } = f
  const [first, second] = ['问题一', '问题二'].map((text) =>
    s.event(r.id, 'question', text, {
      sender: 'order',
      task: 'order',
      to: 'stock',
      dispatch: 'asker',
      receipt: 'saved',
    }),
  )
  s.ack(r.id, [first.id, second.id], 'delivered', 'peer')
  assert.throws(() => sendMessage(s, { task: 'order', body: '答复' }), /replyTo/)
  const opts = { sender: 'stock', to: 'order', dispatch: 'peer' }
  assert.equal(s.reply(r.id, '不明确', opts, true), undefined)
  assert.equal(s.questions(r.id, 'order').length, 2)
  sendMessage(s, { task: 'order', body: '答复一', replyTo: first.id })
  const answer = s.reply(r.id, '答复二', opts, true)
  assert.equal(answer.replyTo, second.id)
  assert.equal(s.reply(r.id, '答复二', opts, true).id, answer.id)
  assert.equal(s.reply(r.id, '不同答复', opts, true), undefined)
  assert.equal(s.reply(r.id, '答复二', { ...opts, dispatch: 'other' }, true), undefined)
  assert.equal(s.questions(r.id, 'order').length, 0)
  assert.equal(s.events(r.id, 0, -1).filter((e) => e.type === 'reply').length, 2)
})
