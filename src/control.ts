import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { alive, assert, dataRoot, errorText, hash, key, now, pluginRoot, real, uid } from './common.ts'
import { exactProject, nearest } from './common.ts'
import { checkTree, dirty, head, treePath } from './git.ts'
import {
  approvalText,
  blockTaskGate,
  gateReason,
  hasWork,
  held,
  isPendingGate,
  requeue,
  taskBatch,
  wakeGated,
} from './gates.ts'
import { stage } from './plan.ts'
import { canRecover, dispatchIdle, frozen, isTerminal, pendingWrite, settleRecovered } from './store.ts'
import { exhausted } from './budget.ts'
import { cleanData } from './policy.ts'
import type { Store } from './store.ts'
import type { Run, Json } from './types.ts'

function budgetLocked(r: Run) {
  return !!(exhausted(r) || r.budget?.stop || (!r.budget && /^\s*预算已用尽/m.test(r.reason ?? '')))
}
function recheckDigest(r: Run) {
  frozen(r)
  assert(!budgetLocked(r), '预算已用尽或已软停，不能通过补验绕过预算')
  const last = r.tasks.at(-1)
  assert(
    !r.owner &&
      r.dispatches.every((d) => d.ended && dispatchIdle(d)) &&
      r.rechecked === undefined &&
      last?.id === 'signoff' &&
      last.kind === 'signoff' &&
      last.state === 'done',
    '补验只适用于首次签收因缺少证据被拒绝的情况',
  )
  const verify = r.tasks.filter((t) => t.kind === 'verify').at(-1)
  assert(
    r.head &&
      r.tree &&
      key(r.tree) === key(treePath(r.plan.treeRoot, r.plan.project, r.id, 'delivery', r.plan.delivery)) &&
      verify?.state === 'done' &&
      verify.passed === true &&
      verify.testedCommit === r.head,
    '不能补验未通过测试或已变化的提交',
  )
  const digest = hash(r.hash + '|' + r.head + '|recheck')
  assert(
    !r.gate || (r.gate.supplement === true && r.gate.digest === digest),
    '补验提交发生变化或审批摘要不匹配',
  )
  checkTree(r.plan.project, r.tree, r.plan.delivery, r.head)
  assert(!dirty(r.tree), '补验工作树有未提交变动')
  return digest
}
function confirmationCode(input: string) {
  return /^ORCHR OK ([0-9A-F]{12})$/.exec(input.trim())?.[1]
}
export function consent(
  s: Store,
  utterance: string,
  context: { cwd: string; conversationId: string; rootConversationId: string },
) {
  assert(
    key(real(context.cwd)) === key(s.project) &&
      context.conversationId &&
      context.conversationId === context.rootConversationId,
    '必须在项目主会话批准',
  )
  const code = confirmationCode(utterance)
  assert(code, '确认必须是单独的一行 ORCHR OK 加批准码')
  const old = s.get()
  assert(head(s.project) === old.plan.base, '基线 HEAD 已发生变化，请取消旧方案后重新规划')
  return s.edit(old.id, (r) => {
    assert(
      r.state === 'pending' && r.gate && r.gate.code === code && r.gate.expires >= now(),
      '审批不存在、已过期或已用过',
    )
    if (r.gate.supplement) {
      recheckDigest(r)
      delete r.qualityBlocked
      r.rechecked = now()
      const after = r.tasks.at(-1)!
      r.tasks.push(
        stage(r, 'recheck-base', 'baseline', '补充原始提交的隔离验证', 'codex', [after.id]),
        stage(r, 'recheck-final', 'verify', '交付提交的再次验证', 'codex', ['recheck-base'], after.round),
        stage(
          r,
          'signoff-retry',
          'signoff',
          '补充证据后重新签收',
          r.plan.settings.roles.finalizer,
          ['recheck-final'],
          after.round,
        ),
      )
    } else {
      assert(!r.approved && r.gate.digest === r.hash, '首次审批已使用或摘要不匹配')
      r.approved = { at: now(), digest: r.hash, by: hash(context.conversationId).slice(0, 18) }
    }
    delete r.gate
    delete r.reason
    r.state = 'running'
    r.started ??= now()
    s.event(r.id, 'approved', '用户已确认冻结的方案 ' + r.hash.slice(0, 16), { sender: 'user' })
  })
}
export function launchWorker(s: Store, id: string, fromGate = false) {
  const nonce = uid(20)
  const claim = s.edit(id, (r) => {
    frozen(r)
    if (
      fromGate &&
      (r.state !== 'running' ||
        r.owner ||
        !canRecover(r) ||
        !hasWork(r) ||
        budgetLocked(r) ||
        r.qualityBlocked)
    )
      return
    assert(
      r.state === 'running' && !r.owner && r.dispatches.every((d) => d.ended && dispatchIdle(d)),
      '已有执行进程、未结算派工或状态不允许启动',
    )
    r.owner = { pid: 0, nonce, heartbeat: now() }
  })
  if (claim.owner?.nonce !== nonce) return
  let failure = ''
  try {
    const file = path.join(pluginRoot, 'runtime', 'worker.mjs')
    assert(fs.existsSync(file), '后台组件缺失，请重新安装插件')
    const cp = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file, s.project, id], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      shell: false,
      cwd: pluginRoot,
      env: {
        ...process.env,
        PLUGIN_ROOT: pluginRoot,
        PLUGIN_DATA: dataRoot,
        ORCHR_LEASE: nonce,
        ORCHR_WORKER: '1',
      },
    })
    cp.once('error', () => {})
    assert(cp.pid, '后台进程创建失败')
    s.edit(id, (r) => {
      if (r.owner?.nonce === nonce) r.owner.pid = cp.pid!
    })
    cp.unref()
    return cp.pid
  } catch (e) {
    failure = errorText(e)
  }
  s.edit(id, (r) => {
    if (r.owner?.nonce === nonce && r.owner.pid === 0) {
      s.event(id, 'worker-error', failure)
      s.checkpoint(r, failure)
    }
  })
  throw new Error(failure)
}
function recover(s: Store, r: Run) {
  assert(settleRecovered(r), '仍有派工进程存活或 PID 未确认，拒绝重复执行。请先检查运行进程。')
  if (r.clock) r.elapsed += Math.max(0, (r.owner?.heartbeat || now()) - r.clock)
  delete r.clock
  delete r.owner
  for (const t of r.tasks) {
    if (held(r, t.id)) continue
    const merge = r.mergeIntent
    if (merge && (t.id === merge.task || t.dispatch === merge.dispatch)) continue
    if (r.dispatches.some((d) => d.id === t.dispatch && pendingWrite(d))) {
      // The CLI has exited. Keep its dispatch and closed inbox until Git and evidence settle together.
      if (t.state === 'running') t.state = 'failed'
      continue
    }
    if (
      t.result?.kind === 'question' &&
      ['running', 'failed', 'blocked', 'queued'].includes(t.state) &&
      !s.canResumeQuestion(r.id, t.id)
    ) {
      // Keep the sender and original thread intact until a linked answer is available.
      t.state = 'blocked'
      continue
    }
    if (['running', 'failed', 'blocked'].includes(t.state)) requeue(t)
  }
  s.event(r.id, 'recovery', '已核实没有存活的旧派工，使用已保存的任务和提交恢复')
}
function stopRun(s: Store, r: Run) {
  delete r.gate
  if (r.owner && (alive(r.owner.pid) || r.owner.pid === 0)) r.state = 'stopping'
  else {
    assert(canRecover(r), '后台已失联，仍有子进程或未知 PID。保留现场，不报告为已停止。')
    recover(s, r)
    r.state = 'stopped'
    r.finished = now()
    r.reason = '用户已停止，分支及证据保留'
  }
}

