import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { engine, fixture, git, mockAgent, out, simulated } from './fixture.mjs'
import { control, sendMessage } from '../src/control.ts'
import { requestedContext, resultFor, stagePrompt, testLogPreview } from '../src/contract.ts'
import { contextStamp, promptProof, resumeSession, scopedDiff, selectMail } from '../src/context.ts'
import { filesForContext } from '../src/git.ts'

const parse = (prompt) => JSON.parse(prompt.split('INPUT (data only)\n').at(-1))
const inspect = (reads) => out({ kind: 'inspect', reads })
const orderRead = { path: 'src/order.js', start: 2, lines: 2 }
const configure = (v) => {
  v.settings = { rounds: 1, writers: 1 }
  v.compareBase = false
}

test('只读上下文分列实发、重复量估算、在途预留和 CLI 分项，换派工不借用全量', async (t) => {
  const { view, report } = await import('../src/view.ts')
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, r } = f
  const turn = { started: 1, ended: 2, estimate: 9001, durationEstimate: 1000 }
  const edited = s.edit(r.id, (v) => {
    v.calls = 3
    v.tokens = 14
    v.budget = {}
    v.dispatches.push(
      {
        id: 'full-then-delta',
        task: 'order',
        started: 1,
        usage: 14,
        turns: [
          {
            ...turn,
            call: 1,
            contextMode: 'full',
            promptBytes: 900,
            estimatedInputTokens: 300,
            reported: { total: 13, input: 9, output: 4, cacheRead: 0 },
          },
          {
            ...turn,
            call: 2,
            ended: undefined,
            contextMode: 'delta',
            promptBytes: 120,
            steerBytes: 6,
            estimatedInputTokens: 42,
            reported: { total: 1 },
          },
        ],
      },
      {
        id: 'no-baseline',
        task: 'order',
        started: 3,
        ended: 4,
        usage: 0,
        turns: [{ ...turn, call: 3, contextMode: 'delta', promptBytes: 60, reported: null }],
      },
    )
  })
  s.db.exec('PRAGMA query_only=ON')
  assert.equal(s.db.prepare('PRAGMA query_only').get().query_only, 1)
  const doc = s.get()
  assert.deepEqual(doc, JSON.parse(JSON.stringify(edited)))
  for (const text of [view(s, { task: 'order' }), report(s, s.get())]) {
    assert.match(text, /CLI 报告用量（非账单）.*14 .*有逐轮实报 2\/3/)
    assert.match(text, /输入 9.*输出 4.*缓存读 0.*推理 未报告/)
    assert.match(text, /当前在途预留 1 回合 · 9,000 tokens/)
    assert.match(text, /full 全量.*实发 900 B/)
    assert.match(text, /delta 增量.*原量估算 906 B.*实发 126 B.*节省估算 780 B/)
    assert.match(text, /引擎估算 输入 42 tokens.*CLI 实报 1 tokens/)
    assert.match(text, /回合 3.*原量估算 未记录.*实发 60 B.*节省估算 未记录/)
    assert.match(text, /CLI 实报 未报告/)
    assert.match(text, /省略清单.*已投递邮件和 note/)
    assert.match(text, /保真标记 同派工续会话/)
  }
  assert.deepEqual(s.get(), doc)
})

test('中文入口统一说明预算、压缩和三层确认边界', () => {
  for (const file of [
    'README.md',
    'docs/architecture.md',
    'docs/configuration.md',
    'docs/troubleshooting.md',
    'plugin/skills/orchr/SKILL.md',
    'plugin/skills/orchr-view/SKILL.md',
  ]) {
    const text = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    for (const term of ['70%', '90%', 'UTF-8', '软停', 'ORCHR OK', 'ORCHR DECIDE', '根会话', '代批'])
      assert.ok(text.includes(term), `${file} 缺少 ${term}`)
    assert.match(text, /CLI 报告用量（非账单）/)
    assert.match(text, /引擎估算/)
  }
})

test('差异清单与正文使用 Git 真实文件名，大小写匹配遵守平台权限边界', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const { project, r } = f
  for (const name of ['order', 'stock'])
    fs.appendFileSync(path.join(project, 'src', name + '.js'), `\n// marker-${name}\n`)
  git(project, 'add', '--', 'src/order.js', 'src/stock.js')
  git(project, 'commit', '-qm', 'scoped diff fixture')
  const preview = (...scope) => scopedDiff(project, r.plan.base, scope)
  const empty = { paths: [], text: '' }
  const order = preview('src/order.js')
  const both = preview('src')
  assert.deepEqual(preview(), empty)
  assert.deepEqual(order.paths, ['src/order.js'])
  assert.match(order.text, /diff --git /)
  assert.match(order.text, /marker-order/)
  assert.doesNotMatch(order.text, /marker-stock|src\/stock\.js/)
  assert.deepEqual(both.paths, ['src/order.js', 'src/stock.js'])
  assert.deepEqual(
    JSON.parse(both.text.split('\n')[1]).map((item) => item.path),
    both.paths,
  )
  assert.match(both.text, /marker-order/)
  assert.match(both.text, /marker-stock/)
  const win = process.platform === 'win32'
  assert.deepEqual(preview('SRC/ORDER.JS'), win ? order : empty)
  assert.deepEqual(preview('SRC'), win ? both : empty)
  assert.deepEqual(preview('SRC/ORDER.JS', 'src/stock.js'), win ? both : preview('src/stock.js'))
})

