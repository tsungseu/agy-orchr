import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { engine, fixture, mockProvider, root } from './fixture.mjs'
import { admit, forecast } from '../src/budget.ts'
import { hash } from '../src/common.ts'
import { control } from '../src/control.ts'
import { propose } from '../src/plan.ts'
import { budgetUsage, canRecover, current } from '../src/store.ts'
import { Engine } from '../src/engine.ts'

// Exit the worker outside SQLite transactions, before launch or immediately after runTest settles.
const interruptedWorker = `
  import { Store } from './src/store.ts'
  import { Engine } from './src/engine.ts'
  import { uid } from './src/common.ts'
  const s = new Store(process.argv[1])
  const id = s.get().id
  const lease = uid(20)
  s.edit(id, (r) => {
    r.owner = { nonce: lease, pid: process.pid, heartbeat: Date.now() }
  })
  const artifact = s.artifact.bind(s)
  s.artifact = (run, task, kind, ...args) => {
    if (kind === 'test' && task.kind === 'baseline') process.exit(72)
    return artifact(run, task, kind, ...args)
  }
  await new Engine(s, id, lease, {
    onTree() {
      if (process.argv[2] === 'not-started' && s.get().dispatches.at(-1)?.task === 'baseline')
        process.exit(71)
    },
    verify() { throw Error('Unexpected CLI invocation') },
  }).run()
`

function interrupt(t, phase) {
  const f = fixture((input) => {
    input.compareBase = true
    input.settings = { rounds: 1 }
  })
  t.after(f.cleanup)
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', interruptedWorker, f.project, phase],
    { cwd: root, encoding: 'utf8', windowsHide: true },
  )
  assert.ifError(child.error)
  assert.equal(child.status, phase === 'not-started' ? 71 : 72, child.stderr)
  const r = f.s.get()
  const d = r.dispatches.at(-1)
  assert.equal(r.owner.pid, child.pid)
  assert.equal(d.task, 'baseline')
  assert.equal(d.ended, undefined)
  assert.equal(d.pid, undefined)
  assert.equal(r.calls, 0)
  assert.equal(canRecover(r), true)
  assert.equal(d.child.phase, phase)
  assert.equal(d.child.dispatch, d.id)
  assert.equal(d.child.leaseTag, hash(r.owner.nonce))
  assert.equal(d.child.leaseTag, d.leaseTag)
  if (phase === 'exited') assert.ok(d.child.pid > 0)
  return { ...f, r, d }
}

test('测试子进程退出后后台中断，可恢复并重新验证，基线失败与最终验证分开', async (t) => {
  const { s, r, d, input } = interrupt(t, 'exited')
  const resumed = control(s, 'resume', r.id, false)
  assert.equal(resumed.state, 'running')
  assert.equal(resumed.owner, undefined)
  assert.equal(resumed.clock, undefined)
  assert.ok(resumed.elapsed >= r.elapsed)
  assert.equal(resumed.dispatches.at(-1).outcome, 'lost')
  assert.equal(resumed.dispatches.at(-1).retired, true)
  assert.throws(() => current(resumed, d.task, d.id), /过期/)
  const phases = new Set()
  const owned = s.owned.bind(s)
  s.owned = (...args) => {
    const saved = owned(...args)
    const retry = saved.dispatches.findLast((v) => v.task === d.task)
    if (retry.id !== d.id) phases.add(retry.child.phase)
    return saved
  }
  const end = await engine(s, r.id).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.deepEqual([...phases], ['not-started', 'starting', 'running', 'exited'])
  const baseline = end.tasks.find((v) => v.kind === 'baseline')
  assert.equal(baseline.attempts, 2)
  assert.equal(baseline.passed, false)
  assert.equal(end.tasks.filter((v) => v.kind === 'verify').at(-1).passed, true)
  assert.equal(propose(s, input, mockProvider).state, 'pending')
})

