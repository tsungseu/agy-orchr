import { assert, errorText, hash, now } from './common.ts'
import { budget } from './budget.ts'
import { held } from './gates.ts'
import {
  branchName,
  checkDelivery,
  checkTree,
  diff,
  dirty,
  planPatch,
  publishPatch,
  stagePatch,
  treePath,
} from './git.ts'
import { boundChild, dispatchIdle, frozen } from './store.ts'
import type { Store } from './store.ts'
import type { Dispatch, Result, Run, Task, WriteIntent, WriteTarget } from './types.ts'

export { pendingWrite } from './store.ts'

function authority(r: Run, t: Task, d: Dispatch) {
  frozen(r)
  const job = r.plan.tasks.find((job) => job.id === t.id)
  const fix = t.kind === 'fix' && t.id === 'fix-' + t.round
  const paths = fix ? [...new Set(r.plan.tasks.flatMap((job) => job.paths))] : job?.paths
  assert(
    !t.readOnly &&
      (fix
        ? t.agent === r.plan.settings.roles.finalizer
        : t.kind === 'dev' && job && !job.readOnly && job.agent === t.agent) &&
      JSON.stringify(paths) === JSON.stringify(t.paths) &&
      t.tree === treePath(r.plan.treeRoot, r.plan.project, r.id, t.id, r.plan.delivery) &&
      t.branch === branchName(r.id, t.id, r.plan.delivery) &&
      t.base &&
      t.dispatch === d.id &&
      d.task === t.id &&
      r.dispatches.findLast((item) => item.task === t.id) === d &&
      r.dispatches.filter((item) => item.id === d.id).length === 1 &&
      !d.retired &&
      boundChild(d, d.leaseTag)?.phase === 'exited' &&
      dispatchIdle(d) &&
      d.turns?.at(-1)?.ended !== undefined &&
      d.preflightMatched === true &&
      d.model &&
      d.model === r.plan.providers[t.agent]?.model &&
      !held(r, t.id),
    '写入权限、派工、回合或审批证据不符',
  )
  checkTree(r.plan.project, t.tree, t.branch)
}

// Preserve resultFor's original key order, including for older settled records
// where saving the report moved the empty edits array to the last position.
function resultRecord(output: Result) {
  const { kind, verdict, summary, edits, ...details } = output
  return {
    result: { kind, verdict, summary, edits: [], ...details },
    report: { kind, verdict, summary, ...details },
  }
}
function manifest(r: Run, t: Task, d: Dispatch, w: WriteIntent) {
  assert(t.result && Array.isArray(t.result.edits) && !t.result.edits.length, '写入结果无效')
  return JSON.stringify({
    run: r.id,
    plan: r.hash,
    task: t.id,
    attempt: t.attempts,
    dispatch: d.id,
    lease: d.leaseTag,
    call: d.turns?.at(-1)?.call,
    model: d.model,
    base: t.base,
    branch: t.branch,
    location: hash(t.tree!),
    scope: hash(JSON.stringify([t.kind, t.paths, t.agent, t.round])),
    result: hash(JSON.stringify(resultRecord(t.result).result)),
    mail: hash(JSON.stringify(w.mail)),
    replay: w.replay,
    files: w.files,
  })
}
function targetText(w: WriteIntent, target: WriteTarget) {
  return JSON.stringify({ intent: w.seal, tree: target.tree, commit: target.commit })
}
function evidence(s: Store, r: Run, t: Task, kind: string, ref: string, body: string) {
  const rows = s.db
    .prepare('SELECT id,bytes FROM artifacts WHERE run=? AND task=? AND dispatch=? AND kind=?')
    .all(r.id, t.id, t.dispatch!, kind)
  const expected = s.artifactBody(r.id, body)
  assert(
    rows.length === 1 &&
      rows[0].id === ref &&
      rows[0].bytes === Buffer.byteLength(expected) &&
      s.read(r.id, ref) === expected,
    '写入证据缺失、重复或不符 ' + kind,
  )
}
function inputs(s: Store, r: Run, t: Task, d: Dispatch, ids: string[]) {
  assert(!s.hasNewInput(r.id, t.id, d.id), '存在未交给原派工的补充要求')
  const stmt = s.db.prepare('SELECT recipient,receipt,receivedBy FROM events WHERE run=? AND id=?')
  return ids.filter((id) => {
    const row = stmt.get(r.id, id)
    assert(row?.recipient === t.id, '已投递消息的归属不符')
    if (row.receipt === 'processed') return false
    assert(row.receipt === 'delivered' && row.receivedBy === d.id, '消息投递证据与原派工不符')
    return true
  })
}

