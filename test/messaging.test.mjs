import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, engine, simulated, out, git } from './fixture.mjs'
import { sendMessage } from '../src/control.ts'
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