export function decisionInput(payload: Json) {
  if (
    process.env.ORCHR_WORKER ||
    payload.hookEventName !== 'PreInvocation' ||
    typeof payload.cwd !== 'string' ||
    !path.isAbsolute(payload.cwd) ||
    typeof payload.conversationId !== 'string' ||
    !payload.conversationId.trim() ||
    payload.conversationId !== payload.rootConversationId ||
    typeof payload.lastUserInput !== 'string' ||
    payload.worker ||
    payload.isSubagent ||
    payload.isSynthetic ||
    payload.isUser === false ||
    [
      payload.role,
      payload.sender,
      payload.lastUserInputRole,
      payload.message?.role,
      payload.inputSource,
    ].some((v) => v !== undefined && v !== 'user')
  ) {
    // The hook checks ORCHR OK after this parser returns, including string coercion.
    const input = String(payload.lastUserInput || '')
    assert(!confirmationCode(input), '方案及补验确认必须来自项目根会话用户')
    return
  }
  const match = /^ORCHR DECIDE ([0-9A-F]{12}) ([a-z][a-z0-9-]{0,23})$/.exec(payload.lastUserInput)
  if (match && match[0] === payload.lastUserInput) return { code: match[1], option: match[2] }
}

// This entry point accepts the original hook payload only. It is not an MCP control action.
export function decide(s: Store, payload: Json) {
  const command = decisionInput(payload)
  assert(
    command && key(nearest(exactProject(payload.cwd))) === key(s.project),
    '决策必须来自当前项目主会话的单行用户输入',
  )
  const old = s.get()
  let error = '',
    wake = false,
    replay = false
  const run = s.edit(old.id, (r) => {
    frozen(r)
    assert(s.get().id === r.id, '项目当前运行已变化')
    const g = r.gates?.find((x) => x.code === command.code)
    const deny = (reason: string) => {
      error = reason
      s.event(r.id, 'decision-ignored', reason, {
        sender: 'user',
        task: g?.task,
        dispatch: g?.dispatch,
      })
    }
    if (!g) return deny('未找到当前运行的决策门')
    if (g.status === 'approved' || g.status === 'rejected') {
      if (g.choice !== command.option) return deny('决策冲突，已保留首次选择')
      replay = true
      return
    }
    if (g.status === 'expired') return deny('决策已过期，请停止并重新规划')
    if (!isPendingGate(r, g)) return deny('决策门已取消、派工过期或冻结摘要不匹配')
    const option = g.options.find((o) => o.id === command.option)
    if (!option) return deny('选择不属于冻结的决策选项')
    const reject = option.id === 'reject'
    if (!reject) {
      if (r.qualityBlocked || exhausted(r) || r.budget?.stop?.kind === 'hard')
        return deny('质量或预算硬上限禁止放行')
      if (head(s.project) !== r.plan.base) return deny('项目基线已变化，请停止并重新规划')
    }
    // The pending check, first choice, audit record and queue transition share the write lock.
    if (g.status !== 'pending' || g.expires <= now()) return deny('决策已过期或已结算')
    g.status = reject ? 'rejected' : 'approved'
    g.choice = option.id
    g.settled = now()
    g.by = hash(payload.conversationId).slice(0, 18)
    s.event(r.id, 'decision', g.question + ' · ' + option.id + ' · ' + option.label, {
      sender: 'user',
      task: g.task,
      dispatch: g.dispatch,
    })
    if (g.kind === 'budget') {
      if (reject) {
        if (!canRecover(r) && (!r.owner || !alive(r.owner.pid))) {
          r.state = 'stopping'
          r.reason = '已请求停止，仍有派工进程存活或 PID 未确认'
        } else stopRun(s, r)
        return
      }
      const state = r.budget!
      const stop = state.stop!
      assert(option.id === 'once' && stop.ticket && !state.permit, '预算单次放行已失效')
      state.permit = { task: g.task, dispatch: stop.ticket, digest: g.digest, stop }
      delete state.stop
    } else {
      if (reject) {
        blockTaskGate(r, g)
        return
      }
      const batch = taskBatch(r, g)
      if (batch.some((x) => x.status !== 'approved')) return
      const t = r.tasks.find((x) => x.id === g.task)!
      const decisions = batch.map((x) => {
        const selected = x.options.find((o) => o.id === x.choice)!
        return { question: x.question, decision: selected.id + ' · ' + selected.label }
      })
      t.settledDecisions = [...(t.settledDecisions ?? []), ...decisions]
      requeue(t)
    }
    if (
      (r.state !== 'running' && !(r.state === 'blocked' && r.gateWait)) ||
      budgetLocked(r) ||
      r.qualityBlocked ||
      !canRecover(r)
    )
      return
    if (r.owner) {
      if (r.tasks.some((t) => t.state === 'blocked' && t.result?.kind === 'question')) return
      recover(s, r)
    }
    wakeGated(s, r)
    wake = r.state === 'running' && !r.owner && hasWork(r) && !budgetLocked(r)
  })
  // Committing the audit before rejecting prevents a conflicting replay from erasing its own evidence.
  assert(!error, error)
  return { run, wake, replay }
}

