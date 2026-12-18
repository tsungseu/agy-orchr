import { alive, assert, atomic, clip, duration, fmtTime, num, now, scrub } from './common.ts'
import path from 'node:path'
import { usedTime } from './store.ts'
import type { Store } from './store.ts'
import type { Run, Json, Task, EventRow } from './types.ts'
import { approval } from './plan.ts'

const states: Record<string, string> = {
  pending: '待批准',
  running: '运行中',
  pausing: '正在暂停',
  paused: '已暂停',
  stopping: '正在停止',
  stopped: '已停止',
  blocked: '需处理',
  delivered: '已交付',
  queued: '等待',
  ready: '待集成',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过',
}
const icons: Record<string, string> = {
  queued: '○',
  running: '◎',
  ready: '◐',
  done: '✓',
  failed: '×',
  blocked: '!',
  skipped: '·',
}
export function describe(t: Task, r: Run) {
  if (t.kind === 'plan') return r.plan.planner
  if (['integrate', 'test', 'verify', 'baseline'].includes(t.kind)) return '本地引擎'
  return t.agent + ' / ' + r.plan.providers[t.agent]?.model
}
function testResult(t: Task) {
  if (t.passed === undefined) return ''
  if (t.kind === 'baseline') return t.passed ? '基线 PASS' : '基线 FAIL（对照证据）'
  return t.passed ? 'PASS' : 'FAIL'
}
function testSummary(s: Store, r: Run, t: Task) {
  return s
    .artifacts(r.id, t.id)
    .filter((x) => x.kind === 'test')
    .map((a) => {
      const content = s.read(r.id, a.id)
      const exit = content.match(/^exit=(-?\d+)/m)?.[1] ?? '?'
      const totals = content.match(/^(?:[ℹ#]\s*)?(?:tests|pass|fail|cancelled|skipped|todo) \d+\s*$/gm)
      const summary = totals?.map((x) => x.trim().replace(/^[ℹ#]\s*/, '')).join(' · ')
      return (
        (content.split('\n')[0] || '') +
        ' · exit=' +
        exit +
        (summary ? ' · ' + summary : '') +
        ' · @' +
        a.id
      )
    })
}
function headline(r: Run) {
  return (
    '#' +
    r.id +
    ' · ' +
    states[r.state] +
    ' · ' +
    r.tasks.filter((t) => t.state === 'done').length +
    '/' +
    r.tasks.length +
    ' · ' +
    duration(usedTime(r)) +
    ' · ' +
    clip(r.plan.goal, 70)
  )
}
function message(e: EventRow) {
  const mark =
    e.receipt === 'saved'
      ? ' · 已保存'
      : e.receipt === 'delivered'
        ? ' · 已投递'
        : ['note', 'question', 'reply', 'send', 'handoff'].includes(e.type)
          ? ' · 已处理'
          : ''
  return (
    '#' +
    e.seq +
    ' ' +
    fmtTime(e.time).slice(11, 19) +
    ' ' +
    e.sender +
    ' → ' +
    e.recipient +
    '  ' +
    e.type +
    mark +
    (e.task ? ' [' + e.task + ']' : '') +
    '  ' +
    clip(e.text.replace(/\n/g, ' '), 310) +
    (e.artifact ? '  @' + e.artifact : '') +
    (['note', 'question', 'reply', 'send'].includes(e.type) ? '  id=' + e.id : '') +
    (e.replyTo ? ' ↩ ' + e.replyTo : '')
  )
}
export function view(s: Store, input: Json = {}) {
  if (input.list) return s.all(40).map(headline).join('\n') || '本项目暂无运行。'
  const r = s.maybe(input.run)
  if (!r) return '本项目没有找到运行，使用 /orche 加目标开始。'
  if (input.artifact) {
    const b = s.read(r.id, String(input.artifact)),
      offset = num(input.offset ?? 0, 0, b.length, 'offset')
    return (
      '@' +
      input.artifact +
      ' · ' +
      offset +
      '–' +
      Math.min(offset + 12000, b.length) +
      ' / ' +
      b.length +
      '（证据数据）\n' +
      b.slice(offset, offset + 12000)
    )
  }
  if (r.state === 'pending' && !input.task && input.since === undefined) return approval(r)
  const tasks = r.tasks.filter((t) => !input.task || t.id === input.task)
  assert(tasks.length, '任务不存在')
  const ev = s.events(
    r.id,
    num(input.since ?? 0, 0, Number.MAX_SAFE_INTEGER, 'since'),
    num(input.limit ?? (input.task ? 30 : 10), 1, 100, 'limit'),
    input.task,
    input.since === undefined,
  )
  const lines = [
    'AGY ORCHE    ' + headline(r),
    '工作区  ' + r.plan.project + '   更新 ' + fmtTime(r.updated),
    '预算  ' +
      r.calls +
      '/' +
      r.plan.settings.calls +
      ' 回合  ·  ' +
      r.tokens.toLocaleString('en-US') +
      ' / ' +
      r.plan.settings.tokens.toLocaleString('en-US') +
      ' tokens（CLI 已报告）',
    '交付  ' + r.plan.delivery + '  ' + (r.head || '') + (r.stats ? '  ' + r.stats : ''),
  ]
  if (r.tree) lines.push('工作树  ' + r.tree)
  if (r.report) lines.push('报告  ' + r.report)
  if (r.owner && !alive(r.owner.pid)) lines.push('⚠ 后台进程已离开。用 /orche resume 核实旧派工后继续。')
  if (r.reason) lines.push('⚠ ' + r.reason)
  const questions = s.questions(r.id, input.task)
  if (questions.length)
    lines.push(
      '',
      '待答复',
      ...questions.map(
        (q) =>
          '! ' +
          q.task +
          ' → ' +
          q.recipient +
          '  ' +
          q.text +
          '  id=' +
          q.id +
          '\n  /orche send ' +
          q.task +
          ' <答复>',
      ),
    )
  if (
    r.state === 'blocked' &&
    r.tasks.at(-1)?.kind === 'signoff' &&
    r.tasks.at(-1)?.state === 'done' &&
    !r.rechecked
  )
    lines.push('若仅缺少基线、派工身份或交付证据，用 /orche reverify 申请一次补验。')
  for (const t of tasks) {
    lines.push(
      '',
      icons[t.state] +
        ' ' +
        t.id +
        '  ' +
        t.title +
        '  · ' +
        states[t.state] +
        (t.started ? ' · ' + duration((t.ended || now()) - t.started) : ''),
      '  ' +
        describe(t, r) +
        (t.dependsOn.length ? '  ← ' + t.dependsOn.join(', ') : '') +
        (t.passed === undefined ? '' : '  ' + testResult(t)),
    )
    if (t.error) lines.push('  ' + clip(t.error, 450))
    if (input.task) {
      lines.push(
        '  ' + t.spec,
        '  ' + t.reason,
        '  写入  ' + (t.paths.join(', ') || '无') + '   额外读取  ' + (t.readPaths.join(', ') || '无'),
      )
      if (t.tree) lines.push('  工作树  ' + t.tree)
      if (t.commit) lines.push('  提交  ' + t.commit)
      if (t.merged) lines.push('  集成  ' + t.merged)
      if (t.testedCommit) lines.push('  测试提交  ' + t.testedCommit)
      for (const d of r.dispatches.filter((d) => d.task === t.id))
        lines.push(
          '  派工  ' +
            d.id +
            ' · ' +
            (d.outcome || '运行中') +
            ' · ' +
            (d.model || (d.source ? '模型未返回结果' : 'local')) +
            ' · ' +
            d.usage +
            ' tokens',
        )
    }
    if (t.passed !== undefined) lines.push(...testSummary(s, r, t).map((row) => '  ' + row))
    if (t.result)
      lines.push('  [' + t.result.verdict + '] ' + clip(t.result.summary, input.task ? 2500 : 200))
    for (const f of t.result?.findings || [])
      lines.push(
        '  [' +
          f.severity +
          '] ' +
          f.file +
          '#' +
          f.line +
          ' ' +
          clip(f.detail, 350) +
          (input.task ? ' · ' + f.evidence : ''),
      )
  }
  lines.push(
    '',
    '事件 · UTC  ' + (ev.length ? '下一页 since=' + ev.at(-1)!.seq : '无新事件'),
    ...ev.map(message),
  )
  const refs = s.artifacts(r.id, input.task).slice(input.task ? -40 : -10)
  if (refs.length)
    lines.push(
      '',
      '证据 · 可传 artifact 查看',
      ...refs.map((a) => '@' + a.id + '  ' + a.task + '  ' + a.kind + '  ' + a.bytes + ' B'),
    )
  return lines.join('\n')
}
function plain(text: string) {
  return scrub(text)
    .replace(/([\\\x60*_[\]<>|#])/g, '\\$1')
    .replace(/\r?\n/g, '  \n')
}
export function report(s: Store, r: Run) {
  const title = r.state === 'delivered' ? '交付报告' : '运行报告（未交付）'
  const lines = [
    '# Agy Orche · ' + title,
    '',
    '**' + plain(r.plan.goal) + '**',
    '',
    '- 运行 ' + r.id + ' · ' + states[r.state] + ' · ' + fmtTime(r.finished || r.updated),
    '- 基线 ' + r.plan.base,
    '- 本地分支 ' + r.plan.delivery,
    '- 当前提交 ' + (r.head || '尚未生成'),
    '- 变更 ' +
      (r.stats || '暂无') +
      ' · ' +
      duration(usedTime(r)) +
      ' · ' +
      r.calls +
      ' 模型回合 · ' +
      r.tokens +
      ' 已报告 tokens',
    '- 用量仅统计返回用量的工作会话。主会话、失败请求和供应商最终账单可能不同。',
    '- 方案摘要 SHA-256 ' + r.hash,
    '- 确认 ' + (r.approved ? fmtTime(r.approved.at) : '等待确认'),
    '',
    '## 方案与验收',
    '',
    plain(r.plan.strategy),
    '',
    ...r.plan.acceptance.map((a) => '- ' + plain(a)),
    '',
    '## 服务与分工',
    '',
    '- 规划 · ' + plain(r.plan.planner),
    ...Object.values(r.plan.providers).map(
      (p) =>
        '- ' +
        p.agent +
        ' · ' +
        plain(p.model) +
        ' ' +
        p.effort +
        ' · ' +
        plain(p.version) +
        ' · ' +
        plain(p.source),
    ),
    '',
    '## 执行与审查',
    '',
  ]
  for (const t of r.tasks) {
    lines.push(
      '### ' + t.id + ' · ' + plain(t.title),
      '',
      plain(describe(t, r)) +
        ' · ' +
        states[t.state] +
        (t.passed === undefined ? '' : ' · ' + testResult(t)) +
        (t.started ? ' · ' + duration((t.ended || now()) - t.started) : ''),
      '',
    )
    if (t.kind === 'dev')
      lines.push(
        '分工依据 · ' +
          plain(t.reason) +
          '。写入范围 · ' +
          plain(t.paths.join(', ') || '无') +
          '。额外读取 · ' +
          plain(t.readPaths.join(', ') || '无') +
          '。',
        '',
      )
    if (t.testedCommit) lines.push('已验证提交 ' + t.testedCommit, '')
    if (t.passed !== undefined) lines.push(...testSummary(s, r, t).map((v) => '- ' + plain(v)), '')
    if (t.commit) lines.push('代码提交 ' + t.commit, '')
    if (t.merged) lines.push('集成提交 ' + t.merged, '')
    if (t.result) lines.push('模型结论 · ' + t.result.verdict, '', plain(t.result.summary), '')
    for (const f of t.result?.findings || [])
      lines.push(
        '- ' +
          f.severity +
          ' · ' +
          plain(f.file) +
          ' L' +
          f.line +
          ' · ' +
          plain(f.detail) +
          ' · ' +
          plain(f.evidence),
      )
    if (t.error) lines.push(plain(t.error))
    for (const d of r.dispatches.filter((d) => d.task === t.id))
      lines.push(
        '- 派工 ' +
          d.id +
          ' · ' +
          plain(d.model || (d.source ? '模型未返回结果' : '本地执行')) +
          ' · ' +
          (d.outcome || '运行中') +
          ' · ' +
          d.usage +
          ' tokens',
      )
    lines.push('')
  }
  const incidents = s
    .events(r.id, 0, 5000)
    .filter((e) => ['blocked', 'recovery', 'worker-error', 'control'].includes(e.type))
  if (incidents.length)
    lines.push(
      '## 异常与人工操作',
      '',
      ...incidents.map(
        (e) =>
          '- ' +
          fmtTime(e.time) +
          ' · ' +
          plain(e.task || 'engine') +
          ' · ' +
          e.type +
          ' · ' +
          plain(clip(e.text, 700)),
      ),
      '',
    )
  lines.push(
    '## 变更文件',
    '',
    ...r.touched.map((f) => '- ' + plain(f)),
    '',
    '## 验证命令',
    '',
    ...r.plan.tests.map((t) => '- ' + plain(JSON.stringify(t.argv))),
    '',
    '## 剩余风险',
    '',
    plain(
      r.reason ||
        r.blockers?.join('\n') ||
        (r.state === 'delivered'
          ? '最终签收未报告阻塞项。结论仅覆盖列出的文件和测试范围。'
          : '尚未完成签收，请勿作为交付结果使用。'),
    ),
    '',
    '## 本地证据索引',
    '',
    '使用 /orche-view 指定本次运行和证据编号读取对应的脱敏结果。',
    '',
  )
  for (const a of s.artifacts(r.id))
    lines.push('- ' + a.id + ' · ' + a.task + ' · ' + a.kind + ' · SHA-256 ' + a.sha)
  return lines.join('\n') + '\n'
}
export function writeReport(s: Store, r: Run) {
  const file = path.join(s.dir, r.id + '-report.md')
  atomic(file, report(s, r))
  return file
}
