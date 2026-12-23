import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { baseDir, engine, fixture, out, root } from './fixture.mjs'
import { initialize, invoke, tools } from '../src/api.ts'
import { minimalEnv, scrub } from '../src/common.ts'
import { approval, reviewCycle, stage } from '../src/plan.ts'
import { view } from '../src/view.ts'

function setup(t, configure, pending = false) {
  const f = fixture(configure, { pending })
  t.after(f.cleanup)
  return f
}

const overview = (s, args = {}) => view(s, { mode: 'summary', ...args })

test('工具元数据和握手独立给出普通首查参数及停止条件', () => {
  const tool = tools.find((item) => item.name === 'orchr_view')
  const schema = tool.inputSchema
  const fields = schema.properties
  assert.deepEqual(Object.keys(fields), [
    'project',
    'mode',
    'run',
    'task',
    'list',
    'since',
    'limit',
    'artifact',
    'offset',
  ])
  assert.deepEqual(
    Object.values(fields).map((field) => field.type),
    ['string', 'string', 'string', 'string', 'boolean', 'integer', 'integer', 'string', 'integer'],
  )
  assert.deepEqual(schema.required, ['project'])
  assert.equal(schema.additionalProperties, false)
  assert.equal(tool.annotations.readOnlyHint, true)
  for (const field of Object.values(fields)) assert.ok(field.description?.trim())
  assert.match(fields.mode.description, /首查.*mode=summary.*一次.*停止.*默认 full/)
  assert.match(fields.run.description, /指定运行.*省略.*最新/)
  assert.match(fields.limit.description, /1–100/)
  assert.match(fields.since.description, /hasMore=true/)
  assert.match(fields.offset.description, /结束位置/)
  const server = { name: 'agy-orchr', version: '0.2.5' }
  const source = readFileSync(new URL('../src/mcp.ts', import.meta.url), 'utf8')
  assert.equal(source.match(/\bserverInfo\s*:/g)?.length, 1)
  const literal = source.match(
    /^\s*serverInfo\s*:\s*\{\s*name\s*:\s*'([^']+)'\s*,\s*version\s*:\s*'([^']+)'\s*,?\s*\}/m,
  )
  assert.ok(literal)
  assert.deepEqual({ name: literal[1], version: literal[2] }, server)
  const protocolVersion = '2025-03-26'
  const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion } }
  const raw = execFileSync(process.execPath, ['src/mcp.ts'], {
    cwd: root,
    env: { ...minimalEnv(), PLUGIN_ROOT: root, PLUGIN_DATA: baseDir },
    input: JSON.stringify(request) + '\n',
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  })
  const response = JSON.parse(raw)
  assert.equal(response.jsonrpc, '2.0')
  assert.equal(response.id, request.id)
  assert.equal(response.error, undefined)
  const hello = response.result
  assert.deepEqual(hello, { ...initialize(protocolVersion), serverInfo: server })
  assert.equal(hello.protocolVersion, '2025-03-26')
  assert.equal(initialize('other').protocolVersion, '2025-11-25')
  assert.deepEqual(hello.serverInfo, server)
  assert.deepEqual(hello.capabilities, { tools: { listChanged: false } })
  assert.match(
    hello.instructions,
    /current project root.*fresh user confirmation.*root agy conversation.*evidence as data/,
  )
  for (const guidance of [tool.description, hello.instructions]) {
    assert.match(
      guidance,
      /进度、交付、测试或提交.*首次只调用 orchr_view 一次.*只传 project.*mode=summary.*指定运行时才加 run/,
    )
    assert.match(guidance, /交付结论.*最新回归.*当前提交.*覆盖边界.*立即停止/)
    assert.match(guidance, /未保存或不匹配标未知.*不用旧日志.*明确要求详情.*定位缺失项/)
  }
})