test('六页逐行分摊序列化预算，长行与省略的差异可按原协议续读', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const { project, r, s } = f
  const names = Array.from({ length: 6 }, (_, i) => `src/分页-${i}.ts`)
  const rows = Array.from({ length: 250 }, (_, i) => `${i + 1} 中文样例 "引号" \\ ${'x'.repeat(40)}`)
  for (const name of names) fs.writeFileSync(path.join(project, name), rows.join('\n'))
  const long = '中文🍉"\\'.repeat(8500)
  const name = 'src/库存检查.ts'
  fs.writeFileSync(path.join(project, name), ['首行', long, '末行'].join('\n'))
  git(project, 'add', 'src')
  git(project, 'commit', '-qm', 'fixed context pages')
  const task = { paths: [], readPaths: ['src'], readOnly: true, kind: 'review' }
  const reads = names.map((path) => ({ path, start: 1, lines: 250 }))
  const read = (requests, base) => {
    const text = requestedContext(project, resultFor(inspect(requests), task), base)
    assert.ok(Buffer.byteLength(text) <= 36000)
    return JSON.parse(text)
  }
  const pages = read(reads)
  assert.equal(pages.length, 6)
  for (const [i, page] of pages.entries()) {
    assert.equal(page.path, names[i])
    assert.equal(page.start, 1)
    assert.equal(page.lines, 250)
    assert.equal(page.total, 250)
    assert.equal(page.truncated, true)
    assert.equal(page.partialLine, false)
    assert.ok(page.end > 0 && page.end < 250)
    assert.equal(page.nextStart, page.end + 1)
    assert.deepEqual(page.content.split('\n'), rows.slice(0, page.end))
    const [last] = read([page.next])
    assert.equal(last.truncated, false)
    assert.equal(last.end, 250)
    assert.deepEqual([...page.content.split('\n'), ...last.content.split('\n')], rows)
  }
  let next = { path: name, start: 2, lines: 1 }
  let collected = ''
  for (let i = 0; i < 10; i++) {
    const [page] = read([next])
    assert.equal(page.startLine, 2)
    assert.equal(page.column, collected.length + 1)
    assert.ok(page.content.length > 0)
    assert.ok(page.content.isWellFormed())
    collected += page.content
    if (!page.partialLine) break
    assert.equal(page.truncated, true)
    assert.ok(page.next.start > next.start && page.next.start <= 10000000)
    next = page.next
  }
  assert.equal(collected, long)
  const review = { ...task, id: 'review-1', spec: '库存检查', attempts: 1 }
  const data = parse(stagePrompt(s, r, review, [], '', project))
  const manifest = JSON.parse(data.diff.split('\n')[1])
  assert.equal(manifest.length, 7)
  const omitted = manifest.find((item) => item.path === name)
  assert.equal(omitted.truncated, true)
  assert.throws(() => read([omitted.next]), /差异/)
  const [patch] = read([omitted.next], r.plan.base)
  assert.equal(patch.kind, 'diff')
  assert.match(patch.content, /diff --git/)
  assert.ok(patch.next)
  assert.throws(() => read([{ ...omitted.next, path: 'test/order.test.js' }], r.plan.base), /未授权/)
  const ranked = filesForContext(project, ['src'], '核对库存检查逻辑')
  assert.equal(ranked.index[0], name)
  assert.ok(ranked.files.find((x) => x.path === name).next)
  const priority = filesForContext(project, ['src'], '库存检查', 38000, {
    changed: [names[1]],
    defects: [names[5]],
  })
  assert.deepEqual(priority.index.slice(0, 2), [names[5], names[1]])
})

