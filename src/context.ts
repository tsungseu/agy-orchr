import { allowed, assert, hash, rel, safeId } from './common.ts'
import { changed, diff, pageRows } from './git.ts'
import type { EventRow, Json, Result, Run, Task } from './types.ts'

// This capability lives only in Engine.ask. A persisted session alone cannot recreate it.
export interface Continuation {
  dispatch: string
  session: string
  stamp: string
}
export function contextStamp(r: Run, t: Task) {
  return hash(
    JSON.stringify([
      r.id,
      r.hash,
      r.plan.base,
      t.base ?? r.head,
      t.tree ?? r.tree,
      t.id,
      t.kind,
      t.agent,
      t.spec,
      t.readOnly,
      t.paths,
      t.readPaths,
      t.dependsOn,
      t.settledDecisions,
      r.gitEvidence,
    ]),
  )
}
export function validSession(value: unknown): value is string {
  return typeof value === 'string' && safeId(value) && !value.startsWith('-')
}
export function resumeSession(r: Run, t: Task, prior?: Continuation) {
  if (
    !prior ||
    r.state !== 'running' ||
    t.state !== 'running' ||
    !t.dispatch ||
    t.dispatch !== prior.dispatch ||
    !r.dispatches.some((d) => d.id === prior.dispatch && d.task === t.id && !d.ended && !d.retired) ||
    !validSession(t.session) ||
    t.session !== prior.session ||
    contextStamp(r, t) !== prior.stamp
  )
    return undefined
  return t.session
}
export function lostSession(error: unknown) {
  const text = error instanceof Error ? error.message : String(error)
  return /(?:session|conversation|thread)(?: id)? (?:not found|expired|lost|does not exist|is invalid)|(?:unknown|invalid|expired|missing) (?:session|conversation|thread)|no (?:conversation|rollout) found|会话(?:已失效|不存在|丢失|已过期)|未找到会话/i.test(
    text,
  )
}
export const encodedSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
export const mailLimit = 32000
export function selectMail(
  rows: EventRow[],
  encode: (row: EventRow) => string,
  batch = false,
): { mail: string[]; ids: string[]; bytes: number; more?: boolean } {
  const mail: string[] = []
  const ids: string[] = []
  let bytes = 2
  for (const row of rows) {
    const body = encode(row)
    const size = encodedSize(body) + (mail.length ? 1 : 0)
    if (mail.length >= 50 || bytes + size > mailLimit) {
      // Only Engine.ask can carry a partial batch into a verified continuation.
      if (batch && row.type !== 'note' && mail.length) return { mail, ids, bytes, more: true }
      assert(row.type === 'note', '关键邮件超过单轮容量，已保留未处理指令，请拆分任务或合并要求')
      continue
    }
    mail.push(body)
    ids.push(row.id)
    bytes += size
  }
  return { mail, ids, bytes }
}

