import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { fixture, git, engine, out, simulated, approve } from './fixture.mjs'
import { control, consent } from '../src/control.ts'
import { current } from '../src/store.ts'
import { Engine } from '../src/engine.ts'
import { uid } from '../src/common.ts'
import { approval } from '../src/plan.ts'
import { report, view } from '../src/view.ts'

function single(v) {
  v.settings = { rounds: 1 }
  v.tasks = v.tasks.slice(0, 1)
  v.tasks[0].paths.push('src/stock.js')
}

test('explicit compareBase false overrides keywords while omission keeps inference', (t) => {
  for (const value of [false, undefined]) {
    const f = fixture(
      (v) => {
        single(v)
        v.goal += ' · 原分支基线测试'
        if (value !== undefined) v.compareBase = value
      },
      { pending: true },
    )
    t.after(f.cleanup)
    const { s, r } = f
    const expected = value === undefined
    assert.equal(r.plan.compareBase, expected)
    assert.equal(
      r.tasks.some((task) => task.kind === 'baseline'),
      expected,
    )
    assert.deepEqual(r.tasks.find((task) => task.id === 'order').dependsOn, [
      expected ? 'baseline' : 'plan',
    ])
    s.edit(r.id, (run) => {
      run.gate.expires = Date.now() - 1000
    })
    assert.throws(() => control(s, 'reverify', r.id, false))
    assert.throws(() => approve(s, r), /审批/)
  }
})

test('report failure preserves the committed checkpoint and stale snapshots cannot replace it', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r } = f
  const runner = engine(s, r.id)
  const stale = s.edit(r.id, (run) => {
    run.clock = Date.now() - 1000
    run.report = 'previous-report.md'
  })
  control(s, 'pause', r.id, false)
  fs.mkdirSync(path.join(s.dir, r.id + '-report.md'))
  const artifacts = s.artifacts.bind(s)
  let observed
  s.artifacts = (...args) => {
    const current = s.get(r.id)
    observed = [s.db.isTransaction, current.state, current.owner, s.events(r.id).at(-1).type]
    return artifacts(...args)
  }
  const end = await runner.run()
  s.artifacts = artifacts
  assert.deepEqual(observed, [false, 'paused', undefined, 'checkpoint'])
  assert.equal(end.state, 'paused')
  assert.equal(end.owner, undefined)
  assert.equal(end.clock, undefined)
  assert.ok(end.elapsed >= 1000)
  assert.equal(end.report, undefined)
  assert.match(end.reason, /安全边界/)
  const events = s.events(r.id)
  assert.equal(events.filter((e) => e.type === 'checkpoint').length, 1)
  assert.equal(events.at(-1).type, 'worker-error')
  assert.match(report(s, s.get(r.id)), /报告写入失败/)
  assert.match(view(s, { run: r.id }), /报告写入失败/)
  for (const old of [stale, { ...stale, updated: end.updated }]) {
    s.publish(old)
    const snapshot = JSON.parse(fs.readFileSync(path.join(s.dir, 'snapshot.json'), 'utf8'))
    assert.equal(snapshot.state, 'paused')
    assert.equal(snapshot.updated, end.updated)
    assert.equal(snapshot.elapsed, end.elapsed)
    assert.equal(snapshot.clock, undefined)
  }
  control(s, 'resume', r.id, false)
  s.attachReport(end, 'late-report.md')
  assert.equal(s.get(r.id).state, 'running')
  assert.equal(s.get(r.id).report, undefined)
})

test('a stop requested during setup survives an exception', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r } = f
  const runner = engine(s, r.id)
  runner.opts.onTree = () => {
    control(s, 'stop', r.id, false)
    throw Error('setup interrupted')
  }
  const end = await runner.run()
  assert.equal(end.state, 'stopped')
  assert.equal(end.owner, undefined)
  assert.ok(end.finished)
  assert.match(end.reason, /已停止/)
  assert.match(fs.readFileSync(end.report, 'utf8'), /已停止/)
  assert.equal(s.events(r.id).filter((e) => e.type === 'checkpoint').length, 1)
})

test('unconfirmed and surviving dispatches keep stopping fenced after worker exit', async (t) => {
  for (const pid of [undefined, -1, process.pid]) {
    const f = fixture(single)
    t.after(f.cleanup)
    const { s, r } = f
    s.edit(r.id, (run) => {
      run.dispatches.push({ id: 'uncertain', task: 'order', started: Date.now(), usage: 0, pid })
      const task = run.tasks.find((task) => task.id === 'order')
      task.state = 'running'
      task.dispatch = 'uncertain'
    })
    assert.throws(() => control(s, 'resume', r.id, false), /PID/)
    const runner = engine(s, r.id)
    control(s, 'stop', r.id, false)
    const end = await runner.run()
    assert.equal(end.state, 'stopping')
    assert.equal(end.finished, undefined)
    assert.equal(end.owner, undefined)
    assert.equal(end.dispatches[0].ended, undefined)
    assert.match(end.reason, /PID/)
    assert.throws(() => control(s, 'stop', r.id, false), /PID/)
    assert.throws(() => control(s, 'resume', r.id, false))
    assert.equal(s.get(r.id).state, 'stopping')
    s.edit(r.id, (run) => {
      run.dispatches[0].pid = 199999999
    })
    assert.equal(control(s, 'stop', r.id, false).state, 'stopped')
  }
})

