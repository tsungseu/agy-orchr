import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { engine, fixture, git, out, simulated } from './fixture.mjs'
import { control, sendMessage } from '../src/control.ts'
import { hash } from '../src/common.ts'
import { verifyReadyWrite } from '../src/checkpoint.ts'

function single(input) {
  input.settings = { rounds: 1 }
  input.tasks = input.tasks.slice(0, 1)
  input.tasks[0].paths.push('src/stock.js', 'src/generated.js')
}
function answer(id) {
  if (id !== 'order') return simulated(id)
  return out({ edits: [...simulated('order').edits, ...simulated('stock').edits] })
}
function order(run) {
  return run.tasks.find((task) => task.id === 'order')
}
function assertSealed(s, run) {
  const task = order(run)
  const w = run.dispatches.find((d) => d.id === task.dispatch).write
  const body = s.read(run.id, w.intent)
  assert.equal(hash(body), w.seal)
  assert.equal(JSON.parse(body).result, hash(JSON.stringify(task.result)))
  const { edits, ...report } = task.result
  assert.deepEqual(edits, [])
  assert.deepEqual(JSON.parse(s.read(run.id, w.result)), report)
}

test('正常写入保持原摘要，兼容旧键序且拒绝结果篡改', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r } = f
  const event = s.event.bind(s)
  let checked = false
  s.event = (id, type, text, opts) => {
    if (type === 'merge-intent' && opts.task === 'order') {
      const ready = s.get(id)
      const task = order(ready)
      assert.equal(task.state, 'ready')
      assertSealed(s, ready)
      const { edits, ...report } = task.result
      task.result = { ...report, edits }
      verifyReadyWrite(s, ready, task.dispatch)
      for (const change of [
        { summary: report.summary + ' changed' },
        { verdict: 'changes' },
        { findings: [{ severity: 'major', detail: 'changed' }] },
        { messages: [{ type: 'note', to: 'commander', body: 'changed' }] },
        { edits: [{ path: 'src/order.js', find: 'x', replace: 'y' }] },
      ]) {
        task.result = { ...report, edits, ...change }
        assert.throws(() => verifyReadyWrite(s, ready, task.dispatch), /写入清单|写入结果无效/)
      }
      checked = true
    }
    return event(id, type, text, opts)
  }
  const end = await engine(s, r.id, answer).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(checked, true)
  assertSealed(s, end)
})

function interruptEvidence(s, id) {
  const artifact = s.artifact.bind(s)
  let interrupted = false
  s.artifact = (run, task, kind, body) => {
    if (!interrupted && task.id === 'order' && kind === 'patch') {
      interrupted = true
      const state = s.get(id)
      const d = state.dispatches.find((d) => d.id === task.dispatch)
      assert.equal(git(order(state).tree, 'rev-parse', 'HEAD'), d.write.target.commit)
      assert.ok(d.write.published)
      throw new Error('fixture evidence failure')
    }
    return artifact(run, task, kind, body)
  }
  return () => {
    s.artifact = artifact
    assert.ok(interrupted)
  }
}

test('an ignored destination stops before writing and resumes the original approved result', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r, project } = f
  const exclude = path.join(project, '.git', 'info', 'exclude')
  const original = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : ''
  fs.appendFileSync(exclude, '\n/src/generated.js\n')
  let calls = 0
  const handler = (id) => {
    const result = answer(id)
    if (id === 'order') {
      calls++
      result.edits.push({ path: 'src/generated.js', find: '', replace: 'export const value = 1\n' })
    }
    return result
  }
  const paused = await engine(s, r.id, handler).run()
  assert.equal(paused.state, 'blocked', paused.reason)
  assert.match(paused.reason, /忽略/)
  const task = order(paused)
  const record = paused.dispatches.find((d) => d.id === task.dispatch)
  assert.equal(record.write.files.length, 3)
  assert.equal(record.write.target, undefined)
  assert.equal(git(task.tree, 'status', '--porcelain'), '')
  assert.equal(fs.existsSync(path.join(task.tree, 'src/generated.js')), false)
  assert.equal(git(task.tree, 'rev-parse', 'HEAD'), task.base)
  fs.writeFileSync(exclude, original)
  control(s, 'resume', r.id, false)
  const end = await engine(s, r.id, handler).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(calls, 1)
  assert.equal(order(end).dispatch, task.dispatch)
  assert.equal(order(end).attempts, 1)
  assert.equal(git(task.tree, 'rev-list', '--count', task.base + '..HEAD'), '1')
  assert.equal(
    fs.readFileSync(path.join(task.tree, 'src/generated.js'), 'utf8'),
    'export const value = 1\n',
  )
  assertSealed(s, end)
  assert.equal(end.dispatches.find((d) => d.id === task.dispatch).write.seal, record.write.seal)
})