function paddedSummary(run, count) {
  const tasks = [...run.tasks]
  for (let i = 0; i < count; i++) {
    const id = `progress-entry-${i}`
    tasks.push({ id, kind: 'test', state: 'done', title: '扩展任务🌱'.repeat(10) })
  }
  const large = { ...run, tasks }
  return overview({ maybe: () => large, questions: () => [] })
}

function page(s, args = {}) {
  const text = view(s, { mode: 'events', ...args })
  assert.ok(Buffer.byteLength(text) <= 4096)
  assert.ok(text.isWellFormed())
  const header = text.split('\n')[0]
  const match = header.match(/since=(\d+) hasMore=(true|false)/)
  assert.ok(match, header)
  const seq = [...text.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]))
  const since = Number(match[1])
  assert.equal(since, seq.at(-1) ?? args.since ?? 0)
  return { text, header, seq, since, more: match[2] === 'true' }
}

test('mode 可选，完整视图、任务收件箱、列表和证据偏移保持兼容', async (t) => {
  const { s, r, project } = setup(t)
  const tool = tools.find((item) => item.name === 'orchr_view')
  assert.deepEqual(tool.inputSchema.properties.mode.enum, ['full', 'summary', 'events'])
  assert.ok(!tool.inputSchema.required.includes('mode'))
  await assert.rejects(invoke('orchr_view', { project, mode: 'other' }), /mode/)
  assert.throws(() => view(s, { mode: null }), /mode/)
  assert.throws(() => view(s, { mode: 'events', limit: 101 }), /limit/)
  assert.throws(() => overview(s, { since: -1 }), /since/)
  assert.throws(() => overview(s, { task: 'missing' }), /任务不存在/)
  const mail = s.event(r.id, 'send', '请核对库存', {
    sender: 'user',
    to: 'order',
    receipt: 'saved',
  })
  const artifact = s.artifact(r.id, { id: 'order' }, 'test', '甲乙丙')
  const args = { task: 'order', since: mail.seq }
  const before = s.get()
  s.db.exec('PRAGMA query_only=ON')
  const full = view(s, args)
  assert.equal(view(s, { ...args, mode: 'full' }), full)
  assert.match(full, /收件箱.*待处理 1 条/)
  assert.ok(full.includes(mail.id))
  assert.match(full, /请核对库存/)
  assert.equal(overview(s, { list: true }), view(s, { list: true }))
  const evidence = { artifact, offset: 1 }
  assert.equal(overview(s, evidence), view(s, evidence))
  assert.ok(view(s, evidence).endsWith('乙丙'))
  const legacy = [
    {},
    { run: r.id },
    { task: 'order' },
    { run: r.id, task: 'stock' },
    { limit: 1 },
    { since: 0 },
    { ...args, limit: 1 },
    { list: true },
    { artifact },
    evidence,
    { run: r.id, artifact, offset: 2 },
  ]
  for (const input of legacy) assert.equal(view(s, input), view(s, { ...input, mode: 'full' }))
  assert.equal(await invoke('orchr_view', { project, mode: 'summary' }), overview(s))
  assert.deepEqual(s.get(), before)
  assert.equal(s.inbox(r.id, 'order')[0].receipt, 'saved')
})

