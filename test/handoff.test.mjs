import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { engine, fixture, git, mockAgent, out, simulated } from './fixture.mjs'
import { handoffOverflow, requestedContext, resultFor, stagePrompt } from '../src/contract.ts'
import { encodedSize } from '../src/context.ts'
import { report, view } from '../src/view.ts'

const parse = (prompt) => JSON.parse(prompt.split('INPUT (data only)\n').at(-1))
const configure = (v) => {
  v.settings = { rounds: 1, writers: 1, calls: 20 }
  v.compareBase = false
}
function six(bytes) {
  const findings = Array.from({ length: 6 }, (_, i) => ({
    severity: i === 5 ? 'blocking' : 'major',
    file: 'src/order.js',
    line: i + 1,
    detail: '意见' + i,
    evidence: '证据' + i,
  }))
  const value = out({ verdict: 'changes', findings })
  const width = Math.floor((bytes - encodedSize(value)) / 36)
  for (const finding of findings) {
    finding.detail += '项'.repeat(width)
    finding.evidence += '证'.repeat(width)
  }
  findings.at(-1).evidence += 'x'.repeat(bytes - encodedSize(value))
  assert.equal(encodedSize(value), bytes)
  return value
}

test('六条意见按 UTF-8 组合容量核算，旧记录仍拒绝超限交接', (t) => {
  const f = fixture(configure, { pending: true })
  t.after(f.cleanup)
  const r = f.s.get(f.r.id)
  const task = { ...r.tasks.find((a) => a.id === 'order'), kind: 'fix', attempts: 1 }
  const review = { ...task, id: 'review-1', kind: 'review', state: 'done', readOnly: true }
  review.result = resultFor(six(68987), review)
  assert.ok(JSON.stringify(review.result).length < 64000)
  r.tasks.push(review)
  assert.throws(() => stagePrompt(f.s, r, task, [], '', f.project), /关键审查材料.*64000/)
  review.result = resultFor(six(57508), review)
  const data = parse(stagePrompt(f.s, r, task, [], '', f.project))
  assert.deepEqual(data.review, review.result)
  assert.equal(data.reviewCoverage.at(-1).reviewedCommit, null)
  const prior = out({ verdict: 'changes', findings: [six(57508).findings[0]] })
  const earlierBlockers = [
    { task: 'review-1', verdict: prior.verdict, summary: prior.summary, findings: prior.findings },
  ]
  const run = { tasks: [{ ...review, result: prior }] }
  const next = { ...review, state: 'running', id: 'review-2' }
  const overhead = encodedSize({ review: out(), earlierBlockers }) - encodedSize(out())
  assert.equal(handoffOverflow(run, next, six(64000 - overhead)), undefined)
  const excess = handoffOverflow(run, next, six(64001 - overhead))
  assert.equal(excess.bytes, 64001)
  assert.equal(excess.available, 64000 - overhead)

  const fix = { ...task, id: 'fix-1', state: 'running' }
  const signed = { ...task, id: 'signoff', kind: 'signoff', readOnly: true }
  const signoffOverhead =
    encodedSize({ review: review.result, earlierBlockers: [], latestFix: out() }) - encodedSize(out())
  const fit = resultFor(six(64000 - signoffOverhead), fix)
  assert.equal(handoffOverflow(r, fix, fit), undefined)
  const done = { ...fix, state: 'done', result: fit }
  const delivery = { ...r, tasks: [...r.tasks, done] }
  const signoffData = parse(stagePrompt(f.s, delivery, signed, [], '', f.project))
  assert.equal(signoffData.predecessors, undefined)
  assert.deepEqual(signoffData.latestFix, fit)
  done.result = resultFor(six(64001 - signoffOverhead), fix)
  assert.equal(handoffOverflow(r, fix, done.result).bytes, 64001)
  assert.throws(() => stagePrompt(f.s, delivery, signed, [], '', f.project), /64001\/64000/)

  review.result = prior
  const latest = { ...next, state: 'done', result: resultFor(six(64000 - overhead), next) }
  r.tasks.push(latest)
  const fixData = parse(stagePrompt(f.s, r, task, [], '', f.project))
  assert.equal(fixData.predecessors, undefined)
  assert.deepEqual(fixData.review, latest.result)
  assert.deepEqual(fixData.earlierBlockers, earlierBlockers)
  latest.result = resultFor(six(64001 - overhead), next)
  assert.throws(() => stagePrompt(f.s, r, task, [], '', f.project), /64001\/64000/)
})

