import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { alive, assert, atomic, clip, hash, location, mkdir, now, scrub, uid } from './common.ts'
import type { Artifact, Dispatch, EventRow, Notice, Run, Task } from './types.ts'
import { approvalText, cancelGates, expireGates, isPendingGate } from './gates.ts'

export function dispatchUsage(d: Run['dispatches'][number]) {
  return d.usage > 0 || d.turns?.some((turn) => turn.reported != null) ? d.usage : null
}

export function budgetUsage(r: Run) {
  const cfg = r.plan.settings
  const calls = Math.min(100, cfg.calls)
  const tokens = Math.min(10000000, cfg.tokens)
  const minutes = Math.min(720, cfg.minutes)
  const elapsed = usedTime(r)
  const reported =
    r.tokens > 0 || r.dispatches.some((d) => d.turns?.some((turn) => turn.reported != null))
      ? r.tokens
      : null
  const percent = (value: number | null, cap: number) =>
    value !== null && Number.isFinite(value) && value >= 0 && cap > 0
      ? Math.floor((value * 100) / cap)
      : null
  return {
    calls,
    tokens,
    minutes,
    elapsed,
    reported,
    percent: {
      calls: percent(r.calls, calls),
      tokens: percent(reported, tokens),
      minutes: percent(elapsed, minutes * 60000),
    },
  }
}

// Keep offsets stable when masking a code in an older artifact.
export function hideCodes(r: Run, text: string) {
  for (const gate of [r.gate, ...(r.gates ?? [])]) {
    if (gate && /^[0-9A-F]{12}$/i.test(gate.code))
      text = text.replace(new RegExp(gate.code, 'gi'), '·'.repeat(12))
  }
  return text
}

const pendingInput =
  "SELECT * FROM events WHERE run=? AND recipient=? AND receipt IN ('saved','delivered') AND type<>'note'"
const linkedReply =
  "a.run=q.run AND a.replyTo=q.id AND a.type='reply' AND a.recipient=q.sender AND (a.sender=q.recipient OR a.sender='user')"

function unseenInput(seen: string | ReadonlySet<string>) {
  if (typeof seen === 'string')
    return {
      sql: " AND (?='' OR receipt='saved' OR coalesce(receivedBy,'')<>?)",
      args: [seen, seen],
    }
  // A dispatch can span several CLI sessions. Only the live session's IDs prove coverage.
  return { sql: ' AND id NOT IN (SELECT value FROM json_each(?))', args: [JSON.stringify([...seen])] }
}