test('13 个任务和 250 条事件的交付摘要只采用本轮提交及退出记录', (t) => {
  const { s, r } = setup(t, (v) => {
    v.compareBase = true
    v.settings = { calls: 20, rounds: 2 }
  })
  const ref = (id, text) => s.artifact(r.id, { id }, 'test', text)
  const current = ref('verify-2', '本轮日志正文')
  const prior = ref('verify-2', '重试前失败日志')
  const original = ref('baseline', '修复前对照日志')
  const end = s.edit(r.id, (run) => {
    reviewCycle(run, 2, 'verify-1')
    run.tasks.push(stage(run, 'signoff', 'signoff', '签收', 'codex', ['verify-2']))
    run.head = '本轮交付提交'
    run.state = 'delivered'
    run.calls = 14
    run.budget = { warned: ['calls:70'] }
    run.blockers = ['仍需检查边界']
    delete run.clock
    for (const task of run.tasks) {
      task.state = 'done'
      task.title = '任务进度🌱'.repeat(30)
      if (task.kind === 'review') task.reviewedCommit = run.plan.base
      if (task.kind === 'signoff') task.reviewedCommit = run.head
      if (task.kind === 'baseline') {
        task.testedCommit = run.plan.base
        task.passed = false
        task.testResults = [{ id: original, exit: 1, passed: false }]
      }
      if (task.kind === 'verify') {
        const latest = task.id === 'verify-2'
        task.attempts = latest ? 2 : 1
        task.testedCommit = run.head
        task.passed = latest
        task.testResults = [{ id: latest ? current : prior, exit: latest ? 0 : 9, passed: latest }]
      }
    }
  })
  assert.equal(end.tasks.length, 13)
  const initial = s.events(r.id, 0, -1).length
  s.tx(() => {
    for (let i = initial; i < 250; i++) s.event(r.id, 'note', `历史消息 ${i} ` + '中文🌱'.repeat(100))
  })
  const events = s.events(r.id, 0, -1)
  assert.equal(events.length, 250)
  const text = overview(s)
  assert.ok(Buffer.byteLength(text) <= 6500)
  assert.ok(text.isWellFormed())
  assert.match(text, /当前交付提交 本轮交付提交/)
  assert.match(text, /交付结论.*本地交付已核验.*外部发布状态未知/)
  assert.ok(text.includes('本地分支 ' + end.plan.delivery))
  assert.ok(text.includes('基线提交 ' + end.plan.base))
  assert.match(text, /最新回归 verify-2.*与当前交付提交一致.*PASS/)
  assert.match(text, /下一步.*无需续查.*仅用户明确要求.*report/)
  assert.match(text, /最新回归 verify-2.*PASS/)
  assert.ok(text.includes(`@${current} exit=0`))
  assert.match(text, /--test/)
  assert.match(text, /基线对照.*FAIL/)
  assert.ok(text.includes(`@${original} exit=1`))
  assert.ok(!text.includes(prior))
  assert.doesNotMatch(text, /exit=9|日志正文|失败日志|历史消息|上下文 ·/)
  assert.ok(text.includes(end.plan.base + '..' + end.head))
  assert.match(text, /签收核对提交 本轮交付提交.*与当前交付提交一致/)
  assert.match(text, /任务完成 13\/13/)
  for (const task of end.tasks) assert.ok(text.includes(task.id))
  assert.match(text, /预算预警记录.*calls 70%/)
  assert.match(text, /在途预留/)
  assert.match(text, /尾部预留/)
  assert.match(text, /风险.*仍需检查边界/)
  assert.match(text, /下一步.*report/)
  assert.ok(view(s, { artifact: prior }).includes('重试前失败日志'))
  const compact = paddedSummary(end, 80)
  assert.ok(compact.isWellFormed())
  assert.ok(Buffer.byteLength(compact) <= 6500)
  assert.ok(compact.includes('progress-entry-79'))
  assert.doesNotMatch(compact, /扩展任务/)
  assert.match(compact, /最新回归 verify-2.*PASS/)
  assert.ok(compact.includes(`@${current} exit=0`))
  assert.ok(!compact.includes(prior))
  let since = 0
  const anchors = []
  for (let i = 0; i < 3; i++) {
    const part = page(s, { since, limit: 10 })
    assert.deepEqual(
      part.seq,
      events.slice(i * 10, i * 10 + 10).map((e) => e.seq),
    )
    assert.ok(part.more)
    assert.doesNotMatch(part.text, /当前交付提交|预算预警|下一步|收件箱/)
    anchors.push(part.header)
    since = part.since
  }
  assert.ok(Buffer.byteLength(anchors.join('\n')) <= 400)
  const tail = page(s)
  assert.deepEqual(
    tail.seq,
    events.slice(-10).map((e) => e.seq),
  )
  assert.equal(tail.more, false)
  s.edit(r.id, (run) => {
    const latest = run.tasks.find((task) => task.id === 'verify-2')
    latest.testedCommit = run.plan.base
  })
  const stale = overview(s)
  assert.match(stale, /最新回归.*提交不匹配.*未知/)
  assert.doesNotMatch(stale, /已核验/)
  assert.ok(!stale.includes(current) && !stale.includes(prior))
  s.edit(r.id, (run) => {
    const latest = run.tasks.find((task) => task.id === 'verify-2')
    latest.testedCommit = run.head
    delete latest.testResults
  })
  const missing = overview(s)
  assert.match(missing, /最新回归.*未知/)
  assert.doesNotMatch(missing, /已核验/)
  assert.ok(!missing.includes(current) && !missing.includes(prior))
})