test('post-commit evidence failure retries settlement without another call, commit or receipt', async (t) => {
  const f = fixture(single)
  t.after(f.cleanup)
  const { s, r } = f
  const message = sendMessage(s, { task: 'order', body: '一并修复库存', messageId: 'checkpoint-input' })
  const restore = interruptEvidence(s, r.id)
  const paused = await engine(s, r.id, answer).run()
  restore()
  assert.equal(paused.state, 'blocked', paused.reason)
  assert.match(paused.reason, /fixture evidence failure/)
  const task = order(paused)
  const commit = git(task.tree, 'rev-parse', 'HEAD')
  assert.notEqual(commit, task.base)
  assert.equal(s.inbox(r.id, task.id)[0].receipt, 'delivered')
  assert.equal(s.artifacts(r.id, task.id).filter((a) => a.kind === 'result').length, 0)
  assert.throws(() => sendMessage(s, { task: task.id, body: '不能追加到已冻结的写入' }), /结束输入/)
  control(s, 'resume', r.id, false)
  const end = await engine(s, r.id, (id) => {
    assert.notEqual(id, 'order')
    return answer(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(order(end).commit, commit)
  assertSealed(s, end)
  assert.equal(
    end.dispatches.find((d) => d.id === task.dispatch).write.seal,
    paused.dispatches.find((d) => d.id === task.dispatch).write.seal,
  )
  assert.equal(order(end).dispatch, task.dispatch)
  assert.equal(order(end).attempts, 1)
  assert.equal(git(task.tree, 'rev-list', '--count', task.base + '..HEAD'), '1')
  assert.equal(s.inbox(r.id, task.id).length, 0)
  const receipts = s.events(r.id, 0, 1000).filter((e) => e.type === 'receipt' && e.replyTo === message.id)
  assert.equal(receipts.filter((e) => e.text === '消息已处理').length, 1)
  for (const kind of ['result', 'patch', 'write-intent', 'write-target']) {
    assert.equal(s.artifacts(r.id, task.id).filter((a) => a.kind === kind).length, 1)
  }
  assert.match(s.read(r.id, order(end).diff), /quantity/)
})

for (const scenario of ['manual', 'same-title', 'evidence', 'budget']) {
  test('unverified write stays fenced after interruption · ' + scenario, async (t) => {
    const f = fixture(single)
    t.after(f.cleanup)
    const { s, r } = f
    const restore = interruptEvidence(s, r.id)
    const paused = await engine(s, r.id, answer).run()
    restore()
    const task = order(paused)
    const dir = task.tree
    const record = paused.dispatches.find((d) => d.id === task.dispatch)
    const original = git(dir, 'rev-parse', 'HEAD')
    const file = path.join(dir, 'src/order.js')
    if (scenario === 'manual') fs.appendFileSync(file, '\n// preserve human change\n')
    if (scenario === 'same-title') {
      const other = git(
        dir,
        'commit-tree',
        record.write.target.tree,
        '-p',
        task.base,
        '-m',
        git(dir, 'show', '-s', '--format=%s', original),
      )
      assert.notEqual(other, original)
      git(dir, 'update-ref', 'HEAD', other, original)
    }
    if (scenario === 'evidence') {
      s.db
        .prepare('UPDATE artifacts SET body=? WHERE run=? AND id=?')
        .run('broken', r.id, record.write.intent)
    }
    if (scenario === 'budget') {
      s.edit(r.id, (run) => {
        run.tokens = run.plan.settings.tokens
      })
      assert.throws(() => control(s, 'resume', r.id, false), /预算/)
      assert.equal(git(dir, 'rev-parse', 'HEAD'), original)
      assert.equal(s.get(r.id).calls, paused.calls)
      return
    }
    const before = fs.readFileSync(file, 'utf8')
    const priorHead = git(dir, 'rev-parse', 'HEAD')
    control(s, 'resume', r.id, false)
    const end = await engine(s, r.id, () => assert.fail('unexpected dispatch')).run()
    assert.equal(end.state, 'blocked', end.reason)
    assert.match(end.reason, /保留现场/)
    assert.equal(end.calls, paused.calls)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), priorHead)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(order(end).merged, undefined)
    assert.equal(control(s, 'stop', r.id, false).state, 'stopped')
    if (scenario === 'manual') {
      git(dir, 'add', '--', 'src/order.js')
      git(dir, 'commit', '-qm', 'preserve fixture change')
    }
  })
}