// This transaction also freezes input and records outgoing replies. Never retain the old file contents.
export function beginWrite(s: Store, r: Run, t: Task, d: Dispatch, out: Result, mail: string[]) {
  assert(
    s.db.isTransaction &&
      t.state === 'running' &&
      t.inputClosed &&
      !d.write &&
      !d.ended &&
      r.owner &&
      d.leaseTag === hash(r.owner.nonce) &&
      ['running', 'pausing', 'blocked'].includes(r.state) &&
      out.kind === 'result' &&
      out.verdict !== 'blocked',
    '写入意图所属派工已失效',
  )
  authority(r, t, d)
  budget(r)
  inputs(s, r, t, d, mail)
  const { files, steps } = planPatch(t, out.edits)
  t.result = resultRecord(out).result
  const w: WriteIntent = {
    intent: '',
    seal: '',
    files,
    replay: hash(JSON.stringify(steps)),
    steps,
    mail,
  }
  const body = manifest(r, t, d, w)
  w.seal = hash(body)
  w.intent = s.artifact(r.id, t, 'write-intent', body)
  evidence(s, r, t, 'write-intent', w.intent, body)
  d.write = w
  d.outcome = 'writing'
  s.event(r.id, 'write-intent', '已保存写入意图及文件清单 ' + w.seal, {
    task: t.id,
    dispatch: d.id,
    ref: w.intent,
  })
}

function checked(s: Store, r: Run, id: string, completed = false) {
  const d = r.dispatches.find((item) => item.id === id)
  const t = r.tasks.find((item) => item.id === d?.task)
  const w = d?.write
  assert(d && t && w && t.inputClosed && t.result?.kind === 'result', '缺少原派工或写入结果')
  authority(r, t, d)
  assert(!t.result.edits.length && t.result.verdict !== 'blocked', '写入结果无效')
  if (completed) {
    assert(t.state === 'ready' && d.outcome === 'completed' && d.ended, '已结算写入状态不符')
  } else {
    assert(
      d.outcome === 'writing' &&
        !t.commit &&
        !t.merged &&
        !t.diff &&
        !w.result &&
        !r.qualityBlocked &&
        r.owner?.pid === process.pid &&
        (d.ended
          ? t.state === 'failed' && r.state === 'running' && !r.budget?.stop
          : t.state === 'running' &&
            d.leaseTag === hash(r.owner.nonce) &&
            ['running', 'pausing', 'blocked'].includes(r.state)),
      '写入派工已结束、被停止或不允许恢复',
    )
    budget(r)
    inputs(s, r, t, d, w.mail)
  }
  const body = manifest(r, t, d, w)
  assert(hash(body) === w.seal, '原写入清单或任务结果已变化')
  evidence(s, r, t, 'write-intent', w.intent, body)
  if (w.target) {
    assert(!w.steps, '候选提交与重放状态冲突')
    evidence(s, r, t, 'write-target', w.target.proof, targetText(w, w.target))
  } else {
    assert(w.steps && hash(JSON.stringify(w.steps)) === w.replay && !w.published, '写入重放证据不符')
  }
  if (w.published) {
    const row = s.db
      .prepare(
        "SELECT artifact FROM events WHERE run=? AND id=? AND task=? AND dispatch=? AND type='write-published'",
      )
      .get(r.id, w.published, t.id, d.id)
    assert(w.target && row?.artifact === w.target.proof, '提交发布证据不符')
  }
  return { t, d, w }
}

