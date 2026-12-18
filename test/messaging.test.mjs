import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, engine, simulated, out, git } from './fixture.mjs'
import { control, sendMessage } from '../src/control.ts'
import { filesForContext, readPage } from '../src/git.ts'
import { requestedContext, resultFor } from '../src/contract.ts'
import { view } from '../src/view.ts'

test('parallel peer questions produce a threaded reply and notes never spawn a turn', async (t) => {
  const f = fixture((v) => {
    v.settings = { rounds: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  let asked = 0,
    replied = 0
  const end = await engine(s, r.id, async (id, data) => {
    if (id === 'order') {
      if (!asked++)
        return out({
          kind: 'question',
          messages: [{ to: 'stock', type: 'question', body: '库存是否允许等于？' }],
        })
      const mail = data.mail.map((x) => JSON.parse(x))
      assert.ok(mail.some((m) => m.type === 'reply' && m.from === 'stock' && m.replyTo))
    }
    if (id === 'stock') {
      if (!replied++) {
        // Let the concurrent sender complete its first turn before this non-steerable CLI finishes.
        await new Promise((resolve) => setTimeout(resolve, 40))
        return simulated(id)
      }
      assert.match(data.mail.join(' '), /允许等于/)
      return {
        ...simulated(id),
        messages: [
          { type: 'reply', to: 'order', body: '允许，使用 <=。' },
          { type: 'note', to: 'order', body: '准备提交' },
        ],
      }
    }
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(asked, 2)
  assert.equal(replied, 2)
  const records = s.events(r.id, 0, 500)
  const q = records.find((e) => e.type === 'question'),
    reply = records.find((e) => e.type === 'reply')
  assert.equal(reply.replyTo, q.id)
  assert.equal(reply.receipt, 'processed')
  assert.notEqual(reply.dispatch, q.dispatch)
  assert.equal(reply.receivedBy, q.dispatch)
  assert.equal(q.receivedBy, reply.dispatch)
  assert.equal(s.questions(r.id).length, 0)
  assert.equal(s.inbox(r.id, 'order').length, 0)
  assert.equal(end.calls, 7)
})

for (const count of [99, 100, 101]) {
  test(`corrections bypass ${count} pending notes without a note-only turn`, async (t) => {
    const f = fixture((v) => {
      v.settings = { rounds: 1, writers: 1 }
    })
    t.after(f.cleanup)
    const { s, r } = f
    const backlog = () =>
      s.tx(() => {
        for (let i = 0; i < count; i++)
          s.event(r.id, 'note', '进度 ' + i, {
            task: 'stock',
            sender: 'stock',
            to: 'order',
            dispatch: 'writer',
            receipt: 'saved',
          })
      })
    backlog()
    const before = sendMessage(s, { task: 'order', body: '首次纠正', messageId: 'before' })
    assert.equal(s.inbox(r.id, 'order').length, 50)
    assert.equal(s.inbox(r.id, 'order')[0].id, before.id)
    assert.deepEqual(
      s.savedInputs(r.id, 'order').map((m) => m.id),
      [before.id],
    )
    let turns = 0
    const end = await engine(s, r.id, (id, data) => {
      if (id === 'order') {
        const mail = data.mail.map((x) => JSON.parse(x))
        assert.ok(mail.length <= 50)
        if (++turns === 1) {
          assert.ok(mail.some((m) => m.id === 'before' && m.body === '首次纠正'))
          backlog()
          sendMessage(s, { task: id, body: '运行中纠正', messageId: 'during' })
        } else {
          assert.ok(mail.some((m) => m.id === 'during' && m.body === '运行中纠正'))
        }
      }
      return simulated(id)
    }).run()
    assert.equal(end.state, 'delivered', end.reason)
    assert.equal(turns, 2)
    const events = s.events(r.id, 0, 1000)
    for (const id of ['before', 'during']) {
      const message = events.find((e) => e.id === id)
      assert.equal(message.receipt, 'processed')
      assert.equal(message.dispatch, '')
      assert.equal(message.receivedBy, end.tasks.find((x) => x.id === 'order').dispatch)
      assert.equal(events.filter((e) => e.type === 'receipt' && e.replyTo === id).length, 2)
    }
    assert.ok(s.inbox(r.id, 'order').every((m) => m.type === 'note'))
  })
}

test('replay preserves the first peer answer and audits conflicting and orphan replies', async (t) => {
  const f = fixture((v) => {
    v.settings = { rounds: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  let order = 0,
    stock = 0
  const answer = { type: 'reply', to: 'order', body: '允许等于库存' }
  const end = await engine(s, r.id, async (id, data) => {
    if (id === 'order') {
      if (++order === 1)
        return out({
          kind: 'question',
          messages: [{ type: 'question', to: 'stock', body: '等于库存能否预订？' }],
        })
      const replies = data.mail.map((x) => JSON.parse(x)).filter((m) => m.type === 'reply')
      assert.equal(replies.length, 1)
      assert.equal(replies[0].body, answer.body)
      assert.equal(replies[0].question.body, '等于库存能否预订？')
      assert.equal(replies[0].question.id, replies[0].replyTo)
    }
    if (id === 'stock') {
      if (++stock === 1) {
        await new Promise((resolve) => setImmediate(resolve))
        return simulated(id)
      }
      if (stock === 2) {
        assert.match(data.mail.join(' '), /等于库存能否预订/)
        sendMessage(s, { task: id, body: '补充要求', messageId: 'replay' })
        return out({ messages: [answer, { type: 'note', to: 'order', body: '过时的进度' }] })
      }
      assert.match(data.mail.join(' '), /补充要求/)
      assert.equal(s.questions(r.id, 'order').length, 0)
      assert.equal(s.events(r.id, 0, 500).filter((e) => e.type === 'reply').length, 1)
      return {
        ...simulated(id),
        messages: [answer, { ...answer, body: '冲突答案' }, { ...answer, to: 'user', body: '无关联答案' }],
      }
    }
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(order, 2)
  assert.equal(stock, 3)
  const events = s.events(r.id, 0, 500)
  const replies = events.filter((e) => e.type === 'reply')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, answer.body)
  assert.equal(replies[0].receipt, 'processed')
  assert.ok(!events.some((e) => e.type === 'note' && e.text === '过时的进度'))
  const ignored = events.filter((e) => e.type === 'reply-ignored')
  assert.equal(ignored.length, 2)
  assert.ok(ignored.every((e) => e.receipt === 'processed' && e.recipient === 'commander'))
  assert.equal(ignored[0].replyTo, replies[0].replyTo)
  assert.equal(s.inbox(r.id, 'order').length, 0)
})
test('incoming user correction is retained when the CLI returns an invalid payload', async (t) => {
  const f = fixture((v) => {
    v.settings = { writers: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  const packet = sendMessage(s, { task: 'order', body: '保留原注释', messageId: 'safe-1' })
  const end = await engine(s, r.id, () => ({ kind: 'wrong' })).run()
  assert.equal(end.state, 'blocked')
  const [message] = s.inbox(r.id, 'order')
  assert.equal(message.id, packet.id)
  assert.equal(message.receipt, 'delivered')
  assert.match(view(s, { run: r.id, task: 'order' }), /保留原注释/)
  assert.equal(git(f.project, 'status', '--porcelain'), '')
})

test('unanswered questions stay delivered and a fresh dispatch receives the original thread', async (t) => {
  const f = fixture((v) => {
    v.settings = { rounds: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  let stockTurns = 0
  const waiting = await engine(s, r.id, async (id) => {
    if (id === 'order')
      return out({
        kind: 'question',
        messages: [{ type: 'question', to: 'stock', body: '恢复时需要保留的问题正文' }],
      })
    if (id === 'stock' && ++stockTurns === 1) await new Promise((resolve) => setImmediate(resolve))
    return simulated(id)
  }).run()
  assert.equal(waiting.state, 'blocked')
  assert.equal(stockTurns, 2)
  const [q] = s.questions(r.id, 'order')
  assert.equal(q.receipt, 'delivered')
  assert.equal(q.receivedBy, waiting.tasks.find((x) => x.id === 'stock').dispatch)
  assert.equal(q.dispatch, waiting.tasks.find((x) => x.id === 'order').dispatch)
  s.ack(r.id, [q.id], 'processed', 'unanswered')
  assert.equal(s.question(r.id, q.id).receipt, 'delivered')
  assert.throws(() => control(s, 'resume', r.id, false), /请先/)
  s.tx(() => {
    for (let i = 0; i < 101; i++)
      s.event(r.id, 'note', '进度 ' + i, { sender: 'stock', task: 'stock', to: 'order', receipt: 'saved' })
  })
  const input = { task: 'order', replyTo: q.id, body: '采用首个答复', messageId: 'answer-1' }
  const answer = sendMessage(s, input)
  assert.equal(sendMessage(s, input).id, answer.id)
  assert.equal(sendMessage(s, { ...input, messageId: 'answer-2' }).id, answer.id)
  assert.throws(() => sendMessage(s, { ...input, body: '冲突' }), /messageId/)
  assert.throws(() => sendMessage(s, { ...input, messageId: 'answer-3', body: '冲突' }), /已经答复/)
  assert.throws(() => sendMessage(s, { ...input, messageId: 'orphan', replyTo: 'missing' }), /问题编号/)
  assert.equal(s.question(r.id, q.id).receipt, 'processed')
  assert.equal(s.question(r.id, q.id).dispatch, q.dispatch)
  assert.equal(s.hasPendingReply(r.id, 'order', q.id), true)
  assert.equal(s.hasPendingReply(r.id, 'order', 'missing'), false)
  control(s, 'resume', r.id, false)
  let resumed = 0
  const end = await engine(s, r.id, (id, data) => {
    if (id === 'order') {
      resumed++
      const mail = data.mail.map((x) => JSON.parse(x))
      const replies = mail.filter((m) => m.type === 'reply')
      assert.equal(replies.length, 1)
      assert.equal(replies[0].id, answer.id)
      assert.equal(replies[0].replyTo, q.id)
      assert.deepEqual(replies[0].question, { id: q.id, body: q.text })
      assert.equal(replies[0].body, input.body)
    }
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(resumed, 1)
  const events = s.events(r.id, 0, 1000)
  const received = events.find((e) => e.id === answer.id)
  assert.equal(received.dispatch, '')
  assert.equal(received.receivedBy, end.tasks.find((x) => x.id === 'order').dispatch)
  assert.notEqual(received.receivedBy, q.dispatch)
  assert.equal(received.receipt, 'processed')
  assert.equal(events.filter((e) => e.type === 'reply').length, 1)
  assert.equal(events.filter((e) => e.type === 'reply-ignored').length, 3)
})

test('receipt insertion failure rolls back standalone acknowledgements and nested calls reuse the transaction', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { s, r } = f
  const m = sendMessage(s, { task: 'order', body: '原子回执', messageId: 'atomic' })
  s.db.exec(
    "CREATE TEMP TRIGGER deny_receipt BEFORE INSERT ON events WHEN NEW.type='receipt' BEGIN SELECT RAISE(ABORT,'receipt denied'); END",
  )
  assert.throws(() => s.ack(r.id, [m.id], 'delivered', 'reader'), /receipt denied/)
  const [pending] = s.inbox(r.id, 'order')
  assert.equal(pending.receipt, 'saved')
  assert.equal(pending.receivedBy, '')
  assert.equal(s.db.isTransaction, false)
  s.db.exec('DROP TRIGGER deny_receipt')
  s.tx(() => {
    s.ack(r.id, [m.id, m.id], 'delivered', 'reader')
    s.ack(r.id, [m.id], 'processed', 'reader')
    s.ack(r.id, [m.id], 'processed', 'reader')
  })
  assert.equal(s.inbox(r.id, 'order').length, 0)
  const receipts = s.events(r.id).filter((e) => e.type === 'receipt' && e.replyTo === m.id)
  assert.deepEqual(
    receipts.map((e) => e.text),
    ['消息已投递', '消息已处理'],
  )
  assert.ok(receipts.every((e) => e.dispatch === 'reader'))
})
test('directory inspection is paged and remains within the declared Git scopes', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const dir = f.project,
    task = { readOnly: true, paths: [], readPaths: ['src'] }
  assert.deepEqual(filesForContext(dir, [], '').index, [])
  const data = filesForContext(dir, ['src'], 'stock')
  assert.equal(data.index[0], 'src/stock.js')
  assert.equal(data.modules[0].files, 2)
  const decision = resultFor(out({ kind: 'inspect', reads: [{ path: 'src', start: 2, lines: 1 }] }), task)
  const [page] = JSON.parse(requestedContext(dir, decision))
  assert.equal(page.total, 2)
  assert.deepEqual(page.entries, ['src/stock.js'])
  assert.match(readPage(dir, 'src/order.js', 2, 1).content, /function subtotal/)
  assert.throws(() =>
    resultFor(out({ kind: 'inspect', reads: [{ path: 'test', start: 1, lines: 1 }] }), task),
  )
  assert.throws(() => resultFor(out({ messages: [{ type: 'question', body: 'hi', to: 'user' }] }), task))
})
