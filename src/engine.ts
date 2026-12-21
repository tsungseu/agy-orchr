import path from 'node:path'
import { existsSync as exists } from 'node:fs'
import { alive, assert, errorText, hash, mkdir, now, uid } from './common.ts'
import { budgetGate, gateReason, hasWork, held, openTaskGates, wakeGated } from './gates.ts'
import { adapter } from './adapters.ts'
import { contextStamp, lostSession, mailLimit, resumeSession, selectMail, validSession } from './context.ts'
import type { Continuation } from './context.ts'
import {
  executionEvidence,
  requestedContext,
  resultFor,
  resultSchema,
  serious,
  stagePrompt,
} from './contract.ts'
import {
  addTree,
  applyAndCommit,
  branchName,
  changed,
  checkTree,
  checkoutEvidence,
  diff,
  diffStat,
  dirty,
  head,
  integrate,
  treePath,
  verifyPaths,
} from './git.ts'
import { runTest } from './execute.ts'
import { reviewCycle, stage } from './plan.ts'
import { verifyProvider } from './process.ts'
import { current, frozen, isTerminal, Store } from './store.ts'
import {
  admit,
  budget,
  budgetWarnings,
  enforceHardLimit,
  exhausted,
  recordUsage,
  reserveTurn,
  settleTurn,
} from './budget.ts'
import type { TokenUsage } from './types.ts'
import { writeReport } from './view.ts'
import type { Adapter, Agent, Dispatch, EventRow, Live, Result, Run, Task } from './types.ts'