export function saveResult(s: Store, r: Run, t: Task, output: Result) {
  const { result, report } = resultRecord(output)
  t.result = result
  const ref = s.artifact(r.id, t, 'result', JSON.stringify(report, null, 2))
  const source = { sender: t.id, task: t.id, dispatch: t.dispatch }
  s.event(r.id, 'result', report.summary, { ...source, ref })
  for (const f of output.findings)
    s.event(
      r.id,
      'finding',
      f.severity + ' ' + f.file + '#' + f.line + ' ' + f.detail + ' · ' + f.evidence,
      {
        ...source,
        to: 'commander',
      },
    )
  return ref
}
function resultEvidence(s: Store, r: Run, t: Task, w: WriteIntent) {
  const { report } = resultRecord(t.result!)
  assert(w.result && t.commit === w.target?.commit, '缺少已核对的写入结果')
  evidence(s, r, t, 'result', w.result, JSON.stringify(report, null, 2))
  if (t.commit !== t.base) {
    assert(t.diff, '缺少补丁证据')
    evidence(s, r, t, 'patch', t.diff, diff(t.tree!, t.base!, t.commit))
  } else assert(!t.diff, '空提交不应有补丁证据')
}

export function verifyReadyWrite(s: Store, r: Run, id: string) {
  const { t, w } = checked(s, r, id, true)
  assert(w.published && w.target, '缺少已发布的候选提交')
  publishPatch(t, w.files, w.target, w.seal, true, () => budget(r))
  resultEvidence(s, r, t, w)
}

function mergeText(r: Run, t: Task) {
  return JSON.stringify({
    plan: r.hash,
    delivery: r.plan.delivery,
    task: t.id,
    dispatch: t.dispatch,
    attempt: t.attempts,
    base: t.base,
    before: r.head,
    commit: t.commit,
  })
}

// An unmatched event also fences a missing or replaced intent in the run document.
export function pendingMerge(s: Store, r: Run) {
  const open = s.db
    .prepare(
      `SELECT i.id,i.task,i.dispatch,i.text FROM events i
       WHERE i.run=? AND i.type='merge-intent' AND i.sender='engine'
         AND NOT EXISTS (SELECT 1 FROM events m WHERE m.run=i.run AND m.type='merge'
           AND m.task=i.task AND m.dispatch=i.dispatch AND m.replyTo=i.id AND m.seq>i.seq)`,
    )
    .all(r.id)
  const intent = r.mergeIntent
  if (!intent) {
    assert(!open.length, '原合并意图缺失，保留现场')
    return
  }
  const t = r.tasks.find((item) => item.id === intent.task)
  assert(
    t &&
      r.tasks.filter((item) => item.id === t.id).length === 1 &&
      t.state === 'ready' &&
      !t.merged &&
      t.dispatch &&
      t.dispatch === intent.dispatch &&
      t.commit &&
      t.commit === intent.commit &&
      r.head &&
      r.head === intent.before &&
      open.length === 1 &&
      open[0].id === intent.event &&
      open[0].task === t.id &&
      open[0].dispatch === t.dispatch &&
      open[0].text === s.artifactBody(r.id, mergeText(r, t)),
    '原合并目标、交付位置或合并事件不符，保留现场',
  )
  return { t, intent }
}

export function beginMerge(s: Store, r: Run, staged: Task) {
  const t = r.tasks.find((item) => item.id === staged.id)
  assert(
    s.db.isTransaction &&
      r.state === 'running' &&
      !r.budget?.stop &&
      !r.qualityBlocked &&
      !pendingMerge(s, r) &&
      r.head &&
      t &&
      t.state === 'ready' &&
      !t.merged &&
      !held(r, t.id) &&
      t.dispatch &&
      t.dispatch === staged.dispatch &&
      t.commit &&
      t.commit === staged.commit,
    '集成记录已变更或当前状态不允许合并',
  )
  budget(r)
  checkDelivery(r, r.head)
  const event = s.event(r.id, 'merge-intent', mergeText(r, t), {
    task: t.id,
    dispatch: t.dispatch,
  })
  r.mergeIntent = { task: t.id, dispatch: t.dispatch, commit: t.commit, before: r.head, event: event.id }
}