test('a rejected invocation cannot retire a still-live PID', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r } = f
  const runner = engine(s, r.id)
  const start = () => {
    control(s, 'stop', r.id, false)
    return {
      pid: process.pid,
      result: Promise.reject(Error('interrupted')),
      cancel() {},
      interrupt() {},
      send: async () => false,
    }
  }
  runner.opts.adapter = () => ({ start, resume: start })
  const end = await runner.run()
  assert.equal(end.state, 'stopping')
  assert.equal(end.dispatches.at(-1).pid, process.pid)
  assert.equal(end.dispatches.at(-1).ended, undefined)
  assert.throws(() => control(s, 'stop', r.id, false), /PID/)
})
test('conflicting integration pauses; a manually resolved merge reuses the original evidence', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r } = f
  let conflict = false
  const run = await engine(s, r.id, (id) => {
    if (id === 'order') {
      const tree = s.get().tree
      const file = path.join(tree, 'src', 'order.js')
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('sum + line.unit', 'sum + 0'))
      git(tree, 'add', 'src/order.js')
      git(tree, 'commit', '-qm', 'concurrent authorized change')
      s.edit(r.id, (run) => {
        run.head = git(tree, 'rev-parse', 'HEAD')
      })
      conflict = true
      return out({ edits: [...simulated('order').edits, ...simulated('stock').edits] })
    }
    return simulated(id)
  }).run()
  assert.equal(run.state, 'blocked')
  assert.ok(conflict)
  const order = run.tasks.find((t) => t.id === 'order')
  assert.equal(order.state, 'ready')
  assert.equal(git(run.tree, 'rev-parse', 'MERGE_HEAD'), order.commit)
  assert.match(git(run.tree, 'status', '--porcelain'), /UU src\/order.js/)
  assert.equal(git(f.project, 'rev-parse', 'HEAD'), r.plan.base)
  fs.copyFileSync(path.join(order.tree, 'src/order.js'), path.join(run.tree, 'src/order.js'))
  git(run.tree, 'add', 'src/order.js')
  git(run.tree, 'commit', '-qm', 'resolve test conflict')
  control(s, 'resume', r.id, false)
  const end = await engine(s, r.id).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(end.tasks.find((t) => t.id === 'order').attempts, 1)
})
test('interrupted worker is fenced, unknown PID blocks recovery, stop cancels native job', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r } = f
  const ownerPid = 199999999
  const childPid = 199999998
  for (const pid of [ownerPid, childPid]) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
  s.edit(r.id, (v) => {
    v.owner = { nonce: 'expired', pid: ownerPid, heartbeat: Date.now() - 60000 }
    const order = v.tasks.find((task) => task.id === 'order')
    order.state = 'running'
    order.dispatch = 'expired-dispatch'
    v.dispatches.push({
      id: order.dispatch,
      task: order.id,
      pid: -1,
      usage: 0,
      started: Date.now() - 80000,
    })
  })
  assert.throws(() => control(s, 'resume', r.id, false), /PID/)
  for (const [workerPid, pid, reason] of [
    [process.pid, childPid, /后台仍在运行/],
    [0, childPid, /PID/],
    [ownerPid, undefined, /PID/],
    [ownerPid, process.pid, /PID/],
    [ownerPid, ownerPid, /PID/],
  ]) {
    s.edit(r.id, (v) => {
      v.owner.pid = workerPid
      v.dispatches[0].pid = pid
    })
    const before = s.get(r.id)
    assert.throws(() => control(s, 'resume', r.id, false), reason)
    assert.deepEqual(s.get(r.id), before)
  }
  s.edit(r.id, (v) => {
    v.owner.pid = ownerPid
    v.dispatches[0].pid = childPid
  })
  control(s, 'resume', r.id, false)
  const lease = uid()
  s.edit(r.id, (v) => {
    v.owner = { nonce: lease, pid: process.pid, heartbeat: Date.now() }
  })
  let cancelled = false
  const start = () => {
    let reject
    const result = new Promise((ok, no) => {
      reject = no
    })
    setTimeout(() => control(s, 'stop', r.id, false), 30)
    return {
      result,
      cancel() {
        cancelled = true
        reject(Error('Cancelled by test'))
      },
      send: async () => false,
      interrupt() {},
    }
  }
  const end = await new Engine(s, r.id, lease, {
    adapter: () => ({ start, resume: start }),
    verify() {},
  }).run()
  assert.ok(cancelled)
  assert.equal(end.state, 'stopped')
  assert.equal(end.dispatches[0].outcome, 'lost')
  assert.throws(() => current(end, 'order', 'expired-dispatch'))
  assert.equal(git(f.project, 'status', '--porcelain'), '')
})
test('baseline failures stay separate; a denied signoff gets only one read-only recheck after explicit consent', async (t) => {
  const f = fixture((v) => {
    single(v)
    v.compareBase = true
  })
  t.after(f.cleanup)
  const { s, r } = f
  const run = await engine(s, r.id, (id, data) => {
    if (id === 'order') return out({ edits: [...simulated('order').edits, ...simulated('stock').edits] })
    if (id === 'signoff') {
      assert.equal(data.gitVerification.originalStatusMatches, true)
      assert.equal(data.tests[0].passed, false)
      assert.equal(data.tests.at(-1).passed, true)
      return out({ verdict: 'blocked', summary: 'confirm original snapshot again' })
    }
    return simulated(id)
  }).run()
  assert.equal(run.state, 'blocked', run.reason)
  assert.equal(run.tasks.find((t) => t.kind === 'baseline').passed, false)
  const request = control(s, 'reverify', r.id, false)
  assert.equal(request.state, 'pending')
  assert.throws(() => control(s, 'resume', r.id, false))
  assert.throws(() => approve(s, r), /审批/)
  const renew = () => control(s, 'reverify', r.id, false)
  assert.throws(renew)
  assert.deepEqual(s.get(r.id).gate, request.gate)
  const expired = s.edit(r.id, (v) => {
    v.gate.expires = Date.now() - 1000
  })
  assert.throws(() => approve(s, request), /审批/)
  assert.match(approval(expired), /reverify/)
  assert.ok(!approval(expired).includes(request.gate.code))
  for (const change of [
    (v) => {
      v.gate.digest = v.hash
    },
    (v) => {
      v.gate.supplement = false
    },
    (v) => {
      v.approved.digest = 'invalid'
    },
    (v) => {
      v.rechecked = Date.now()
    },
    (v) => {
      v.tasks.filter((task) => task.kind === 'verify').at(-1).testedCommit = v.plan.base
    },
    (v) => {
      delete v.tasks.filter((task) => task.kind === 'verify').at(-1).testedCommit
    },
  ]) {
    s.edit(r.id, change)
    assert.throws(renew)
    assert.equal(s.get(r.id).gate.code, request.gate.code)
    s.edit(r.id, (v) => {
      v.gate = expired.gate
      v.approved = expired.approved
      v.tasks = expired.tasks
      delete v.rechecked
    })
  }
  git(run.tree, 'commit', '--allow-empty', '-qm', 'isolated delivery drift')
  try {
    assert.throws(renew, /HEAD/)
  } finally {
    git(run.tree, 'reset', '--soft', run.head)
  }
  const renewed = renew()
  assert.equal(renewed.state, 'pending')
  assert.notEqual(renewed.gate.code, request.gate.code)
  assert.equal(renewed.gate.digest, request.gate.digest)
  assert.ok(renewed.gate.expires > Date.now())
  assert.equal(renewed.rechecked, undefined)
  assert.equal(renewed.tasks.length, request.tasks.length)
  assert.equal(renewed.calls, request.calls)
  assert.deepEqual(renewed.approved, request.approved)
  assert.throws(() => approve(s, request), /审批/)
  assert.throws(renew)
  assert.throws(
    () =>
      consent(s, 'ORCHR OK ' + renewed.gate.code, {
        cwd: f.project,
        conversationId: 'child',
        rootConversationId: 'root-user',
      }),
    /主会话/,
  )
  const accepted = approve(s, renewed)
  assert.ok(accepted.rechecked)
  assert.equal(accepted.tasks.length, request.tasks.length + 3)
  assert.ok(accepted.tasks.slice(-3).every((task) => task.readOnly))
  assert.throws(() => approve(s, renewed), /审批/)
  assert.throws(renew)
  const end = await engine(s, r.id, (id, data) => {
    assert.equal(id, 'signoff-retry')
    assert.equal(data.gitVerification.deliveredCommit, run.head)
    return out()
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(end.head, run.head)
  assert.equal(end.owner, undefined)
  assert.equal(end.clock, undefined)
  assert.ok(fs.existsSync(end.report))
  assert.equal(end.tasks.filter((task) => task.id === 'recheck-final').length, 1)
  assert.equal(end.tasks.find((task) => task.id === 'recheck-base').passed, false)
  assert.equal(end.tasks.find((task) => task.id === 'recheck-final').passed, true)
  assert.throws(() => control(s, 'reverify', r.id, false))
})
