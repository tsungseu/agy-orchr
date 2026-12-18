import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { fixture, git, engine, out, simulated, approve } from './fixture.mjs'
import { control, consent } from '../src/control.ts'
import { current } from '../src/store.ts'
import { Engine } from '../src/engine.ts'
import { uid } from '../src/common.ts'

function single(v) {
  v.settings = { rounds: 1 }
  v.tasks = v.tasks.slice(0, 1)
  v.tasks[0].paths.push('src/stock.js')
}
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
  s.edit(r.id, (v) => {
    v.owner = { nonce: 'expired', pid: 199999999, heartbeat: Date.now() - 60000 }
    v.tasks[1].state = 'running'
    v.tasks[1].dispatch = 'expired-dispatch'
    v.dispatches.push({
      id: 'expired-dispatch',
      task: v.tasks[1].id,
      pid: -1,
      usage: 0,
      started: Date.now() - 80000,
    })
  })
  assert.throws(() => control(s, 'resume', r.id, false), /PID/)
  s.edit(r.id, (v) => {
    v.dispatches[0].pid = 199999999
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
  approve(s, request)
  const end = await engine(s, r.id, (id, data) => {
    assert.equal(id, 'signoff-retry')
    assert.equal(data.gitVerification.deliveredCommit, run.head)
    return out()
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(end.head, run.head)
  assert.throws(() => control(s, 'reverify', r.id, false))
})