// Normal starts are one-based line numbers. Higher values are opaque continuations
// over the same scrubbed, scoped source. No new path syntax or artifact access is needed.
const fileCursor = 2000000
const diffCursor = 4000000
// A signoff may have two independently paged Git ranges for the same path.
const reviewDiffCursor = 7000000
const pageBudget = 36000
type Read = Result['reads'][number]
type PageKind = 'file' | 'directory' | 'diff'
function largest(max: number, fits: (n: number) => boolean) {
  let low = 0,
    high = max
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) low = mid
    else high = mid - 1
  }
  return low
}
function fitPage(
  q: Read,
  kind: PageKind,
  rows: string[],
  limit: number,
  diffOrigin = diffCursor,
  maxDiffStart = 10000000,
) {
  const cursor = kind === 'diff' ? diffOrigin : kind === 'file' && q.start >= fileCursor ? fileCursor : 0
  let first = cursor ? 0 : q.start - 1
  let offset = cursor ? q.start - cursor : 0
  let column = offset
  if (cursor) {
    while (first < rows.length && column > rows[first].length) {
      column -= rows[first].length + 1
      first++
    }
    assert(
      first < rows.length &&
        (column === 0 || column < rows[first].length) &&
        !/[\uDC00-\uDFFF]/.test(rows[first].charAt(column)),
      '无效的上下文续读位置 ' + q.path,
    )
  } else if (kind === 'file') {
    for (let i = 0; i < Math.min(first, rows.length); i++) offset += rows[i].length + 1
  }
  const selected = rows.slice(first, first + q.lines)
  if (column) selected[0] = selected[0].slice(column)
  const make = (count: number, width?: number) => {
    const partial = width !== undefined
    const entries = partial ? [selected[0].slice(0, width)] : selected.slice(0, count)
    const content = entries.join('\n')
    const end = Math.min(rows.length, first + entries.length)
    let nextStart: number | undefined
    if (partial) nextStart = (kind === 'diff' ? diffOrigin : fileCursor) + offset + content.length
    else if (end < rows.length)
      nextStart = kind === 'diff' ? diffOrigin + offset + content.length + 1 : end + 1
    return {
      ...q,
      kind,
      total: rows.length,
      startLine: first + 1,
      end,
      column: column + 1,
      truncated: partial || count < selected.length,
      partialLine: partial,
      nextStart,
      next: nextStart ? { path: q.path, start: nextStart, lines: partial ? 1 : q.lines } : undefined,
      ...(kind === 'directory' ? { entries } : { content }),
    }
  }
  const count = largest(selected.length, (n) => encodedSize(make(n)) <= limit)
  let page = make(count)
  // Split only when no whole line fits. Preserve Unicode scalar boundaries and expose the column.
  if (!count && selected.length) {
    assert(kind !== 'directory', '目录项超过上下文容量 ' + q.path)
    const line = selected[0]
    let width = largest(Math.min(line.length - 1, limit), (n) => encodedSize(make(0, n)) <= limit)
    if (/[\uD800-\uDBFF]/.test(line.charAt(width - 1))) width--
    assert(width > 0, '单行续读元数据超过上下文容量 ' + q.path)
    page = make(0, width)
  }
  assert(encodedSize(page) <= limit, '补读元数据超过容量，请减少请求项')
  assert(
    !page.nextStart || page.nextStart <= (kind === 'diff' ? maxDiffStart : diffCursor - 1),
    '补读位置超过协议容量，请拆分文件 ' + q.path,
  )
  return page
}
export function contextPages(dir: string, reads: Read[], base?: string, reviewed?: string) {
  assert(reads.length <= 6, '补读请求最多六项')
  let left = pageBudget - 2 - Math.max(0, reads.length - 1)
  const manifests = new Map<string, Set<string>>()
  const pages = reads.map((q, index) => {
    const path = rel(q.path)
    const limit = Math.floor(left / (reads.length - index))
    let page: ReturnType<typeof fitPage>
    if (q.start >= diffCursor) {
      const afterReview = !!reviewed && q.start >= reviewDiffCursor
      const from = afterReview ? reviewed : base
      assert(base && from, '当前任务没有可续读的交付差异')
      const changes = manifests.get(from) ?? new Set(changed(dir, from))
      manifests.set(from, changes)
      assert(changes.has(path), '只能续读清单内的具体变更文件 ' + path)
      page = fitPage(
        q,
        'diff',
        diff(dir, from, 'HEAD', [path]).split('\n'),
        limit,
        afterReview ? reviewDiffCursor : diffCursor,
        reviewed && !afterReview ? reviewDiffCursor - 1 : 10000000,
      )
    } else {
      const { kind, rows } = pageRows(dir, path)
      page = fitPage(q, kind, rows, limit)
    }
    left -= encodedSize(page)
    return page
  })
  return JSON.stringify(pages)
}

export function scopedDiff(
  dir: string,
  base: string,
  scope: string[],
  defects: string[] = [],
  afterReview = false,
) {
  const origin = afterReview ? reviewDiffCursor : diffCursor
  const paths = scope.length ? changed(dir, base).filter((p) => allowed(p, scope)) : []
  if (!paths.length) return { paths, text: '' }
  const sections = diff(dir, base, 'HEAD', paths).split(/\n(?=diff --git )/)
  assert(
    sections.length === paths.length && sections.every((s) => s.startsWith('diff --git ')),
    '差异与文件清单不一致，无法安全分页',
  )
  const priority = new Set(defects)
  const files = paths
    .map((path, i) => {
      const blocks = sections[i].split(/\n(?=@@ -\d+)/)
      if (blocks.length > 1) blocks.splice(0, 2, blocks[0] + '\n' + blocks[1])
      return { path, blocks, shown: 0, offset: 0 }
    })
    .sort((a, b) => Number(priority.has(b.path)) - Number(priority.has(a.path)))
  const manifest = () =>
    '差异清单\n' +
    JSON.stringify(
      files.map(({ path, blocks, shown, offset }) => ({
        path,
        blocks: blocks.length,
        shown,
        truncated: shown < blocks.length,
        next: shown < blocks.length ? { path, start: origin + offset, lines: 250 } : undefined,
      })),
    ) +
    '\n'
  // Reserve the complete manifest first, including room for growing counters.
  let left = 34000 - Buffer.byteLength(manifest()) - files.length * 12
  assert(left >= 0, '差异清单超过上下文容量，请拆分变更范围')
  const body: string[] = []
  for (const file of files) {
    for (const block of file.blocks) {
      const size = Buffer.byteLength(block) + 1
      if (size > left) break
      body.push(block)
      file.shown++
      file.offset += block.length + 1
      left -= size
    }
  }
  return { paths, text: manifest() + body.join('\n') }
}
export function promptProof(proof: Json, kind: Task['kind'], preview: string) {
  if (kind !== 'signoff') {
    delete proof.executionEvidence
    return proof
  }
  const seen = new Map<string, string>()
  for (const item of proof.executionEvidence ?? []) {
    if (typeof item.patch !== 'string' || !item.patch) continue
    const patch = item.patch
    const ref = seen.get(patch) ?? (preview.includes(patch) ? 'diff' : undefined)
    if (ref) {
      item.patchRef = ref
      delete item.patch
    } else seen.set(patch, item.task)
  }
  return proof
}
