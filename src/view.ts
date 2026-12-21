import { alive, assert, atomic, clip, duration, fmtTime, num, now, scrub } from './common.ts'
import path from 'node:path'
import { budgetUsage, canRecover, dispatchUsage, hideCodes, isTerminal, usedTime } from './store.ts'
import type { Store } from './store.ts'
import type { Dispatch, Run, Json, Task, EventRow } from './types.ts'
import { approval } from './plan.ts'
import { exhausted, forecast } from './budget.ts'
import { isPendingGate } from './gates.ts'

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
const count = (n: number) => n.toLocaleString('en-US')
const percentage = (n: number | null) => (n === null ? '未知' : n + '%')
function hardBudget(r: Run) {
  if (r.budget?.stop?.kind === 'hard') return r.budget.stop.dimension
  if (!r.budget && /^\s*预算已用尽/m.test(r.reason ?? '')) return '旧记录'
  const { calls, tokens, minutes } = r.plan.settings
  if ([calls, tokens, minutes, r.calls, r.tokens, r.elapsed].every(Number.isFinite))
    return exhausted(r, !isTerminal(r))
}
function budgetLines(r: Run) {
  const b = budgetUsage(r)
  const turns = r.dispatches.flatMap((d) => d.turns ?? [])
  const known = turns.filter((v) => v.reported != null).length
  const fields = [
    ['input', '输入'],
    ['output', '输出'],
    ['cached', '缓存'],
    ['cacheRead', '缓存读'],
    ['cacheCreation', '缓存创建'],
    ['reasoning', '推理'],
  ] as const
  const parts = fields.map(([key, label]) => {
    const values = turns.flatMap((v) => {
      const value = v.reported?.[key]
      return value == null ? [] : [value]
    })
    if (!values.length) return label + ' 未报告'
    const coverage = values.length < r.calls ? `（${values.length} 轮）` : ''
    return label + ' ' + count(values.reduce((sum, v) => sum + v, 0)) + coverage
  })
  const warnings = (r.budget?.warned ?? [])
    .filter((v) => /^(calls|tokens|minutes):(70|90)$/.test(v))
    .map((v) => v.replace(':', ' ') + '%')
  const stop = r.budget?.stop
  const hard = hardBudget(r)
  const state = hard
    ? `硬上限 ${hard}，不能新增模型调用`
    : stop?.kind === 'soft'
      ? `预算软停 ${stop.dimension} · ${stop.task ?? '未记录'}`
      : r.budget?.permit
        ? '已同意原上限内单次放行，仍须通过准入'
        : '未记录预算停派'
  const tokens = b.reported === null ? '未报告' : count(b.reported)
  const lines = [
    `预算  ${r.calls}/${b.calls} 回合（${percentage(b.percent.calls)}） · ` +
      `运行 ${duration(b.elapsed)}/${b.minutes} 分钟（${percentage(b.percent.minutes)}）`,
    `CLI 报告用量（非账单）  ${tokens} / ${count(b.tokens)} tokens（${percentage(b.percent.tokens)}）` +
      ` · 有逐轮实报 ${known}/${r.calls} · 仅累计已报告部分`,
    '  分项 tokens（可能重叠）  ' + parts.join(' · '),
    '  预算预警记录  ' + (warnings.join(' · ') || (r.budget?.warned ? '暂无' : '未记录')),
    '  预算状态  ' + state,
  ]
  if (b.reported !== null)
    lines.push('  按实报计算的余量  ' + count(b.tokens - b.reported) + ' tokens，未扣预留')
  const active = turns.filter((v) => v.ended === undefined)
  const outstanding = active.reduce((sum, v) => sum + Math.max(0, v.estimate - (v.reported?.total ?? 0)), 0)
  const models = r.tasks.filter((t) => t.kind !== 'plan' && !localKinds.includes(t.kind))
  const candidate =
    models.find((t) => t.id === (stop?.task ?? r.budget?.permit?.task)) ??
    models.find((t) => t.state === 'running' || t.state === 'queued')
  const estimate =
    stop?.forecast ??
    (candidate && !isTerminal(r) && (r.budget || turns.length) ? forecast(r, candidate) : undefined)
  lines.push(
    '引擎估算  当前在途预留 ' +
      (turns.length || r.budget ? `${active.length} 回合 · ${count(outstanding)} tokens` : '未记录'),
  )
  if (estimate) {
    const label = stop?.forecast ? '软停时' : `按 ${candidate?.id} 预览，未计新提示`
    lines.push(
      `  ${label} · 前轮信号 ${estimate.previousTokens == null ? '未记录' : count(estimate.previousTokens)}` +
        ` · 下一轮 ${count(estimate.nextTokens)} tokens / ${duration(estimate.nextMs)}`,
      `  在途预留 ${count(estimate.inFlightTokens)} tokens / ${duration(estimate.inFlightMs)}` +
        ` · 尾部预留 ${estimate.tailCalls} 回合 / ${count(estimate.tailTokens)} tokens / ${duration(estimate.tailMs)}`,
    )
  } else lines.push('  下一轮与尾部预留  未记录或无待发回合')
  return lines
}
function contextLines(r: Run, task?: string) {
  const lines = [
    '上下文 · UTF-8 字节，不含协议封装',
    '  压缩前候选未记录。原量以同派工最近全量提示加当轮追加为基准，节省估算仅反映重复发送差值。',
  ]
  const bytes = (n?: number) => (n === undefined ? '未记录' : count(n) + ' B')
  for (const d of r.dispatches) {
    if (task && d.task !== task) continue
    const t = r.tasks.find((v) => v.id === d.task)
    if (!t || t.kind === 'plan' || localKinds.includes(t.kind)) continue
    lines.push(`  ${d.task} · 派工 ${d.id}`)
    if (!d.turns?.length) {
      lines.push('    模式、原量、实发、节省字节、省略清单与保真标记均未记录')
      continue
    }
    let full: number | undefined
    const modes = new Set<string>()
    for (const v of d.turns) {
      const mode = v.contextMode
      if (mode !== 'delta') full = mode === 'full' ? v.promptBytes : undefined
      const extra = v.steerBytes ?? 0
      const sent = v.promptBytes === undefined ? undefined : v.promptBytes + extra
      const original = full === undefined || sent === undefined ? undefined : full + extra
      const saved = original === undefined || sent === undefined ? undefined : original - sent
      const label = mode === 'full' ? 'full 全量' : mode === 'delta' ? 'delta 增量' : '模式未记录'
      lines.push(
        `    回合 ${v.call} · ${label} · 原量估算 ${bytes(original)} · 实发 ${bytes(sent)}` +
          ` · 节省估算 ${bytes(saved)} · 提示 ${bytes(v.promptBytes)} · 已确认追加 ${bytes(v.steerBytes)}`,
        `      引擎估算 输入 ${v.estimatedInputTokens ?? '未记录'} tokens · 准入预留 ${v.estimate} tokens` +
          ` ｜ CLI 实报 ${v.reported?.total ?? '未报告'} tokens`,
      )
      if (mode) modes.add(mode)
    }
    if (modes.has('full')) {
      const omitted =
        t.kind === 'review'
          ? '开发方案、前置结论、执行身份明细'
          : t.kind === 'dev'
            ? '测试日志正文'
            : '开发方案、前置任务摘要'
      lines.push(`    full 省略清单（协议） ${omitted} · 保真标记 目标、验收与范围随全量发送`)
    }
    if (modes.has('delta'))
      lines.push(
        '    delta 省略清单（协议） 目标、验收、文件、既有证据及已投递邮件和 note',
        '    保真标记 同派工续会话，保留权限边界，传递新邮件和补读内容',
      )
    if (!modes.size) lines.push('    省略清单与保真标记未记录')
    else lines.push('    逐文件截断和补读完成情况未记录，不能据此认定证据已全部读取。')
  }
  if (lines.length === 2) lines.push('  暂无模型派工记录')
  return lines
}
function gateLines(s: Store, r: Run, task?: string, interactive = false) {
  const gates = (r.gates ?? []).filter((g) => !task || g.task === task || g.kind === 'budget')
  if (!gates.length) return []
  const safe = (value: string) => hideCodes(r, scrub(value).replace(/\s+/g, ' '))
  const lines = ['人工决策 · 任务门仅冻结目标及下游，运行级预算门暂停新调用']
  const settled = { approved: '已同意', rejected: '已拒绝', cancelled: '已取消', expired: '已过期' }
  for (const g of gates) {
    const kind = g.kind === 'budget' ? '运行级预算软停门' : '任务决策门'
    const label = `${kind} · ${safe(g.task)} · 第 ${g.attempt} 次派工`
    if (g.status !== 'pending') {
      const when = g.settled ? ' · ' + fmtTime(g.settled) : ''
      const selected = g.choice ? ' · 首选 ' + safe(g.choice) : ''
      lines.push(`  已结算 · ${label} · ${settled[g.status]}${selected}${when}`)
      continue
    }
    if (!isPendingGate(r, g)) {
      const reason = g.expires <= now() ? '已过期（只读判定）' : '绑定失效或暂不可用'
      lines.push(`  ${label} · ${reason}，请核对门控记录`)
      continue
    }
    const locked = !!(hardBudget(r) || r.qualityBlocked)
    const options = g.options.filter((o) => !locked || o.id === 'reject')
    lines.push(
      `  待决 · ${label} · ${safe(g.question)} · 截止 ${fmtTime(g.expires)}`,
      '  冻结选项  ' + options.map((o) => safe(o.id + ' · ' + o.label)).join(' / '),
    )
    if (interactive && options.length) {
      lines.push('  仅限原项目根会话用户单独发送以下任一行，普通答复无效。')
      for (const option of options) lines.push(`ORCHE DECIDE ${g.code} ${option.id}`)
    }
  }
  lines.push('  同选重放保留首次决策，钩子返回回执，不另计次数。冲突选择拒收。')
  const audit = s.decisionHistory(r.id, task)
  if (audit.length) {
    lines.push('  冲突、拒收与重放记录（最近 5 条）')
    for (const e of audit)
      lines.push(`    #${e.seq} ${fmtTime(e.time)} ${safe(e.task || '运行')} ${e.type} ${safe(e.text)}`)
  }
  return lines
}
function dispatchInfo(r: Run, t: Task, d: Dispatch) {
  const outcome = d.outcome || (d.ended ? '已结束' : '未结算')
  const line = `${d.id} · ${outcome}`
  if (localKinds.includes(t.kind)) return line + ' · 本地执行'
  const usage = dispatchUsage(d)
  const approved = r.approved?.digest === r.hash ? r.plan.providers[t.agent]?.model : undefined
  let match = ''
  if (approved && d.model) match = d.model === approved ? '（与批准一致）' : '（与批准不一致）'
  const checked = d.preflightMatched
  const preflight = checked == null ? '未报告' : checked ? '通过' : '未通过'
  const provider = providerLabel(d.cliReportedProvider)
  return (
    `${line} · CLI 实报 ${usage ?? '未报告'} tokens · 预检 ${preflight}` +
    ` · CLI 上报模型 ${d.model || '未报告'}${match}` +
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
      const exit = t.testResults?.find((result) => result.id === a.id)?.exit ?? '未记录'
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
  if (hardBudget(r)) return '预算已到硬上限，请核对实报，用 /orche stop 停止后重新规划。'
  if (r.budget?.stop?.kind === 'soft')
    return r.gates?.some((g) => g.kind === 'budget' && isPendingGate(r, g))
      ? '预算软停，请在根会话选择原上限内单次放行或停止。普通恢复不能放行。'
      : '预算软停且没有有效运行门，请核对进程并停止后重新规划。'
  if (
    r.gates?.some(
      (g) =>
        g.status === 'expired' || g.status === 'rejected' || (g.status === 'pending' && g.expires <= now()),
    )
  )
    return '决策已拒绝或过期，请用 /orche stop 停止后重新规划。'
  if (r.gates?.some((g) => g.status === 'pending'))
    return '请用 /orche-view 核对待决门。末门同意后目标任务才可重排，暂停状态仍需人工恢复。'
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
  if (r.qualityBlocked || (!r.budget && /^\s*质量检查未通过/m.test(r.reason ?? '')))
    return '请核对失败证据，用 /orche stop 停止后重新规划。'
  for (const t of r.tasks) {
    if (t.state !== 'blocked' || t.result?.kind !== 'question') continue
    const questions = s.questions(r.id, t.id, 2)
    if (questions.length)
      return (
        `用 /orche send ${t.id} <答复> 回复问题 ${questions[0].id}（replyTo=${questions[0].id}）。` +
        (questions.length > 1 ? '有多个待答问题，请逐项指定 replyTo 后再恢复。' : '答复后再恢复。')
      )
    if (!s.hasPendingReply(r.id, t.id)) return `未找到 ${t.id} 的有效待处理答复，请核对问答记录。`
  }
  return '核对原因、待处理消息和旧派工后，可用 /orche resume 继续。'
}
export function view(s: Store, input: Json = {}) {
  if (input.list)
    return (
      s
        .all(40)
        .map((r) => hideCodes(r, scrub(headline(r))))
        .join('\n') || '本项目暂无运行。'
    )
  const r = s.maybe(input.run)
  if (!r) return '本项目没有找到运行，使用 /orche 加目标开始。'
  if (input.artifact) {
    const b = hideCodes(r, s.read(r.id, String(input.artifact))),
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
  const interactive = input.since === undefined && (!input.run || s.maybe()?.id === r.id)
  if (r.state === 'pending' && !input.task && interactive) return approval(r)
  const tasks = r.tasks.filter((t) => !input.task || t.id === input.task)
  assert(tasks.length, '任务不存在')
  const ev = s.events(
    r.id,
    num(input.since ?? 0, 0, Number.MAX_SAFE_INTEGER, 'since'),
    num(input.limit ?? (input.task ? 30 : 10), 1, 100, 'limit'),
    input.task,
    input.since === undefined,
  )
  const header = [
    'AGY ORCHE    ' + headline(r),
    '工作区  ' + r.plan.project + '   更新 ' + fmtTime(r.updated),
    ...budgetLines(r),
    '交付  ' + r.plan.delivery + '  ' + (r.head || '') + (r.stats ? '  ' + r.stats : ''),
  ]
  const lines: string[] = []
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
  return [
    hideCodes(r, scrub(header.join('\n'))),
    ...gateLines(s, r, input.task, interactive),
    hideCodes(r, scrub(lines.join('\n'))),
    '',
    hideCodes(r, scrub(contextLines(r, input.task).join('\n'))),
  ].join('\n')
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
    '- 变更 ' + (r.stats || '暂无') + ' · ' + duration(usedTime(r)) + ' · ' + r.calls + ' 模型回合',
    ...budgetLines(r).map((v) => '- ' + plain(v)),
    '- 用量仅统计返回用量的工作会话。主会话、失败请求和供应商最终账单可能不同。',
    '',
    '## 上下文与人工决策',
    '',
    ...contextLines(r).map((v) => '- ' + plain(v)),
    ...gateLines(s, r).map((v) => '- ' + plain(v)),
    '',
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
  return hideCodes(r, lines.join('\n')) + '\n'
}
export function writeReport(s: Store, r: Run) {
  const file = path.join(s.dir, r.id + '-report.md')
  atomic(file, report(s, r))
  return file
}
