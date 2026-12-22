import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { engine, fixture, git, out, simulated } from './fixture.mjs'
import { control, sendMessage } from '../src/control.ts'

const task = (run, id) => run.tasks.find((item) => item.id === id)
const history = (s, id, type) => s.events(id, 0, 1000).filter((event) => event.type === type)

function parallel(input) {
  input.settings = { parallelism: 2, writers: 2, rounds: 1 }
  input.tasks.push({
    id: 'audit',
    title: '检查说明',
    spec: 'Read the checkout documentation',
    agent: 'codex',
    readOnly: true,
    paths: [],
    readPaths: ['README.md'],
  })
}

async function conflict(t, inspect = false) {
  const f = fixture(parallel)
  t.after(f.cleanup)
  const { s, r } = f
  const mail = sendMessage(s, { task: 'stock', body: '库存相等时可预订', messageId: 'stock-input' })
  const orderMail = sendMessage(s, { task: 'order', body: '小计需要乘数量', messageId: 'order-input' })
  let before, during
  let orderCalls = 0,
    cancelled = 0
  const runner = engine(s, r.id, async (id) => {
    if (id === 'order' && ++orderCalls === 1) {
      // The other response and its synchronous Git merge finish before this macrotask.
      await new Promise((resolve) => setImmediate(resolve))
      during = s.get(r.id)
      if (inspect) return out({ kind: 'inspect', reads: [{ path: 'src/order.js', start: 1, lines: 2 }] })
    }
    if (id === 'stock' && !before) {
      const run = s.get(r.id)
      assert.equal(task(run, 'order').state, 'running')
      assert.equal(task(run, 'stock').state, 'running')
      const file = path.join(run.tree, 'src/stock.js')
      const original = fs.readFileSync(file, 'utf8')
      assert.match(original, /requested < available/)
      fs.writeFileSync(file, original.replace('requested < available', 'requested + 1 < available'))
      git(run.tree, 'add', '--', 'src/stock.js')
      git(run.tree, 'commit', '-qm', 'controlled concurrent stock change')
      before = git(run.tree, 'rev-parse', 'HEAD')
      s.edit(r.id, (state) => {
        state.head = before
      })
    }
    return simulated(id)
  })
  const adapter = runner.opts.adapter
  runner.opts.adapter = (agent) => {
    const mock = adapter(agent)
    const start = (q) => {
      const live = mock.start(q)
      return {
        ...live,
        cancel() {
          cancelled++
          live.cancel()
        },
      }
    }
    return { ...mock, start, resume: start }
  }
  const paused = await runner.run()
  const stock = task(paused, 'stock')
  const order = task(paused, 'order')
  assert.equal(paused.state, 'blocked', paused.reason)
  assert.match(paused.reason, /合并中断/)
  assert.equal(during.state, 'blocked')
  assert.equal(during.mergeIntent.task, 'stock')
  assert.equal(during.mergeIntent.dispatch, stock.dispatch)
  assert.equal(during.mergeIntent.commit, stock.commit)
  assert.equal(during.mergeIntent.before, before)
  assert.deepEqual(paused.mergeIntent, during.mergeIntent)
  assert.equal(paused.head, before)
  assert.equal(stock.state, 'ready')
  assert.equal(order.state, inspect ? 'blocked' : 'ready')
  assert.equal(task(paused, 'audit').attempts, 0)
  assert.equal(orderCalls, 1)
  assert.equal(cancelled, 0)
  assert.equal(paused.calls, 2)
  assert.equal(paused.tokens, 20)
  assert.equal(paused.dispatches.length, 2)
  assert.ok(paused.dispatches.every((d) => d.ended && d.turns.length === 1 && d.turns[0].ended))
  assert.equal(git(paused.tree, 'rev-parse', 'MERGE_HEAD'), stock.commit)
  assert.match(git(paused.tree, 'status', '--porcelain'), /UU src\/stock.js/)
  assert.equal(history(s, r.id, 'merge-intent').length, 1)
  assert.equal(history(s, r.id, 'merge').length, 0)
  assert.equal(s.inbox(r.id, 'stock').length, 0)
  if (inspect) assert.equal(s.inbox(r.id, 'order')[0].receipt, 'delivered')
  else assert.equal(s.inbox(r.id, 'order').length, 0)
  return { ...f, paused, stock, order, mail, orderMail }
}

function resolveConflict(f, outside = false) {
  const { paused, stock } = f
  const dir = paused.tree
  const file = 'src/stock.js'
  const content = fs.readFileSync(path.join(stock.tree, file), 'utf8') + '\n// manual resolution\n'
  fs.writeFileSync(path.join(dir, file), content)
  git(dir, 'add', '--', file)
  if (outside) {
    fs.appendFileSync(path.join(dir, 'src/order.js'), '\n// preserve manual change\n')
    git(dir, 'add', '--', 'src/order.js')
  }
  git(dir, 'commit', '-qm', 'resolve controlled conflict')
  const resolved = git(dir, 'rev-parse', 'HEAD')
  assert.equal(git(dir, 'show', '-s', '--format=%P', resolved), paused.head + ' ' + stock.commit)
  return { resolved, content }
}

