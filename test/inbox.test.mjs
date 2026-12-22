import { test } from 'node:test'
import assert from 'node:assert/strict'
import { engine, fixture, mockAgent, out, simulated } from './fixture.mjs'
import { control, sendMessage } from '../src/control.ts'

const configure = (v) => {
  v.settings = { rounds: 1, writers: 1 }
  v.compareBase = false
}
function queue(s, task = 'order', count = 4) {
  const mail = Array.from({ length: count }, (_, i) => {
    const m = sendMessage(s, {
      task,
      messageId: 'msg' + i,
      body: '甲乙丙丁'[i % 4].repeat(2965),
    })
    return JSON.stringify({ id: m.id, from: m.sender, body: m.text, type: m.type, replyTo: m.replyTo })
  })
  if (count === 4) assert.equal(Buffer.byteLength(JSON.stringify(mail)), 35929)
  return mail
}

test('普通补充不代答同伴问题，多问仍须指定原问，用户单问兼容原入口', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { s, r } = f
  const ask = (to) =>
    s.event(r.id, 'question', '库存边界？', {
      task: 'order',
      sender: 'order',
      dispatch: 'original',
      to,
      receipt: 'saved',
    })
  const peer = ask('stock')
  const input = { task: 'order', messageId: 'addition', body: '补充测试要求' }
  const addition = sendMessage(s, input)
  assert.equal(addition.type, 'send')
  assert.equal(addition.replyTo, '')
  assert.equal(sendMessage(s, input).seq, addition.seq)
  assert.equal(s.question(r.id, peer.id).receipt, 'saved')
  assert.equal(s.hasPendingReply(r.id, 'order'), false)
  const user = ask('user')
  assert.throws(() => sendMessage(s, { task: 'order', body: '不明确' }), /replyTo/)
  const explicit = { task: 'order', replyTo: peer.id, body: '采用等号', messageId: 'explicit' }
  const answer = sendMessage(s, explicit)
  assert.equal(answer.replyTo, peer.id)
  assert.equal(sendMessage(s, explicit).id, answer.id)
  assert.equal(sendMessage(s, { task: 'order', body: '可以' }).replyTo, user.id)
  assert.equal(s.questions(r.id, 'order').length, 0)
  assert.equal(s.events(r.id).filter((e) => e.type === 'reply').length, 2)
})

