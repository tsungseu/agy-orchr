import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fixture, engine, git, simulated, out } from './fixture.mjs'
import { readyTasks } from '../src/engine.ts'
import { control, sendMessage } from '../src/control.ts'
import { view, report } from '../src/view.ts'
import { current } from '../src/store.ts'

test('parallel branches, independent catch, two reviews, evidence and unchanged checkout', async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { s, project, r } = f
  const untouched = path.join(project, 'src', 'order.js')
  fs.appendFileSync(untouched, '\n// uncommitted\n')
  fs.writeFileSync(path.join(project, 'scratch.txt'), 'not in task')
  const before = git(project, 'status', '--porcelain')
  assert.deepEqual(
    readyTasks(s.get()).map((t) => t.id),
    ['order', 'stock'],
  )
  const seen = []
  const runner = engine(s, r.id, async (id, data) => {
    if (['order', 'stock'].includes(id)) {
      assert.equal(data.files.files.length, 3)
      assert.ok(data.files.files.every((f) => !f.content.includes('uncommitted')))
    }
    if (id === 'review-1') {
      assert.match(data.diff, /quantity/)
      assert.equal(data.plan, undefined)
      assert.equal(data.tests[0].passed, true)
    }
    if (id === 'signoff') assert.ok(data.tests.at(-1).passed)
    seen.push(id)
    return simulated(id)
  })
  const end = await runner.run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.ok(end.dispatches[0].ended >= end.dispatches[1].started)
  assert.deepEqual(seen, ['order', 'stock', 'review-1', 'fix-1', 'review-2', 'fix-2', 'signoff'])
  assert.equal(end.calls, 7)
  assert.equal(end.tokens, 70)
  assert.equal(new Set(end.tasks.filter((t) => t.tree).map((t) => t.tree)).size, 4)
  assert.equal(git(project, 'rev-parse', 'HEAD'), r.plan.base)
  assert.equal(git(project, 'status', '--porcelain'), before)
  assert.equal(git(end.tree, 'branch', '--show-current'), r.plan.delivery)
  assert.match(
    execFileSync(process.execPath, ['--test'], {
      cwd: end.tree,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    }),
    /pass 9/,
  )
  assert.match(view(s, { task: 'review-1' }), /满额条件错误/)
  assert.match(report(s, end), /最终签收/)
  assert.equal(s.artifacts(end.id).filter((a) => a.kind === 'patch').length, 3)
  const proof = s.artifacts(end.id).find((a) => a.kind === 'delivery-diff')
  assert.match(s.read(end.id, proof.id), /amount >= 5000/)
  assert.throws(() => current(end, 'order', end.dispatches[0].id), /过期/)
  const first = s.events(end.id, 0, 2)
  assert.equal(s.events(end.id, first.at(-1).seq, 2)[0].seq, first.at(-1).seq + 1)
})
test('question blocks, threaded reply and pause/resume preserve a completed task', async (t) => {
  const f = fixture((v) => {
    v.tasks[1].dependsOn = ['order']
    v.settings = { rounds: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  let first = true
  let state = await engine(s, r.id, (id, c) => {
    if (id === 'stock' && first) {
      first = false
      return out({ kind: 'question', messages: [{ type: 'question', to: 'user', body: '确认能用等号？' }] })
    }
    return simulated(id)
  }).run()
  assert.equal(state.state, 'blocked', state.reason)
  assert.throws(() => control(s, 'resume', r.id, false), /回复/)
  const q = s.events(r.id).find((m) => m.type === 'question')
  const send = { task: 'stock', body: '能，使用等号', replyTo: q.id, messageId: 'demo-reply-1' }
  assert.equal(sendMessage(s, send).receipt, 'saved')
  assert.equal(sendMessage(s, send).seq, sendMessage(s, send).seq)
  assert.throws(() => sendMessage(s, { ...send, body: 'different' }), /重复/)
  control(s, 'resume', r.id, false)
  state = await engine(s, r.id, (id, data) => {
    if (id === 'stock') {
      assert.match(data.mail[0], /等号/)
      control(s, 'pause', r.id, false)
    }
    return simulated(id)
  }).run()
  assert.equal(state.state, 'paused', state.reason)
  assert.equal(s.inbox(r.id, 'stock').length, 0)
  control(s, 'resume', r.id, false)
  state = await engine(s, r.id).run()
  assert.equal(state.state, 'delivered', state.reason)
  assert.equal(state.tasks.find((t) => t.id === 'order').attempts, 1)
})
test('failed tests and falsely successful responses never yield a delivery', async (t) => {
  const f = fixture((v) => {
    v.settings = { rounds: 1 }
  })
  t.after(f.cleanup)
  const r = await engine(f.s, f.r.id, () => out()).run()
  assert.equal(r.state, 'blocked')
  assert.match(r.reason, /质量检查未通过/)
  assert.equal(r.tasks.at(-1).passed, false)
  assert.throws(() => control(f.s, 'resume', r.id, false), /验收未通过/)
})
test('model failure and budget stop rather than silently changing providers', async (t) => {
  const f = fixture((v) => {
    v.settings = { calls: 1, writers: 1 }
  })
  t.after(f.cleanup)
  const r = await engine(f.s, f.r.id).run()
  assert.equal(r.state, 'blocked')
  assert.equal(r.calls, 1)
  assert.match(r.reason, /预算已用尽/)
})