for (const phase of ['not-started', 'exited']) {
  test(`安全阶段 ${phase} 可停止并重新立项，矛盾证据仍阻止恢复`, (t) => {
    const { s, r, d, input } = interrupt(t, phase)
    assert.throws(() => propose(s, input, mockProvider), /还有运行/)
    for (const change of [
      (v) => (v.owner.pid = process.pid),
      (v) => Object.assign(v.owner, { pid: 0, heartbeat: 1 }),
      (v) => (v.owner.nonce += '-stale'),
      (v) => delete v.owner,
      (_v, a) => delete a.child,
      (_v, a) => (a.child.dispatch += '-stale'),
      (_v, a) => (a.child.leaseTag += '-stale'),
      (_v, a) => (a.child.phase = 'starting'),
      (_v, a) => (a.child.phase = 'running'),
      (_v, a) => (a.pid = -1),
      (_v, a) => (a.pid = process.pid),
      (_v, a) => (a.child.pid = process.pid),
      (_v, a) => (a.turns = [{ call: 1, started: 1, reported: null }]),
      (v) => (v.tasks.find((task) => task.id === d.task).dispatch = 'other'),
    ]) {
      const copy = structuredClone(r)
      change(copy, copy.dispatches.at(-1))
      assert.equal(canRecover(copy), false)
    }
    if (phase === 'exited') {
      const running = structuredClone(r)
      const active = running.dispatches.at(-1)
      active.child.phase = 'running'
      active.pid = active.child.pid
      assert.equal(canRecover(running), true)
      active.pid = r.owner.pid
      assert.equal(canRecover(running), false)
      const missing = structuredClone(r)
      delete missing.dispatches.at(-1).child.pid
      assert.equal(canRecover(missing), false)
      const legacy = structuredClone(r)
      const old = legacy.dispatches.at(-1)
      old.pid = old.child.pid
      delete old.child
      delete old.leaseTag
      assert.equal(canRecover(legacy), true)
      for (const change of [
        (v, a) => (a.pid = v.owner.pid),
        (_v, a) => (a.retired = true),
        (_v, a) => (a.leaseTag = 'damaged'),
        (v, a) => (v.tasks.find((task) => task.id === a.task).dispatch = 'other'),
        (v, a) => v.tasks.push({ ...v.tasks.find((task) => task.id === a.task) }),
        (v, a) => v.dispatches.push({ ...a }),
      ]) {
        const copy = structuredClone(legacy)
        change(copy, copy.dispatches.at(-1))
        assert.equal(canRecover(copy), false)
      }
    }
    s.edit(r.id, (v) => {
      v.dispatches.at(-1).pid = r.owner.pid
    })
    for (const action of ['resume', 'stop', 'stop'])
      assert.throws(() => control(s, action, r.id, false), /PID/)
    assert.equal(s.get().dispatches.at(-1).ended, undefined)
    s.edit(r.id, (v) => {
      delete v.dispatches.at(-1).pid
    })
    const stopped = control(s, 'stop', r.id, false)
    assert.equal(stopped.state, 'stopped')
    assert.ok(stopped.finished)
    assert.equal(stopped.owner, undefined)
    assert.equal(stopped.dispatches.at(-1).retired, true)
    assert.equal(propose(s, input, mockProvider).state, 'pending')
  })
}

test('启动抛错且没有进程结算证据时，保留回合与启动围栏', async (t) => {
  const f = fixture((input) => {
    input.settings = { writers: 1 }
  })
  t.after(f.cleanup)
  const runner = engine(f.s, f.r.id)
  runner.opts.adapter = () => ({
    start() {
      throw Error('launch outcome unknown')
    },
  })
  const end = await runner.run()
  const d = end.dispatches.at(-1)
  assert.equal(d.child.phase, 'starting')
  assert.equal(d.child.call, d.turns.at(-1).call)
  assert.equal(d.pid, -1)
  assert.equal(d.ended, undefined)
  assert.equal(d.turns.at(-1).ended, undefined)
  assert.equal(end.calls, 1)
  assert.equal(canRecover(end), false)
  for (const action of ['resume', 'stop']) assert.throws(() => control(f.s, action, end.id, false), /PID/)
})

test('首次绑定仅接受当前持有者的唯一全新派工，重载或已有启动证据均拒绝', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  function bind(change = () => {}) {
    const run = f.s.get()
    run.owner = { nonce: 'lease', pid: process.pid, heartbeat: Date.now() }
    const task = run.tasks.find((a) => a.id === 'order')
    const d = { id: 'fresh', task: task.id, usage: 0 }
    run.dispatches.push(d)
    Object.assign(task, { state: 'running', dispatch: d.id })
    change(run, d)
    const store = {
      owned(_id, _lease, fn) {
        fn(run)
        return run
      },
      event() {},
    }
    new Engine(store, run.id, 'lease').track(d, task, () => {})
    return d
  }
  const fresh = bind()
  assert.equal(fresh.leaseTag, hash('lease'))
  assert.equal(fresh.child.phase, 'not-started')
  assert.equal(fresh.child.dispatch, fresh.id)
  assert.equal(fresh.child.task, fresh.task)
  assert.equal(fresh.child.pid, undefined)
  assert.equal(fresh.ended, undefined)
  for (const change of [
    (r) => (r.owner.nonce = 'other'),
    (r) => (r.owner.pid = 0),
    (r, d) => (r.dispatches[0] = structuredClone(d)),
    (r, d) => r.dispatches.push({ ...d }),
    (r, d) => r.tasks.push({ ...r.tasks.find((a) => a.id === d.task) }),
    (_r, d) => (d.pid = -1),
    (_r, d) => (d.started = Date.now()),
    (_r, d) => (d.leaseTag = hash('lease')),
    (_r, d) => (d.turns = [{ call: 1, started: 1 }]),
    (_r, d) => (d.usage = 1),
    (_r, d) => (d.model = 'previous'),
    (_r, d) => (d.outcome = 'writing'),
    (_r, d) => (d.write = {}),
    (_r, d) => (d.retired = true),
  ])
    assert.throws(() => bind(change), /租约|过期/)
})