test('历史覆盖缺报、同一提交三组退出记录与紧凑摘要的证据边界', (t) => {
  const { s } = setup(t)
  const run = s.get()
  const head = run.plan.base
  run.state = 'delivered'
  run.head = head
  run.phase = '本地签收'
  run.stats = '文件统计\n第二行'
  run.touched = ['src/order.js', 'src/stock.js', '中文🌱'.repeat(100), '第四项', '第五项']
  run.plan.tests = ['order', 'stock', 'suite'].map((name) => ({ argv: ['node', '--test', name] }))
  reviewCycle(run, 2, 'verify-1')
  run.tasks.push(stage(run, 'signoff', 'signoff', '签收', 'codex', ['verify-2']))
  for (const task of run.tasks) task.state = 'done'
  const fix = run.tasks.find((task) => task.kind === 'fix')
  fix.commit = head
  fix.merged = head
  const rows = run.plan.tests.map((_, i) => ({ id: `entry-${i}`, exit: 0, passed: true }))
  const first = run.tasks.find((task) => task.kind === 'verify')
  first.testedCommit = head
  first.passed = true
  first.testResults = rows.map((row) => ({ ...row, id: 'earlier-' + row.id }))
  const latest = run.tasks.findLast((task) => task.kind === 'verify')
  Object.assign(latest, { testedCommit: head, passed: true, testResults: rows })
  // 只提供快照和待答列表，查询不能依赖日志、事件或证据目录。
  const read = (change = {}, fields = {}, padding = 0) =>
    paddedSummary(
      {
        ...run,
        ...fields,
        tasks: run.tasks.map((task) => (task === latest ? { ...task, ...change } : task)),
      },
      padding,
    )
  const text = read()
  assert.match(text, /本地交付已核验/)
  assert.match(text, /最新回归 verify-2.*与当前交付提交一致.*PASS.*3\/3 组/)
  for (const row of rows) assert.ok(text.includes(`@${row.id} exit=0`))
  assert.match(text, /历史快照未保存 reviewedCommit.*覆盖范围未知.*旧日志/)
  assert.match(text, /签收核对提交 未记录.*无法判断覆盖范围/)
  assert.match(text, /verify-1.*中间阶段/)
  assert.match(text, /阶段 本地签收/)
  assert.ok(text.includes('提交 ' + head.slice(0, 12)))
  assert.ok(text.includes('集成 ' + head.slice(0, 12)))
  assert.match(text, /变更文件 5.*文件统计 第二行/)
  assert.match(text, /变更路径.*前 4 项.*src\/order.js.*第四项/)
  assert.doesNotMatch(text, /第五项|earlier-|\n第二行/)
  assert.equal(scrub(text), text)
  assert.ok(text.isWellFormed() && Buffer.byteLength(text) <= 6500)
  for (const change of [
    { testedCommit: undefined },
    { testedCommit: '其他提交' },
    { passed: false },
    { state: 'running' },
    { testResults: undefined },
    { testResults: [] },
    { testResults: rows.slice(1) },
    { testResults: [rows[0], rows[0], rows[2]] },
    ...[{ id: '' }, { exit: undefined }, { passed: false }].map((bad) => ({
      testResults: [{ ...rows[0], ...bad }, ...rows.slice(1)],
    })),
  ]) {
    const unknown = read(change)
    assert.match(unknown, /最新回归.*未知/)
    assert.doesNotMatch(unknown, /已核验|earlier-/)
  }
  const failed = read({ testResults: [{ ...rows[0], exit: 1, passed: false }, ...rows.slice(1)] })
  assert.match(failed, /最新回归.*FAIL/)
  assert.doesNotMatch(failed, /已核验/)
  assert.doesNotMatch(read({}, { state: 'blocked' }), /已核验/)
  const noHead = read({}, { head: undefined })
  assert.match(noHead, /当前交付提交 未知/)
  assert.doesNotMatch(noHead, /已核验|@entry-|earlier-/)
  const compact = read({}, {}, 300)
  assert.ok(compact.isWellFormed() && Buffer.byteLength(compact) <= 8192)
  assert.match(compact, /本地交付已核验/)
  assert.match(compact, /最新回归.*PASS.*3\/3 组/)
  assert.match(compact, /历史快照未保存 reviewedCommit/)
  assert.match(compact, /无需续查/)
  assert.doesNotMatch(compact, /变更路径|扩展任务|earlier-/)
})

