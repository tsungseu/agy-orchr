import { alive, assert, atomic, clip, duration, fmtTime, num, now, scrub } from './common.ts'
import path from 'node:path'
import { canRecover, isTerminal, usedTime } from './store.ts'
import type { Store } from './store.ts'
import type { Dispatch, Run, Json, Task, EventRow } from './types.ts'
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
const localKinds = ['integrate', 'test', 'verify', 'baseline']
export function describe(t: Task, r: Run) {
  if (t.kind === 'plan') return r.plan.planner
  if (localKinds.includes(t.kind)) return '本地引擎'
  const label = r.approved?.digest === r.hash ? '批准配置' : '方案配置'
  return `${t.agent} / ${r.plan.providers[t.agent]?.model || '未配置'}（${label}）`
}
function providerLabel(value?: string) {
  const source = scrub(value?.trim() || '未报告')
  return source.replace(/\S+:\/\/\S+/g, '（连接地址已隐藏）').replace(/\s+/g, ' ')
}
function dispatchInfo(r: Run, t: Task, d: Dispatch) {
  const outcome = d.outcome || (d.ended ? '已结束' : '未结算')
  const line = `${d.id} · ${outcome} · ${d.usage} tokens`
  if (localKinds.includes(t.kind)) return line + ' · 本地执行'
  const approved = r.approved?.digest === r.hash ? r.plan.providers[t.agent]?.model : undefined
  let match = ''
  if (approved && d.model) match = d.model === approved ? '（与批准一致）' : '（与批准不一致）'
  const checked = d.preflightMatched
  const preflight = checked === undefined ? '未报告' : checked ? '通过' : '未通过'
  const provider = providerLabel(d.cliReportedProvider)
  return (
    `${line} · 预检 ${preflight} · CLI 上报模型 ${d.model || '未报告'}${match}` +
    ` · CLI 上报来源 ${provider} · CLI 版本 未报告`
  )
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
function inboxLines(s: Store, run: string, task: string) {
  const { total, saved, delivered, critical, notes, rows } = s.inboxPreview(run, task)
  const excerpt = (text: string) => clip(scrub(text).replace(/\s+/g, ' '), 160)
  const lines = [
    `  收件箱（只读）  待处理 ${total} 条 · 已保存 ${saved} · 已投递未处理 ${delivered}`,
    `    关键消息 ${critical} · 普通进度 ${notes} · 预览 ${rows.length}/${total}`,
  ]
  for (const m of rows) {
    const status = m.receipt === 'saved' ? '已保存' : '已投递未处理'
    lines.push(
      `    ${m.sender} → ${m.recipient}  ${m.type} · ${status}  id=${m.id}` +
        (m.replyTo ? '  replyTo=' + m.replyTo : ''),
      `      发送派工=${m.dispatch || '无'} · 接收派工=${m.receivedBy || '未记录'}  ${excerpt(m.text)}`,
    )
    if (m.questionText !== null) {
      const dispatch = m.questionDispatch || '未记录'
      lines.push(`      原问 ${m.replyTo} · 提问派工=${dispatch}  ${excerpt(m.questionText)}`)
    }
  }
  if (total > rows.length) lines.push('    更多消息请从 since=0 分页查看任务事件。')
  return lines
}
function nextStep(s: Store, r: Run) {
  if (isTerminal(r)) return '用 /orche report 核对本次运行记录和本地证据。'
  if (r.state === 'pending') {
    if (r.gate && r.gate.expires < now())
      return r.gate.supplement
        ? '补验审批已过期。提交未变时可用 /orche reverify 重新申请。'
        : '审批已过期，请停止旧方案后重新规划。'
    return '回到主会话核对审批单，再决定是否批准。'
  }
  if (r.state === 'stopping') return '等待停止完成。若 PID 未确认，请先核实进程再用 /orche stop。'
  if (r.owner?.pid === 0) return '后台 PID 尚未确认，请稍后查看并核实进程。'
  if (r.owner && r.owner.pid > 0 && alive(r.owner.pid))
    return '后台仍在运行，用 /orche-view 跟进进度和待答问题。'
  if (!canRecover(r)) return '仍有派工进程存活或 PID 未确认，请先核实进程，避免重复派工。'
  if (r.state === 'running' || r.state === 'pausing')
    return r.owner
      ? '后台进程已离开，请核实旧派工后用 /orche resume 继续。'
      : '尚未记录后台进程，请用 /orche-view 跟进并核实启动情况。'
  const last = r.tasks.at(-1)
  const verify = r.tasks.filter((t) => t.kind === 'verify').at(-1)
  if (
    r.state === 'blocked' &&
    !r.owner &&
    last?.id === 'signoff' &&
    last.kind === 'signoff' &&
    last.state === 'done' &&
    r.rechecked === undefined &&
    r.head &&
    verify?.state === 'done' &&
    verify.passed &&
    verify.testedCommit === r.head
  )
    return '若仅缺少证据且提交未变，用 /orche reverify 申请一次补验。实际缺陷需重新规划。'
  if (r.reason?.startsWith('质量检查未通过') || r.reason?.startsWith('预算已用尽'))
    return '请核对失败证据或预算，用 /orche stop 停止后重新规划。'
  for (const t of r.tasks) {
    if (t.state !== 'blocked' || t.result?.kind !== 'question') continue
    const question = s.questions(r.id, t.id, 1)[0]
    if (question) return `用 /orche send ${t.id} <答复> 回复问题 ${question.id}，逐项答复后再恢复。`
    if (!s.hasPendingReply(r.id, t.id)) return `未找到 ${t.id} 的有效待处理答复，请核对问答记录。`
  }
  return '核对原因、待处理消息和旧派工后，可用 /orche resume 继续。'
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
  if (r.state === 'blocked') {
    const failed = r.tasks.find((t) => t.error && ['blocked', 'failed'].includes(t.state))
    lines.push('⚠ 阻塞原因  ' + (r.reason || failed?.error || '未报告'))
  } else if (r.reason) lines.push('⚠ ' + r.reason)
  if (r.blockers?.length) lines.push(...r.blockers.map((risk) => '风险  ' + clip(risk, 450)))
  else if (input.task)
    lines.push(
      r.state === 'delivered'
        ? '风险  最终签收未报告剩余风险，结论仅覆盖列出的文件和测试。'
        : '风险  尚未完成签收，请勿将当前分支作为交付结果。',
    )
  lines.push('下一步  ' + nextStep(s, r))
  const questions = s.questions(r.id, input.task)
  if (questions.length) {
    lines.push('', '待答复（任务发出）')
    for (const q of questions) {
      const task = r.tasks.find((t) => t.id === q.task)
      lines.push(
        `! ${q.task} → ${q.recipient}  ${q.text}  id=${q.id}` +
          (q.dispatch ? '  提问派工=' + q.dispatch : ''),
      )
      if (
        r.approved &&
        !isTerminal(r) &&
        r.state !== 'stopping' &&
        task &&
        ['queued', 'running', 'blocked', 'failed'].includes(task.state) &&
        !(task.state === 'running' && task.inputClosed)
      )
        lines.push(`  /orche send ${q.task} <答复>（请指明 replyTo=${q.id}）`)
    }
  }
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
      lines.push(...inboxLines(s, r.id, t.id))
      const dispatches = r.dispatches.filter((d) => d.task === t.id)
      if (t.kind !== 'plan' && !localKinds.includes(t.kind))
        lines.push(
          dispatches.length
            ? '  CLI 回报无法独立证明上游实际使用的模型或服务商。'
            : '  尚无派工，CLI 模型和来源未报告。',
        )
      for (const d of dispatches) lines.push('  派工  ' + dispatchInfo(r, t, d))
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
    '- 以下为方案配置。预检和 CLI 回报按派工单列，无法独立证明上游实际使用的模型。',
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
        plain(providerLabel(p.source)),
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
      lines.push('- 派工 ' + plain(dispatchInfo(r, t, d)))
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