export function verifyMerge(s: Store, r: Run) {
  const pending = pendingMerge(s, r)
  assert(
    s.db.isTransaction && r.state === 'running' && !r.budget?.stop && !r.qualityBlocked && pending,
    '合并意图缺失或当前状态不允许合并',
  )
  budget(r)
  const { t, intent } = pending
  const d = r.dispatches.find((item) => item.id === intent.dispatch)
  assert(
    d &&
      d.task === t.id &&
      d.ended &&
      d.outcome === 'completed' &&
      t.base &&
      t.tree &&
      t.branch &&
      t.inputClosed &&
      t.result?.kind === 'result' &&
      !t.result.edits.length &&
      t.result.verdict !== 'blocked',
    '原合并派工或任务结果无法核实',
  )
  if (d.write) verifyReadyWrite(s, r, d.id)
  else {
    // A writer returning no edits has a result artifact but no write journal.
    authority(r, t, d)
    assert(t.base === intent.commit && !t.diff, '非空提交缺少写入证据')
    checkTree(r.plan.project, t.tree, t.branch, intent.commit)
    assert(!dirty(t.tree), '空改动任务工作树发生变化')
    const row = s.db
      .prepare("SELECT artifact FROM events WHERE run=? AND task=? AND dispatch=? AND type='result'")
      .get(r.id, t.id, d.id)
    assert(typeof row?.artifact === 'string', '缺少空改动任务结果证据')
    const { report } = resultRecord(t.result)
    evidence(s, r, t, 'result', row.artifact, JSON.stringify(report, null, 2))
  }
  return { t, intent, base: t.base }
}

// Each edit commits independently. A failed result/patch insertion cannot erase the intended Git object.
export function finishWrite(s: Store, id: string, edit: (fn: (r: Run) => void) => Run) {
  try {
    edit((r) => {
      const { t, w } = checked(s, r, id)
      if (w.target) return
      const target = stagePatch(t, w.files, w.steps!, w.seal)
      const body = targetText(w, target)
      const proof = s.artifact(r.id, t, 'write-target', body)
      evidence(s, r, t, 'write-target', proof, body)
      w.target = { ...target, proof }
      delete w.steps
    })
    edit((r) => {
      const { t, d, w } = checked(s, r, id)
      assert(w.target, '缺少候选提交')
      const commit = publishPatch(t, w.files, w.target, w.seal, !!w.published, () => budget(r))
      if (!w.published)
        w.published = s.event(r.id, 'write-published', '已核对写入提交 ' + commit, {
          task: t.id,
          dispatch: d.id,
          ref: w.target.proof,
        }).id
    })
    edit((r) => {
      const { t, d, w } = checked(s, r, id)
      assert(w.target && w.published, '缺少提交发布证据')
      const commit = publishPatch(t, w.files, w.target, w.seal, true, () => budget(r))
      w.result = saveResult(s, r, t, t.result!)
      t.commit = commit
      const source = { sender: t.id, task: t.id, dispatch: d.id }
      if (commit !== t.base) {
        t.diff = s.artifact(r.id, t, 'patch', diff(t.tree!, t.base!, commit))
        s.event(r.id, 'patch', '提交 ' + commit, { ...source, ref: t.diff })
      }
      resultEvidence(s, r, t, w)
      assert(hash(manifest(r, t, d, w)) === w.seal, '原写入清单或任务结果已变化')
      budget(r)
      s.ack(r.id, inputs(s, r, t, d, w.mail), 'processed', d.id)
      d.ended ??= now()
      t.ended = d.ended
      d.outcome = 'completed'
      t.state = 'ready'
      delete t.error
      s.event(r.id, 'completed', '等待集成', source)
    })
  } catch (e) {
    throw new Error(
      '写入中断，保留现场。请核对任务分支、索引与写入证据后恢复，无法确认时停止并重新规划。' + errorText(e),
    )
  }
}
