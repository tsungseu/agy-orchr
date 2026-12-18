import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { alive, assert, atomic, clip, hash, location, mkdir, now, scrub, uid } from './common.ts'
import type { Artifact, EventRow, Notice, Run, Task } from './types.ts'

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
export function canRecover(r: Run) {
  if (r.owner && alive(r.owner.pid)) return false
  return !r.dispatches.some((d) => !d.ended && (d.pid === -1 || alive(d.pid)))
}
export function snapshot(r: Run) {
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
  }
}
/** One local database per canonical project. No command or path received from a worker is an SQL fragment. */
export class Store {
  readonly db: DatabaseSync
  readonly dir: string
  readonly project: string
  constructor(project: string) {
    this.project = project
    this.dir = mkdir(location(project))
    const file = path.join(this.dir, 'orche.sqlite')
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
    assert(r, '未找到运行记录。请用 /orche 加开发目标开始。')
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
      assert(!old || isTerminal(old), '当前项目还有运行 ' + old?.id + '，请查看或停止后再提交新方案')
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
      fn(r)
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
  publish(r: Run) {
    // Snapshots are an optimization. A locked status file must never undo a committed transition.
    try {
      if (this.maybe()?.id === r.id)
        atomic(path.join(this.dir, 'snapshot.json'), JSON.stringify(snapshot(r)))
    } catch {}
  }
  event(run: string, type: string, text: string, opts: Notice = {}) {
    const id = opts.id ?? uid()
    const clean = clip(scrub(text), 4800)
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
  inbox(run: string, task: string) {
    return this.db
      .prepare(
        "SELECT * FROM events WHERE run=? AND recipient=? AND receipt IN ('saved','delivered') ORDER BY seq LIMIT 50",
      )
      .all(run, task) as unknown as EventRow[]
  }
  questions(run: string, task?: string): EventRow[] {
    return this.db
      .prepare(
        "SELECT q.* FROM events q WHERE q.run=? AND q.type='question'" +
          (task ? ' AND q.task=?' : '') +
          " AND NOT EXISTS (SELECT 1 FROM events a WHERE a.run=q.run AND a.replyTo=q.id AND a.type='reply') ORDER BY q.seq",
      )
      .all(run, ...(task ? [task] : [])) as unknown as EventRow[]
  }
  ack(run: string, ids: string[], state: 'delivered' | 'processed', dispatch: string) {
    // Preserve the sender's dispatch. A receipt records the receiving dispatch separately.
    const stmt = this.db.prepare(
      "UPDATE events SET receipt=?,receivedBy=?,dispatch=CASE WHEN dispatch='' THEN ? ELSE dispatch END WHERE run=? AND id=? AND receipt!='processed' AND (receipt<>? OR receivedBy<>?) RETURNING sender,recipient,task",
    )
    for (const id of ids) {
      const row = stmt.get(state, dispatch, dispatch, run, id, state, dispatch)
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
  artifact(run: string, t: Pick<Task, 'id' | 'dispatch'>, kind: string, content: string) {
    const body = clip(scrub(content), 512 * 1024),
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