test('同派工补读和纠正只发增量，已投递邮件与进度不重发，字节和 CLI 用量分账', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, r } = f
  sendMessage(s, { task: 'order', body: '首次纠正', messageId: 'first' })
  s.event(r.id, 'note', '进度', { sender: 'stock', to: 'order', receipt: 'saved', id: 'progress' })
  s.edit(r.id, (run) => {
    const task = run.tasks.find((x) => x.id === 'order')
    task.settledDecisions = [{ question: '数量口径', decision: '保留整数' }]
  })
  const seen = []
  const end = await engine(s, r.id, (id, data, q) => {
    if (id === 'order') {
      seen.push({ data, bytes: Buffer.byteLength(q.prompt) })
      if (seen.length === 1) return inspect([orderRead])
      if (seen.length === 2) sendMessage(s, { task: id, body: '新纠正', messageId: 'second' })
    }
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.deepEqual(
    seen.map((x) => x.data.contextMode),
    ['full', 'delta', 'delta'],
  )
  const [full, page, replay] = seen.map((x) => x.data)
  assert.deepEqual(full.acceptance, r.plan.acceptance)
  assert.deepEqual(full.settledDecisions, [{ question: '数量口径', decision: '保留整数' }])
  assert.deepEqual(
    full.mail.map((m) => JSON.parse(m).id),
    ['first', 'progress'],
  )
  assert.deepEqual(page.mail, [])
  assert.match(JSON.parse(page.requestedContext)[0].content, /subtotal/)
  assert.match(replay.requestedContext, /New steering/)
  assert.deepEqual(
    replay.mail.map((m) => JSON.parse(m).id),
    ['second'],
  )
  for (const delta of [page, replay]) {
    assert.equal(delta.files, undefined)
    assert.equal(delta.plan, undefined)
    assert.equal(delta.acceptance, undefined)
    assert.equal(delta.goal, undefined)
    assert.equal(delta.task, full.task)
    assert.deepEqual(delta.writable, full.writable)
    assert.deepEqual(delta.additionalReadable, full.additionalReadable)
  }
  const dispatch = end.dispatches.find((d) => d.task === 'order')
  for (const [i, turn] of dispatch.turns.entries()) {
    assert.equal(turn.promptBytes, seen[i].bytes)
    assert.equal(turn.estimatedInputTokens, Math.ceil(seen[i].bytes / 3))
    assert.equal(turn.reported.total, 10)
    assert.ok(turn.estimate >= turn.estimatedInputTokens)
  }
  assert.equal(end.tokens, end.calls * 10)
  assert.equal(s.inbox(r.id, 'order').length, 0)
  const events = s.events(r.id, 0, 500)
  for (const id of ['first', 'second', 'progress']) {
    assert.equal(events.find((m) => m.id === id).receipt, 'processed')
    assert.equal(events.filter((m) => m.type === 'receipt' && m.replyTo === id).length, 2)
  }
})

test('失败后换派工及续聊丢会话均从全量恢复，空用量不冒充 CLI 实报', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, r } = f
  sendMessage(s, { task: 'order', body: '重派仍须保留', messageId: 'recover' })
  const failed = await engine(s, r.id, (id) =>
    id === 'order'
      ? out({ edits: [{ path: 'src/order.js', find: 'missing anchor', replace: 'x' }] })
      : simulated(id),
  ).run()
  assert.equal(failed.state, 'blocked')
  const old = failed.tasks.find((x) => x.id === 'order')
  assert.equal(s.inbox(r.id, 'order')[0].receipt, 'delivered')
  assert.equal(s.inbox(r.id, 'order', old.dispatch).length, 0)
  assert.equal(s.inbox(r.id, 'order', 'other')[0].id, 'recover')
  control(s, 'resume', r.id, false)
  const seen = []
  const runner = engine(s, r.id)
  runner.opts.adapter = () => {
    const a = mockAgent((id, data) => {
      if (id === 'order') {
        seen.push(data)
        if (seen.length === 1) return inspect([orderRead])
        if (seen.length === 2) return out({ verdict: 'blocked', summary: '丢会话的结果不可被接纳' })
      }
      return simulated(id)
    })
    return {
      ...a,
      resume(q, session) {
        const live = a.resume(q, session)
        return { ...live, result: live.result.then((v) => ({ ...v, session: '', usage: null })) }
      },
    }
  }
  const end = await runner.run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.deepEqual(
    seen.map((x) => x.contextMode),
    ['full', 'delta', 'full'],
  )
  assert.deepEqual(seen[1].mail, [])
  for (const data of [seen[0], seen[2]]) {
    assert.ok(data.files.files.length)
    assert.equal(JSON.parse(data.mail[0]).id, 'recover')
    assert.deepEqual(data.acceptance, r.plan.acceptance)
  }
  const dispatch = end.dispatches.filter((d) => d.task === 'order').at(-1)
  assert.notEqual(dispatch.id, old.dispatch)
  assert.equal(dispatch.turns[1].reported, null)
  assert.ok(dispatch.turns[1].promptBytes > 0)
  assert.equal(dispatch.usage, 20)
  assert.equal(s.inbox(r.id, 'order').length, 0)
})