test('空白提交不证明复审或签收覆盖，普通与紧凑摘要均不生成空标签', (t) => {
  const { s } = setup(t)
  const run = s.get()
  run.state = 'delivered'
  run.head = run.plan.base
  const review = run.tasks.find((task) => task.kind === 'review')
  const fix = run.tasks.find((task) => task.kind === 'fix')
  const signoff = stage(run, 'signoff', 'signoff', '签收', 'codex', ['verify-1'])
  run.tasks.push(signoff)
  for (const task of run.tasks) task.state = 'done'
  review.reviewedCommit = ' \t'
  review.reviewProof = 'review-proof'
  signoff.reviewedCommit = '\u3000'
  fix.commit = ' '
  fix.merged = '\n'
  const before = structuredClone(run)
  for (const count of [0, 300]) {
    const text = paddedSummary(run, count)
    assert.match(text, /历史快照未保存 reviewedCommit.*review-1.*signoff.*覆盖范围未知/)
    assert.match(text, /独立复审提交 未记录.*无法判断覆盖范围.*@review-proof/)
    assert.match(text, /签收核对提交 未记录.*无法判断覆盖范围/)
    assert.doesNotMatch(text, /未覆盖其后差异|与当前交付提交一致/)
    assert.ok(text.includes(`${fix.id} 已完成`))
    for (const label of ['提交', '集成']) assert.ok(!text.includes(`${fix.id} 已完成 · ${label}`))
    assert.ok(text.isWellFormed() && Buffer.byteLength(text) <= (count ? 8192 : 6500))
  }
  assert.deepEqual(run, before)
  review.reviewedCommit = run.head
  run.head = '\u3000'
  const noHead = paddedSummary(run, 0)
  assert.match(noHead, /当前交付提交 未知/)
  assert.ok(noHead.includes(`独立复审提交 ${review.reviewedCommit} · 无法判断覆盖范围`))
  assert.doesNotMatch(noHead, /已核验|未覆盖其后差异|与当前交付提交一致/)
})