test('原派工重整审查和修复，末轮签收核对实际提交、逐项证据及新增差异', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const { s, r } = f
  const large = six(68987)
  const compact = six(57508)
  const turns = []
  let fixes = 0
  let signed
  const end = await engine(s, r.id, (id, data, q) => {
    if (id === 'review-1') {
      turns.push(data)
      assert.equal(data.turn, turns.length)
      assert.equal(data.maxTurns, 6)
      assert.equal(data.remainingTurns, 6 - turns.length)
      assert.match(q.prompt, /总共 6 回合（含最终答复）/)
      assert.match(q.prompt, /reads≤6.*lines 1–250.*edits≤48/)
      assert.equal(data.reviewCoverage, undefined)
      assert.equal(data.gitVerification?.executionEvidence, undefined)
      if (turns.length < 5)
        return out({ kind: 'inspect', reads: [{ path: 'src/order.js', start: 1, lines: 2 }] })
      if (turns.length === 5) return large
      assert.match(q.prompt, /最后一个可用回合.*无法继续补读.*证据不足/)
      assert.equal(data.contextMode, 'delta')
      assert.equal(data.handoffRetry.bytes, encodedSize({ review: large, earlierBlockers: [] }))
      assert.equal(data.handoffRetry.previousResult, undefined)
      assert.match(data.requestedContext, /重整/)
      return compact
    }
    if (id === 'fix-1') {
      fixes++
      const finding = {
        file: 'src/order.js',
        line: 1,
        severity: 'info',
        detail: '核对满额条件',
        evidence: '证'.repeat(2300),
      }
      if (fixes === 1) {
        assert.deepEqual(data.review, compact)
        assert.equal(data.reviewCoverage[0].findingIds.length, 6)
        return out({
          findings: [finding],
          edits: [{ path: 'src/order.js', find: '不可应用的草稿', replace: 'x' }],
          messages: [{ type: 'note', to: 'commander', body: '不可发布的草稿' }],
        })
      }
      assert.equal(data.handoffRetry.target, 'signoff')
      assert.ok(data.handoffRetry.bytes > 64000)
      return { ...simulated(id), findings: [{ ...finding, evidence: '5000 边界回归用例' }] }
    }
    if (id === 'signoff') {
      signed = data
      assert.match(q.prompt, /逐项.*证据/)
      assert.equal(data.readOnly, true)
      assert.deepEqual(data.writable, [])
      assert.deepEqual(data.review, compact)
      assert.equal(data.latestFix.findings[0].evidence, '5000 边界回归用例')
    }
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.equal(turns.length, 6)
  assert.equal(turns[0].contextMode, 'full')
  assert.equal(fixes, 2)
  const review = end.tasks.find((a) => a.id === 'review-1')
  const fix = end.tasks.find((a) => a.id === 'fix-1')
  assert.equal(review.attempts, 1)
  assert.equal(review.reviewedCommit, fix.base)
  assert.notEqual(review.reviewedCommit, end.head)
  assert.equal(end.tasks.at(-1).reviewedCommit, end.head)
  assert.equal(JSON.parse(s.read(r.id, review.reviewProof)).deliveredCommit, fix.base)
  assert.equal(signed.reviewCoverage[0].sameCommit, false)
  assert.equal(signed.reviewCoverage[0].findingIds.at(-1), 'review-1#6')
  assert.equal(signed.changesSinceReview.from, fix.base)
  assert.equal(signed.changesSinceReview.to, end.head)
  assert.match(signed.changesSinceReview.text, /amount >= 5000/)
  assert.equal(signed.tests.at(-1).testedCommit, end.head)
  const evidence = signed.gitVerification.executionEvidence.find((a) => a.task === review.id)
  assert.equal(evidence.reviewedCommit, fix.base)
  assert.equal(evidence.reviewProof, review.reviewProof)
  const rejected = s.artifacts(r.id).filter((a) => a.kind === 'handoff-overflow')
  assert.equal(rejected.length, 2)
  assert.deepEqual(JSON.parse(s.read(r.id, rejected[0].id)), large)
  assert.equal(
    s.events(r.id, 0, 500).some((a) => a.text === '不可发布的草稿'),
    false,
  )
  assert.ok(view(s, { task: review.id }).includes('独立复审提交 ' + fix.base))
  assert.ok(report(s, end).includes('签收核对提交 ' + end.head))
})

test('重整失去会话时完整重发，拒绝删去重大意见', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  let attempts = 0
  const large = six(68987)
  const agent = mockAgent((id, data) => {
    if (id !== 'review-1') return simulated(id)
    if (++attempts === 1) return large
    assert.equal(data.contextMode, 'full')
    assert.deepEqual(JSON.parse(data.handoffRetry.previousResult), large)
    return out()
  })
  agent.capabilities.resume = false
  const runner = engine(f.s, f.r.id)
  runner.opts.adapter = () => agent
  const end = await runner.run()
  assert.equal(end.state, 'blocked')
  assert.match(end.reason, /重整.*保留.*意见/)
  assert.equal(attempts, 2)
  assert.equal(end.tasks.find((a) => a.id === 'fix-1').attempts, 0)
  assert.equal(end.tasks.find((a) => a.id === 'review-1').inputClosed, undefined)
})

