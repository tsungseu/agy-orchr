import path from 'node:path'
import { assert, fmtTime, hash, list, now, obj, overlap, pluginRoot, readJSON, rel, uid } from './common.ts'
import {
  branchName,
  checkoutStamp,
  graphOverview,
  moduleIndex,
  projectInfo,
  tracked,
  treeBase,
  treePath,
} from './git.ts'
import { cleanData, commands, defaults, settings, testHints } from './policy.ts'
import { resolveProvider } from './process.ts'
import { dispatchUsage, hideCodes } from './store.ts'
import type { Store } from './store.ts'
import type { Agent, Job, Json, Plan, Run, Settings, Task, Template } from './types.ts'

export type Resolver = typeof resolveProvider
export function team(store: Store) {
  return settings(defaults, store.pref('team') || {})
}
export function context(store: Store, goal: string) {
  const dir = store.project,
    { base, dirty } = projectInfo(dir)
  const graph = graphOverview(dir, goal)
  const names = tracked(dir, base),
    counts = new Map<string, number>()
  for (const n of names) {
    const p = n.split('/')[0]
    counts.set(p, 1 + (counts.get(p) || 0))
  }
  return {
    project: dir,
    base,
    dirty,
    notice: dirty ? '以 HEAD 为基线，未提交及未跟踪内容不复制。' : '当前工作区干净',
    codegraph: graph || '项目无索引，不创建',
    files: names.length,
    modules: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 100),
    submodules: moduleIndex(names),
    tests: testHints(dir, base),
    settings: team(store),
    recent: history(store),
  }
}
function stageStats() {
  return { ok: 0, failed: 0, ms: 0, tokens: 0, dispatches: 0, incompleteUsage: 0 }
}
function agentStats() {
  const stages: Record<string, ReturnType<typeof stageStats>> = {}
  return { ...stageStats(), reviewRounds: 0, stages }
}
export function history(store: Store) {
  const out: Record<string, ReturnType<typeof agentStats>> = {}
  for (const r of store.all(15)) {
    const counted = new Set<Agent>()
    const rounds = new Set(
      r.tasks.filter((t) => t.kind === 'review' && t.state === 'done').map((t) => t.round || t.id),
    ).size
    for (const t of r.tasks) {
      if (!['dev', 'review', 'fix', 'signoff'].includes(t.kind)) continue
      const attempts = r.dispatches.filter((d) => d.task === t.id && d.ended !== undefined)
      if (!(t.started && t.ended) && !attempts.length) continue
      const v = (out[t.agent] ??= agentStats())
      const stage = (v.stages[t.kind] ??= stageStats())
      if (!counted.has(t.agent)) {
        counted.add(t.agent)
        v.reviewRounds += rounds
      }
      // Keep the original development-only success signals used by route().
      if (t.started && t.ended) {
        if (t.state === 'done' && r.state === 'delivered') {
          stage.ok++
          if (t.kind === 'dev') v.ok++
        }
        if (t.state === 'failed') {
          stage.failed++
          if (t.kind === 'dev') v.failed++
        }
      }
      for (const d of attempts) {
        const usage = dispatchUsage(d)
        for (const stats of [stage, v]) {
          stats.dispatches++
          if (Number.isFinite(d.started)) stats.ms += Math.max(0, d.ended! - d.started)
          if (usage != null) stats.tokens += usage
          if (usage == null || d.turns?.some((turn) => turn.reported == null)) stats.incompleteUsage++
        }
      }
    }
  }
  return out
}
function route(
  input: Json,
  s: Settings,
  template: Template,
  prior: ReturnType<typeof history>,
): Pick<Job, 'agent' | 'reason'> {
  if (input.agent) {
    assert(
      input.agent === 'codex' || input.agent === 'claude' || (input.agent === 'agy' && input.readOnly),
      '只能选择 codex、claude 或只读 agy',
    )
    return { agent: input.agent, reason: '方案明确指定 ' + input.agent }
  }
  if (input.readOnly) return { agent: 'agy', reason: '只读分析交给 agy' }
  const dev = s.roles.developer,
    specialist = s.roles.specialist
  if (template === 'cross-review') return { agent: dev, reason: '交叉审查模板指定实施角色' }
  const text = [input.title, input.spec, ...input.paths].join(' ').toLowerCase()
  const score = (a: Agent) => s.specialties[a].filter((w) => text.includes(w.toLowerCase())).length
  const delta = score(specialist) - score(dev)
  if (delta > 0)
    return {
      agent: specialist,
      reason:
        '命中专项能力 ' +
        s.specialties[specialist].filter((w) => text.includes(w.toLowerCase())).join('、'),
    }
  if (delta === 0 && prior[dev]?.failed >= 2 && prior[specialist]?.ok > 0)
    return { agent: specialist, reason: '专长相近，参考本项目历史成功记录' }
  return { agent: dev, reason: '默认开发角色及项目配置' }
}
function order(jobs: Job[]) {
  const left = new Set(jobs),
    out: Job[] = []
  while (left.size) {
    const j = [...left].find((j) => j.dependsOn.every((d) => out.some((t) => t.id === d)))
    assert(j, '任务依赖不存在或有循环')
    left.delete(j)
    out.push(j)
  }
  // Freeze overlapping writes into the dependency graph before asking for consent.
  for (const [i, j] of out.entries()) {
    for (const prev of out.slice(0, i)) {
      if (overlap(j.paths, prev.paths) && !j.dependsOn.includes(prev.id)) j.dependsOn.push(prev.id)
    }
  }
  return out
}
function paths(v: unknown) {
  return [...new Set(list(v, '文件范围', 64).map(rel))]
}
export function stage(
  r: Pick<Run, 'plan'>,
  id: string,
  kind: Task['kind'],
  title: string,
  agent: Agent,
  dependsOn: string[],
  round = 0,
): Task {
  const write = kind === 'fix'
  return {
    id,
    kind,
    title,
    spec: title,
    agent,
    dependsOn,
    round,
    readOnly: !write,
    reason: '流程节点 ' + kind,
    state: 'queued',
    attempts: 0,
    paths: write ? [...new Set(r.plan.tasks.flatMap((t) => t.paths))] : [],
    readPaths: [...new Set(r.plan.tasks.flatMap((t) => [...t.paths, ...t.readPaths]))],
  }
}
export function reviewCycle(r: Pick<Run, 'plan' | 'tasks'>, round: number, after: string) {
  const s = r.plan.settings,
    review = 'review-' + round,
    fix = 'fix-' + round,
    verify = 'verify-' + round
  r.tasks.push(
    stage(r, review, 'review', '独立审查 · ' + round, s.roles.reviewer, [after], round),
    stage(r, fix, 'fix', '复核与修复 · ' + round, s.roles.finalizer, [review], round),
    stage(r, verify, 'verify', '回归验证 · ' + round, s.roles.finalizer, [fix], round),
  )
}
export function propose(store: Store, input: Json, resolve: Resolver = resolveProvider) {
  const project = store.project,
    info = projectInfo(project)
  const goal = cleanData(input.goal, '目标', 5000),
    strategy = cleanData(input.strategy, '方案', 9000)
  assert(info.base === input.base, 'HEAD 已更新，请先重新分析项目')
  const choice: Template = input.template ?? 'auto'
  assert(['auto', 'parallel', 'cross-review'].includes(choice), '未知流程模板')
  const tpl = readJSON(path.join(pluginRoot, 'templates', choice + '.json'), {
    maxWriters: choice === 'cross-review' ? 1 : 2,
    maxRounds: 2,
  })
  const s = settings(team(store), input.settings || {})
  s.writers = Math.min(s.writers, tpl.maxWriters)
  s.rounds = Math.min(s.rounds, tpl.maxRounds)
  const recent = history(store)
  const seen = new Set<string>()
  const jobs = list(input.tasks, 'tasks', 20).map((raw) => {
    const v = obj(raw),
      id = cleanData(v.id, '任务编号', 28)
    assert(
      /^[a-z][a-z0-9-]*$/.test(id) &&
        !id.endsWith('-') &&
        !/^(plan|baseline|recheck|delivery|integrate|test|review|fix|verify|signoff|commander|user|engine|system)(-|$)/.test(
          id,
        ) &&
        !seen.has(id),
      '任务 ID 无效、保留或重复 ' + id,
    )
    rel(id)
    seen.add(id)
    const title = cleanData(v.title, '任务标题', 120),
      spec = cleanData(v.spec, '任务目标', 3200)
    const write = paths(v.paths || []),
      read = paths(v.readPaths || [])
    assert(v.readOnly === undefined || typeof v.readOnly === 'boolean', 'readOnly 类型错误')
    assert(
      v.readOnly ? write.length === 0 && read.length > 0 : write.length > 0,
      '写入任务必须声明 paths，只读任务仅声明 readPaths',
    )
    const dependsOn = list(v.dependsOn || [], 'dependsOn', 20).map((d) => cleanData(d, '依赖', 28))
    return {
      id,
      title,
      spec,
      paths: write,
      readPaths: read,
      readOnly: !!v.readOnly,
      dependsOn,
      ...route({ ...v, paths: write }, s, choice, recent),
    }
  })
  assert(jobs.length && jobs.some((t) => !t.readOnly), '请至少安排一项实施任务')
  const tasks = order(jobs)
  const acceptance = list(input.acceptance, '验收标准', 16).map((v) => cleanData(v, '验收标准', 800))
  assert(acceptance.length, '需要验收标准')
  const tests = commands(project, info.base, input.tests)
  const id = uid(5)
  const created = now()
  const providers: Plan['providers'] = {}
  const participants = new Set<Agent>([...tasks.map((t) => t.agent), s.roles.reviewer, s.roles.finalizer])
  for (const a of participants) {
    try {
      providers[a] = resolve(a, s, project)
    } catch (e) {
      const issue = e instanceof Error ? e.message : String(e)
      throw new Error(
        issue + '。请运行 /orchr doctor。可显式指定可用的替代角色再重新规划，未自动切换 ' + a + '。',
      )
    }
  }
  const host = store.pref('currentModel')
  const planner = cleanData(
    (host?.at && created - host.at < 30 * 60 * 1000 ? host.model : null) ||
      input.planner ||
      '当前 agy 会话（未提供模型标识）',
    '方案模型',
    120,
  )
  const compareBase =
    typeof input.compareBase === 'boolean'
      ? input.compareBase
      : /基线测试|原分支|修复前|复现失败|baseline test/i.test([goal, strategy, ...acceptance].join(' '))
  const plan: Plan = {
    project,
    base: info.base,
    dirty: info.dirty,
    compareBase,
    startState: checkoutStamp(project),
    goal,
    strategy,
    acceptance,
    template: choice,
    planner,
    tasks,
    tests,
    settings: s,
    providers,
    created,
    delivery: branchName(id, 'delivery'),
    treeRoot: treeBase(),
  }
  const digest = hash(JSON.stringify(plan))
  const r: Run = {
    id,
    plan,
    hash: digest,
    state: 'pending',
    created,
    updated: created,
    elapsed: 0,
    calls: 0,
    tokens: 0,
    dispatches: [],
    touched: [],
    tasks: [],
    gate: { code: uid(6).toUpperCase(), expires: created + 30 * 60 * 1000, digest, reason: '首次派工' },
  }
  r.tasks.push({
    ...stage(r, 'plan', 'plan', '方案与分工', 'agy', []),
    state: 'done',
    started: created,
    ended: created,
  })
  if (compareBase) r.tasks.push(stage(r, 'baseline', 'baseline', '原始提交的隔离测试', 'codex', ['plan']))
  for (const t of tasks)
    r.tasks.push({
      ...structuredClone(t),
      dependsOn: t.dependsOn.length ? [...t.dependsOn] : [compareBase ? 'baseline' : 'plan'],
      state: 'queued',
      kind: 'dev',
      round: 0,
      attempts: 0,
    })
  r.tasks.push(
    stage(
      r,
      'integrate',
      'integrate',
      '模块集成',
      'codex',
      tasks.map((t) => t.id),
    ),
    stage(r, 'test', 'test', '集成测试', 'codex', ['integrate']),
  )
  reviewCycle(r, 1, 'test')
  store.create(r)
  return r
}
export function approval(r: Run) {
  const p = r.plan,
    s = p.settings
  return [
    'AGY ORCHR   #' + r.id + '   ' + p.template + '   待确认',
    '项目  ' + p.project,
    '基线  ' + p.base + (p.dirty ? '  ⚠ 仅使用已提交内容，保留工作区现状' : ''),
    '目标  ' + p.goal,
    '方案  ' + p.strategy,
    '验收  ' + p.acceptance.join(' / '),
    '规划  ' + p.planner,
    '',
    ...Object.values(p.providers).flatMap((a) => [
      a.agent + '  ' + a.model + ' ' + a.effort + '  · ' + a.source,
      '    ' + a.path + '  ' + a.version,
    ]),
    ...(p.providers.claude?.source.includes('自定义')
      ? [
          '⚠ 本方案使用 Claude Code CLI 的自定义服务。批准的后端模型为 ' +
            p.providers.claude.model +
            '。CLI 名称不能证明上游为 Anthropic。',
        ]
      : []),
    '',
    ...p.tasks.flatMap((j) => [
      j.id +
        '  ' +
        j.agent +
        '  ' +
        j.title +
        '  ← ' +
        (j.dependsOn.join(', ') || 'plan') +
        '  · ' +
        j.reason,
      '    ' + j.spec,
      '    写入  ' + (j.paths.join(', ') || '无') + '  额外读取  ' + (j.readPaths.join(', ') || '无'),
    ]),
    '复审  ' +
      s.roles.reviewer +
      '  →  修复及签收  ' +
      s.roles.finalizer +
      '  · 可读取上述范围、脱敏差异及测试证据',
    '构建/测试（本地可信代码，将在交付工作树执行）',
    ...(p.compareBase || r.gate?.supplement ? ['另在基线副本运行同样命令，保存修复前测试证据。'] : []),
    ...(r.gate?.supplement
      ? ['仅补验现有交付提交 ' + r.head + '，并进行一次只读签收。开发任务不会重跑。']
      : []),
    ...p.tests.flatMap((c) => [
      '    ' + JSON.stringify(c.argv) + '  via ' + c.exe,
      ...(c.scripts || []).map((text) => '      ' + text),
    ]),
    '预算  ' +
      s.parallelism +
      ' 并发 / ' +
      s.writers +
      ' 写入 / ' +
      s.rounds +
      ' 轮 / ' +
      s.calls +
      ' 模型回合 / ' +
      s.minutes +
      ' 分钟 / ' +
      s.tokens +
      ' tokens（已报告用量）',
    '预算预警  调用、CLI 报告用量（非账单）和运行时长分别达到 70% 与 90% 时各提示一次。',
    '引擎估算  调用前检查在途预留与后续审查、修复、签收的尾部预留，余量不足时软停。',
    '软停须由根会话用户决定原上限内单次放行或停止。恢复和补验均不能提高硬上限。',
    '分支  ' + p.delivery + '  · 仅本地交付，不推送',
    '目录  ' + treePath(p.treeRoot, p.project, r.id, 'delivery', p.delivery),
    '各任务在同级独立工作树执行。外部 CLI 使用自身账户或自定义服务，测试可执行项目代码。仅批准可信仓库。',
    '摘要  ' + r.hash,
  ]
    .map((line) => hideCodes(r, line))
    .concat(confirmation(r))
    .join('\n')
}
function confirmation(r: Run) {
  const g = r.gate
  if (!g || r.state !== 'pending') return '此确认已关闭'
  if (!Number.isSafeInteger(g.expires) || g.expires <= now())
    return g.supplement
      ? '补验确认已过期，请用 /orchr reverify 重新申请。'
      : '方案确认已过期，请用 /orchr stop 停止旧方案后重新规划。'
  const matches = g.supplement
    ? r.head &&
      r.approved?.digest === r.hash &&
      r.rechecked === undefined &&
      g.digest === hash(r.hash + '|' + r.head + '|recheck')
    : !r.approved && g.digest === r.hash
  if (!matches || hash(JSON.stringify(r.plan)) !== r.hash || !/^[0-9A-F]{12}$/.test(g.code))
    return '审批绑定已失效，请核对方案并重新规划。'
  return '单独发送以下一行确认，截止 ' + fmtTime(g.expires) + '\nORCHR OK ' + g.code
}