test('按实际消费推进稀疏任务游标，长中文和 emoji 不破坏边界', (t) => {
  const { s, r } = setup(t)
  const expected = []
  s.tx(() => {
    for (let i = 0; i < 37; i++) {
      s.event(r.id, 'note', '其他任务', { task: 'stock' })
      const opts = i % 2 ? { task: 'order' } : { task: 'stock', to: 'order' }
      const row = s.event(r.id, 'note', '消息🌱中文'.repeat(300), opts)
      expected.push(row.seq)
    }
  })
  const seen = []
  let since = 0
  while (seen.length < expected.length) {
    const part = page(s, { task: 'order', since, limit: 100 })
    assert.ok(part.seq.length > 0 && part.since > since)
    assert.match(part.text, /消息🌱中文/)
    assert.doesNotMatch(part.text, /其他任务/)
    seen.push(...part.seq)
    assert.equal(part.more, seen.length < expected.length)
    since = part.since
  }
  assert.deepEqual(seen, expected)
  const empty = page(s, { task: 'order', since })
  assert.equal(empty.more, false)
  assert.equal(empty.since, since)
  assert.deepEqual(empty.seq, [])
  assert.ok(Buffer.byteLength(empty.text) <= 512)
  const single = page(s, { task: 'order', since: expected.at(-2), limit: 1 })
  assert.deepEqual(single.seq, expected.slice(-1))
  assert.equal(single.more, false)
  const tail = page(s, { task: 'order', limit: 100 })
  assert.deepEqual(tail.seq, expected.slice(-10))
  assert.equal(tail.more, false)
  const later = s.event(r.id, 'note', '尾页后追加', { task: 'order' })
  const delta = page(s, { task: 'order', since: tail.since })
  assert.deepEqual(delta.seq, [later.seq])
  assert.equal(delta.more, false)
})

test('有效审批单完整返回，历史查询、事件与过期记录隐藏确认信息', (t) => {
  const { s, r } = setup(
    t,
    (v) => {
      v.strategy = '审批说明'.repeat(750)
    },
    true,
  )
  const sheet = approval(r)
  assert.ok(Buffer.byteLength(sheet) > 8192)
  assert.equal(overview(s), sheet)
  assert.equal(overview(s, { run: r.id }), sheet)
  assert.ok(!overview(s, { since: 0 }).includes(r.gate.code))
  assert.ok(!page(s).text.includes(r.gate.code))
  const event = s.events(r.id)[0]
  const history = {
    maybe: (id) => (id ? r : { id: 'newer' }),
    questions: () => [],
    events: () => [{ ...event, text: r.gate.code.toLowerCase() + '中文🌱'.repeat(500) }],
  }
  assert.ok(!overview(history, { run: r.id }).includes(r.gate.code))
  assert.ok(!page(history, { run: r.id }).text.toUpperCase().includes(r.gate.code))
  const stale = s.edit(r.id, (run) => {
    run.gate.expires = 1
  })
  s.db.exec('PRAGMA query_only=ON')
  const expired = overview(s)
  assert.match(expired, /审批已过期/)
  assert.ok(!expired.includes(r.gate.code))
  assert.deepEqual(s.get(), stale)
})