export const isTerminal = (r: Run) => ['delivered', 'stopped'].includes(r.state)
export const usedTime = (r: Run) => r.elapsed + (r.clock ? Math.max(0, now() - r.clock) : 0)
export function frozen(r: Run) {
  assert(
    hash(JSON.stringify(r.plan)) === r.hash && r.approved?.digest === r.hash,
    '审批与当前方案不一致，停止执行',
  )
}
export function current(r: Run, task: string, dispatch: string) {
  const t = r.tasks.find((x) => x.id === task)
  assert(
    t &&
      t.state === 'running' &&
      t.dispatch === dispatch &&
      r.dispatches.some((x) => x.id === dispatch && !x.retired && !x.ended),
    '过期的派工结果 ' + dispatch,
  )
  return t
}
export function idle(r: Run) {
  if (r.clock) r.elapsed = usedTime(r)
  delete r.clock
}
function validPid(pid?: number): pid is number {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff
}
export function boundChild(d: Dispatch, leaseTag: string | undefined) {
  const child = d.child
  if (
    child &&
    leaseTag &&
    d.leaseTag === leaseTag &&
    child.leaseTag === leaseTag &&
    child.dispatch === d.id &&
    child.task === d.task
  )
    return child
}
// A completed dispatch can be historical. An unfinished one also needs current lease evidence below.
export function dispatchIdle(d: Dispatch) {
  if (d.pid !== undefined || d.turns?.some((turn) => turn.ended === undefined)) return false
  if (d.child === undefined) return true
  const child = boundChild(d, d.leaseTag)
  if (!child) return false
  if (child.phase === 'not-started')
    return !d.turns?.length && d.usage === 0 && child.pid === undefined && child.call === undefined
  return (
    child.phase === 'exited' &&
    (child.pid === undefined || validPid(child.pid)) &&
    child.call === d.turns?.at(-1)?.call
  )
}
export function pendingWrite(d: Dispatch) {
  return d.outcome === 'writing' || (!!d.write && d.outcome !== 'completed')
}
export function uniqueDispatch(r: Run, t: Task, d: Dispatch) {
  return (
    !!d.id &&
    !!d.task &&
    t.id === d.task &&
    t.dispatch === d.id &&
    r.tasks.filter((a) => a.id === d.task || a.dispatch === d.id).length === 1 &&
    r.dispatches.filter((a) => a.id === d.id || (a.task === d.task && !a.ended)).length === 1 &&
    r.dispatches.findLast((a) => a.task === d.task) === d
  )
}
export function canRecover(r: Run) {
  if (r.owner && (!validPid(r.owner.pid) || alive(r.owner.pid) || !r.owner.nonce)) return false
  const leaseTag = r.owner ? hash(r.owner.nonce) : r.releasedLeaseTag
  const seen = new Set<number>()
  const ownerPid = r.owner?.pid ?? r.releasedOwnerPid
  if (ownerPid !== undefined) seen.add(ownerPid)
  function confirmedDead(pid?: number) {
    if (!validPid(pid) || seen.has(pid) || alive(pid)) return false
    seen.add(pid)
    return true
  }
  return r.dispatches.every((d) => {
    if (d.ended !== undefined) return Number.isSafeInteger(d.ended) && d.ended > 0 && dispatchIdle(d)
    if (d.turns?.slice(0, -1).some((turn) => turn.ended === undefined)) return false
    const task = r.tasks.find((t) => t.id === d.task)
    if (
      d.retired ||
      !task ||
      !uniqueDispatch(r, task, d) ||
      !['running', 'failed', 'blocked'].includes(task.state)
    )
      return false
    // A missing child on a leased dispatch is damaged evidence, not a legacy launch.
    if (d.child === undefined)
      return (
        d.leaseTag === undefined &&
        d.write === undefined &&
        d.outcome === undefined &&
        Number.isSafeInteger(d.started) &&
        d.started > 0 &&
        confirmedDead(d.pid)
      )
    const child = boundChild(d, leaseTag)
    if (!child) return false
    if (child.phase === 'not-started') return task.state === 'running' && dispatchIdle(d)
    if (child.phase === 'starting' || !confirmedDead(child.pid)) return false
    const turn = d.turns?.at(-1)
    const test = ['baseline', 'test', 'verify'].includes(task.kind)
    if (child.call !== turn?.call || (test ? !!turn : !turn)) return false
    if (child.phase === 'exited') return dispatchIdle(d)
    return child.phase === 'running' && d.pid === child.pid && turn?.ended === undefined
  })
}

