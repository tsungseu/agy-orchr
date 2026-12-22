import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cleanupTrees, engine, fixture, git, out, simulated } from './fixture.mjs'
import { addTree, treePath } from '../src/git.ts'
import { statusConfig, statusText } from '../src/line.ts'
import { report, view } from '../src/view.ts'

const request = () =>
  out({
    kind: 'decision',
    verdict: 'blocked',
    messages: [{ type: 'question', to: 'user', body: 'summary=brief|detailed' }],
  })
const next = (text) => text.split('\n').find((line) => line.startsWith('下一步  '))

test('并行任务仍在运行时显示有效待决门，失效门不冒充可选待办', async (t) => {
  const f = fixture((v) => {
    v.settings = { rounds: 1, writers: 2, parallelism: 2 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  let active
  const waiting = await engine(s, r.id, async (id) => {
    if (id === 'stock') {
      await new Promise((resolve) => setImmediate(resolve))
      active = view(s)
    }
    return request()
  }).run()
  assert.match(next(active), /后台仍在运行.*有效待决任务门 1/)
  assert.equal(waiting.gates.length, 2)
  assert.match(next(view(s)), /有效待决任务门 2/)
  const [first, second] = waiting.gates
  s.edit(r.id, (run) => {
    run.gates[0].digest = 'invalid'
  })
  const mixed = view(s)
  assert.match(next(mixed), /有效待决任务门 1.*失效/)
  assert.ok(!mixed.includes(first.code))
  assert.ok(mixed.includes(second.code))
  assert.ok(!view(s, { since: 0 }).includes(second.code))
  assert.ok(!report(s, s.get()).includes(second.code))
  const stale = s.edit(r.id, (run) => {
    run.gates[1].expires = Date.now() - 1000
  })
  const file = path.join(s.dir, 'snapshot.json')
  const before = fs.readFileSync(file)
  s.db.exec('PRAGMA query_only=ON')
  const text = view(s)
  assert.match(next(text), /失效.*停止.*重新规划/)
  assert.doesNotMatch(next(text), /末门同意|\/orchr resume/)
  assert.ok(!text.includes(second.code))
  assert.match(report(s, s.get()), /下一步.*失效/)
  assert.deepEqual(s.get(), stale)
  assert.deepEqual(fs.readFileSync(file), before)
})

test('软停只依据绑定有效的预算门提示单次放行', async (t) => {
  const f = fixture((v) => {
    v.settings = { writers: 2, calls: 4, rounds: 1 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  const waiting = await engine(s, r.id).run()
  const gate = waiting.gates.find((g) => g.kind === 'budget')
  assert.ok(gate)
  assert.match(next(view(s)), /预算软停.*单次放行/)
  const live = structuredClone(waiting)
  live.owner = { pid: process.pid, nonce: 'fixture', heartbeat: Date.now() }
  assert.match(report(s, live), /下一步.*后台仍在运行.*预算软停.*单次放行/)
  s.edit(r.id, (run) => {
    run.gates.find((g) => g.kind === 'budget').digest = 'invalid'
  })
  const text = view(s)
  assert.match(next(text), /没有有效运行门.*停止后重新规划/)
  assert.doesNotMatch(next(text), /单次放行|\/orchr resume/)
  assert.ok(!text.includes(gate.code))
})

test('失效方案的时间线与报告不提示批准，状态栏检查不写配置或快照', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const { s, r, project } = f
  const settings = path.join(s.dir, 'fixture-settings.json')
  const snapshot = path.join(s.dir, 'snapshot.json')
  const body = JSON.stringify({ statusLine: { command: 'custom' }, other: true })
  fs.writeFileSync(settings, body)
  assert.match(next(view(s, { since: 0 })), /方案审批有效/)
  s.edit(r.id, (run) => {
    run.gate.digest = 'invalid'
  })
  const before = fs.readFileSync(snapshot)
  s.db.exec('PRAGMA query_only=ON')
  assert.match(next(view(s, { since: 0 })), /审批绑定已失效/)
  assert.match(report(s, s.get()), /下一步.*审批绑定已失效/)
  assert.ok(!report(s, s.get()).includes(r.gate.code))
  assert.ok(!statusText({ cwd: project }).includes(r.gate.code))
  const config = statusConfig('inspect', settings, s.dir)
  assert.equal(config.hasExisting, true)
  assert.match(config.info, /只读.*自定义/)
  assert.equal(fs.readFileSync(settings, 'utf8'), body)
  assert.equal(fs.existsSync(path.join(s.dir, 'statusline-previous.json')), false)
  assert.deepEqual(fs.readFileSync(snapshot), before)
})

test('复审覆盖、签收提交、逐项证据和剩余回合可独立核对', async (t) => {
  const f = fixture((v) => {
    v.settings = { rounds: 1, writers: 1, calls: 20 }
  })
  t.after(f.cleanup)
  const { s, r } = f
  let active
  const end = await engine(s, r.id, (id) => {
    if (id === 'review-1') active = view(s, { task: id, limit: 1 })
    return simulated(id)
  }).run()
  assert.equal(end.state, 'delivered', end.reason)
  assert.match(active, /派工已用 1\/6 回合.*剩余 5 回合/)
  const review = end.tasks.find((task) => task.kind === 'review')
  assert.notEqual(review.reviewedCommit, end.head)
  for (const text of [view(s), view(s, { task: 'signoff' }), report(s, end)]) {
    assert.ok(text.includes('独立复审提交 ' + review.reviewedCommit))
    assert.ok(text.includes(review.reviewedCommit + '..' + end.head))
    assert.ok(text.includes('签收核对提交 ' + end.head))
    assert.match(text, /与当前交付提交一致/)
  }
  assert.match(view(s, { task: review.id }), /review-1#1.*5000 仍收运费/)
  assert.match(report(s, end), /结束时剩余 5 回合.*不可续用/)
  const old = structuredClone(end)
  delete old.tasks.find((task) => task.kind === 'review').reviewedCommit
  assert.match(report(s, old), /独立复审提交 未记录.*无法判断覆盖范围/)
})

test('缺少写入意图的异常记录可只读诊断，不误导恢复', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const { s, r } = f
  s.edit(r.id, (run) => {
    run.state = 'blocked'
    run.dispatches.push({
      id: 'damaged',
      task: 'order',
      usage: 0,
      started: 1,
      ended: 2,
      outcome: 'writing',
    })
  })
  const before = s.get()
  s.db.exec('PRAGMA query_only=ON')
  const hint = next(view(s))
  assert.match(hint, /order.*缺少写入意图证据.*保留工作树/)
  assert.doesNotMatch(hint, /@undefined|\/orchr resume/)
  assert.match(report(s, before), /缺少写入意图证据/)
  assert.deepEqual(s.get(), before)
})

function temporaryTree(t) {
  const f = fixture()
  t.after(f.cleanup)
  const { project, s, r } = f
  const tree = treePath(r.plan.treeRoot, project, r.id, 'delivery')
  addTree(project, r.plan.base, tree, r.plan.delivery)
  s.edit(r.id, (run) => {
    run.tree = tree
    run.head = r.plan.base
  })
  return { ...f, tree, parent: path.dirname(tree) }
}

function deletionError(tree) {
  return Object.assign(new Error('fixture Git removal failure'), {
    status: 1,
    stderr: `error: failed to delete '${tree}': Permission denied\n`,
  })
}

test('Git 已注销但遗留原空目录，短暂占用只重试空目录删除', (t) => {
  const { project, s, tree, parent } = temporaryTree(t)
  const original = fs.rmdirSync
  let calls = 0
  const mock = t.mock.method(fs, 'rmdirSync', (dir, ...args) => {
    if (dir === tree && ++calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    return original(dir, ...args)
  })
  try {
    cleanupTrees(project, s, (repo, dir) => {
      // Keep the original directory object while Git removes the real registration and checkout.
      const empty = dir + '.empty'
      fs.renameSync(dir, empty)
      fs.mkdirSync(dir)
      for (const name of fs.readdirSync(empty)) fs.renameSync(path.join(empty, name), path.join(dir, name))
      git(repo, 'worktree', 'remove', dir)
      fs.renameSync(empty, dir)
      throw deletionError(dir)
    })
  } finally {
    mock.mock.restore()
  }
  assert.equal(calls, 3)
  assert.equal(fs.existsSync(parent), false)
  assert.equal(git(project, 'worktree', 'list', '--porcelain', '-z').split('worktree ').length, 2)
})

test('未注销、脏目录、工作树分支变化及无关 Git 异常均保留现场', (t) => {
  const { project, s, tree, r } = temporaryTree(t)
  assert.throws(
    () =>
      cleanupTrees(project, s, () => {
        throw deletionError(tree)
      }),
    /仍登记/,
  )
  const failure = new Error('unrelated Git error')
  assert.throws(
    () =>
      cleanupTrees(project, s, () => {
        throw failure
      }),
    (e) => e === failure,
  )
  const file = path.join(tree, 'manual.txt')
  fs.writeFileSync(file, 'preserve')
  try {
    assert.throws(() => cleanupTrees(project, s), /Preserve dirty test tree/)
    assert.equal(fs.readFileSync(file, 'utf8'), 'preserve')
  } finally {
    fs.unlinkSync(file)
  }
  git(tree, 'switch', '-q', '-c', 'fixture-other')
  try {
    assert.throws(() => cleanupTrees(project, s), /分支/)
  } finally {
    git(tree, 'switch', '-q', r.plan.delivery)
  }
})

test('测试目录父路径被重定向时拒绝清理', (t) => {
  const { project, s, tree, parent } = temporaryTree(t)
  const moved = parent + '.original'
  fs.renameSync(parent, moved)
  try {
    fs.symlinkSync(moved, parent, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      assert.throws(() => cleanupTrees(project, s), /重定向/)
      assert.ok(fs.existsSync(path.join(tree, '.git')))
    } finally {
      fs.unlinkSync(parent)
    }
  } finally {
    fs.renameSync(moved, parent)
  }
})

test('原空父目录持续占用时有限重试并抛出原错误', (t) => {
  const { project, s, tree, parent, r } = temporaryTree(t)
  const original = fs.rmdirSync
  const busy = Object.assign(new Error('persistent busy'), { code: 'EPERM' })
  let calls = 0
  const mock = t.mock.method(fs, 'rmdirSync', (dir, ...args) => {
    if (dir !== parent) return original(dir, ...args)
    calls++
    throw busy
  })
  try {
    assert.throws(
      () => cleanupTrees(project, s),
      (e) => e === busy,
    )
    assert.equal(calls, 4)
    assert.deepEqual(fs.readdirSync(parent), [])
  } finally {
    mock.mock.restore()
    if (!fs.existsSync(tree)) git(project, 'worktree', 'add', '-q', tree, r.plan.delivery)
  }
})
