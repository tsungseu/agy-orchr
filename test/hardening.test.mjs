import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

function directoryId(folder) {
  const stat = fs.lstatSync(folder, { bigint: true })
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), '测试目录类型异常 ' + folder)
  assert.equal(fs.realpathSync.native(folder), folder, '测试目录路径重定向 ' + folder)
  assert.notEqual(stat.ino, 0n, '无法核实测试目录身份')
  return `${stat.dev}:${stat.ino}`
}

function targetsFolder(error, folder) {
  return error.path === folder || error.path === path.toNamespacedPath(folder)
}

function verifyId(folder, id, waited) {
  try {
    assert.equal(directoryId(folder), id, '临时目录身份已变化 ' + folder)
    return true
  } catch (error) {
    const missing = error.code === 'ENOENT' && error.syscall === 'lstat' && targetsFolder(error, folder)
    if (waited && missing) return false
    throw error
  }
}

function temporary(root, prefix) {
  const parent = fs.realpathSync.native(root)
  const parentId = directoryId(parent)
  const folder = fs.mkdtempSync(path.join(parent, prefix))
  const id = directoryId(folder)
  function verify(waited = false) {
    assert.equal(path.dirname(folder), fs.realpathSync.native(root))
    assert.equal(directoryId(parent), parentId, '临时目录的父目录身份已变化 ' + parent)
    assert.ok(path.basename(folder).startsWith(prefix))
    return verifyId(folder, id, waited)
  }
  return { folder, verify }
}

function retryableRemoval(folder, failure, source) {
  if (source !== 'git') {
    return (
      ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(failure?.code) &&
      (failure.syscall === 'rmdir' || (source === 'rm' && failure.syscall === 'rm')) &&
      targetsFolder(failure, folder)
    )
  }
  if (
    !Number.isInteger(failure?.status) ||
    failure.status === 0 ||
    failure.signal ||
    failure.code ||
    failure.stdout?.length ||
    typeof failure.stderr !== 'string'
  ) {
    return false
  }
  const match =
    /^error: failed to delete '([^\r\n]+)': (?:Permission denied|Directory not empty|Device or resource busy|Operation not permitted|Access is denied\.?)(?:\r?\n)?$/.exec(
      failure.stderr,
    )
  return match?.[1].replaceAll('/', path.sep) === folder
}

const removalIO = {
  platform: process.platform,
  entries: fs.readdirSync,
  rmdir: fs.rmdirSync,
  wait(attempt) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * attempt)
  },
}

function removeEmpty(folder, verify, failure, source = 'rm', io = removalIO) {
  const first = failure === undefined && source !== 'git' ? 0 : 1
  let waited = false
  for (let attempt = first; attempt <= 3; attempt++) {
    if (attempt > 0) {
      if (io.platform !== 'win32' || !retryableRemoval(folder, failure, source)) throw failure
      // 挂起删除的子项仍可能被列出。先核实归属和注销，退避后再判空。
      if (verify(waited) === false) return
      io.wait(attempt)
      waited = true
    }
    if (verify(waited) === false) return
    if (io.entries(folder).length) {
      if (!waited) throw Error('保留非空测试目录 ' + folder)
      continue
    }
    if (verify(waited) === false) return
    try {
      io.rmdir(folder)
      return
    } catch (error) {
      failure = error
      source = 'rmdir'
    }
  }
  throw failure
}

const { folder: dir, verify: verifyDir } = temporary(os.tmpdir(), 'orchr-evidence-')
process.env.PLUGIN_DATA = path.join(dir, 'private')
process.env.PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url))
const { Engine } = await import('../src/engine.ts')
const { executionEvidence, stagePrompt } = await import('../src/contract.ts')
const { reviewCycle } = await import('../src/plan.ts')
const { hash, minimalEnv } = await import('../src/common.ts')
const { treeBase } = await import('../src/git.ts')
const { Store } = await import('../src/store.ts')
const { view } = await import('../src/view.ts')

