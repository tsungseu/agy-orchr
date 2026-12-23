import { fmtTime, scrub } from './common.ts'
import { hideCodes, isTerminal } from './store.ts'
import type { EventRow, Run, Task } from './types.ts'

function fit(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text
  let bytes = Buffer.byteLength('…')
  let end = 0
  for (const point of text) {
    bytes += Buffer.byteLength(point)
    if (bytes > limit) break
    end += point.length
  }
  return text.slice(0, end) + '…'
}

function field(r: Run, value: string, limit: number) {
  const clean = scrub(value).replace(/\p{Surrogate}/gu, '')
  const safe = hideCodes(r, clean).replace(/\bORCH[ER]\s+(?:OK|DECIDE)\s+\S+/gi, '')
  return fit(safe.replace(/[^\S ]+/gu, ' ').trim(), limit)
}

export function eventPage(
  r: Run,
  rows: EventRow[],
  since: number,
  limit: number,
  task?: string,
  tail = false,
) {
  const scope = `run=${r.id} state=${r.state}` + (task ? ` task=${task}` : '')
  const anchor = field(r, scope, 112)
  const lines: string[] = []
  let bytes = 0
  // 尾页从最新事件向前计字节，顺序回放则从游标之后向前推进。
  const ordered = tail ? rows.toReversed() : rows
  for (const e of ordered) {
    if (lines.length === limit) break
    const parts = [
      e.type,
      e.task && `[${e.task}]`,
      `${e.sender}→${e.recipient}`,
      e.receipt,
      e.artifact && '@' + e.artifact,
      ['note', 'question', 'reply', 'send'].includes(e.type) && 'id=' + e.id,
      e.replyTo && 'replyTo=' + e.replyTo,
      e.text,
    ]
    const body = field(r, parts.filter(Boolean).join(' '), 352)
    const line = `#${e.seq} ${fmtTime(e.time).slice(11, 19)} ${body}`
    const size = Buffer.byteLength(line) + 1
    // 页首预留 256 B。单行含序号和时间最多 380 B，首条总能放下。
    if (bytes + size > 3840) break
    lines.push(line)
    bytes += size
  }
  if (tail) lines.reverse()
  const cursor = (tail ? rows.at(-1) : rows[lines.length - 1])?.seq ?? since
  const more = !tail && rows.length > lines.length
  const header = `事件 UTC ${anchor} · 下一页 since=${cursor} hasMore=${more}`
  return [header, ...lines].join('\n')
}

function recorded(value?: string) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

// 同一任务重试会留下多份日志。只采用当前任务记录绑定的提交和命令结果。
function testLines(r: Run, t?: Task) {
  const unknown = (line: string) => ({ passed: false, lines: [line] })
  if (!t) return unknown('最新回归未记录，结果未知')
  const baseline = t.kind === 'baseline'
  const label = baseline ? '基线对照' : '最新回归'
  const expected = recorded(baseline ? r.plan.base : r.head)
  const tested = recorded(t.testedCommit)
  const title = `${label} ${t.id} · 测试提交 ${field(r, tested || '未记录', 80)}`
  if (!expected || !tested) return unknown(title + ' · 覆盖及结果未知')
  if (tested !== expected) return unknown(title + ' · 提交不匹配，结果未知')
  const aligned = title + (baseline ? ' · 与基线一致' : ' · 与当前交付提交一致')
  const rows = t.testResults
  if (!Array.isArray(rows) || !rows.length || !['done', 'failed'].includes(t.state))
    return unknown(aligned + ' · 本轮退出结果未知')
  const commands = Array.isArray(r.plan.tests) ? r.plan.tests : []
  const matched = rows.length === commands.length
  const failed = rows.some((v) => Number.isSafeInteger(v?.exit) && v.exit !== 0)
  const passed =
    t.state === 'done' &&
    t.passed === true &&
    matched &&
    new Set(rows.map((v) => v?.id)).size === rows.length &&
    rows.every(
      (v, i) =>
        !!recorded(v?.id) &&
        v.passed === true &&
        v.exit === 0 &&
        Array.isArray(commands[i]?.argv) &&
        commands[i].argv.length > 0,
    )
  const status = failed ? 'FAIL' : passed ? 'PASS' : '未知'
  const groups = `${rows.length}/${commands.length} 组` + (matched ? '' : '（组数不匹配）')
  const lines = [`${aligned} · ${status} · ${groups}`]
  for (const [i, row] of rows.entries()) {
    const ref = recorded(row?.id) ? '@' + row.id : '标识未知'
    const exit = Number.isSafeInteger(row?.exit) ? row.exit : '未知'
    const argv = commands[i]?.argv
    const name = !baseline && matched && Array.isArray(argv) ? argv.join(' ') : ''
    const line = `${ref} exit=${exit}` + (name ? ' ' + name : '')
    lines.push(field(r, line, 190))
  }
  return { passed, lines }
}