for (const [state, expected] of [
  ['stopping', 'stopped'],
  ['pausing', 'paused'],
]) {
  test(`检查点 ${state} 原子结算已退出派工与计时器`, (t) => {
    const f = fixture()
    t.after(f.cleanup)
    const { s, r, input } = f
    const child = spawnSync(process.execPath, ['--version'], { windowsHide: true })
    assert.ifError(child.error)
    assert.equal(child.status, 0)
    const saved = s.edit(r.id, (run) => {
      const started = Date.now() - 1000
      const leaseTag = hash('release')
      const task = run.tasks.find((a) => a.id === 'order')
      const id = 'interrupted'
      run.owner = { pid: process.pid, nonce: 'release', heartbeat: Date.now() }
      run.state = state
      run.clock = started
      run.calls = 1
      Object.assign(task, { state: 'running', dispatch: id, started })
      run.dispatches.push({
        id,
        task: task.id,
        started,
        usage: 0,
        pid: child.pid,
        leaseTag,
        child: { phase: 'running', task: task.id, dispatch: id, leaseTag, pid: child.pid, call: 1 },
        turns: [{ call: 1, started, estimate: 100, durationEstimate: 1000, reported: null }],
      })
      s.checkpoint(run)
    })
    assert.equal(saved.state, expected)
    assert.equal(saved.owner, undefined)
    assert.equal(saved.releasedLeaseTag, undefined)
    assert.equal(saved.releasedOwnerPid, undefined)
    assert.equal(saved.clock, undefined)
    assert.ok(saved.elapsed >= 1000)
    assert.equal(saved.calls, 1)
    assert.equal(saved.tokens, 0)
    const d = saved.dispatches.at(-1)
    assert.ok(d.ended)
    assert.ok(d.turns[0].ended)
    assert.equal(d.turns[0].reported, null)
    assert.equal(d.pid, undefined)
    assert.equal(d.child.phase, 'exited')
    assert.equal(d.child.pid, child.pid)
    assert.equal(d.retired, true)
    assert.equal(d.outcome, 'lost')
    assert.equal(canRecover(saved), true)
    assert.throws(() => current(saved, d.task, d.id), /过期/)
    const reused = structuredClone(saved)
    reused.dispatches.at(-1).child.pid = process.pid
    assert.equal(canRecover(reused), true)
    if (expected === 'paused') {
      const resumed = control(s, 'resume', r.id, false)
      assert.equal(resumed.tasks.find((a) => a.id === d.task).state, 'queued')
      assert.equal(control(s, 'stop', r.id, false).state, 'stopped')
    } else assert.ok(saved.finished)
    assert.equal(propose(s, input, mockProvider).state, 'pending')
  })
}

function sample(calls = 10) {
  return {
    state: 'running',
    plan: { settings: { calls, tokens: 1000000, minutes: 10 } },
    calls: 1,
    tokens: 0,
    elapsed: 0,
    dispatches: [],
    tasks: ['dev', 'review', 'fix', 'verify'].map((kind) => ({ id: kind, kind, state: 'queued' })),
  }
}

test('耗时取最近结算回合，480 秒无用量、零用量和历史用量分别处理', () => {
  for (const reported of [null, { total: 0 }]) {
    const r = sample()
    r.elapsed = 480000
    r.dispatches.push({
      id: 'latest',
      task: 'dev',
      started: 100,
      ended: 480100,
      usage: 0,
      turns: [{ call: 1, started: 100, ended: 480100, reported }],
    })
    const f = forecast(r, r.tasks[0])
    assert.equal(f.nextMs, 480000)
    assert.equal(f.previousTokens, reported?.total)
    assert.equal(budgetUsage(r).reported, reported?.total ?? null)
    assert.equal(admit(r, r.tasks[0]), undefined)
    assert.equal(r.budget.stop.kind, 'soft')
    assert.equal(r.budget.stop.dimension, 'minutes')
    assert.equal(r.budget.stop.forecast.nextMs, 480000)
    assert.equal(r.tokens, 0)
    if (!reported) {
      r.calls = 2
      r.tokens = 17
      r.dispatches.push({
        id: 'earlier',
        task: 'dev',
        started: 1,
        ended: 99,
        usage: 17,
        turns: [{ call: 2, started: 1, ended: 99, reported: { total: 17 } }],
      })
      const mixed = forecast(r, r.tasks[0])
      assert.equal(mixed.nextMs, 480000)
      assert.equal(mixed.previousTokens, 17)
    }
  }
})

test('已用一次且预留三次时，总额 2、3、4 软停，5 可用，保留首轮和硬停', () => {
  for (const calls of [2, 3, 4, 5]) {
    const r = sample(calls)
    const dev = r.tasks[0]
    assert.equal(forecast(r, dev).tailCalls, 3)
    if (calls === 5) assert.ok(admit(r, dev))
    else {
      assert.equal(admit(r, dev), undefined)
      assert.equal(r.budget.stop.kind, 'soft')
      assert.equal(r.budget.stop.dimension, 'calls')
    }
    assert.equal(r.calls, 1)
  }
  const tiny = sample(1)
  tiny.calls = 0
  assert.ok(admit(tiny, tiny.tasks[0]))
  tiny.calls = 1
  assert.equal(admit(tiny, tiny.tasks[0]), undefined)
  assert.equal(tiny.budget.stop.kind, 'hard')
})
