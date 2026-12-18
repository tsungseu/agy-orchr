/** Test fixture helper. It cannot approve a run, change an existing checkout or receive arbitrary commands. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { Store } from '../src/store.ts'
import { git, head, dirty } from '../src/git.ts'
import { child, exe, sync } from '../src/process.ts'
import { mkdir, real, scrub, hash } from '../src/common.ts'
import { approval } from '../src/plan.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const fixture = path.join(root, 'example', 'checkout-service')
const command = process.argv[2] ?? '--prepare'
const files = [
  'README.md',
  'package.json',
  'src/order.js',
  'src/stock.js',
  'test/order.test.js',
  'test/stock.test.js',
]
const cross = process.argv.includes('--cross-review')
const goal = cross
  ? '/orche 用 cross-review 模板审查当前示例。请用 orche_context 查看基线及文件，只读制定方案后用 orche_propose 等我确认。' +
    '先用 compareBase=true 复现原有失败。只安排一个 codex 实施任务 checkout，只修 subtotal 乘数量和 canReserve 库存边界，暂不改其他函数。' +
    'paths 精确为 src/order.js、src/stock.js、test/order.test.js、test/stock.test.js，额外只读 README.md。' +
    '全新的 Gemini 复审全部业务规则，找出剩余缺陷和漏测，然后交给 Codex 修复、补回归测试、最终签收。' +
    '验收包含 README 的三个规则、交付测试通过、原工作区不变。唯一测试命令为 ["node","--test"]，仅交付本地分支。禁止执行命令、写入或代替用户发出批准。'
  : '/orche 使用 parallel 模板给结算示例制订修复方案，请先调用 orche_context，只读分析并调用 orche_propose，等待确认。' +
    'compareBase=true，先保存基线测试。两个无依赖的任务分别为 order 由 codex 只修 subtotal 乘数量，paths 为 src/order.js 和 test/order.test.js，' +
    'stock 由 claude 只修库存边界，paths 为 src/stock.js 和 test/stock.test.js。都可额外读取 README.md。实施时不要修其他函数。' +
    '新的 Gemini 审查会话核对 README 的全部三条业务规则及遗漏的边界，再由 Codex 做复核、必要的修复、补回归测试并签收。' +
    '请写明全部三条业务规则及原分支不变的验收条件。只运行 ["node","--test"]，仅本地分支交付。禁止执行命令、修改文件或自行批准。'

function prepare() {
  const base = fs.mkdtempSync(path.join(mkdir(path.join(root, '.accept')), 'live-'))
  const project = mkdir(path.join(base, 'checkout-service'))
  for (const f of files) {
    const to = path.join(project, f)
    mkdir(path.dirname(to))
    fs.copyFileSync(path.join(fixture, f), to, fs.constants.COPYFILE_EXCL)
  }
  git(project, 'init', '-q', '-b', 'main')
  git(project, 'config', 'core.autocrlf', 'false')
  git(project, 'add', '--', ...files)
  git(project, 'commit', '-qm', 'Example: checkout service with a missing boundary case')
  const baseline = sync(process.execPath, ['--test'], project, { fail: false })
  assert.equal(baseline.status, 1, '演示用例需要两个预期失败')
  assert.match(baseline.stdout, /pass 6\b/)
  assert.match(baseline.stdout, /fail 2\b/)
  console.log('已创建独立的示例仓库。原始测试 6 通过，2 失败。\n' + project + '\n' + head(project))
  return project
}

async function plan(project) {
  const settings = {
    permissions: {
      allow: ['orche_context', 'orche_propose', 'orche_view'].map((k) => 'mcp(agy-orche_orche/' + k + ')'),
      deny: ['command(*)', 'write_file(*)'],
    },
  }
  const cp = child(
    exe('agy'),
    [
      '-p',
      goal,
      '--model',
      'gemini-4-neon-xhigh',
      '--output-format',
      'stream-json',
      '--settings',
      JSON.stringify(settings),
      '--print-timeout',
      '480s',
    ],
    project,
    process.env,
  )
  cp.stdin.end()
  cp.stderr.resume()
  let success = false
  const lines = createInterface({ input: cp.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    let e
    try {
      e = JSON.parse(line)
    } catch {
      return
    }
    if (e.event === 'init') console.log('当前主模型 ' + scrub(e.init?.model))
    if (e.event === 'step_update' && e.step_update?.state === 'DONE' && e.step_update.tool_name) {
      const tool = e.step_update.tool_info?.parameters?.ToolName || e.step_update.tool_name
      console.log('调用 ' + scrub(tool) + (e.step_update.tool_info?.error ? ' [失败]' : ''))
    }
    if (e.event === 'result') success = e.result.status === 'SUCCESS'
  })
  const code = await new Promise((ok, no) => {
    cp.once('error', no)
    cp.once('close', ok)
  })
  const s = new Store(project)
  try {
    const r = s.maybe()
    assert.ok(
      success && code === 0 && r?.state === 'pending',
      '未生成待确认方案，请在该示例目录使用 agy 重新检查 /orche-view 和 /orche doctor。',
    )
    console.log('\n' + approval(r))
    console.log('\n请进入该示例仓库的 agy 主会话，核对服务、模型、范围和预算，再自行发出确认语。')
    console.log(
      '核对分工、独立复审及交付结果时在源码根目录运行以下命令。\nnpm run accept -- --verify "' +
        project +
        '"',
    )
  } finally {
    s.close()
  }
}

function verify(project) {
  assert.ok(project, '请提供独立的示例仓库路径')
  project = real(project)
  const s = new Store(project)
  try {
    const r = s.get()
    assert.equal(r.state, 'delivered', r.reason || r.state)
    assert.equal(head(project), r.plan.base, '原始提交发生变化')
    assert.equal(dirty(project), false)
    assert.equal(git(project, 'branch', '--show-current'), 'main')
    assert.equal(git(project, 'rev-parse', 'refs/heads/' + r.plan.delivery), r.head)
    assert.equal(head(r.tree), r.head)
    assert.equal(dirty(r.tree), false)
    for (const f of files.filter((x) => x.endsWith('.js'))) {
      const origin = git(project, 'cat-file', 'blob', r.plan.base + ':' + f).replace(/\r\n/g, '\n')
      const template = fs
        .readFileSync(path.join(fixture, f), 'utf8')
        .replace(/\r\n/g, '\n')
        .replace(/\n$/, '')
      assert.equal(hash(origin), hash(template), '基线与示例不匹配 ' + f)
    }
    const task = (k) => r.tasks.find((t) => t.id === k)
    if (r.plan.template === 'cross-review') {
      assert.equal(task('checkout')?.agent, 'codex')
      assert.equal(r.plan.tasks.length, 1)
    } else {
      const a = task('order'),
        b = task('stock')
      assert.equal(a?.agent, 'codex')
      assert.equal(b?.agent, 'claude')
      assert.ok(Math.max(a.started, b.started) < Math.min(a.ended, b.ended), '未观察到并行派工')
      assert.notEqual(a.tree, b.tree)
    }
    const reviews = r.tasks.filter((t) => t.kind === 'review')
    assert.ok(reviews.length && reviews.every((t) => t.agent === 'agy' && t.readOnly))
    assert.ok(
      reviews.some((t) =>
        t.result?.findings.some((f) => /5,?000|满额|免运费|包邮/.test(f.detail + f.evidence)),
      ),
      '缺少独立审查发现阈值问题的证据',
    )
    const final = r.tasks.at(-1)
    assert.ok(final.kind === 'signoff' && final.agent === 'codex' && final.result?.verdict === 'pass')
    const verify = r.tasks.filter((t) => t.kind === 'verify').at(-1)
    assert.equal(verify.passed, true)
    const evidence = s
      .artifacts(r.id)
      .filter((a) => a.kind === 'test')
      .map((a) => ({ task: a.task, log: s.read(r.id, a.id) }))
    const result = evidence.findLast((a) => a.task === verify.id)?.log || ''
    assert.match(result, /exit=0/)
    assert.match(result, /fail 0\b/)
    assert.ok(Number(result.match(/pass (\d+)/)?.[1]) > 8, '缺少新增回归测试')
    assert.ok(
      evidence.some(
        (a) => /fail 2\b/.test(a.log) && r.tasks.find((t) => t.id === a.task)?.kind === 'baseline',
      ),
      '缺少失败基线证据',
    )
    const code = git(
      project,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      r.plan.base,
      r.head,
      '--',
      'test/order.test.js',
    )
    assert.match(code, /^\+.*(?:5_?000|threshold|满额|边界)/im, '未找到阈值回归测试变更')
    const models = Object.fromEntries(r.dispatches.filter((d) => d.model).map((d) => [d.task, d.model]))
    console.log(
      JSON.stringify(
        {
          run: r.id,
          state: r.state,
          base: r.plan.base,
          delivery: r.plan.delivery,
          head: r.head,
          models,
          tests: result.match(/(?:pass|fail) \d+/g),
          calls: r.calls,
          reportedTokens: r.tokens,
          report: r.report,
        },
        null,
        2,
      ),
    )
  } finally {
    s.close()
  }
}

if (command === '--verify') verify(process.argv[3])
else {
  assert.ok(
    ['--prepare', '--live', '--cross-review'].includes(command),
    '仅支持 --prepare，--live [--cross-review] 或 --verify <项目路径>',
  )
  const project = prepare()
  if (command === '--live') await plan(project)
  else
    console.log(
      '未发起任何模型请求。请从该目录启动 agy，使用 /model 选择 Gemini 4 Neon XHigh，发送以下目标。\n\n' +
        goal,
    )
}