function modelLabel(r: Run, t: Task) {
  if (!['dev', 'review', 'fix', 'signoff'].includes(t.kind)) return ''
  const d = r.dispatches.findLast((v) => v.task === t.id && v.id === t.dispatch)
  const approved = r.approved?.digest === r.hash ? r.plan.providers[t.agent]?.model : undefined
  const label = ` · ${t.agent} CLI ${d?.model || '未报告'}`
  if (!approved || !d?.model) return label
  return label + (approved === d.model ? '（与批准一致）' : `（与批准 ${approved} 不一致）`)
}

type Overview = {
  states: Record<string, string>
  budget: string[]
  reviews: string[]
  questions: EventRow[]
  next: string
  notices: string[]
  gates: string[]
}

export function summary(r: Run, tasks: Task[], data: Overview) {
  const { states, budget, reviews, questions, next, gates } = data
  const block = (lines: string[], limit: number) => {
    const clean = lines.map((line) => field(r, line, 400))
    return fit(clean.join('\n'), limit)
  }
  const done = r.tasks.filter((t) => t.state === 'done').length
  const title = `AGY ORCHR #${r.id} · ${states[r.state]} · 任务完成 ${done}/${r.tasks.length}`
  const head = recorded(r.head)
  const delivery = `当前交付提交 ${field(r, head || '未知', 80)} · 本地分支 ${r.plan.delivery || '未知'}`
  const verify = r.tasks.findLast((t) => t.kind === 'verify')
  const latest = testLines(r, verify)
  const baseline = r.tasks.findLast((t) => t.kind === 'baseline')
  const comparison = baseline ? testLines(r, baseline).lines : ['基线对照未记录，结果未知']
  const conclusion =
    r.state !== 'delivered'
      ? '尚未交付'
      : head && latest.passed
        ? '本地交付已核验'
        : '运行记录为已交付，当前提交未核验'
  const coverage: string[] = []
  const reviewTasks = r.tasks.filter((t) => t.kind === 'review' || t.kind === 'signoff')
  for (const kind of ['review', 'signoff'] as const) {
    const last = reviewTasks.findLast((t) => t.kind === kind)
    if (!last || (last.state !== 'done' && !recorded(last.reviewedCommit)))
      coverage.push((kind === 'review' ? '独立复审' : '签收') + '核对提交及覆盖范围未知')
  }
  const unsaved = reviewTasks.filter((t) => t.state === 'done' && !recorded(t.reviewedCommit))
  if (unsaved.length)
    coverage.push(
      `历史快照未保存 reviewedCommit，${unsaved.map((t) => t.id).join('、')} 已完成，但覆盖范围未知，不能用旧日志推断。`,
    )
  for (const t of reviewTasks.toReversed()) {
    const commit = recorded(t.reviewedCommit)
    if (!commit && t.state !== 'done') continue
    // 完整视图按真值判断提交，摘要仅在两端都有记录时沿用覆盖结论。
    const line = head && commit && reviews.find((value) => value.startsWith(t.id + ' '))
    if (line) {
      coverage.push(line)
      continue
    }
    const label = t.kind === 'review' ? '独立复审提交' : '签收核对提交'
    const proof = t.reviewProof ? ' · 证据 @' + t.reviewProof : ''
    coverage.push(`${t.id} ${label} ${commit || '未记录'} · 无法判断覆盖范围${proof}`)
  }
  const touched = Array.isArray(r.touched) ? r.touched : undefined
  const follow = isTerminal(r)
    ? '普通查询到此结束，无需续查。仅用户明确要求完整报告时用 /orchr report。'
    : next
  const problems = [r.reason]
  for (const t of r.tasks) {
    if (t.state === 'blocked' || t.state === 'failed')
      problems.push(`${t.id} ${t.error || states[t.state]}`)
  }
  if (r.mergeIntent) problems.push(`待核对原合并 ${r.mergeIntent.task} ${r.mergeIntent.commit}`)
  const reason = problems.filter(Boolean).join(' / ') || (r.state === 'blocked' ? '未知' : '无记录')
  const risk = r.blockers?.join(' / ') || (r.state === 'delivered' ? '签收未报告剩余风险' : '尚未交付')
  const pending = [`待答 ${questions.length} 条`]
  for (const q of questions) {
    const t = r.tasks.find((item) => item.id === q.task)
    const open =
      r.approved &&
      !isTerminal(r) &&
      r.state !== 'stopping' &&
      t &&
      !t.inputClosed &&
      ['queued', 'running', 'blocked', 'failed'].includes(t.state)
    const ref = open ? 'replyTo=' : 'id='
    pending.push(field(r, `${q.task} → ${q.recipient} ${ref}${q.id} ${q.text}`, 190))
  }
  const lines = [
    field(r, `${title} · 更新 ${fmtTime(r.updated)}`, 160),
    `交付结论  ${conclusion} · 签收仅限本地分支，外部发布状态未知。`,
    field(r, delivery, 240),
    field(r, `基线提交 ${field(r, recorded(r.plan.base) || '未知', 80)} · 阶段 ${r.phase || '未知'}`, 180),
    field(r, `变更文件 ${touched?.length ?? '未知'} · ${r.stats || '统计未记录'}`, 200),
    block(latest.lines, 1400),
    block(comparison, 550),
    block(coverage, 1050),
    block(budget, 1300),
    field(r, '风险  ' + risk, 280),
    field(r, '阻塞原因  ' + reason, 280),
    block(pending, 720),
    field(r, '下一步  ' + follow, 540),
  ]
  if (data.notices.length) lines.push(block(data.notices, 720))
  const extras = [field(r, '目标  ' + r.plan.goal, 180)]
  if (touched?.length) {
    const paths = touched.slice(0, 4).map((name) => field(r, name, 64))
    extras.push(`变更路径${touched.length > paths.length ? '（仅列前 4 项）' : ''}  ${paths.join('、')}`)
  }
  const intermediate = (t: Task) => t.kind === 'test' || (t.kind === 'verify' && t !== verify)
  const brief = (t: Task) => {
    let label = `${t.id} ${states[t.state]}`
    if (['dev', 'integrate', 'fix'].includes(t.kind)) {
      const commit = recorded(t.commit)
      const merged = recorded(t.merged)
      if (commit) label += ' · 提交 ' + field(r, commit, 15)
      if (merged) label += ' · 集成 ' + field(r, merged, 15)
    }
    return field(r, label, 104)
  }
  const progress = tasks.map((t) => {
    if (intermediate(t)) return brief(t) + ' · 中间阶段'
    const verdict = t.result?.verdict ? ' · ' + t.result.verdict : ''
    const label = `${brief(t)} · ${t.kind} ${field(r, t.title, 54)}`
    return field(r, label + verdict + modelLabel(r, t), 180)
  })
  const note = 'CLI 上报无法独立证明上游模型或端点。'
  const suffix = gates.length ? '\n' + gates.join('\n') : ''
  const detail = [...lines, ...extras, ...progress, note].join('\n') + suffix
  if (Buffer.byteLength(detail) <= 6500) return detail
  const compact = tasks.filter((t) => !intermediate(t)).map(brief)
  const prior = tasks.filter(intermediate).map(brief)
  if (prior.length) compact.push('中间阶段  ' + prior.join(' · '))
  const body = [...lines, compact.join(' · '), note].join('\n')
  // 只为有效交互保留完整空间。交互本身过长时仍保留运行标题。
  const room = 8192 - Buffer.byteLength(suffix)
  const minimum = Buffer.byteLength(lines[0] + '\n…')
  return fit(body, Math.max(room, minimum)) + suffix
}