for (const inspect of [false, true]) {
  const title = 'conflict drains the admitted call and resumes the original merge · inspect=' + inspect
  test(title, async (t) => {
    const f = await conflict(t, inspect)
    const { s, r, paused, stock, order, mail, orderMail } = f
    if (inspect) {
      control(s, 'resume', r.id, false)
      const unresolved = await engine(s, r.id, () => assert.fail('unresolved merge dispatched')).run()
      assert.equal(unresolved.state, 'blocked')
      assert.equal(unresolved.calls, paused.calls)
      assert.deepEqual(unresolved.mergeIntent, paused.mergeIntent)
      assert.equal(git(paused.tree, 'rev-parse', 'MERGE_HEAD'), stock.commit)
    } else {
      assert.deepEqual(
        paused.tasks.filter((item) => item.state === 'ready').map((item) => item.id),
        ['order', 'stock'],
      )
    }
    const { resolved, content } = resolveConflict(f)
    control(s, 'resume', r.id, false)
    const end = await engine(s, r.id, (id, data) => {
      assert.equal(task(s.get(r.id), 'stock').merged, resolved)
      assert.notEqual(id, 'stock')
      if (id === 'order') {
        assert.ok(inspect)
        assert.ok(data.mail.some((row) => JSON.parse(row).id === orderMail.id))
      }
      return simulated(id)
    }).run()
    assert.equal(end.state, 'delivered', end.reason)
    assert.equal(end.mergeIntent, undefined)
    assert.equal(task(end, 'stock').dispatch, stock.dispatch)
    assert.equal(task(end, 'stock').attempts, 1)
    assert.equal(task(end, 'stock').merged, resolved)
    assert.equal(task(end, 'order').attempts, inspect ? 2 : 1)
    if (!inspect) assert.equal(task(end, 'order').commit, order.commit)
    assert.equal(fs.readFileSync(path.join(end.tree, 'src/stock.js'), 'utf8'), content)
    assert.equal(git(f.project, 'rev-parse', 'HEAD'), r.plan.base)
    const merges = history(s, r.id, 'merge')
    assert.equal(merges[0].task, 'stock')
    assert.equal(merges[0].replyTo, paused.mergeIntent.event)
    assert.equal(merges.filter((e) => e.task === 'stock').length, 1)
    assert.equal(history(s, r.id, 'merge-intent').filter((e) => e.task === 'stock').length, 1)
    for (const input of [mail, orderMail]) {
      const receipts = history(s, r.id, 'receipt').filter((e) => e.replyTo === input.id)
      assert.equal(receipts.filter((e) => e.text === '消息已处理').length, 1)
    }
  })
}

for (const scenario of ['descendant', 'scope', 'intent', 'budget']) {
  test('unverified resolution stays intact without other work · ' + scenario, async (t) => {
    const f = await conflict(t)
    const { s, r, paused, order } = f
    resolveConflict(f, scenario === 'scope')
    if (scenario === 'descendant') git(paused.tree, 'commit', '--allow-empty', '-qm', 'extra commit')
    if (scenario === 'intent') {
      s.edit(r.id, (run) => {
        run.mergeIntent.task = order.id
        run.mergeIntent.dispatch = order.dispatch
        run.mergeIntent.commit = order.commit
      })
    }
    const original = git(paused.tree, 'rev-parse', 'HEAD')
    const file = path.join(paused.tree, 'src/stock.js')
    const manual = fs.readFileSync(file, 'utf8')
    if (scenario === 'budget') {
      s.edit(r.id, (run) => {
        run.tokens = run.plan.settings.tokens
      })
      assert.throws(() => control(s, 'resume', r.id, false), /预算/)
    } else {
      control(s, 'resume', r.id, false)
      await engine(s, r.id, () => assert.fail('unexpected dispatch')).run()
    }
    const end = s.get(r.id)
    assert.equal(end.state, 'blocked')
    assert.ok(end.mergeIntent)
    assert.equal(end.head, paused.head)
    assert.equal(end.calls, paused.calls)
    assert.equal(task(end, 'order').merged, undefined)
    assert.equal(task(end, 'stock').merged, undefined)
    assert.equal(task(end, 'audit').attempts, 0)
    assert.equal(history(s, r.id, 'merge').length, 0)
    assert.equal(git(end.tree, 'rev-parse', 'HEAD'), original)
    assert.equal(fs.readFileSync(file, 'utf8'), manual)
    assert.equal(control(s, 'stop', r.id, false).state, 'stopped')
  })
}

test('a failed merge settlement recovers the existing Git commit exactly once', async (t) => {
  const f = fixture((input) => {
    input.settings = { writers: 1, rounds: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  const event = s.event.bind(s)
  let saved
  s.event = (run, type, text, opts) => {
    if (type === 'merge' && !saved) {
      saved = s.get(run)
      throw new Error('fixture merge settlement interrupted')
    }
    return event(run, type, text, opts)
  }
  const paused = await engine(s, r.id).run()
  s.event = event
  assert.equal(paused.state, 'blocked', paused.reason)
  assert.match(paused.reason, /fixture merge settlement interrupted/)
  assert.deepEqual(paused.mergeIntent, saved.mergeIntent)
  assert.equal(saved.mergeIntent.task, 'order')
  const merged = git(paused.tree, 'rev-parse', 'HEAD')
  assert.equal(
    git(paused.tree, 'show', '-s', '--format=%P', merged),
    paused.head + ' ' + task(paused, 'order').commit,
  )
  assert.equal(history(s, r.id, 'merge').length, 0)
  control(s, 'resume', r.id, false)
  const end = await engine(s, r.id, (id) => {
    assert.notEqual(id, 'order')
    assert.equal(task(s.get(r.id), 'order').merged, merged)
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(task(end, 'order').merged, merged)
  assert.equal(task(end, 'order').attempts, 1)
  assert.equal(history(s, r.id, 'merge-intent').filter((e) => e.task === 'order').length, 1)
  assert.equal(history(s, r.id, 'merge').filter((e) => e.task === 'order').length, 1)
})