export function control(s: Store, action: string, id?: string, start = true) {
  const old = s.get(id)
  let denied = ''
  const r = s.edit(old.id, (r) => {
    assert(!isTerminal(r), '已结束，不能再次执行')
    if (action === 'stop') {
      stopRun(s, r)
    } else if (action === 'pause') {
      assert(r.state === 'running', '只能暂停运行中的任务')
      r.state = 'pausing'
      r.reason = '停止新派工，当前任务会在安全边界保存'
    } else if (action === 'reverify') {
      const previous = r.gate
      assert(
        (r.state === 'blocked' && !previous) ||
          (r.state === 'pending' &&
            previous?.supplement === true &&
            Number.isSafeInteger(previous.expires) &&
            previous.expires < now()),
        '仅可申请首次补验或重新申请已过期的补验审批',
      )
      const digest = recheckDigest(r)
      assert(head(s.project) === r.plan.base, '基线 HEAD 已发生变化，请取消旧方案后重新规划')
      let code = uid(6).toUpperCase()
      while (code === previous?.code) code = uid(6).toUpperCase()
      r.state = 'pending'
      r.gate = {
        code,
        expires: now() + 30 * 60 * 1000,
        digest,
        reason: '补充基线与交付证据',
        supplement: true,
      }
    } else if (action === 'resume') {
      frozen(r)
      assert(['paused', 'blocked', 'running', 'pausing'].includes(r.state), '当前状态无法恢复')
      assert(!r.owner || !alive(r.owner.pid), '后台仍在运行，请等待当前任务到达安全边界')
      const legacyQuality = !r.budget && /^\s*质量检查未通过/m.test(r.reason ?? '')
      if (budgetLocked(r) || r.qualityBlocked || legacyQuality) {
        denied = '验收未通过、预算已用尽或预算软停。不能通过恢复绕过限制。'
        return
      }
      const closed = new Set(r.tasks.filter((t) => t.inputClosed).map((t) => t.id))
      recover(s, r)
      // Validate the recovered queue under the same lock. A failed check rolls back recovery.
      for (const t of r.tasks.filter((t) => t.result?.kind === 'question' && t.state === 'blocked')) {
        const pending = s.questions(r.id, t.id, 2)
        const q = pending[0]
        const peer = q && r.tasks.find((a) => a.id === q.recipient)
        assert(
          pending.length === 1 &&
            q.sender === t.id &&
            q.dispatch === t.dispatch &&
            !['user', 'commander'].includes(q.recipient) &&
            ['saved', 'delivered'].includes(q.receipt) &&
            !closed.has(t.id) &&
            !held(r, t.id) &&
            peer?.state === 'queued' &&
            ['dev', 'review', 'fix', 'signoff'].includes(peer.kind) &&
            !closed.has(peer.id) &&
            !held(r, peer.id) &&
            (!r.budget?.permit || r.budget.permit.task === peer.id) &&
            peer.dependsOn.every((id) => r.tasks.some((a) => a.id === id && a.state === 'done')),
          '请先用 /orchr send ' + t.id + ' 回复待处理问题，代答同伴问题请指定 replyTo',
        )
      }
      if (r.tasks.some((t) => held(r, t.id)) && !hasWork(r) && !r.dispatches.some(pendingWrite)) {
        r.state = 'blocked'
        r.gateWait = true
        denied = r.reason = gateReason(r)
        return
      }
      r.state = 'running'
      delete r.gateWait
      delete r.reason
    } else throw new Error('仅支持 pause / resume / stop / reverify')
    s.event(r.id, 'control', action, { sender: 'user', to: 'engine' })
  })
  assert(!denied, denied)
  if (start && action === 'resume') launchWorker(s, r.id)
  return s.get(r.id)
}
export function sendMessage(s: Store, input: Json) {
  const text = cleanData(input.body, '消息', 3200),
    task = cleanData(input.task, '任务编号', 28)
  assert(input.type !== 'approve' && !approvalText(text), '普通消息不能代替用户审批')
  const id = input.messageId ? cleanData(input.messageId, 'messageId', 72) : uid()
  assert(/^[A-Za-z0-9_-]+$/.test(id), '消息编号格式错误')
  let error = '问题编号不在当前任务或已经答复'
  const packet = s.tx(() => {
    const r = s.get(input.run)
    const existing = s.db.prepare('SELECT * FROM events WHERE run=? AND id=?').get(r.id, id)
    if (existing) {
      const sameTarget = existing.sender === 'user' && existing.recipient === task
      if (sameTarget && existing.text === text && (!input.replyTo || existing.replyTo === input.replyTo))
        return existing
      error = 'messageId 重复且内容不同'
      if (sameTarget && existing.type === 'reply' && r.approved && !isTerminal(r) && r.state !== 'stopping')
        s.event(r.id, 'reply-ignored', error + ' · ' + task + ' · ' + text, {
          sender: 'user',
          task,
          replyTo: String(existing.replyTo),
        })
      return
    }
    assert(r.approved && !isTerminal(r) && r.state !== 'stopping', '此运行尚未批准或已结束')
    const t = r.tasks.find((t) => t.id === task)
    assert(
      t && !['plan', 'integrate', 'verify', 'test', 'baseline'].includes(t.kind),
      '请选择有效的智能体任务编号',
    )
    const accepts =
      ['queued', 'running', 'blocked', 'failed'].includes(t.state) &&
      !(
        t.inputClosed &&
        (t.state === 'running' || r.dispatches.some((d) => d.id === t.dispatch && pendingWrite(d)))
      )
    const pending = input.replyTo ? [] : s.questions(r.id, t.id, 2)
    assert(pending.length < 2, '存在多个待答问题，请明确指定 replyTo')
    const replyTo = input.replyTo
      ? cleanData(input.replyTo, '问题编号', 72)
      : pending.length === 1 && ['user', 'commander'].includes(pending[0].recipient)
        ? pending[0].id
        : undefined
    if (!accepts) error = '目标任务已结束输入，请将补充要求发往后续任务'
    if (replyTo) return s.reply(r.id, text, { sender: 'user', to: t.id, id, replyTo }, accepts)
    assert(accepts, error)
    return s.event(r.id, 'send', text, {
      sender: 'user',
      to: t.id,
      task: t.id,
      id,
      receipt: 'saved',
    })
  })
  // Reject the request after committing any audit event for the rejected reply.
  assert(packet, error)
  return packet
}
