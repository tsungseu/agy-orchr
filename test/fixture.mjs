import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../', import.meta.url))
fs.mkdirSync(path.join(root, '.accept'), { recursive: true })
export const baseDir = fs.mkdtempSync(path.join(root, '.accept', 'unit-'))
process.env.PLUGIN_DATA = path.join(baseDir, 'private')
process.env.PLUGIN_ROOT = path.join(root, 'dist', 'agy-orche')
const { Store } = await import('../src/store.ts')
const { propose } = await import('../src/plan.ts')
const { consent } = await import('../src/control.ts')
const { Engine } = await import('../src/engine.ts')
const { treeBase } = await import('../src/git.ts')
const { uid } = await import('../src/common.ts')
export const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=' + path.join(baseDir, 'disabled-hooks'),
      '-c',
      'user.name=Agy Orche Test',
      '-c',
      'user.email=test@orche.invalid',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim()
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
  return consent(s, 'ORCHE OK ' + r.gate.code, {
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
export function cleanup(project, s) {
  try {
    for (const r of s.all())
      for (const name of [r.tree, ...r.tasks.map((t) => t.tree)].filter(Boolean)) {
        const resolved = path.resolve(name)
        const boundary = path.resolve(treeBase(), 'orche-' + r.id + '-')
        assert.ok(
          resolved.startsWith(boundary) &&
            path.basename(resolved) === path.basename(project).replaceAll(' ', '-'),
        )
        if (!fs.existsSync(resolved)) continue
        assert.equal(fs.realpathSync.native(resolved), resolved)
        assert.equal(git(resolved, 'status', '--porcelain'), '', 'Preserve dirty test tree')
        git(project, 'worktree', 'remove', resolved)
        const parent = path.dirname(resolved)
        if (fs.existsSync(parent) && !fs.readdirSync(parent).length) fs.rmdirSync(parent)
      }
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