test('同伴提问后暂停，恢复保留原问并等待同伴答复才重新派发提问者', async (t) => {
  const f = fixture((v) => {
    v.settings = { rounds: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  const paused = await engine(s, r.id, async (id) => {
    if (id === 'order')
      return out({
        kind: 'question',
        messages: [{ type: 'question', to: 'stock', body: '是否允许等于库存？' }],
      })
    if (id === 'stock') {
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(s.questions(r.id, 'order').length, 1)
      control(s, 'pause', r.id, false)
    }
    return simulated(id)
  }).run()
  assert.equal(paused.state, 'paused', paused.reason)
  const [q] = s.questions(r.id, 'order')
  assert.equal(q.recipient, 'stock')
  assert.equal(q.receipt, 'saved')
  const extra = sendMessage(s, { task: 'order', body: '另补边界测试' })
  assert.equal(extra.type, 'send')
  const stock = (run) => run.tasks.find((x) => x.id === 'stock')
  const dependencies = stock(paused).dependsOn
  s.edit(r.id, (run) => {
    stock(run).dependsOn = ['order']
  })
  assert.throws(() => control(s, 'resume', r.id, false), /请先/)
  s.edit(r.id, (run) => {
    stock(run).dependsOn = dependencies
    stock(run).inputClosed = true
  })
  assert.throws(() => control(s, 'resume', r.id, false), /请先/)
  s.edit(r.id, (run) => {
    delete stock(run).inputClosed
  })
  const resumed = control(s, 'resume', r.id, false)
  assert.equal(stock(resumed).state, 'queued')
  assert.equal(resumed.tasks.find((x) => x.id === 'order').state, 'blocked')
  assert.equal(s.questions(r.id, 'order')[0].id, q.id)
  const seen = []
  const end = await engine(s, r.id, (id, data) => {
    const mail = data.mail.map((m) => JSON.parse(m))
    if (id === 'stock') {
      seen.push(id)
      assert.equal(mail.find((m) => m.id === q.id).body, q.text)
      return { ...simulated(id), messages: [{ type: 'reply', to: 'order', body: '允许等于' }] }
    }
    if (id === 'order') {
      seen.push(id)
      assert.ok(mail.some((m) => m.id === extra.id && m.type === 'send'))
      const reply = mail.find((m) => m.type === 'reply')
      assert.equal(reply.from, 'stock')
      assert.equal(reply.replyTo, q.id)
      assert.equal(reply.question.body, q.text)
    }
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.deepEqual(seen, ['stock', 'order'])
  assert.equal(s.question(r.id, q.id).receipt, 'processed')
  assert.equal(s.events(r.id, 0, 500).filter((e) => e.type === 'question').length, 1)
  assert.equal(s.inbox(r.id, 'order').length, 0)
})

for (const reset of [false, true]) {
  test(`35929 字节关键输入分批交付，失效重发=${reset}`, async (t) => {
    const f = fixture(configure)
    t.after(f.cleanup)
    const { s, r } = f
    const expected = queue(s)
    const seen = []
    const runner = engine(s, r.id)
    runner.opts.adapter = () => {
      const agent = mockAgent((id, data) => {
        if (id !== 'order') return simulated(id)
        seen.push(data)
        assert.ok(Buffer.byteLength(JSON.stringify(data.mail)) <= 32000)
        assert.equal(s.inbox(r.id, id).length, 4)
        if (data.contextMode === 'full') {
          assert.deepEqual(data.acceptance, r.plan.acceptance)
          return out({
            edits: [{ path: 'src/order.js', find: '不可应用的首批结果', replace: '错误' }],
          })
        }
        return simulated(id)
      })
      return {
        ...agent,
        resume(q, session) {
          const live = agent.resume(q, session)
          return {
            ...live,
            result: live.result.then((v) =>
              reset && seen.length === 2 ? { ...v, session: 'different-session' } : v,
            ),
          }
        },
      }
    }
    const end = await runner.run()
    assert.equal(end.state, 'delivered', end.reason)
    assert.deepEqual(
      seen.map((x) => x.contextMode),
      reset ? ['full', 'delta', 'full', 'delta'] : ['full', 'delta'],
    )
    assert.deepEqual(
      seen.flatMap((x) => x.mail),
      reset ? [...expected, ...expected] : expected,
    )
    assert.equal(s.inbox(r.id, 'order').length, 0)
    const events = s.events(r.id, 0, 500)
    for (const item of expected) {
      const { id } = JSON.parse(item)
      assert.equal(events.find((m) => m.id === id).receipt, 'processed')
      assert.deepEqual(
        events.filter((e) => e.type === 'receipt' && e.replyTo === id).map((e) => e.text),
        ['消息已投递', '消息已处理'],
      )
    }
  })
}

test('六轮不足时保留已投递和未读输入，不提交首批补丁', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, r } = f
  const expected = queue(s, 'order', 19)
  const seen = []
  const end = await engine(s, r.id, (id, data) => {
    assert.equal(id, 'order')
    seen.push(...data.mail)
    return simulated(id)
  }).run()
  assert.equal(end.state, 'blocked')
  assert.match(end.reason, /轮次达到上限.*保留/)
  assert.equal(end.calls, 6)
  assert.deepEqual(seen, expected.slice(0, 18))
  const pending = s.inbox(r.id, 'order')
  assert.equal(pending.length, 19)
  assert.equal(pending.filter((m) => m.receipt === 'delivered').length, 18)
  assert.equal(pending.at(-1).receipt, 'saved')
  assert.equal(end.tasks.find((x) => x.id === 'order').commit, undefined)
  assert.equal(
    end.dispatches.some((d) => d.write),
    false,
  )
})

test('无续聊能力时明确阻塞，保留全部关键输入', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, r } = f
  queue(s)
  const runner = engine(s, r.id)
  runner.opts.adapter = () => {
    const agent = mockAgent(simulated)
    return { ...agent, capabilities: { ...agent.capabilities, resume: false } }
  }
  const end = await runner.run()
  assert.equal(end.state, 'blocked')
  assert.match(end.reason, /续聊.*保留/)
  assert.equal(end.calls, 0)
  assert.equal(s.savedInputs(r.id, 'order').length, 4)
})

test('签收期间新增的关键队列全部读完后才允许交付', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, r } = f
  const seen = []
  let expected
  const end = await engine(s, r.id, (id, data) => {
    if (id === 'signoff') {
      seen.push(data.mail)
      if (seen.length === 1) expected = queue(s, id)
      else assert.equal(s.inbox(r.id, id).length, 4)
    }
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.deepEqual(seen, [[], expected.slice(0, 3), expected.slice(3)])
  assert.equal(s.inbox(r.id, 'signoff').length, 0)
})
