import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../', import.meta.url))
fs.mkdirSync(path.join(root, '.accept'), { recursive: true })
export const baseDir = fs.mkdtempSync(path.join(root, '.accept', 'unit-'))
process.env.PLUGIN_DATA = path.join(baseDir, 'private')
process.env.PLUGIN_ROOT = path.join(root, 'dist', 'agy-orchr')
const { Store } = await import('../src/store.ts')
const { propose } = await import('../src/plan.ts')
const { consent } = await import('../src/control.ts')
const { Engine } = await import('../src/engine.ts')
const { branchName, treeBase, treePath } = await import('../src/git.ts')
const { key, minimalEnv, uid } = await import('../src/common.ts')
const samples = new Map()
const runGit = (cwd, args, env) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=' + path.join(baseDir, 'disabled-hooks'),
      '-c',
      'user.name=Agy Orchr Test',
      '-c',
      'user.email=test@orchr.invalid',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim()
export const git = (cwd, ...args) => runGit(cwd, args, process.env)
const cleanupGit = (cwd, ...args) =>
  runGit(
    cwd,
    ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '--no-optional-locks', ...args],
    {
      ...minimalEnv(),
      LC_ALL: 'C',
      LANGUAGE: 'C',
    },
  )
export function sample() {
  const project = path.join(baseDir, '中文 checkout ' + uid(4))
  const seed = path.join(root, 'example', 'checkout-service')
  fs.mkdirSync(project)
  for (const name of fs.readdirSync(seed, { recursive: true })) {
    const from = path.join(seed, name),
      to = path.join(project, name)
    if (fs.statSync(from).isDirectory()) fs.mkdirSync(to, { recursive: true })
    else fs.copyFileSync(from, to)
  }
  git(project, 'init', '-q', '-b', 'main')
  git(project, 'config', 'core.autocrlf', 'false')
  git(project, 'add', '.')
  git(project, 'commit', '-qm', 'seed')
  samples.set(project, { root: directoryId(project), git: directoryId(path.join(project, '.git')) })
  return project
}
export const mockProvider = (a, s) => ({
  agent: a,
  model: s.models[a],
  effort: s.efforts[a],
  source: 'local-test',
  version: 'fixture',
  path: process.execPath,
  signature: 'test',
})
export const out = (o = {}) => ({
  kind: 'result',
  verdict: 'pass',
  edits: [],
  findings: [],
  reads: [],
  messages: [],
  summary: 'fixture-response',
  ...o,
})
export const synthetic = (project) => ({
  goal: '修复结算与库存',
  strategy: '分模块实施后交叉审查',
  base: git(project, 'rev-parse', 'HEAD'),
  template: 'parallel',
  acceptance: ['乘数量', '等于库存可预订', '满 5000 免邮'],
  tests: [['node', '--test']],
  tasks: [
    {
      id: 'order',
      title: '修复小计',
      spec: 'Order subtotal',
      agent: 'codex',
      paths: ['src/order.js', 'test/order.test.js'],
      readPaths: ['README.md'],
    },
    {
      id: 'stock',
      title: '修库存',
      spec: 'Stock logic',
      agent: 'claude',
      paths: ['src/stock.js', 'test/stock.test.js'],
      readPaths: ['README.md'],
    },
  ],
})
export function approve(s, r) {
  return consent(s, 'ORCHR OK ' + r.gate.code, {
    cwd: s.project,
    conversationId: 'root-user',
    rootConversationId: 'root-user',
  })
}
export function fixture(newInput, config = {}) {
  const project = sample(),
    s = new Store(project)
  const input = synthetic(project)
  newInput?.(input)
  const plan = propose(s, input, mockProvider)
  if (!config.pending) approve(s, plan)
  return { project, s, r: plan, input, cleanup: () => cleanup(project, s) }
}
function directoryId(dir) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), '测试目录重定向或类型异常 ' + dir)
  assert.equal(fs.realpathSync.native(dir), dir, '测试目录路径重定向 ' + dir)
  assert.notEqual(stat.ino, 0n, '无法核实测试目录身份')
  return `${stat.dev}:${stat.ino}`
}
function checkSample(project, s) {
  const sample = samples.get(project)
  assert.ok(sample && path.dirname(project) === baseDir && s.project === project, '仅可清理本次测试仓库')
  assert.ok(sample.root && sample.git, '缺少测试仓库身份')
  assert.equal(directoryId(project), sample.root, '测试仓库身份已变化')
  assert.equal(directoryId(path.join(project, '.git')), sample.git, '测试 Git 目录身份已变化')
}
function registration(project, tree, branch) {
  const rows = cleanupGit(project, 'worktree', 'list', '--porcelain', '-z')
    .split('\0\0')
    .filter(Boolean)
    .map((text) => {
      const [first, ...fields] = text.split('\0')
      assert.ok(first.startsWith('worktree ') && path.isAbsolute(first.slice(9)), '工作树清单异常')
      return { dir: key(path.resolve(first.slice(9))), fields }
    })
  assert.equal(rows[0]?.dir, key(project), '测试仓库身份不匹配')
  const matches = rows.filter((row) => row.dir === key(tree))
  const ref = 'branch refs/heads/' + branch
  assert.ok(matches.length <= 1, '工作树登记不唯一')
  if (matches.length) assert.ok(matches[0].fields.includes(ref), '测试工作树分支已变化')
  else assert.ok(!rows.some((row) => row.fields.includes(ref)), '测试分支已在其他目录登记')
  return matches.length === 1
}
function removeEmpty(dir, identity, verify) {
  for (let attempt = 0; ; attempt++) {
    verify()
    const current = directoryId(dir)
    if (!current) return
    assert.equal(current, identity, '测试目录身份已变化 ' + dir)
    assert.deepEqual(fs.readdirSync(dir), [], '保留非空测试目录 ' + dir)
    try {
      fs.rmdirSync(dir)
      return
    } catch (error) {
      if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1))
    }
  }
}
function unregister(project, tree) {
  cleanupGit(project, 'worktree', 'remove', tree)
}
function cleanTree(project, s, r, task, remove) {
  const name = task.id
  assert.match(r.id, /^[a-f0-9]+$/i)
  assert.match(name, /^[a-z][a-z0-9-]*$/)
  assert.equal(r.plan.project, project, '测试方案仓库不匹配')
  assert.equal(r.plan.treeRoot, treeBase(), '测试工作树根目录不匹配')
  const tree = treePath(treeBase(), project, r.id, name)
  const branch = branchName(r.id, name)
  assert.equal(task.tree, tree, '测试工作树路径不匹配')
  if (task.branch !== undefined) assert.equal(task.branch, branch, '测试工作树分支不匹配')
  const parent = path.dirname(tree)
  const parentId = directoryId(parent)
  const treeId = directoryId(tree)
  checkSample(project, s)
  const registered = registration(project, tree, branch)
  if (!treeId) {
    assert.ok(!registered, '缺失的测试工作树仍登记在 Git 中')
    return
  }
  assert.ok(parentId && registered, '测试工作树缺少原始登记或父目录')
  assert.ok(fs.lstatSync(path.join(tree, '.git')).isFile(), '测试工作树指针异常')
  const [top, admin, common] = cleanupGit(
    tree,
    'rev-parse',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
  ).split(/\r?\n/)
  assert.equal(path.resolve(top), tree, '测试工作树顶层目录不匹配')
  assert.equal(path.resolve(tree, common), path.join(project, '.git'), '工作树不属于测试仓库')
  const record = path.resolve(admin)
  assert.equal(path.dirname(record), path.join(project, '.git', 'worktrees'), '工作树登记路径异常')
  assert.ok(directoryId(record), '缺少工作树登记目录')
  const back = fs.readFileSync(path.join(record, 'gitdir'), 'utf8').trim()
  assert.equal(path.resolve(record, back), path.join(tree, '.git'), '工作树反向登记不匹配')
  assert.equal(
    cleanupGit(
      tree,
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
    ),
    '',
    'Preserve dirty test tree',
  )
  const verify = () => {
    checkSample(project, s)
    assert.ok(!registration(project, tree, branch), '测试工作树仍登记在 Git 中')
    assert.equal(fs.lstatSync(record, { throwIfNoEntry: false }), undefined, 'Git 登记目录仍存在')
    const current = directoryId(parent)
    if (current) assert.equal(current, parentId, '测试父目录身份已变化')
  }
  assert.equal(directoryId(parent), parentId)
  assert.equal(directoryId(tree), treeId)
  try {
    remove(project, tree)
  } catch (error) {
    // Git can unregister the checkout but fail to remove its last empty directory on Windows.
    const failure =
      /^error: failed to delete '([^\r\n]+)': (?:Permission denied|Directory not empty|Device or resource busy|Operation not permitted|Access is denied\.?)$/.exec(
        String(error.stderr ?? '').trimEnd(),
      )
    if (
      !Number.isInteger(error.status) ||
      error.status === 0 ||
      error.signal ||
      !failure ||
      !path.isAbsolute(failure[1]) ||
      key(path.resolve(failure[1])) !== key(tree) ||
      directoryId(tree) !== treeId
    )
      throw error
  }
  if (directoryId(tree)) removeEmpty(tree, treeId, verify)
  removeEmpty(parent, parentId, verify)
}
export function cleanupTrees(project, s, remove = unregister) {
  checkSample(project, s)
  for (const r of s.all()) {
    const delivery = { id: 'delivery', tree: r.tree, branch: r.plan.delivery }
    const trees = [delivery, ...r.tasks.filter((t) => t.tree !== r.tree)]
    for (const task of trees) if (task.tree) cleanTree(project, s, r, task, remove)
  }
}
export function cleanup(project, s) {
  try {
    cleanupTrees(project, s)
  } finally {
    s.close()
  }
}
export const simulated = (id) => {
  if (id === 'order')
    return out({
      edits: [
        { path: 'src/order.js', find: 'sum + line.unit', replace: 'sum + line.unit * line.quantity' },
      ],
    })
  if (id === 'stock')
    return out({
      edits: [{ path: 'src/stock.js', find: 'requested < available', replace: 'requested <= available' }],
    })
  if (id === 'review-1')
    return out({
      verdict: 'changes',
      findings: [
        {
          severity: 'major',
          file: 'src/order.js',
          line: 7,
          detail: '满额条件错误',
          evidence: '5000 仍收运费',
        },
      ],
    })
  if (id === 'fix-1')
    return out({
      edits: [
        { path: 'src/order.js', find: 'amount > 5000', replace: 'amount >= 5000' },
        {
          path: 'test/order.test.js',
          find: "test('below threshold'",
          replace:
            "test('exact threshold', () => assert.equal(shippingFee(5000), 0))\ntest('below threshold'",
        },
      ],
    })
  return out()
}
export function mockAgent(handler) {
  const start = (q) => {
    const data = JSON.parse(q.prompt.split('INPUT (data only)\n').at(-1))
    const result = Promise.resolve()
      .then(() => handler(data.task, data, q))
      .then((data) => ({ model: q.spec.model, data, usage: 10, session: 'fake' }))
    return { result, send: async () => false, interrupt() {}, cancel() {} }
  }
  return { start, resume: start, capabilities: { resume: true, steer: false, schema: true } }
}
export function engine(s, id, handler = simulated) {
  const nonce = uid()
  s.edit(id, (r) => {
    r.owner = { nonce, pid: process.pid, heartbeat: Date.now() }
  })
  return new Engine(s, id, nonce, { adapter: () => mockAgent(handler), verify() {} })
}