// Only process settlement and recovery after a verified exit release a reservation.
export function settleTurn(d: Dispatch) {
  const turn = d.turns?.at(-1)
  if (turn && turn.ended === undefined) turn.ended = now()
}
export function settleRecovered(r: Run) {
  // Check the complete set before changing any dispatch or consuming a permit.
  if (!canRecover(r)) return false
  for (const d of r.dispatches) {
    if (d.ended) continue
    settleTurn(d)
    if (d.child?.phase === 'running') d.child.phase = 'exited'
    delete d.pid
    d.ended = now()
    if (!pendingWrite(d)) {
      d.retired = true
      d.outcome = 'lost'
    }
    const task = r.tasks.find((t) => t.dispatch === d.id)!
    if (task.state === 'running') {
      task.ended = d.ended
      task.state = task.result?.kind === 'question' ? 'blocked' : 'failed'
    }
  }
  const permit = r.budget?.permit
  // A permit bound to a dispatch that already started cannot be transferred.
  if (permit && r.dispatches.some((d) => d.id === permit.dispatch)) delete r.budget!.permit
  delete r.releasedLeaseTag
  delete r.releasedOwnerPid
  return true
}
export function snapshot(r: Run) {
  const pending = (r.gates ?? []).filter((g) => isPendingGate(r, g))
  return {
    id: r.id,
    state: r.state,
    project: r.plan.project,
    updated: r.updated,
    elapsed: r.elapsed,
    clock: r.clock,
    total: r.tasks.length,
    done: r.tasks.filter((t) => t.state === 'done').length,
    running: r.tasks.filter((t) => t.state === 'running').map((t) => t.id),
    pending: ['pending', 'blocked', 'paused'].includes(r.state) ? 1 : 0,
    budgetPercent: budgetUsage(r).percent,
    budgetStop: r.budget?.stop?.kind,
    pendingGates: pending.length,
    gatesUntil: pending.length ? Math.min(...pending.map((g) => g.expires)) : undefined,
  }
}
/** One local database per canonical project. No command or path received from a worker is an SQL fragment. */
export class Store {
  readonly db: DatabaseSync
  readonly dir: string
  readonly project: string
  static reader(project: string) {
    if (fs.existsSync(path.join(location(project), 'orche.sqlite'))) return new Store(project, true)
  }
  constructor(project: string, readOnly = false) {
    this.project = project
    this.dir = location(project)
    const file = path.join(this.dir, 'orche.sqlite')
    if (readOnly) {
      this.db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
      this.db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;')
      return
    }
    mkdir(this.dir)
    this.db = new DatabaseSync(file, { timeout: 5000 })
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600)
    this.db.exec(
      'PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;',
    )
    this.db.exec(
      [
        'CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, created INTEGER NOT NULL, doc TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL REFERENCES runs(id), time INTEGER NOT NULL, task TEXT, dispatch TEXT, type TEXT NOT NULL, sender TEXT, recipient TEXT, text TEXT, artifact TEXT, id TEXT, replyTo TEXT, receipt TEXT, UNIQUE(run,id))',
        'CREATE INDEX IF NOT EXISTS history ON events(run,task,seq)',
        'CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,run TEXT NOT NULL REFERENCES runs(id),task TEXT,dispatch TEXT,kind TEXT,bytes INTEGER,sha TEXT,time INTEGER,body TEXT)',
        'CREATE TABLE IF NOT EXISTS prefs(k TEXT PRIMARY KEY,v TEXT NOT NULL)',
      ].join(';'),
    )
    this.tx(() => {
      if (
        !this.db
          .prepare('PRAGMA table_info(events)')
          .all()
          .some((row) => row.name === 'receivedBy')
      ) {
        this.db.exec("ALTER TABLE events ADD COLUMN receivedBy TEXT NOT NULL DEFAULT ''")
      }
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS replies ON events(run,replyTo,type);CREATE INDEX IF NOT EXISTS mailbox ON events(run,recipient,receipt,seq)',
      )
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS pending_inputs ON events(run,recipient,receipt,seq) WHERE receipt IN ('saved','delivered') AND type<>'note'",
      )
    })
  }
  close() {
    this.db.close()
  }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const v = fn()
      this.db.exec('COMMIT')
      return v
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  get(id?: string): Run {
    const r = this.maybe(id)
    assert(r, '未找到运行记录。请用 /orchr 加开发目标开始。')
    return r
  }
  maybe(id?: string): Run | undefined {
    const row = id
      ? this.db.prepare('SELECT doc FROM runs WHERE id=?').get(id)
      : this.db.prepare('SELECT doc FROM runs ORDER BY rowid DESC LIMIT 1').get()
    if (!row) return
    const r = JSON.parse(String(row.doc)) as Run
    assert(
      r.plan.project === this.project && r.hash === hash(JSON.stringify(r.plan)),
      '运行计划损坏或项目不匹配，拒绝载入',
    )
    return r
  }
  all(limit = 20): Run[] {
    return this.db
      .prepare('SELECT id FROM runs ORDER BY rowid DESC LIMIT ?')
      .all(limit)
      .map((x) => this.get(String(x.id)))
  }
  create(r: Run) {
    this.tx(() => {
      const old = this.maybe()
      assert(
        !old || (isTerminal(old) && canRecover(old)),
        '当前项目还有运行 ' + old?.id + '，请查看或停止后再提交新方案',
      )
      this.db
        .prepare('INSERT INTO runs(id,created,doc) VALUES(?,?,?)')
        .run(r.id, r.created, JSON.stringify(r))
      this.event(r.id, 'gate', '方案已冻结，等待用户确认', {
        task: 'plan',
        sender: 'commander',
        to: 'user',
      })
    })
    this.publish(r)
  }
  edit(id: string, fn: (r: Run) => void): Run {
    const r = this.tx(() => {
      const r = this.get(id)
      if (r.gates?.length && !isTerminal(r) && r.state !== 'stopping') expireGates(this, r)
      fn(r)
      if (r.state === 'stopping' || r.state === 'stopped') cancelGates(r)
      assert(hash(JSON.stringify(r.plan)) === r.hash, '计划不可原地修改')
      r.updated = now()
      this.db.prepare('UPDATE runs SET doc=? WHERE id=?').run(JSON.stringify(r), id)
      return r
    })
    this.publish(r)
    return r
  }
  owned(id: string, nonce: string, fn: (r: Run) => void) {
    return this.edit(id, (r) => {
      assert(r.owner?.nonce === nonce && r.owner.pid === process.pid, '后台执行权已过期')
      frozen(r)
      r.owner.heartbeat = now()
      fn(r)
    })
  }
  checkpoint(r: Run, failure?: string) {
    assert(this.db.isTransaction, '检查点必须与运行状态一并提交')
    // Preserve both the lease binding and PID conflicts across an unsuccessful release.
    if (r.owner && r.dispatches.some((d) => !d.ended)) {
      r.releasedLeaseTag = hash(r.owner.nonce)
      r.releasedOwnerPid = r.owner.pid
    }
    delete r.owner
    delete r.report
    const closing = r.state === 'stopping' || r.state === 'pausing'
    const recoverable = closing ? settleRecovered(r) : canRecover(r)
    // An unconfirmed live invocation still occupies its reservation and running time.
    if (recoverable && !r.dispatches.some((d) => d.turns?.some((turn) => turn.ended === undefined))) idle(r)
    if (r.state === 'stopping') {
      if (recoverable) {
        r.state = 'stopped'
        r.finished = now()
        r.reason = '已停止，分支和证据保留'
      } else {
        delete r.finished
        r.reason = '仍有派工进程存活或 PID 未确认，请核实进程后再次停止'
      }
    } else if (!isTerminal(r) && (failure !== undefined || r.state === 'running')) {
      r.state = 'blocked'
      if (failure !== undefined) delete r.gateWait
      r.reason = failure || '后台提前退出'
    } else if (r.state === 'pausing') {
      if (recoverable) {
        r.state = 'paused'
        r.reason = '已在安全边界暂停，可以恢复'
      } else {
        r.state = 'blocked'
        r.reason = '仍有派工进程存活或 PID 未确认，请先核实运行进程'
      }
    }
    this.event(r.id, 'checkpoint', r.state + ' · ' + (r.reason || r.head || ''))
  }
  attachReport(r: Run, file: string) {
    // A newer transition may have acquired a lease while the report was being written.
    this.db
      .prepare('UPDATE runs SET doc=? WHERE id=? AND doc=?')
      .run(JSON.stringify({ ...r, report: file }), r.id, JSON.stringify(r))
  }
  publish(r: Run) {
    // Serialize publication separately from the committed transition. Timestamps may tie.
    try {
      this.tx(() => {
        const latest = this.maybe()
        if (latest?.id === r.id)
          atomic(path.join(this.dir, 'snapshot.json'), JSON.stringify(snapshot(latest)))
      })
    } catch {}
  }
  decisionHistory(run: string, task?: string) {
    return this.db
      .prepare(
        "SELECT seq,time,task,type,text FROM events WHERE run=? AND type IN ('decision-ignored','decision-replay')" +
          (task ? ' AND task=?' : '') +
          ' ORDER BY seq DESC LIMIT 5',
      )
      .all(run, ...(task ? [task] : [])) as unknown as Pick<
      EventRow,
      'seq' | 'time' | 'task' | 'type' | 'text'
    >[]
  }
  private logText(run: string, text: string) {
    const clean = scrub(text)
    return /[0-9A-F]{12}/i.test(clean) ? hideCodes(this.get(run), clean) : clean
  }
  event(run: string, type: string, text: string, opts: Notice = {}) {
    const id = opts.id ?? uid()
    if (opts.id && /[0-9A-F]{12}/i.test(id))
      assert(hideCodes(this.get(run), id) === id, '消息编号不能包含确认码')
    const clean = clip(this.logText(run, text), 4800)
    const a = [
      run,
      now(),
      opts.task || '',
      opts.dispatch || '',
      type,
      opts.sender || 'engine',
      opts.to || 'commander',
      clean,
      opts.ref || '',
      id,
      opts.replyTo || '',
      opts.receipt || 'processed',
    ]
    const inserted = this.db
      .prepare(
        'INSERT INTO events(run,time,task,dispatch,type,sender,recipient,text,artifact,id,replyTo,receipt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run,id) DO NOTHING',
      )
      .run(...a)
    const row = this.db
      .prepare('SELECT * FROM events WHERE run=? AND id=?')
      .get(run, id) as unknown as EventRow
    if (!inserted.changes)
      assert(
        row.text === clean &&
          row.recipient === a[6] &&
          row.sender === a[5] &&
          row.type === type &&
          row.replyTo === a[10],
        'messageId 已用于不同内容',
      )
    return row
  }
  events(run: string, since = 0, limit = 60, task?: string, tail = false): EventRow[] {
    const sql =
      'SELECT * FROM events WHERE run=? AND seq>?' +
      (task ? ' AND (task=? OR recipient=?)' : '') +
      ' ORDER BY seq ' +
      (tail ? 'DESC' : 'ASC') +
      ' LIMIT ?'
    const rows = this.db
      .prepare(sql)
      .all(run, since, ...(task ? [task, task] : []), limit) as unknown as EventRow[]
    return tail ? rows.reverse() : rows
  }
  inboxPreview(run: string, task: string) {
    type PreviewRow = EventRow & {
      total: number
      notes: number
      delivered: number
      questionText: string | null
      questionDispatch: string | null
    }
    // 同一条只读查询统计全部待处理项，只为预览行读取正文和有效原问。
    const rows = this.db
      .prepare(
        `WITH preview AS (
           SELECT seq, count(*) OVER () AS total, sum(type='note') OVER () AS notes,
                  sum(receipt='delivered') OVER () AS delivered,
                  CASE WHEN type='note' THEN 3
                       WHEN sender='user' THEN 0
                       WHEN type='reply' THEN 1
                       ELSE 2 END AS priority
             FROM events
            WHERE run=? AND recipient=? AND receipt IN ('saved','delivered')
            ORDER BY priority, seq DESC LIMIT 5
         )
         SELECT a.*, p.total, p.notes, p.delivered, q.text AS questionText, q.dispatch AS questionDispatch
           FROM preview p JOIN events a ON a.seq=p.seq
           LEFT JOIN events q ON q.type='question' AND ${linkedReply}
          ORDER BY p.priority, p.seq DESC`,
      )
      .all(run, task) as unknown as PreviewRow[]
    const total = rows[0]?.total ?? 0,
      notes = rows[0]?.notes ?? 0,
      delivered = rows[0]?.delivered ?? 0
    return { total, notes, delivered, saved: total - delivered, critical: total - notes, rows }
  }
  inbox(run: string, task: string, seen: string | ReadonlySet<string> = '', detectOverflow = false) {
    const { sql: unseen, args } = unseenInput(seen)
    const limit = detectOverflow ? 51 : 50
    const rows = this.db
      .prepare(pendingInput + unseen + ' ORDER BY seq LIMIT ?')
      .all(run, task, ...args, limit) as unknown as EventRow[]
    if (rows.length < limit) {
      const notes = this.db
        .prepare(
          "SELECT * FROM events WHERE run=? AND recipient=? AND receipt IN ('saved','delivered') AND type='note'" +
            unseen +
            ' ORDER BY seq LIMIT ?',
        )
        .all(run, task, ...args, limit - rows.length) as unknown as EventRow[]
      rows.push(...notes)
    }
    return rows
  }
  pastCorrections(run: string, task: string) {
    // Recover legacy acknowledgements without changing their receipt or exposing another task's mail.
    return this.db
      .prepare(
        `SELECT a.id,a.type,a.text AS body,a.replyTo,q.text AS question
           FROM events a LEFT JOIN events q ON q.type='question' AND ${linkedReply}
          WHERE a.run=? AND a.recipient=? AND a.sender='user' AND a.receipt='processed'
            AND a.type IN ('send','reply') ORDER BY a.seq LIMIT 51`,
      )
      .all(run, task)
  }
  savedInputs(run: string, task: string) {
    return this.db
      .prepare(pendingInput + " AND receipt='saved' ORDER BY seq LIMIT 50")
      .all(run, task) as unknown as EventRow[]
  }
  hasNewInput(run: string, task: string, seen: string | ReadonlySet<string>) {
    const { sql, args } = unseenInput(seen)
    return !!this.db.prepare(pendingInput + sql + ' LIMIT 1').get(run, task, ...args)
  }
  question(run: string, id: string) {
    return this.db
      .prepare("SELECT * FROM events WHERE run=? AND id=? AND type='question'")
      .get(run, id) as unknown as EventRow | undefined
  }
  hasPendingReply(run: string, task: string, question?: string) {
    return !!this.db
      .prepare(
        'SELECT 1 FROM events a JOIN events q ON ' +
          linkedReply +
          " WHERE a.run=? AND a.recipient=? AND q.type='question' AND a.receipt IN ('saved','delivered')" +
          (question ? ' AND a.replyTo=?' : '') +
          ' LIMIT 1',
      )
      .get(run, task, ...(question ? [question] : []))
  }
  canResumeQuestion(run: string, task: string) {
    return !this.questions(run, task, 1).length && this.hasPendingReply(run, task)
  }
  questions(run: string, task?: string, limit = -1): EventRow[] {
    return this.db
      .prepare(
        "SELECT q.* FROM events q WHERE q.run=? AND q.type='question'" +
          (task ? ' AND q.task=?' : '') +
          ' AND NOT EXISTS (SELECT 1 FROM events a WHERE ' +
          linkedReply +
          ') ORDER BY q.seq LIMIT ?',
      )
      .all(run, ...(task ? [task] : []), limit) as unknown as EventRow[]
  }
  reply(
    run: string,
    text: string,
    opts: { sender: string; to: string; dispatch?: string; replyTo?: string; id?: string },
    accepts: boolean,
  ): EventRow | undefined {
    if (!this.db.isTransaction) return this.tx(() => this.reply(run, text, opts, accepts))
    const { sender, to, dispatch } = opts
    const user = sender === 'user',
      task = user ? to : sender
    // Result messages have no replyTo. Only bind a peer response to a question
    // actually delivered to this dispatch, including during live steering.
    assert(!approvalText(text), '普通答复不能代替用户审批')
    const parents = this.db
      .prepare(
        'SELECT q.id, EXISTS (SELECT 1 FROM events a WHERE ' +
          linkedReply +
          ") AS answered FROM events q WHERE q.run=? AND q.type='question' AND q.task=? AND q.sender=?" +
          (user
            ? ' AND q.id=?'
            : " AND q.recipient=? AND (q.receivedBy=? OR EXISTS (SELECT 1 FROM events d WHERE d.run=q.run AND d.replyTo=q.id AND d.type='receipt' AND d.sender=q.recipient AND d.dispatch=?))") +
          ' ORDER BY answered, q.seq DESC LIMIT 2',
      )
      .all(run, to, to, ...(user ? [opts.replyTo || ''] : [sender, dispatch || null, dispatch || null]))
    const ambiguous = !user && parents.length > 1 && !parents[1].answered
    const parent = ambiguous || (!user && !dispatch) ? undefined : parents[0]
    const replyTo = parent && (!opts.replyTo || opts.replyTo === parent.id) ? String(parent.id) : undefined
    const first = replyTo
      ? (this.db
          .prepare(
            'SELECT a.* FROM events a JOIN events q ON ' +
              linkedReply +
              ' WHERE q.run=? AND q.id=? ORDER BY a.seq LIMIT 1',
          )
          .get(run, replyTo) as unknown as EventRow | undefined)
      : undefined
    if (
      first &&
      first.sender === sender &&
      first.recipient === to &&
      (user || first.dispatch === dispatch) &&
      first.text === clip(this.logText(run, text), 4800)
    )
      return first
    if (accepts && replyTo && !first) {
      const answer = this.event(run, 'reply', text, { ...opts, task, replyTo, receipt: 'saved' })
      assert(
        answer.run === run &&
          answer.type === 'reply' &&
          answer.task === task &&
          answer.sender === sender &&
          answer.recipient === to &&
          answer.dispatch === (dispatch || '') &&
          answer.replyTo === replyTo &&
          answer.receipt === 'saved',
        '答复回执与当前线程不匹配',
      )
      this.ack(run, [replyTo], 'processed', dispatch || sender)
      return answer
    }
    this.event(
      run,
      'reply-ignored',
      (first ? '答复冲突' : '迟到或未关联的答复') + ' · ' + to + ' · ' + text,
      {
        task,
        dispatch,
        sender,
        to: 'commander',
        replyTo,
      },
    )
  }
  ack(run: string, ids: string[], state: 'delivered' | 'processed', dispatch: string): void {
    if (!ids.length) return
    if (!this.db.isTransaction) return this.tx(() => this.ack(run, ids, state, dispatch))
    // Preserve the sender's dispatch. Only an accepted reply completes a question.
    const stmt = this.db.prepare(
      `UPDATE events AS q SET receipt=?,receivedBy=?
       WHERE run=? AND id=? AND receipt!='processed' AND (receipt<>? OR receivedBy<>?)
       AND (?<>'processed' OR type<>'question' OR EXISTS (SELECT 1 FROM events a WHERE ${linkedReply}))
       RETURNING sender,recipient,task`,
    )
    for (const id of ids) {
      const row = stmt.get(state, dispatch, run, id, state, dispatch, state)
      if (row)
        this.event(run, 'receipt', state === 'processed' ? '消息已处理' : '消息已投递', {
          task: String(row.task),
          dispatch,
          sender: String(row.recipient),
          to: String(row.sender),
          replyTo: id,
        })
    }
  }
  artifactBody(run: string, content: string) {
    return clip(this.logText(run, content), 512 * 1024)
  }
  artifact(run: string, t: Pick<Task, 'id' | 'dispatch'>, kind: string, content: string) {
    const body = this.artifactBody(run, content),
      id = 'a' + uid(6)
    this.db
      .prepare(
        'INSERT INTO artifacts(id,run,task,dispatch,kind,bytes,sha,time,body) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(id, run, t.id, t.dispatch || '', kind, Buffer.byteLength(body), hash(body), now(), body)
    return id
  }
  artifacts(run: string, task?: string): Artifact[] {
    return this.db
      .prepare(
        'SELECT id,run,task,dispatch,kind,bytes,sha,time FROM artifacts WHERE run=?' +
          (task ? ' AND task=?' : '') +
          ' ORDER BY rowid',
      )
      .all(run, ...(task ? [task] : [])) as unknown as Artifact[]
  }
  read(run: string, ref: string) {
    const row = this.db.prepare('SELECT body,sha FROM artifacts WHERE run=? AND id=?').get(run, ref)
    assert(row && hash(String(row.body)) === row.sha, '证据不存在或校验失败')
    return String(row.body)
  }
  pref(k: string) {
    const v = this.db.prepare('SELECT v FROM prefs WHERE k=?').get(k)
    return v ? JSON.parse(String(v.v)) : undefined
  }
  setPref(k: string, v: unknown) {
    this.db
      .prepare('INSERT INTO prefs(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')
      .run(k, JSON.stringify(v))
  }
}
