import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orche-evidence-')))
after(() => fs.rmSync(dir, { recursive: true, force: true }))
process.env.PLUGIN_DATA = path.join(dir, 'private')
process.env.PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url))
const { Engine } = await import('../src/engine.ts')
const { executionEvidence, stagePrompt } = await import('../src/contract.ts')
const { reviewCycle } = await import('../src/plan.ts')
const { hash } = await import('../src/common.ts')

const project = path.join(dir, 'project')
const tree = path.join(dir, 'delivery')
fs.mkdirSync(project)
const git = (...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=' + path.join(dir, 'disabled-hooks'),
      '-c',
      'user.name=Evidence Test',
      '-c',
      'user.email=test@orche.invalid',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd: project, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim()
git('init', '-q', '-b', 'main')
git('config', 'core.autocrlf', 'false')
fs.writeFileSync(path.join(project, 'value.js'), 'export const value = 1\n')
git('add', 'value.js')
git('commit', '-qm', 'seed')
const base = git('rev-parse', 'HEAD')
git('worktree', 'add', '-q', '-b', 'delivery', tree, base)
fs.writeFileSync(path.join(tree, 'value.js'), 'export const value = 42\n')
git('-C', tree, 'commit', '-qam', 'repair')
const head = git('-C', tree, 'rev-parse', 'HEAD')

const result = (verdict = 'pass', severity) => ({
  kind: 'result',
  verdict,
  summary: 'review result',
  findings: severity ? [{ severity, detail: 'finding' }] : [],
  edits: [],
  reads: [],
  messages: [],
})
function scenario(rounds = 1) {
  const plan = {
    project,
    base,
    delivery: 'delivery',
    goal: 'check value',
    acceptance: ['value is correct'],
    tasks: [{ id: 'work', title: 'work', paths: ['value.js'], readPaths: [] }],
    tests: Array.from({ length: 5 }, (_, i) => ({ argv: ['node', '--test', `case-${i}.mjs`] })),
    settings: { rounds, roles: { reviewer: 'codex', finalizer: 'codex' }, calls: 5, minutes: 5, tokens: 1000 },
    providers: {
      codex: {
        agent: 'codex',
        source: 'demo · https://private.invalid',
        version: 'approved-only',
        signature: 'approved-digest',
        model: 'resolved-model',
      },
    },
  }
  const digest = hash(JSON.stringify(plan))
  const r = {
    id: 'run',
    state: 'running',
    plan,
    hash: digest,
    approved: { digest },
    owner: { nonce: 'lease', pid: process.pid },
    tree,
    head,
    tasks: [],
    dispatches: [],
    elapsed: 0,
    calls: 0,
    tokens: 0,
  }
  reviewCycle(r, 1, 'test')
  const [review, fix, verify] = r.tasks
  for (const task of r.tasks) task.state = 'done'
  review.result = result()
  Object.assign(fix, { result: result(), base: head, commit: head })
  Object.assign(verify, { passed: true, testedCommit: head })
  const store = {
    dir,
    get: () => r,
    owned(_id, _lease, change) {
      change(r)
      return r
    },
    event() {},
    checkpoint() {},
    artifact: () => 'proof',
    inbox: () => [],
    ack() {},
    hasNewInput: () => false,
  }
  const engine = new Engine(store, r.id, 'lease')
  const advance = () => engine.advance(r)
  const sign = () => {
    advance()
    const task = r.tasks.at(-1)
    assert.equal(task.kind, 'signoff')
    Object.assign(task, { state: 'done', result: result() })
  }
  return { r, review, fix, verify, store, engine, advance, sign }
}

for (const issue of ['major', 'blocking', 'changes']) {
  test(`final review blocks ${issue} without a repair commit`, () => {
    for (const commit of [head, undefined]) {
      const { r, review, fix, verify, advance } = scenario()
      review.result = issue === 'changes' ? result('changes') : result('pass', issue)
      fix.commit = commit
      assert.throws(advance, /质量检查未通过.*独立审查.*修复提交/)
      assert.equal(r.tasks.at(-1), verify)
      assert.equal(r.tasks.length, 3)
    }
  })
}
test('a remaining review round is used once', () => {
  const { r, review, advance } = scenario(2)
  review.result = result('changes')
  advance()
  assert.deepEqual(r.tasks.slice(3).map((t) => t.id), ['review-2', 'fix-2', 'verify-2'])
  const [second, fix, verify] = r.tasks.slice(3)
  Object.assign(second, { state: 'done', result: result('pass', 'major') })
  Object.assign(fix, { state: 'done', result: result(), base: head, commit: head })
  Object.assign(verify, { state: 'done', passed: true, testedCommit: head })
  assert.throws(advance, /修复提交/)
  assert.equal(r.tasks.length, 6)
})
test('a committed repair and an informational review can each deliver the verified HEAD', () => {
  for (const repaired of [false, true]) {
    const { r, review, fix, sign, advance } = scenario()
    review.result = repaired ? result('changes', 'major') : result('pass', 'info')
    if (repaired) Object.assign(fix, { base, commit: head, merged: head })
    sign()
    advance()
    assert.equal(r.state, 'delivered')
    assert.equal(r.head, head)
  }
})
test('signoff requires a completed, passing verification bound to HEAD at both transitions', () => {
  for (const invalid of [
    { testedCommit: undefined },
    { testedCommit: '' },
    { testedCommit: base },
    { passed: false },
  ]) {
    const before = scenario()
    Object.assign(before.verify, invalid)
    assert.throws(before.advance, /当前交付提交的回归验证/)
    const after = scenario()
    after.sign()
    Object.assign(after.verify, invalid)
    assert.throws(after.advance, /当前交付提交的回归验证/)
    assert.equal(after.r.state, 'running')
  }
  const resumed = scenario()
  resumed.sign()
  resumed.review.result = result('changes')
  assert.throws(resumed.advance, /修复提交/)
})

test('five command outcomes and bounded failure excerpts survive review and signoff', async () => {
  const { r, verify, review, store, engine, sign } = scenario()
  const logs = new Map()
  const legacy = r.plan.tests.map(({ argv }, i) => {
    const id = 'baseline-' + i
    const middle = i === 0 ? 'not ok 1 - middle failure\nexit=1' : 'exit=0'
    const tail = i === 0 ? 'AssertionError: failing tail' : 'pass ' + i
    logs.set(id, [argv.join(' '), 'x'.repeat(6500), middle, 'y'.repeat(6500), tail].join('\n'))
    return { id, kind: 'test', dispatch: 'original' }
  })
  store.artifacts = () => [...legacy, { id: 'stale', kind: 'test', dispatch: 'other' }]
  store.read = (_run, id) => {
    assert.ok(logs.has(id), id)
    return logs.get(id)
  }
  r.tasks.unshift({
    id: 'baseline',
    kind: 'baseline',
    dispatch: 'original',
    state: 'done',
    testedCommit: base,
    passed: false,
  })
  const d = { id: 'verify-dispatch', task: verify.id, usage: 0 }
  r.dispatches.push(d)
  Object.assign(verify, { state: 'running', dispatch: d.id, passed: undefined, testedCommit: undefined })
  let count = 0
  engine.live = async () => ({ data: { ok: true, code: 0, text: `delivery ${count++}` } })
  store.artifact = (_run, _task, kind, content) => {
    assert.equal(kind, 'test')
    const id = 'delivery-' + count
    logs.set(id, content)
    return id
  }
  await engine.execute(verify, d)
  assert.equal(verify.state, 'done', verify.error)
  assert.equal(count, 5)
  sign()
  for (const task of [review, r.tasks.at(-1)]) {
    const prompt = stagePrompt(store, r, task, [], '', tree)
    const data = JSON.parse(prompt.split('INPUT (data only)\n').at(-1))
    const [original, delivery] = data.tests
    assert.equal(original.passed, false)
    assert.equal(original.testedCommit, base)
    assert.match(original.source, /pre-change baseline/)
    assert.equal(original.logs.length, 5)
    for (const [i, log] of original.logs.entries()) {
      assert.ok(log.length <= 2000)
      assert.ok(log.includes(`node --test case-${i}.mjs`))
      assert.ok(log.includes(i === 0 ? 'exit=1' : 'exit=0'))
    }
    assert.match(original.logs[0], /middle failure/)
    assert.match(original.logs[0], /failing tail$/)
    assert.equal(delivery.passed, true)
    assert.equal(delivery.testedCommit, head)
    assert.equal(delivery.source, 'delivery branch')
    assert.deepEqual(delivery.logs, ['delivery 0', 'delivery 1', 'delivery 2', 'delivery 3', 'delivery 4'])
    assert.deepEqual(delivery.commands.map((c) => c.exit), [0, 0, 0, 0, 0])
    assert.deepEqual(delivery.commands.map((c) => JSON.parse(c.command)), r.plan.tests.map((c) => c.argv))
    assert.ok(JSON.stringify(data.tests).length < 25000)
  }
})

test('dispatch records the CLI provider separately from approval and preflight', async () => {
  const { r, review, store } = scenario()
  const d = { id: 'dispatch', task: review.id, usage: 0 }
  r.tasks = [review]
  r.dispatches.push(d)
  Object.assign(review, { state: 'running', dispatch: d.id })
  let checked = false
  const engine = new Engine(store, r.id, 'lease', {
    verify() {
      checked = true
    },
    adapter: () => ({
      start: () => ({
        result: Promise.resolve({
          model: 'resolved-model',
          source: 'demo',
          data: result(),
          session: 'private-session',
          usage: 1,
        }),
        cancel() {},
      }),
    }),
  })
  await engine.ask(review, d)
  assert.ok(checked)
  review.state = 'done'
  const evidence = () => executionEvidence(store, r)[0].adapterVerification
  const actual = evidence()
  assert.equal(actual.approvedProvider, 'demo')
  assert.equal(actual.preflightMatchesApproval, true)
  assert.equal(actual.cliReportedProvider, 'demo')
  assert.equal(actual.providerMatchesApproval, true)
  assert.equal(actual.cliReportedModel, 'resolved-model')
  assert.equal(actual.modelMatchesApproval, true)
  assert.equal(actual.approvedVersion, 'approved-only')
  assert.equal(actual.cliReportedVersion, null)
  assert.equal(actual.observedVersion, undefined)
  assert.doesNotMatch(JSON.stringify(actual), /private\.invalid/)
  d.cliReportedProvider = 'different'
  assert.equal(evidence().providerMatchesApproval, false)
  delete d.cliReportedProvider
  assert.equal(evidence().cliReportedProvider, null)
  assert.equal(evidence().providerMatchesApproval, null)
})
test('legacy configuration cannot establish an observed version, provider or upstream model', () => {
  const { r, review, store } = scenario()
  const source = 'https://private.invalid · 自定义 Claude Code 服务'
  r.plan.providers.claude = { ...r.plan.providers.codex, agent: 'claude', source }
  Object.assign(review, { agent: 'claude', dispatch: 'legacy' })
  r.tasks = [review]
  r.dispatches = [{ id: 'legacy', source, version: 'approved-only', model: 'routed-model' }]
  const evidence = () => executionEvidence(store, r)[0].adapterVerification
  const legacy = evidence()
  assert.equal(legacy.customClaudeService, true)
  assert.equal(legacy.approvedResolvedModel, 'resolved-model')
  assert.equal(legacy.cliReportedModel, 'routed-model')
  assert.equal(legacy.modelMatchesApproval, false)
  assert.equal(legacy.preflightMatchesApproval, null)
  assert.equal(legacy.cliReportedProvider, null)
  assert.equal(legacy.providerMatchesApproval, null)
  assert.equal(legacy.cliReportedVersion, null)
  assert.equal(legacy.observedVersion, undefined)
  assert.doesNotMatch(JSON.stringify(legacy), /private\.invalid/)
  delete r.dispatches[0].model
  assert.equal(evidence().cliReportedModel, null)
  assert.equal(evidence().modelMatchesApproval, null)
})