const project = path.join(dir, 'project')
const treeRoot = treeBase()
fs.mkdirSync(treeRoot, { recursive: true })
const { folder: treeParent, verify: verifyParent } = temporary(treeRoot, 'orchr-hardening-')
const tree = path.join(treeParent, path.basename(project))
const gitDir = path.join(project, '.git')
const records = path.join(gitDir, 'worktrees')
fs.mkdirSync(project)
const projectId = directoryId(project)
const runGit = (env, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=' + path.join(dir, 'disabled-hooks'),
      '-c',
      'user.name=Evidence Test',
      '-c',
      'user.email=test@orchr.invalid',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd: project, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim()
const git = (...args) => runGit(process.env, ...args)
const cleanupGit = (...args) =>
  runGit(
    { ...minimalEnv(), LC_ALL: 'C', LANGUAGE: 'C' },
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.quotePath=false',
    '--no-optional-locks',
    ...args,
  )
git('init', '-q', '-b', 'main')
const gitId = directoryId(gitDir)
git('config', 'core.autocrlf', 'false')
fs.writeFileSync(path.join(project, 'value.js'), 'export const value = 1\n')
git('add', 'value.js')
git('commit', '-qm', 'seed')
const base = git('rev-parse', 'HEAD')
git('worktree', 'add', '-q', '-b', 'delivery', tree, base)
const treeId = directoryId(tree)
const recordsId = directoryId(records)
const [recordName] = fs.readdirSync(records)
const record = path.join(records, recordName)
const recordId = directoryId(record)

after(() => {
  function checkProject() {
    verifyDir()
    assert.equal(directoryId(project), projectId, '测试仓库身份已变化')
    assert.equal(directoryId(gitDir), gitId, '测试 Git 目录身份已变化')
  }
  function checkTree() {
    checkProject()
    verifyParent()
    assert.deepEqual(fs.readdirSync(treeParent), [path.basename(tree)])
    assert.equal(directoryId(tree), treeId, '测试工作树身份已变化')
    assert.equal(directoryId(records), recordsId)
    assert.deepEqual(fs.readdirSync(records), [recordName], '测试工作树登记不唯一')
    assert.equal(directoryId(record), recordId)
    const pointer = path.join(tree, '.git')
    const back = path.join(record, 'gitdir')
    assert.ok(fs.lstatSync(pointer).isFile() && fs.lstatSync(back).isFile(), '工作树指针异常')
    assert.equal(path.resolve(record, fs.readFileSync(back, 'utf8').trim()), pointer)
  }
  checkTree()
  const [top, admin, common, branch] = cleanupGit(
    '-C',
    tree,
    'rev-parse',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
    '--symbolic-full-name',
    'HEAD',
  ).split(/\r?\n/)
  assert.equal(path.resolve(top), tree)
  assert.equal(path.resolve(admin), record)
  assert.equal(
    fs.realpathSync.native(path.resolve(tree, common)),
    fs.realpathSync.native(path.join(project, '.git')),
  )
  assert.equal(branch, 'refs/heads/delivery')
  assert.equal(
    cleanupGit(
      '-C',
      tree,
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
    ),
    '',
    '保留有未提交变动的测试工作树',
  )
  function checkReleased() {
    checkProject()
    if (fs.lstatSync(records, { throwIfNoEntry: false })) {
      assert.equal(directoryId(records), recordsId)
      assert.deepEqual(fs.readdirSync(records), [], 'Git 仍有工作树登记')
    }
    assert.equal(fs.lstatSync(record, { throwIfNoEntry: false }), undefined)
  }
  function checkRemainder(waited) {
    verifyParent()
    checkReleased()
    const present = verifyId(tree, treeId, waited)
    assert.deepEqual(fs.readdirSync(treeParent), present ? [path.basename(tree)] : [])
    return present
  }
  checkTree()
  try {
    cleanupGit('worktree', 'remove', tree)
  } catch (error) {
    removeEmpty(tree, checkRemainder, error, 'git')
  }
  removeEmpty(treeParent, (waited) => {
    checkReleased()
    return verifyParent(waited)
  })
  checkReleased()
  function checkEvidence(waited = false) {
    const present = verifyDir(waited)
    assert.equal(fs.lstatSync(treeParent, { throwIfNoEntry: false }), undefined)
    return present
  }
  checkEvidence()
  try {
    fs.rmSync(dir, { recursive: true })
  } catch (error) {
    // Windows 可能在内容已删除后短暂占用目录。只重试原目录的非递归删除。
    removeEmpty(dir, checkEvidence, error)
  }
})
fs.writeFileSync(path.join(tree, 'value.js'), 'export const value = 42\n')
git('-C', tree, 'commit', '-qam', 'repair')
const head = git('-C', tree, 'rev-parse', 'HEAD')

function removalProbe() {
  const calls = []
  return {
    platform: 'win32',
    calls,
    entries: () => [],
    rmdir: (folder) => calls.push(folder),
    wait: (attempt) => calls.push(attempt),
  }
}

test('Windows 工作树清理只接受目标删除诊断，等待前后均核实注销', () => {
  const folder = path.join(dir, '工作树探针')
  const target = folder.replaceAll(path.sep, '/')
  const stderr = `error: failed to delete '${target}': Permission denied\r\n`
  const failure = { status: 1, signal: null, stderr }
  const io = removalProbe()
  let registered = false
  function verify() {
    assert.equal(registered, false, 'Git 仍有工作树登记')
    return true
  }
  const run = (error, ops = io) => removeEmpty(folder, verify, error, 'git', ops)
  for (const invalid of [
    { status: 0 },
    { status: null },
    { signal: 'SIGTERM' },
    { code: 'ETIMEDOUT' },
    { stdout: 'unexpected\n' },
    { stderr: stderr.replace(target, 'other') },
    { stderr: stderr + 'warning: unexpected\n' },
    { stderr: stderr.replace('Permission denied', 'Unknown error') },
  ]) {
    const error = { ...failure, ...invalid }
    assert.throws(
      () => run(error),
      (cause) => cause === error,
    )
  }
  const linux = { ...io, platform: 'linux' }
  assert.throws(
    () => run(failure, linux),
    (cause) => cause === failure,
  )
  const register = () => {
    registered = true
  }
  assert.throws(() => run(failure, { ...io, wait: register }), /仍有工作树登记/)
  assert.throws(() => run(failure), /仍有工作树登记/)
  assert.deepEqual(io.calls, [])
  registered = false
  run(failure)
  assert.deepEqual(io.calls, [1, folder])
  const unknown = { code: 'EIO', syscall: 'rmdir', path: folder }
  io.rmdir = () => {
    throw unknown
  }
  assert.throws(
    () => run(failure),
    (cause) => cause === unknown,
  )
  assert.deepEqual(io.calls, [1, folder, 1])
})

test('Windows 空目录清理限次等待挂起项，保留非空目录并拒绝身份变化', () => {
  const folder = path.join(dir, '挂起删除探针')
  const failure = { code: 'ENOTEMPTY', syscall: 'rmdir', path: folder }
  const io = removalProbe()
  const run = (error, verify = () => true) => removeEmpty(folder, verify, error, 'rmdir', io)
  const runRm = (error) => removeEmpty(folder, () => true, error, 'rm', io)
  const rmFailure = { ...failure, syscall: 'rm' }
  for (const error of [
    rmFailure,
    { ...failure, code: 'ENOENT' },
    { ...failure, code: 'EIO' },
    { ...failure, syscall: 'unlink' },
    { ...failure, path: dir },
  ]) {
    assert.throws(
      () => run(error),
      (cause) => cause === error,
    )
  }
  assert.deepEqual(io.calls, [])
  runRm(rmFailure)
  assert.deepEqual(io.calls, [1, folder])
  io.calls.length = 0
  io.entries = () => ['pending']
  assert.throws(() => runRm(), /保留非空测试目录/)
  assert.deepEqual(io.calls, [])
  assert.throws(
    () => run(failure),
    (cause) => cause === failure,
  )
  assert.deepEqual(io.calls, [1, 2, 3])
  io.calls.length = 0
  io.entries = () => (io.calls.length < 2 ? ['pending'] : [])
  run(failure)
  assert.deepEqual(io.calls, [1, 2, folder])
  io.calls.length = 0
  assert.throws(() => verifyId(folder, 'original', false), { code: 'ENOENT' })
  run(failure, (waited) => {
    verifyDir()
    return !waited || verifyId(folder, 'original', waited)
  })
  assert.deepEqual(io.calls, [1])
  const changed = (waited) => !waited || verifyId(dir, 'replaced', waited)
  assert.throws(() => run(failure, changed), /身份已变化/)
  assert.deepEqual(io.calls, [1, 1])
})

const result = (verdict = 'pass', severity) => ({
  kind: 'result',
  verdict,
  summary: 'review result',
  findings: severity ? [{ severity, detail: 'finding' }] : [],
  edits: [],
  reads: [],
  messages: [],
})
function scenario(rounds = 1, commandCount = 5) {
  const plan = {
    project,
    base,
    delivery: 'delivery',
    goal: 'check value',
    acceptance: ['value is correct'],
    tasks: [{ id: 'work', title: 'work', paths: ['value.js'], readPaths: [] }],
    tests: Array.from({ length: commandCount }, (_, i) => ({
      argv: ['node', '--test', `case-${i}.mjs`],
    })),
    settings: {
      rounds,
      roles: { reviewer: 'codex', finalizer: 'codex' },
      calls: 5,
      minutes: 5,
      tokens: 1000,
    },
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
  assert.deepEqual(
    r.tasks.slice(3).map((t) => t.id),
    ['review-2', 'fix-2', 'verify-2'],
  )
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
test('both signoff transitions reject incomplete or stale repair integration', () => {
  for (const invalid of [{ state: 'ready' }, { merged: undefined }, { merged: base }]) {
    for (const signed of [false, true]) {
      const { r, review, fix, sign, advance } = scenario()
      review.result = result('changes', 'major')
      Object.assign(fix, { base, commit: head, merged: head })
      if (signed) sign()
      const last = r.tasks.at(-1)
      Object.assign(fix, invalid)
      assert.throws(advance, /修复提交/)
      assert.equal(r.tasks.at(-1), last)
      assert.equal(r.state, 'running')
    }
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
  for (const state of ['running', 'failed']) {
    const after = scenario()
    after.sign()
    after.verify.state = state
    assert.throws(after.advance, /当前交付提交的回归验证/)
    assert.equal(after.r.state, 'running')
  }
  const resumed = scenario()
  resumed.sign()
  resumed.review.result = result('changes')
  assert.throws(resumed.advance, /修复提交/)
})

test('a prequeued signoff retry checks the latest verification before dispatch', () => {
  const { r, verify, engine, sign } = scenario()
  sign()
  const first = r.tasks.at(-1)
  first.result = result('blocked')
  const recheck = { ...verify, id: 'recheck-final', passed: false }
  const retry = {
    ...first,
    id: 'signoff-retry',
    state: 'queued',
    dependsOn: [recheck.id],
    result: undefined,
  }
  r.tasks.push(recheck, retry)
  engine.execute = async () => {}
  assert.throws(() => engine.start(retry), /当前交付提交的回归验证/)
  assert.equal(retry.state, 'queued')
  assert.equal(r.dispatches.length, 0)
  recheck.passed = true
  for (const state of ['running', 'failed']) {
    recheck.state = state
    assert.throws(() => engine.start(retry), /当前交付提交的回归验证/)
    assert.equal(retry.state, 'queued')
    assert.equal(r.dispatches.length, 0)
  }
  recheck.state = 'done'
  engine.start(retry)
  assert.equal(retry.state, 'running')
  assert.equal(r.dispatches.length, 1)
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
    assert.deepEqual(
      delivery.commands.map((c) => c.exit),
      [0, 0, 0, 0, 0],
    )
    assert.deepEqual(
      delivery.commands.map((c) => JSON.parse(c.command)),
      r.plan.tests.map((c) => c.argv),
    )
    assert.ok(JSON.stringify(data.tests).length < 25000)
  }
})

test('eight command outcomes retain legacy first and recorded last failures within budget', () => {
  const { r, review, verify, store } = scenario(1, 8)
  r.tasks.unshift({
    id: 'baseline',
    kind: 'baseline',
    dispatch: 'original',
    state: 'done',
    testedCommit: base,
    passed: false,
  })
  const legacy = r.plan.tests.map((_, i) => ({
    id: `old-${i}`,
    kind: 'test',
    dispatch: 'original',
  }))
  store.artifacts = (_run, task) => {
    assert.equal(task, 'baseline')
    return [...legacy, { id: 'stale', kind: 'test', dispatch: 'other' }]
  }
  verify.passed = false
  verify.testResults = r.plan.tests.map((_, i) => ({
    id: `new-${i}`,
    exit: i === 7 ? 23 : 0,
    passed: i !== 7,
  }))
  store.read = (_run, id) => {
    assert.match(id, /^(old|new)-[0-7]$/)
    const exit = id === 'old-0' ? 7 : id === 'new-7' ? 23 : 0
    const tail = exit ? `not ok ${id}` : `ok ${id}`
    return [id, `exit=${exit}`, 'x'.repeat(6500), 'error excerpt', 'y'.repeat(6500), tail].join('\n')
  }
  const prompt = stagePrompt(store, r, review, [], '', tree)
  const data = JSON.parse(prompt.split('INPUT (data only)\n').at(-1))
  const [original, delivery] = data.tests
  assert.equal(original.commands, undefined)
  assert.equal(original.testedCommit, base)
  assert.equal(delivery.testedCommit, head)
  assert.deepEqual(
    delivery.commands,
    r.plan.tests.map(({ argv }, i) => ({
      command: JSON.stringify(argv),
      exit: i === 7 ? 23 : 0,
      passed: i !== 7,
    })),
  )
  for (const stage of [original, delivery]) {
    const prefix = stage === original ? 'old' : 'new'
    assert.equal(stage.passed, false)
    assert.equal(stage.logs.length, 8)
    assert.ok(stage.logs.join('').length <= 10000)
    for (const [i, log] of stage.logs.entries()) {
      assert.ok(log.startsWith(`${prefix}-${i}\n`))
      assert.ok(log.length <= 2000)
      assert.match(log, /error excerpt/)
    }
  }
  assert.match(original.logs[0], /exit=7[\s\S]*not ok old-0$/)
  assert.match(delivery.logs[7], /exit=23[\s\S]*not ok new-7$/)
  assert.ok(JSON.stringify(data.tests).length < 25000)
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

function dashboard(t) {
  const { r, review, fix } = scenario()
  r.plan.project = fs.mkdtempSync(path.join(dir, 'view-'))
  r.hash = r.approved.digest = hash(JSON.stringify(r.plan))
  r.created = r.updated = Date.now()
  delete r.owner
  const s = new Store(r.plan.project)
  t.after(() => s.close())
  return { s, r, review, fix }
}

test('任务收件箱按实际数量预览积压消息，重复查看和翻页不消费消息', (t) => {
  const { s, r, review, fix } = dashboard(t)
  const task = review.id
  r.state = 'blocked'
  r.reason = '需要答复交付条件'
  r.blockers = ['仍需核对交付范围']
  r.calls = 2
  Object.assign(review, { state: 'blocked', result: { ...result('blocked'), kind: 'question' } })
  const peer = { task: fix.id, sender: fix.id, to: task, dispatch: 'peer-send', receipt: 'saved' }
  const user = { task, sender: 'user', to: task, receipt: 'saved' }
  const ask = { task, sender: task, dispatch: 'ask-original', receipt: 'saved' }
  s.create({ ...r, id: 'earlier', state: 'stopped' })
  s.event('earlier', 'send', '其他运行的指令', user)
  s.event('earlier', 'question', '其他运行的原问', { ...ask, to: fix.id, id: 'parent' })
  s.create(r)
  const input = { run: r.id, task, limit: 1 }
  assert.match(view(s, input), /收件箱.*待处理 0 条/)
  s.tx(() => {
    for (let i = 1; i <= 1001; i++) {
      s.event(r.id, 'note', `普通进度-${i}`, peer)
      if (i === 101) s.event(r.id, 'send', '已送达的纠正', { ...user, id: 'steer-old' })
    }
  })
  s.ack(r.id, ['steer-old'], 'delivered', 'receiver')
  s.event(r.id, 'send', '最新纠正\n' + '正文'.repeat(300) + '长文结尾', { ...user, id: 'steer-new' })
  s.event(r.id, 'question', '原问题正文', { ...ask, to: fix.id, id: 'parent' })
  s.ack(r.id, ['parent'], 'delivered', peer.dispatch)
  assert.ok(s.reply(r.id, '同伴答复正文', { ...peer, id: 'answer' }, true))
  s.ack(r.id, ['answer'], 'delivered', 'review-retry')
  s.event(r.id, 'question', '同伴提出的问题', { ...peer, id: 'incoming' })
  s.event(r.id, 'question', '请确认交付条件', { ...ask, to: 'user', id: 'open' })
  s.event(r.id, 'send', '其他任务的指令', { ...user, task: fix.id, to: fix.id })
  s.event(r.id, 'send', '已处理的指令', { ...user, receipt: 'processed' })
  const artifact = s.artifact(r.id, review, 'log', '日志\n'.repeat(4000) + '分页末尾')
  const before = s.get(r.id)
  const events = s.events(r.id, 0, -1)
  const [first, second] = s.events(r.id, 0, 2, task)
  s.db.exec('PRAGMA query_only=ON')
  const page = view(s, { ...input, since: 0 })
  assert.equal(view(s, { ...input, since: 0 }), page)
  assert.ok(page.includes(`下一页 since=${first.seq}\n#${first.seq} `))
  const next = view(s, { ...input, since: first.seq })
  assert.ok(next.includes(`下一页 since=${second.seq}\n#${second.seq} `))
  const end = view(s, { ...input, since: events.at(-1).seq })
  assert.match(end, /事件 · UTC  无新事件/)
  for (const text of [page, next, end, view(s, input)]) {
    assert.match(text, /待处理 1005 条 · 已保存 1003 · 已投递未处理 2/)
    assert.match(text, /关键消息 4 · 普通进度 1001 · 预览 5\/1005/)
    assert.match(text, /最新纠正/)
    assert.match(text, /已送达的纠正/)
    assert.match(text, /id=steer-old\n\s+发送派工=无 · 接收派工=receiver/)
    assert.match(text, /同伴提出的问题/)
    assert.match(text, /id=answer  replyTo=parent/)
    assert.match(text, /发送派工=peer-send · 接收派工=review-retry  同伴答复正文/)
    assert.match(text, /原问 parent · 提问派工=ask-original  原问题正文/)
    assert.match(text, /阻塞原因.*需要答复交付条件/)
    assert.match(text, /风险.*仍需核对交付范围/)
    assert.ok(text.includes(`/orchr send ${task} <答复>`))
    assert.match(text, /replyTo=open/)
    assert.doesNotMatch(text, /其他运行的原问|其他运行的指令|其他任务的指令|长文结尾/)
  }
  assert.doesNotMatch(end, /已处理的指令/)
  assert.equal((end.match(/普通进度-\d+/g) || []).length, 1)
  assert.ok(end.indexOf('已送达的纠正') < end.indexOf('普通进度-1001'))
  assert.match(view(s, { ...input, artifact, offset: 12000 }), /分页末尾$/)
  assert.deepEqual(s.get(r.id), before)
  assert.deepEqual(s.events(r.id, 0, -1), events)
  assert.equal(s.hasPendingReply(r.id, task, 'parent'), true)
  assert.deepEqual(
    s.questions(r.id, task).map((q) => q.id),
    ['open'],
  )
})

test('预览优先保留用户要求和同伴答复，较新的提问按序补位', (t) => {
  const { s, r, review, fix } = dashboard(t)
  const task = review.id
  const peer = { task: fix.id, sender: fix.id, to: task, dispatch: 'peer', receipt: 'saved' }
  s.create(r)
  s.event(r.id, 'send', '用户纠正', { task, sender: 'user', to: task, id: 'user-1', receipt: 'saved' })
  s.event(r.id, 'question', '原问题', {
    task,
    sender: task,
    to: fix.id,
    dispatch: 'ask',
    id: 'parent',
    receipt: 'saved',
  })
  s.ack(r.id, ['parent'], 'delivered', peer.dispatch)
  assert.ok(s.reply(r.id, '同伴答复', { ...peer, id: 'answer' }, true))
  for (let i = 1; i <= 5; i++) s.event(r.id, 'question', `新问题 ${i}`, { ...peer, id: `q${i}` })
  s.db.exec('PRAGMA query_only=ON')
  const preview = s.inboxPreview(r.id, task)
  assert.equal(preview.total, 7)
  assert.deepEqual(
    preview.rows.map((row) => row.id),
    ['user-1', 'answer', 'q5', 'q4', 'q3'],
  )
  assert.equal(preview.rows[1].questionText, '原问题')
  assert.equal(preview.rows[1].questionDispatch, 'ask')
  assert.equal(s.hasPendingReply(r.id, task, 'parent'), true)
  assert.deepEqual(s.inboxPreview(r.id, task), preview)
})

test('驾驶舱区分批准配置、预检和 CLI 回报，已答问题不重复催答', (t) => {
  const { s, r, review } = dashboard(t)
  const task = review.id
  r.state = 'blocked'
  r.reason = '需要答复范围'
  Object.assign(review, { state: 'blocked', result: { ...result('blocked'), kind: 'question' } })
  r.dispatches = [
    { id: 'legacy', task, source: '旧配置来源', version: '旧配置版本', ended: 1, usage: 0 },
    {
      id: 'routed',
      task,
      model: 'routed-model',
      cliReportedProvider: 'reported-service',
      preflightMatched: true,
      ended: 2,
      usage: 1,
    },
  ]
  s.create(r)
  s.event(r.id, 'question', '范围是否不变', {
    task,
    sender: task,
    to: 'commander',
    id: 'scope',
    receipt: 'saved',
  })
  assert.ok(s.reply(r.id, '保持原范围', { sender: 'user', to: task, replyTo: 'scope' }, true))
  const input = { run: r.id, task }
  const detail = view(s, input)
  assert.match(detail, /resolved-model（批准配置）/)
  assert.match(detail, /legacy.*预检 未报告.*CLI 上报模型 未报告.*CLI 上报来源 未报告/)
  assert.match(detail, /routed.*预检 通过.*routed-model（与批准不一致）.*上报来源 reported-service/)
  assert.match(detail, /CLI 版本 未报告/)
  assert.doesNotMatch(detail, /旧配置来源|旧配置版本|private\.invalid|\/orchr send/)
  assert.match(detail, /原问 scope.*范围是否不变/)
  assert.match(detail, /下一步.*\/orchr resume/)
  s.edit(r.id, (run) => {
    run.dispatches.push({ id: 'unknown', task, pid: -1, usage: 0 })
  })
  const unknown = view(s, input)
  assert.match(unknown, /下一步.*PID 未确认/)
  assert.doesNotMatch(unknown, /\/orchr resume/)
})