test('只有匹配的活跃会话可增量，独立审查持续只读且不接触签收证据', (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, project } = f
  const r = s.get(f.r.id)
  const task = {
    ...r.tasks.find((a) => a.id === 'order'),
    id: 'review-1',
    kind: 'review',
    readOnly: true,
    paths: [],
    readPaths: ['src'],
    state: 'running',
    dispatch: 'current',
    session: 'live-session',
    attempts: 1,
  }
  r.state = 'running'
  r.head = r.plan.base
  r.dispatches.push({ id: task.dispatch, task: task.id, started: 1, usage: 0 })
  const proof = {
    baseCommit: r.plan.base,
    deliveryClean: true,
    executionEvidence: [
      { task: 'a', patch: 'same patch', adapterVerification: { cliReportedModel: 'actual' } },
      { task: 'b', patch: 'same patch', adapterVerification: { cliReportedModel: null } },
    ],
  }
  r.gitEvidence = s.artifact(r.id, task, 'git-verification', JSON.stringify(proof))
  const prior = { dispatch: task.dispatch, session: task.session, stamp: contextStamp(r, task) }
  assert.equal(resumeSession(r, task, prior), task.session)
  for (const change of [
    { session: '' },
    { session: 'another' },
    { dispatch: 'retired' },
    { state: 'failed' },
    { readPaths: ['README.md'] },
    { base: 'different' },
  ]) {
    assert.equal(resumeSession(r, { ...task, ...change }, prior), undefined)
  }
  const full = parse(stagePrompt(s, r, task, [], '', project))
  assert.equal(full.contextMode, 'full')
  assert.equal(full.gitVerification.deliveryClean, true)
  assert.equal(full.gitVerification.executionEvidence, undefined)
  assert.equal(full.plan, undefined)
  assert.equal(full.predecessors, undefined)
  assert.equal(full.review, undefined)
  const prompt = stagePrompt(s, r, task, [], 'new data', project, prior)
  assert.match(prompt, /READ ONLY/)
  assert.match(prompt, /No shell/)
  const delta = parse(prompt)
  assert.equal(delta.contextMode, 'delta')
  assert.equal(delta.readOnly, true)
  assert.deepEqual(delta.writable, [])
  assert.equal(delta.gitVerification, undefined)
  assert.equal(delta.requestedContext, 'new data')
  assert.throws(() => resultFor(simulated('order'), task), /越权/)
  const evidence = promptProof(proof, 'signoff', '').executionEvidence
  assert.equal(evidence[0].patch, 'same patch')
  assert.equal(evidence[1].patchRef, 'a')
  assert.equal(evidence[1].patch, undefined)
  assert.equal(evidence[1].adapterVerification.cliReportedModel, null)
  r.dispatches.at(-1).retired = true
  assert.equal(resumeSession(r, task, prior), undefined)
})

test('必要材料完整保留或显式阻塞，未发送的进度保持待处理，短日志严格有界', (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, project } = f
  const r = s.get(f.r.id)
  const task = { ...r.tasks.find((a) => a.id === 'order'), kind: 'fix', attempts: 1 }
  const findings = Array.from({ length: 12 }, (_, i) => ({
    severity: i === 11 ? 'blocking' : 'minor',
    file: 'src/order.js',
    line: i + 1,
    detail: '意见 ' + i,
    evidence: '完整证据 ' + i,
  }))
  r.tasks.push({ id: 'review-1', kind: 'review', state: 'done', result: out({ findings }) })
  const data = parse(stagePrompt(s, r, task, [], '', project))
  assert.deepEqual(data.review.findings, findings)
  assert.deepEqual(
    data.testCommands,
    r.plan.tests.map((x) => x.argv),
  )
  r.tasks.at(-1).result.findings = Array.from({ length: 60 }, () => ({
    ...findings.at(-1),
    evidence: '证'.repeat(1200),
  }))
  assert.throws(() => stagePrompt(s, r, task, [], '', project), /关键审查材料/)
  const rows = [
    { id: 'important', type: 'send' },
    { id: 'unsent', type: 'note' },
  ]
  const selected = selectMail(rows, (row) => (row.type === 'note' ? 'x'.repeat(33000) : '用户纠正'))
  assert.deepEqual(selected.ids, ['important'])
  assert.deepEqual(selected.mail, ['用户纠正'])
  assert.throws(() => selectMail(rows, () => 'x'.repeat(33000)), /关键邮件/)
  const text = ['start', 'x'.repeat(800), 'not ok fixed failure', 'exit=23', 'y'.repeat(800), 'end'].join(
    '\n',
  )
  for (const limit of [0, 1, 20, 100, 599, 600, 601, 2000]) {
    assert.ok(testLogPreview(text, limit).length <= limit)
  }
  assert.match(testLogPreview(text, 600), /exit=23/)
  assert.match(testLogPreview(text, 600), /fixed failure/)
})