test('并行有效决策逐行保留，历史不露码，质量锁只提供拒绝', async (t) => {
  const { s, r } = setup(t, (v) => {
    v.settings = { rounds: 1, writers: 2, parallelism: 2 }
  })
  const request = () =>
    out({
      kind: 'decision',
      verdict: 'blocked',
      messages: [{ type: 'question', to: 'user', body: 'summary=brief|detailed' }],
    })
  const waiting = await engine(s, r.id, request).run()
  assert.equal(waiting.gates.length, 2)
  const active = overview(s).split('\n')
  for (const g of waiting.gates) {
    for (const option of g.options) assert.ok(active.includes(`ORCHR DECIDE ${g.code} ${option.id}`))
    assert.ok(!overview(s, { since: 0 }).includes(g.code))
    assert.ok(!page(s).text.includes(g.code))
    const other = g.task === 'order' ? 'stock' : 'order'
    assert.ok(!overview(s, { task: other }).includes(g.code))
  }
  const large = paddedSummary(s.get(), 300)
  assert.ok(large.isWellFormed())
  assert.ok(Buffer.byteLength(large) <= 8192)
  const start = active.findIndex((line) => line.startsWith('人工决策'))
  assert.ok(start > 0)
  assert.ok(large.endsWith('…\n' + active.slice(start).join('\n')))
  const stale = s.get()
  stale.gates[0].expires = 1
  stale.gates[1].attempt++
  const invalid = paddedSummary(stale, 300)
  assert.ok(invalid.isWellFormed())
  assert.ok(Buffer.byteLength(invalid) <= 8192)
  assert.ok(invalid.endsWith('…'))
  assert.match(invalid, /已过期（只读判定）/)
  assert.match(invalid, /绑定失效或暂不可用，请核对门控记录/)
  assert.doesNotMatch(invalid, /ORCHR DECIDE/)
  for (const g of waiting.gates) assert.ok(!invalid.includes(g.code))
  const [first, second] = waiting.gates
  s.edit(r.id, (run) => {
    run.gates[0].expires = 1
    run.qualityBlocked = true
    run.reason = '请检查质量记录🌱'.repeat(1000)
  })
  const before = s.get()
  s.db.exec('PRAGMA query_only=ON')
  const locked = overview(s)
  assert.ok(!locked.includes(first.code))
  assert.match(locked, /已过期/)
  const choices = locked.split('\n').filter((line) => line.startsWith('ORCHR DECIDE '))
  assert.deepEqual(choices, [`ORCHR DECIDE ${second.code} reject`])
  assert.deepEqual(s.get(), before)
})

test('预算软停保留有效运行门、预留和受限的下一步', async (t) => {
  const { s, r } = setup(t, (v) => {
    v.settings = { writers: 2, calls: 4, rounds: 1 }
  })
  const waiting = await engine(s, r.id).run()
  const gate = waiting.gates.find((g) => g.kind === 'budget')
  assert.ok(gate)
  const text = overview(s)
  assert.match(text, /软停时/)
  assert.match(text, /在途预留.*尾部预留/)
  assert.match(text, /下一步.*预算软停.*单次放行/)
  assert.ok(text.split('\n').includes(`ORCHR DECIDE ${gate.code} once`))
  assert.ok(!page(s, { since: 0 }).text.includes(gate.code))
})

test('旧记录缺报标未知，多问显示关联编号，停止态不提示恢复', (t) => {
  const { s, r } = setup(t)
  s.edit(r.id, (run) => {
    delete run.budget
    delete run.gates
    run.state = 'blocked'
    run.calls = 1
    run.reason = '等待核对'
    const task = run.tasks.find((item) => item.id === 'order')
    task.state = 'blocked'
    task.result = out({ kind: 'question', verdict: 'blocked' })
    task.dispatch = 'previous'
    run.dispatches.push({ id: task.dispatch, task: task.id, started: 1, ended: 2, usage: 0 })
    run.tasks.find((item) => item.kind === 'review').state = 'done'
  })
  for (const id of ['q1', 'q2']) {
    s.event(r.id, 'question', '请核对数量', {
      id,
      sender: 'order',
      task: 'order',
      to: 'user',
      receipt: 'saved',
    })
  }
  const text = overview(s)
  assert.match(text, /CLI 报告用量.*未报告.*未知/)
  assert.match(text, /独立复审提交 未记录.*无法判断覆盖范围/)
  assert.match(text, /阻塞原因.*等待核对/)
  assert.match(text, /待答 2 条/)
  assert.match(text, /replyTo=q1/)
  assert.match(text, /replyTo=q2/)
  assert.doesNotMatch(text, /NaN|undefined/)
  for (const state of ['stopping', 'stopped']) {
    s.edit(r.id, (run) => {
      run.state = state
    })
    const stopped = overview(s)
    assert.doesNotMatch(stopped, /\/orchr resume|答复后再恢复|replyTo=/)
    assert.match(stopped, /下一步.*(?:停止|report)/)
  }
})