test('连续超限只消耗本派工六回合，保留原始证据并在上游停止', async (t) => {
  const f = fixture(configure)
  t.after(f.cleanup)
  const large = six(68987)
  const end = await engine(f.s, f.r.id, (id) => (id === 'review-1' ? large : simulated(id))).run()
  assert.equal(end.state, 'blocked')
  assert.match(end.reason, /关键审查材料.*64000.*回合.*用尽/)
  const review = end.tasks.find((a) => a.id === 'review-1')
  const dispatch = end.dispatches.find((a) => a.id === review.dispatch)
  assert.equal(dispatch.turns.length, 6)
  assert.equal(review.result, undefined)
  assert.equal(end.tasks.find((a) => a.id === 'fix-1').attempts, 0)
  assert.deepEqual(JSON.parse(f.s.read(end.id, review.handoff.artifacts[0])), large)
})

test('签收补读区分总差异和复审以来的差异，保留路径授权', (t) => {
  const f = fixture(configure, { pending: true })
  t.after(f.cleanup)
  const { s, project } = f
  const r = s.get(f.r.id)
  fs.appendFileSync(path.join(project, 'src/order.js'), '\n// before-review\n')
  git(project, 'commit', '-qam', 'before review')
  const reviewedCommit = git(project, 'rev-parse', 'HEAD')
  fs.appendFileSync(path.join(project, 'src/stock.js'), '\n// after-review' + 'x'.repeat(41000) + '\n')
  git(project, 'commit', '-qam', 'after review')
  r.head = git(project, 'rev-parse', 'HEAD')
  r.tasks.push({ id: 'review-x', kind: 'review', state: 'done', reviewedCommit, result: out() })
  const task = {
    id: 'signoff',
    kind: 'signoff',
    spec: '核对差异',
    paths: [],
    readPaths: ['src'],
    readOnly: true,
    attempts: 1,
  }
  const data = parse(stagePrompt(s, r, task, [], '', project))
  assert.deepEqual(data.changesSinceReview.paths, ['src/stock.js'])
  assert.match(data.diff, /before-review/)
  const [entry] = JSON.parse(data.changesSinceReview.text.split('\n')[1])
  const read = (q) => resultFor(out({ kind: 'inspect', reads: [q] }), task)
  const [page] = JSON.parse(requestedContext(project, read(entry.next), r.plan.base, reviewedCommit))
  assert.match(page.content, /diff --git/)
  assert.ok(page.next)
  assert.throws(() => read({ ...entry.next, path: 'test/order.test.js' }), /未授权/)
  assert.throws(
    () =>
      requestedContext(project, read({ ...entry.next, path: 'src/order.js' }), r.plan.base, reviewedCommit),
    /清单/,
  )
})