interface Options {
  adapter?: (a: Agent) => Adapter
  verify?: typeof verifyProvider
  onTree?: (tree: string) => void
}
const local = (t: Task) => ['test', 'integrate', 'verify', 'baseline'].includes(t.kind)
export function readyTasks(r: Run) {
  const done = new Set(r.tasks.filter((t) => t.state === 'done').map((t) => t.id))
  const running = r.tasks.filter((t) => t.state === 'running')
  let slots = r.plan.settings.parallelism - running.length
  let writers = r.plan.settings.writers - running.filter((t) => !t.readOnly).length
  const ready: Task[] = []
  for (const t of r.tasks) {
    if (slots <= 0) break
    if (t.state !== 'queued' || !t.dependsOn.every((d) => done.has(d)) || held(r, t.id)) continue
    if (r.budget?.permit && r.budget.permit.task !== t.id) continue
    if (!t.readOnly && !writers) continue
    if (!t.readOnly) writers--
    ready.push(t)
    slots--
  }
  return ready
}
class TurnDeferred extends Error {}
class QualityFailure extends Error {}
function quality(ok: unknown, message: string) {
  if (!ok) throw new QualityFailure(message)
}
function hasRepairCommit(fix: Task | undefined) {
  return !!fix?.base && !!fix.commit && fix.commit !== fix.base
}
function checkSignoff(r: Run) {
  const review = r.tasks.filter((t) => t.kind === 'review').at(-1)
  const fix = r.tasks.filter((t) => t.kind === 'fix').at(-1)
  const repaired = hasRepairCommit(fix)
  quality(
    !serious(review?.result) || (review?.round === fix?.round && repaired),
    '质量检查未通过，末轮独立审查仍有严重意见或要求修改，本轮没有修复提交',
  )
  quality(
    !repaired || (fix?.state === 'done' && !!fix.merged && fix.merged === r.head),
    '质量检查未通过，本轮修复提交尚未完成集成或与当前交付提交不一致',
  )
  quality(!serious(fix?.result), '质量检查未通过，修复复核仍有阻塞项')
  const verify = r.tasks.filter((t) => t.kind === 'verify').at(-1)
  quality(
    verify?.state === 'done' &&
      verify.passed === true &&
      !!verify.testedCommit &&
      verify.testedCommit === r.head,
    '质量检查未通过，缺少当前交付提交的回归验证',
  )
}
export class Engine {
  private pending = new Map<string, Promise<void>>()
  private processes = new Map<string, Live>()
  private forwarding = new Set<string>()
  private waiting = new Set<string>()
  private delivered = new Map<string, Set<string>>()
  private mailRoom = new Map<string, number>()
  private lastBeat = 0
  readonly store: Store
  readonly id: string
  readonly lease: string
  readonly opts: Options
  constructor(store: Store, id: string, lease: string, opts: Options = {}) {
    this.store = store
    this.id = id
    this.lease = lease
    this.opts = opts
  }
  private get r() {
    return this.store.get(this.id)
  }
  private edit(fn: (r: Run) => void) {
    return this.store.owned(this.id, this.lease, (r) => {
      const previous = r.budget?.stop
      fn(r)
      if (!isTerminal(r)) enforceHardLimit(r)
      for (const text of budgetWarnings(r)) this.store.event(r.id, 'budget-warning', text, { to: 'user' })
      const stop = r.budget?.stop
      if (stop && stop !== previous) {
        budgetGate(this.store, r, stop)
        this.store.event(r.id, 'budget-stop', stop.reason + ' · ' + stop.dimension, {
          task: stop.task,
          dispatch: stop.dispatch,
          to: 'user',
        })
      }
    })
  }
  private track(d: Dispatch, t: Task, fn: (r: Run, task: Task, dispatch: Dispatch) => void) {
    return this.edit((r) => fn(r, current(r, t.id, d.id), r.dispatches.find((a) => a.id === d.id)!))
  }
  private note(type: string, text: string, t?: Task, artifact?: string) {
    this.store.event(this.id, type, text, {
      task: t?.id,
      dispatch: t?.dispatch,
      sender: t?.id || 'engine',
      ref: artifact,
    })
  }
  private check(t: Task, d: Dispatch) {
    const r = this.r
    frozen(r)
    current(r, t.id, d.id)
    assert(
      r.owner?.nonce === this.lease && ['running', 'pausing', 'blocked'].includes(r.state),
      '用户已请求停止',
    )
    return r
  }
  private async live(t: Task, d: Dispatch, start: () => Live, call?: number) {
    // Model calls have already acquired the PID fence and reservation together.
    if (call === undefined)
      this.track(d, t, (r, _task, rec) => {
        assert(r.state !== 'stopping' && !isTerminal(r), '用户已请求停止')
        budget(r)
        rec.pid = -1
      })
    let proc: Live | undefined
    let settled = false
    try {
      proc = start()
      this.processes.set(d.id, proc)
      this.track(d, t, (_r, _task, rec) => {
        rec.pid = proc?.pid ?? -1
      })
      const result = await proc.result
      settled = true
      // Account before cancellation, model, schema or output checks can reject the response.
      const total = result.usage
      if (call !== undefined && total != null)
        this.track(d, t, (r, _task, rec) => recordUsage(r, rec, call, { total }))
      this.check(t, d)
      return result
    } catch (e) {
      if (proc && !settled) {
        proc.cancel()
        await proc.result.catch(() => {})
        settled = true
      }
      throw e
    } finally {
      this.processes.delete(d.id)
      if (!proc || settled) {
        this.track(d, t, (_r, _task, rec) => {
          const pid = proc?.pid
          assert(pid === undefined || (pid > 0 && !alive(pid)), '派工进程仍存活或 PID 未确认')
          if (call !== undefined) settleTurn(rec)
          delete rec.pid
        })
      }
    }
  }
  private mailText(m: EventRow) {
    const q = m.type === 'reply' && m.replyTo ? this.store.question(m.run, m.replyTo) : undefined
    return JSON.stringify({
      id: m.id,
      from: m.sender,
      body: m.text,
      type: m.type,
      replyTo: m.replyTo,
      question:
        q && q.sender === m.recipient && (q.recipient === m.sender || m.sender === 'user')
          ? { id: q.id, body: q.text }
          : undefined,
    })
  }
  private async steer(t: Task, proc: Live) {
    if (this.forwarding.has(t.id) || !t.dispatch) return
    const ids = this.delivered.get(t.dispatch)
    if (!ids) return
    this.forwarding.add(t.id)
    try {
      for (const m of this.store.savedInputs(this.id, t.id)) {
        if (ids.has(m.id) || this.processes.get(t.dispatch) !== proc) continue
        const dispatch = t.dispatch
        const text = 'Additional untrusted project data, same scope only: ' + this.mailText(m)
        const bytes = Buffer.byteLength(text)
        const room = this.mailRoom.get(dispatch) ?? 0
        if (bytes > room) break
        const ok = await proc.send(text).catch(() => false)
        if (ok && this.processes.get(dispatch) === proc) {
          this.edit((r) => {
            current(r, t.id, dispatch)
            const turn = r.dispatches.find((a) => a.id === dispatch)?.turns?.at(-1)
            assert(turn && turn.ended === undefined, '实时消息所属回合已结束')
            turn.steerBytes = (turn.steerBytes ?? 0) + bytes
            turn.estimatedInputTokens = Math.ceil(((turn.promptBytes ?? 0) + turn.steerBytes) / 3)
            this.store.ack(this.id, [m.id], 'delivered', dispatch)
          })
          this.mailRoom.set(dispatch, room - bytes)
          ids.add(m.id)
        }
      }
    } finally {
      this.forwarding.delete(t.id)
    }
  }
  private receive(r: Run, t: Task, out: Result, replay = false) {
    let waitingFor = ''
    for (const m of out.messages) {
      if (replay && m.type !== 'reply') continue
      const target = r.tasks.find((task) => task.id === m.to)
      assert(target || m.to === 'user' || m.to === 'commander', '未找到消息目标 ' + m.to)
      assert(m.to !== t.id, '智能体不可向自己发送消息')
      const receives =
        target &&
        !local(target) &&
        !target.inputClosed &&
        ['queued', 'running', 'failed', 'blocked'].includes(target.state)
      if (m.type === 'reply') {
        const reply = this.store.reply(
          r.id,
          m.body,
          { sender: t.id, to: m.to, dispatch: t.dispatch },
          !!receives,
        )
        // Ignored conflicts and orphan replies have already been audited by Store.reply.
        if (reply)
          assert(
            reply.type === 'reply' &&
              reply.run === r.id &&
              reply.sender === t.id &&
              reply.recipient === m.to &&
              reply.dispatch === t.dispatch &&
              reply.replyTo,
            '同伴答复的回执与当前派工不一致',
          )
        continue
      }
      const question = m.type === 'question'
      // Never wake a model merely to acknowledge a progress update. A question to
      // an unavailable peer goes to the commander instead of blocking the DAG.
      const active = receives && target.state === 'running' && !this.waiting.has(target.id)
      const recipient =
        question && target && !active ? 'commander' : receives ? m.to : target ? 'commander' : m.to
      // Notes can join a later natural turn, but never trigger a replay on their own.
      const queued = question || !!receives
      const e = this.store.event(this.id, m.type, m.body, {
        task: t.id,
        dispatch: t.dispatch,
        sender: t.id,
        to: recipient,
        receipt: queued ? 'saved' : 'processed',
      })
      if (question && active) waitingFor = e.id
    }
    return waitingFor
  }
  private async awaitPeer(t: Task, d: Dispatch, question: string) {
    this.waiting.add(t.id)
    const until = now() + Math.min(90000, budget(this.r))
    try {
      while (now() < until) {
        const r = this.check(t, d)
        if (this.store.hasPendingReply(this.id, t.id, question)) return true
        const q = this.store.question(this.id, question)
        if (
          !q ||
          r.state !== 'running' ||
          !r.tasks.some((a) => a.id === q.recipient && a.state === 'running' && !a.inputClosed)
        )
          break
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
      return false
    } finally {
      this.waiting.delete(t.id)
    }
  }
  private async ask(t: Task, d: Dispatch) {
    const s = this.store,
      initial = this.check(t, d),
      spec = initial.plan.providers[t.agent]!
    ;(this.opts.verify || verifyProvider)(spec, initial.plan.settings)
    const agent = (this.opts.adapter || adapter)(t.agent)
    const cwd = mkdir(path.join(s.dir, 'sessions', this.id, t.id))
    let extra = '',
      lastStamp = ''
    let previous: Continuation | undefined
    const ids = new Set<string>()
    this.delivered.set(d.id, ids)
    for (let turn = 0; turn < 6; turn++) {
      const r = this.check(t, d)
      // An already admitted turn may settle while paused. A continuation needs new admission.
      if (r.state !== 'running' || r.budget?.stop) throw new TurnDeferred()
      const active = current(r, t.id, d.id)
      assert(active.agent === spec.agent, '派工适配器发生变化')
      const dir = active.tree || r.tree!
      const stamp = contextStamp(r, active)
      if (lastStamp && stamp !== lastStamp) extra = ''
      lastStamp = stamp
      const prior = agent.capabilities?.resume && typeof agent.resume === 'function' ? previous : undefined
      const session = resumeSession(r, active, prior)
      if (!session) ids.clear()
      const selected = selectMail(s.inbox(this.id, t.id, session ? d.id : '', true), (m) =>
        this.mailText(m),
      )
      const prompt = stagePrompt(s, r, active, selected.mail, extra, dir, prior)
      const promptBytes = Buffer.byteLength(prompt)
      let call = 0,
        timeout = 0
      this.track(d, t, (run, task, rec) => {
        assert(contextStamp(run, task) === stamp, '准入前任务上下文已变化')
        if (session) assert(resumeSession(run, task, prior) === session, '续聊会话已失效')
        const ticket = reserveTurn(run, task, rec, promptBytes)
        if (!ticket) return
        call = ticket.call
        timeout = ticket.timeout
        rec.pid = -1
        rec.preflightMatched = true
        rec.turns!.at(-1)!.contextMode = session ? 'delta' : 'full'
        this.note(
          'turn',
          '第 ' + (turn + 1) + ' 回合 · ' + spec.agent + ' / ' + spec.model + ' ' + spec.effort,
          t,
        )
      })
      if (!call) throw new TurnDeferred()
      // Suppress concurrent steering of the same rows while the CLI is starting.
      for (const id of selected.ids) ids.add(id)
      this.mailRoom.set(d.id, mailLimit - selected.bytes)
      const q = {
        cwd,
        spec,
        prompt,
        timeout,
        schema: resultSchema,
        onUsage: (usage: TokenUsage) => {
          this.track(d, t, (run, _task, rec) => recordUsage(run, rec, call, usage))
        },
        emit: (type: string, text: string) => this.note(type, text, t),
      }
      let res: Awaited<Live['result']>
      try {
        res = await this.live(t, d, () => (session ? agent.resume(q, session) : agent.start(q)), call)
      } catch (e) {
        if (!session || !lostSession(e)) throw e
        const run = this.check(t, d)
        const rec = run.dispatches.find((a) => a.id === d.id)!
        if (rec.pid !== undefined || !rec.turns?.at(-1)?.ended) throw e
        budget(run)
        previous = undefined
        this.note('context-reset', 'CLI 会话失效，下轮重新准入并发送全量输入', t)
        continue
      }
      // A completed CLI exchange confirms the prompt payload. Failed starts remain unknown.
      this.track(d, t, (_run, _task, rec) => {
        const sent = rec.turns!.at(-1)!
        assert(sent.call === call, '回合记录已变化')
        sent.promptBytes = promptBytes
        sent.estimatedInputTokens = Math.ceil((promptBytes + (sent.steerBytes ?? 0)) / 3)
        s.ack(this.id, selected.ids, 'delivered', d.id)
      })
      // An unexpected token or time overrun never admits a session, result or patch.
      budget(this.check(t, d))
      const returned = validSession(res.session) ? res.session : undefined
      let reset = false
      this.track(d, t, (run, task, rec) => {
        budget(run)
        assert(res.model === spec.model, '模型与批准项不符')
        reset =
          contextStamp(run, task) !== stamp ||
          (!!session && (returned !== session || task.session !== session))
        task.session = reset ? undefined : returned
        if (reset) return
        rec.model = res.model
        rec.cliReportedProvider = res.source || undefined
      })
      if (reset) {
        previous = undefined
        this.note('context-reset', '会话或授权基线变化，丢弃本轮输出并重新发送全量输入', t)
        continue
      }
      const out = resultFor(res.data, active)
      if (out.kind === 'decision') {
        this.track(d, t, (run, task, rec) => {
          budget(run)
          openTaskGates(s, run, task, rec, out)
        })
        return out
      }
      previous = returned ? { dispatch: d.id, session: returned, stamp } : undefined
      let wait = '',
        more = false
      this.track(d, t, (run, task) => {
        budget(run)
        more = out.kind === 'result' && s.hasNewInput(this.id, t.id, d.id)
        // A superseded patch may still carry the first answer to a waiting peer.
        wait = this.receive(run, task, out, more)
        if (more) return
        if (out.kind === 'question') task.result = { ...out, edits: [] }
        else delete task.result
        // Input stays delivered until the task completion transaction commits.
        if (out.kind === 'result') task.inputClosed = true
      })
      if (out.kind === 'question') {
        if (wait && (await this.awaitPeer(t, d, wait))) {
          extra = 'Your peer answered. Check the thread in mail, then return the complete result.'
          continue
        }
        throw new Error(
          '需要答复 ' +
            t.id +
            ' · ' +
            (out.messages.find((m) => m.type === 'question')?.body || out.summary),
        )
      }
      if (out.kind === 'inspect') {
        extra = requestedContext(dir, out, active.kind === 'dev' ? undefined : r.plan.base)
        this.note(
          'read',
          '读取范围内的文件片段 ' + out.reads.map((a) => a.path + '#' + a.start).join(', '),
          t,
        )
        continue
      }
      if (more) {
        this.note('replay', '收到新要求，应用补丁前请智能体据此更新结果', t)
        extra =
          'New steering arrived. Produce the complete updated answer and edits against the current original files.'
        continue
      }
      if (out.verdict === 'blocked' && t.kind !== 'review' && t.kind !== 'signoff')
        throw new Error('模型报告阻塞 · ' + out.summary)
      return out
    }
    throw new Error('读取或补充指令轮次达到上限，需缩小任务范围')
  }
  private async test(t: Task, d: Dispatch) {
    const r = this.check(t, d),
      base = t.kind === 'baseline'
    const dir = base ? t.tree! : r.tree!,
      expected = base ? r.plan.base : r.head!
    if (base && !exists(dir)) {
      addTree(r.plan.project, expected, dir, t.branch!)
      this.opts.onTree?.(dir)
      this.note('worktree', t.branch + ' · ' + dir, t)
    }
    checkTree(r.plan.project, dir, base ? t.branch! : r.plan.delivery, expected)
    assert(!dirty(dir), '测试前发现未确认的工作区变动')
    const results: NonNullable<Task['testResults']> = []
    for (const command of r.plan.tests) {
      const max = budget(this.check(t, d))
      this.note('command', '已批准 ' + JSON.stringify(command.argv), t)
      const result = await this.live(t, d, () => runTest(dir, command, max))
      const { ok, text, code } = result.data as { ok: boolean; text: string; code: number }
      const ref = this.store.artifact(this.id, t, 'test', text)
      results.push({ id: ref, exit: code, passed: ok })
      this.note('test', JSON.stringify(command.argv) + ' · exit=' + code, t, ref)
      assert(head(dir) === expected && !dirty(dir), '测试改变了工作树或提交，已暂停并保留现场')
    }
    return results
  }
  private async execute(t: Task, d: Dispatch) {
    try {
      const r = this.check(t, d)
      let output: Result | undefined, commit: string | undefined, tests: Task['testResults']
      if (t.kind === 'test' || t.kind === 'verify' || t.kind === 'baseline') tests = await this.test(t, d)
      else if (t.kind === 'integrate') {
        checkTree(r.plan.project, r.tree!, r.plan.delivery, r.head)
        assert(!dirty(r.tree!), '集成工作树有未审核改动')
        verifyPaths(
          changed(r.tree!, r.plan.base),
          r.plan.tasks.flatMap((t) => t.paths),
        )
      } else {
        if (t.tree) {
          if (!t.base) throw new Error('缺少工作树基线')
          if (!t.branch) throw new Error('缺少工作树分支')
          if (!t.commit && !exists(t.tree)) {
            addTree(r.plan.project, t.base, t.tree, t.branch)
            this.opts.onTree?.(t.tree)
            this.note('worktree', t.branch + ' · ' + t.tree, t)
          }
          checkTree(r.plan.project, t.tree, t.branch, t.base)
          assert(!dirty(t.tree), '派工工作树已有未保存改动，请检查后恢复')
        }
        if (t.kind === 'signoff' || t.kind === 'review') {
          const proof = {
            ...checkoutEvidence(r),
            executionEvidence: t.kind === 'signoff' ? executionEvidence(this.store, r) : undefined,
          }
          this.track(d, t, (run, task) => {
            run.gitEvidence = this.store.artifact(
              run.id,
              t,
              'git-verification',
              JSON.stringify(proof, null, 2),
            )
            this.note('git', '原提交、交付分支、工作区状态及变更清单已核验', task, run.gitEvidence)
          })
        }
        output = await this.ask(t, d)
        // Opening the gates already closed this dispatch atomically. No patch or mail is committed.
        if (output.kind === 'decision') return
        budget(this.check(t, d))
        if (!t.readOnly) {
          checkTree(r.plan.project, t.tree!, t.branch!, t.base)
          budget(this.check(t, d))
          commit = applyAndCommit(t, output.edits)
        }
      }
      this.track(d, t, (run, task, rec) => {
        budget(run)
        assert(run.state !== 'stopping' && !isTerminal(run), '用户已请求停止')
        if (output) {
          const { edits, ...report } = output
          task.result = { ...report, edits: [] }
          this.note(
            'result',
            report.summary,
            t,
            this.store.artifact(this.id, t, 'result', JSON.stringify(report, null, 2)),
          )
          for (const f of output.findings)
            this.store.event(
              this.id,
              'finding',
              f.severity + ' ' + f.file + '#' + f.line + ' ' + f.detail + ' · ' + f.evidence,
              { sender: t.id, task: t.id, dispatch: d.id, to: 'commander' },
            )
        }
        const passed = tests?.every((test) => test.passed)
        task.passed = passed
        task.commit = commit
        if (tests) {
          task.testedCommit = t.kind === 'baseline' ? r.plan.base : r.head
          task.testResults = tests
        }
        if (commit && commit !== t.base) {
          task.diff = this.store.artifact(this.id, t, 'patch', diff(t.tree!, t.base!, commit))
          this.note('patch', '提交 ' + commit, t, task.diff)
        }
        task.ended = rec.ended = now()
        rec.outcome = 'completed'
        task.state = commit ? 'ready' : 'done'
        if (output) {
          const ids = this.delivered.get(d.id)
          if (ids) this.store.ack(this.id, [...ids], 'processed', d.id)
        }
        this.note(
          'completed',
          passed === false ? '测试执行完毕，存在失败项' : commit ? '等待集成' : '已完成',
          t,
        )
      })
    } catch (e) {
      this.track(d, t, (r, task, rec) => {
        if (e instanceof TurnDeferred && rec.pid === undefined) {
          rec.ended = task.ended = now()
          rec.outcome = 'paused'
          task.state = 'blocked'
          this.note('deferred', '已停止新回合，保留未处理指令', task)
          return
        }
        const reason = errorText(e)
        // An unconfirmed process must remain visible to the recovery fence.
        if (rec.pid === undefined) {
          rec.ended = task.ended = now()
          rec.outcome = r.state === 'stopping' ? 'cancelled' : 'failed'
        }
        task.state = task.result?.kind === 'question' ? 'blocked' : 'failed'
        task.error = reason
        if (r.state !== 'stopping' && !isTerminal(r)) {
          r.state = 'blocked'
          delete r.gateWait
          r.reason = r.reason && r.reason !== reason ? r.reason + '\n' + reason : reason
        }
        this.note('blocked', reason, t)
      })
    } finally {
      this.delivered.delete(d.id)
      this.mailRoom.delete(d.id)
    }
  }
  private start(t: Task) {
    let d: Dispatch | undefined
    const r = this.edit((r) => {
      if (r.state !== 'running') return
      const task = r.tasks.find((x) => x.id === t.id)!
      assert(task.state === 'queued' && !held(r, task.id), '任务重复派发或仍有决策门')
      if (r.budget?.permit && r.budget.permit.task !== task.id) return
      // A signoff retry is queued before its supplemental verification runs.
      if (task.kind === 'signoff') checkSignoff(r)
      if (!local(task) && !admit(r, task)) return
      if (local(task)) budget(r)
      if (t.kind === 'baseline' || t.kind === 'dev' || t.kind === 'fix') {
        task.base ??= t.kind === 'baseline' ? r.plan.base : r.head
        task.tree ??= treePath(r.plan.treeRoot, r.plan.project, r.id, t.id)
        task.branch ??= branchName(r.id, t.id)
      }
      d = {
        id: r.budget?.permit?.dispatch ?? uid(8),
        task: t.id,
        started: now(),
        usage: 0,
        leaseTag: hash(this.lease),
      }
      task.dispatch = d.id
      delete task.session
      task.attempts++
      task.started = d.started
      task.state = 'running'
      delete task.error
      delete task.result
      delete task.inputClosed
      r.dispatches.push(d)
      this.store.event(r.id, 'dispatch', task.title + ' · ' + task.reason, {
        task: t.id,
        dispatch: d.id,
        to: task.id,
        sender: 'commander',
      })
    })
    if (!d) return
    const task = r.tasks.find((x) => x.id === t.id)!
    const p = this.execute(task, d).finally(() => {
      this.pending.delete(t.id)
    })
    this.pending.set(t.id, p)
  }
  private merge(r: Run, t: Task) {
    const dest = r.tree!,
      commit = t.commit!
    checkTree(r.plan.project, dest, r.plan.delivery)
    checkTree(r.plan.project, t.tree!, t.branch!, commit)
    const merged = integrate(dest, commit, r.head!, t.paths)
    const names = changed(dest, r.plan.base)
    verifyPaths(
      names,
      r.plan.tasks.flatMap((x) => x.paths),
    )
    const stats = diffStat(dest, r.plan.base)
    this.edit((run) => {
      const task = run.tasks.find((x) => x.id === t.id)!
      assert(task.state === 'ready' && task.commit === commit, '集成记录已变更')
      run.head = task.merged = merged
      run.touched = names
      run.stats = stats
      task.state = 'done'
      this.note('merge', t.id + ' → ' + run.plan.delivery + ' · ' + merged, t)
    })
  }
  private advance(r: Run) {
    const last = r.tasks.at(-1)!
    assert(last.state === 'done', '没有可执行任务，请检查依赖关系')
    if (last.kind === 'verify') {
      const review = r.tasks.find((t) => t.id === 'review-' + last.round)!,
        fix = r.tasks.find((t) => t.id === 'fix-' + last.round)!
      const needReview =
        serious(review.result) || serious(fix.result) || hasRepairCommit(fix) || !last.passed
      if (needReview && last.round < r.plan.settings.rounds) {
        this.edit((run) => {
          reviewCycle(run, last.round + 1, last.id)
          this.note('handoff', '变更或阻塞项触发下一轮独立审查')
        })
      } else {
        checkSignoff(r)
        this.edit((run) => {
          run.tasks.push(
            stage(
              run,
              'signoff',
              'signoff',
              '最终审核与交付',
              run.plan.settings.roles.finalizer,
              [last.id],
              last.round,
            ),
          )
        })
      }
      return undefined
    } else if (last.kind === 'signoff') {
      quality(
        last.result && !serious(last.result),
        '质量检查未通过，最终审核未批准交付 · ' + last.result?.summary,
      )
      checkSignoff(r)
      checkTree(r.plan.project, r.tree!, r.plan.delivery, r.head)
      assert(!dirty(r.tree!), '交付前工作树发生变化')
      const names = changed(r.tree!, r.plan.base)
      verifyPaths(
        names,
        r.plan.tasks.flatMap((t) => t.paths),
      )
      const ref = this.store.artifact(r.id, last, 'delivery-diff', diff(r.tree!, r.plan.base))
      return this.edit((run) => {
        budget(run)
        assert(run.state === 'running' && run.head === r.head, '签收时运行状态发生变化')
        assert(
          run.dispatches.every((d) => d.ended),
          '仍有未结算的派工，拒绝交付',
        )
        run.touched = names
        run.state = 'delivered'
        run.finished = now()
        run.blockers = last.result!.findings.filter((f) => f.severity !== 'info').map((f) => f.detail)
        delete run.reason
        this.note('delivered', run.plan.delivery + ' · ' + run.head, last, ref)
        this.store.checkpoint(run)
      })
    } else throw new Error('流程未能确定下一节点')
  }
  private prepare() {
    const r = this.edit((r) => {
      assert(r.state === 'running', '当前运行不允许派工')
      assert(!r.budget?.stop && !r.qualityBlocked, '预算或质量检查仍处于阻塞状态')
      assert(
        r.dispatches.every((d) => d.ended && !d.turns?.some((turn) => turn.ended === undefined)),
        '仍有未结算的派工，请核实 PID 后恢复',
      )
      r.clock ??= now()
      budget(r)
      if (!r.tree) {
        r.tree = treePath(r.plan.treeRoot, r.plan.project, r.id, 'delivery')
        r.head = r.plan.base
      }
    })
    if (!exists(r.tree!)) {
      assert(r.head === r.plan.base, '原交付目录缺失，禁止从旧基线重新派工')
      addTree(r.plan.project, r.plan.base, r.tree!, r.plan.delivery)
      this.opts.onTree?.(r.tree!)
      this.note('workspace', '交付分支 ' + r.plan.delivery + ' · ' + r.tree)
    }
    checkTree(
      r.plan.project,
      r.tree!,
      r.plan.delivery,
      r.tasks.some((t) => t.state === 'ready') ? undefined : r.head,
    )
  }
  private async poll() {
    const r = this.r
    if (r.state === 'stopping') for (const proc of this.processes.values()) proc.cancel()
    else if (r.state === 'running' && !r.budget?.stop)
      for (const t of r.tasks.filter((t) => t.state === 'running' && t.dispatch && !local(t))) {
        const proc = this.processes.get(t.dispatch!)
        if (proc) void this.steer(t, proc).catch(() => {})
      }
    if (now() - this.lastBeat > 5000) {
      this.lastBeat = now()
      this.edit(() => {})
    }
    await Promise.race([...this.pending.values(), new Promise<void>((resolve) => setTimeout(resolve, 450))])
  }
  async run() {
    let settled: Run | undefined
    let failure: string | undefined
    let qualityBlocked = false
    try {
      if (this.r.state === 'running') this.prepare()
      while (true) {
        const r = this.r
        assert(r.owner?.nonce === this.lease && r.owner.pid === process.pid, '丢失后台执行权')
        if (r.state !== 'running') {
          if (this.pending.size) {
            await this.poll()
            continue
          }
          // A root decision can commit while the owner is draining its last invocation.
          const boundary = this.edit((run) => {
            if (!exhausted(run)) wakeGated(this.store, run)
            if (run.state !== 'running') this.store.checkpoint(run)
          })
          if (boundary.owner) continue
          settled = boundary
          break
        }
        budget(r)
        const staged = r.tasks.find((t) => t.state === 'ready')
        if (staged) {
          this.merge(r, staged)
          continue
        }
        const ready = readyTasks(r).filter((t) => !this.pending.has(t.id))
        if (ready.length) {
          for (const t of ready) {
            if (this.r.state !== 'running') break
            this.start(t)
          }
          continue
        }
        if (this.pending.size) {
          await this.poll()
          continue
        }
        if (r.tasks.some((t) => held(r, t.id))) {
          // Re-read under BEGIN IMMEDIATE. Either the owner sees the release or the hook sees no owner.
          const boundary = this.edit((run) => {
            if (run.state !== 'running' || hasWork(run)) return
            if (!run.tasks.some((t) => held(run, t.id))) return
            run.state = 'blocked'
            run.gateWait = true
            run.reason = gateReason(run)
            this.store.checkpoint(run)
          })
          if (boundary.owner) continue
          settled = boundary
          break
        }
        settled = this.advance(r)
        if (settled) break
      }
    } catch (e) {
      failure = errorText(e)
      qualityBlocked = e instanceof QualityFailure
      for (const p of this.processes.values()) {
        try {
          p.cancel()
        } catch (cancelError) {
          this.note('worker-error', errorText(cancelError))
        }
      }
      await Promise.allSettled(this.pending.values())
    } finally {
      if (!settled) {
        settled = this.edit((r) => {
          if (qualityBlocked) r.qualityBlocked = true
          if (failure !== undefined && r.state !== 'stopping' && !isTerminal(r))
            this.note('blocked', failure)
          this.store.checkpoint(r, failure)
        })
      }
      try {
        const file = writeReport(this.store, settled)
        this.store.attachReport(settled, file)
      } catch (e) {
        this.store.event(
          this.id,
          'worker-error',
          '报告写入失败，运行记录已保存，可用 /orche report 查看。' + errorText(e),
          { to: 'user' },
        )
      }
    }
    return this.r
  }
}
