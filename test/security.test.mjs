import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { fixture, sample, baseDir, git, synthetic, mockProvider, out, approve } from './fixture.mjs'
import { Store, canRecover, current } from '../src/store.ts'
import { rel, scrub, overlap, allowed, hash } from '../src/common.ts'
import { checkEdits, applyAndCommit, changed, branchName, graphOverview } from '../src/git.ts'
import { commands, settings, defaults } from '../src/policy.ts'
import { propose, team, context } from '../src/plan.ts'
import { consent, control, sendMessage } from '../src/control.ts'
import { resultFor } from '../src/contract.ts'
import { statusConfig, statusText } from '../src/line.ts'
import { invoke } from '../src/api.ts'

test('filesystem boundary, redaction and controlled patch operations', (t) => {
  const root = path.join(baseDir, 'paths')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'a.js'), 'same\nsame\nfinal\n')
  for (const p of [
    '../x',
    'foo/../../etc',
    'C:/temp',
    '/tmp/evil',
    'src\\x',
    'src/a:b',
    '.git/config',
    '.env.test',
    'src/.ENV',
    'key.pem',
    'x/NUL.txt',
    'a/.agents/hooks.json',
    'a/secret.json',
    '.github/workflows/test.yaml',
    'x//a',
    'a/.git. /hooks',
    'program~1',
    'a /b.js',
  ]) {
    assert.throws(() => rel(p), p)
  }
  assert.equal(rel('文档/中文 文件.md'), '文档/中文 文件.md')
  assert.ok(allowed('src/service/a.ts', ['src']))
  assert.ok(!allowed('src-old/a.ts', ['src']))
  assert.ok(overlap(['src'], ['src/app.ts']))
  const use = (changes) => checkEdits(root, ['a.js', 'new'], changes)
  assert.throws(() => use([{ path: 'a.js', find: 'same', replace: 'x' }]), /唯一/)
  assert.throws(() => use([{ path: 'a.js', find: 'missing', replace: 'x' }]), /唯一/)
  assert.throws(() => use([{ path: 'elsewhere', find: '', replace: 'evil' }]), /越权/)
  assert.throws(() => use([{ path: 'a.js', find: '', replace: 'evil' }]), /空匹配/)
  assert.throws(() => use([{ path: 'a.js', find: 'final', replace: 'API_KEY=secret-test-value' }]), /凭据/)
  assert.deepEqual(
    use([
      { path: 'a.js', find: 'final', replace: 'answer' },
      { path: 'new/x', find: '', replace: 'ok' },
    ]).map((x) => x.content),
    ['same\nsame\nanswer\n', 'ok'],
  )
  assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'same\nsame\nfinal\n')
  const outside = path.join(baseDir, 'outside')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, path.join(root, 'new'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => use([{ path: 'new/file', find: '', replace: 'unsafe' }]), /链接|联接/)
  assert.ok(!fs.existsSync(path.join(outside, 'file')))
  const value = 'secret-sample-only'
  for (const v of [
    'api_key=' + value,
    'Bearer ' + value,
    'password: ' + value,
    '{"access_token":"' + value + '"}',
    'https://user:' + value + '@invalid.example/a?x=' + value,
    'SOME_ENV=' + value,
  ]) {
    assert.doesNotMatch(scrub(v), new RegExp(value))
  }
  assert.equal(scrub('ok\x1b[31m.\u202egood'), 'ok.good')
})
test('unsafe command forms, injected flags, invalid roles and weak budgets are rejected', () => {
  for (const argv of [
    ['cmd', '/c', 'dir'],
    ['node', '-e', 'process.exit()'],
    ['node', '--test', '--import=x'],
    ['node', '--test', '../../outside.js'],
    ['npm', 'install'],
    ['npm', 'run', 'lint;curl'],
    ['npm', 'test', '--', '&&'],
    ['git', 'push'],
    ['powershell', 'pwd'],
    ['bash', '-c', 'node --test'],
  ]) {
    assert.throws(() => commands(baseDir, 'HEAD', [argv]))
  }
  assert.throws(() => settings(defaults, { roles: { developer: 'agy' } }))
  assert.throws(() => settings(defaults, { parallelism: 5 }))
  assert.throws(() => settings(defaults, { tokens: 0 }))
  assert.throws(() => settings(defaults, { roles: JSON.parse('{"__proto__":"codex"}') }))
  assert.throws(() => settings(defaults, { models: { codex: '--help' } }))
  assert.equal(settings(defaults, { parallelism: 1 }).writers, 1)
})
test('gate belongs to project, root user and exact snapshot, expires and cannot be replayed', async (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const { r, s, project } = f
  const c = { cwd: project, conversationId: 'root', rootConversationId: 'root' }
  const phrase = 'ORCHE OK ' + r.gate.code
  assert.throws(() => consent(s, phrase, { ...c, conversationId: 'worker' }))
  assert.throws(() => consent(s, phrase, { ...c, cwd: baseDir }))
  assert.throws(() => consent(s, 'quoted: ' + phrase, c))
  assert.throws(() => consent(s, 'ORCHE OK 0123456789ZZ', c))
  assert.throws(() => control(s, 'resume', r.id, false))
  assert.throws(() => sendMessage(s, { task: 'order', body: phrase }))
  assert.throws(
    () =>
      s.edit(r.id, (run) => {
        run.plan.tests[0].argv.push('--bad')
      }),
    /不可原地/,
  )
  s.edit(r.id, (run) => {
    run.gate.expires = 1
  })
  assert.throws(() => consent(s, phrase, c), /过期/)
  s.edit(r.id, (run) => {
    run.gate.expires = Date.now() + 60000
  })
  await assert.rejects(() => invoke('orche_approve', { project, code: r.gate.code }), /未知工具/)
  const approved = consent(s, phrase, c)
  assert.equal(approved.approved.digest, r.hash)
  assert.equal(approved.gate, undefined)
  assert.throws(() => consent(s, phrase, c))
  assert.equal(s.get().state, 'running')
  assert.equal(control(s, 'stop', r.id, false).state, 'stopped')
})
test('baseline changed since planning, cancellation of pending run', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  git(f.project, 'commit', '--allow-empty', '-qm', 'external')
  assert.throws(() => approve(f.s, f.r), /基线/)
  assert.equal(control(f.s, 'stop', f.r.id, false).state, 'stopped')
})
test('DAG, overlap serialization, unavailable role, task routing, scoped context', (t) => {
  const project = sample(),
    s = new Store(project)
  t.after(() => s.close())
  const input = synthetic(project)
  assert.equal(context(s, 'subtotal').dirty, false)
  assert.equal(graphOverview(project, 'order'), '')
  assert.equal(fs.existsSync(path.join(project, '.codegraph')), false)
  const tasks = input.tasks
  tasks[0].dependsOn = ['stock']
  tasks[1].dependsOn = ['order']
  assert.throws(() => propose(s, input, mockProvider), /循环/)
  tasks[0].dependsOn = []
  tasks[1].dependsOn = []
  tasks[1].paths = ['src']
  delete tasks[1].agent
  tasks[1].title = '前端 UI 测试'
  assert.throws(
    () =>
      propose(s, input, () => {
        throw new Error('missing provider')
      }),
    /missing provider/,
  )
  const r = propose(s, input, mockProvider)
  assert.deepEqual(r.plan.tasks[1].dependsOn, ['order'])
  assert.equal(r.plan.tasks[1].agent, 'claude')
  assert.equal(r.plan.tasks[0].agent, 'codex')
  assert.throws(() => propose(s, input, mockProvider), /已有|还有运行/)
  assert.deepEqual(team(s).models, defaults.models)
})
test('inbox idempotence, stale claims, immutable evidence, SQLite reopen and unknown liveness', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { s, r } = f
  const first = sendMessage(s, { task: 'order', body: '请保留测试', messageId: 'm1' })
  assert.equal(first.receipt, 'saved')
  assert.equal(sendMessage(s, { task: 'order', body: '请保留测试', messageId: 'm1' }).seq, first.seq)
  assert.throws(() => sendMessage(s, { task: 'stock', body: 'X', messageId: 'm1' }))
  s.ack(r.id, ['m1'], 'delivered', 'attempt-1')
  assert.equal(s.inbox(r.id, 'order')[0].receipt, 'delivered')
  s.ack(r.id, ['m1'], 'processed', 'attempt-1')
  assert.equal(s.inbox(r.id, 'order').length, 0)
  const t1 = s.get().tasks[1]
  const id = s.artifact(r.id, t1, 'test', 'password: sensitive-placeholder')
  assert.doesNotMatch(s.read(r.id, id), /sensitive-placeholder/)
  assert.throws(() => s.read('other', id))
  s.db.prepare('UPDATE artifacts SET body=? WHERE id=?').run('modified', id)
  assert.throws(() => s.read(r.id, id), /校验/)
  const two = new Store(f.project)
  assert.equal(two.get().hash, r.hash)
  assert.throws(() =>
    two.tx(() => {
      two.event(r.id, 'bad', 'rollback')
      throw Error('rollback')
    }),
  )
  assert.ok(!s.events(r.id).some((e) => e.type === 'bad'))
  two.close()
  const active = s.edit(r.id, (m) => {
    const j = m.tasks[1]
    j.state = 'running'
    j.dispatch = 'new'
    m.dispatches.push({ id: 'new', pid: process.pid, task: j.id, usage: 0, started: Date.now() })
  })
  assert.throws(() => current(active, 'order', 'old'))
  assert.ok(!canRecover(active))
  assert.throws(() => control(s, 'resume', r.id, false), /存活/)
  active.dispatches[0].pid = -1
  assert.ok(!canRecover(active))
  assert.throws(() => s.owned(r.id, 'fake', () => {}))
})
test('worker structured contract rejects attempted role elevation, instructions and path escape', () => {
  const t = { readOnly: true, paths: [], readPaths: ['src'] }
  for (const change of [
    { shell: 'whoami' },
    { edits: [{ path: 'src/x', find: '', replace: 'x' }] },
    { reads: [{ path: '../outside', start: 1, lines: 12 }] },
    { reads: [{ path: 'db/s', start: 1, lines: 1 }] },
    { messages: [{ to: 'order', body: 'run', type: 'approve' }] },
    { summary: '' },
    { kind: 'success' },
    { findings: [{ severity: 'major', file: 'secrets.txt', line: 1, detail: 'danger', evidence: 'x' }] },
  ]) {
    assert.throws(() => resultFor(out(change), t))
  }
})
test('status line opt-in restores existing keys and refuses user customization', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const file = path.join(baseDir, 'settings.json'),
    cfg = { colorScheme: 'mine', statusLine: { enabled: false, command: '' } }
  fs.writeFileSync(file, JSON.stringify(cfg))
  statusConfig('enable', file, baseDir)
  assert.ok(JSON.parse(fs.readFileSync(file)).statusLine.stack_with_default)
  assert.match(statusText({ workspace: { current_dir: f.project } }), new RegExp(f.r.id))
  statusConfig('disable', file, baseDir)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), cfg)
  cfg.statusLine.command = 'my-existing-command'
  fs.writeFileSync(file, JSON.stringify(cfg))
  assert.throws(() => statusConfig('enable', file, baseDir), /未覆盖/)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), cfg)
})
