import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  allowed,
  assert,
  checkedFile,
  clip,
  dataRoot,
  hash,
  home,
  key,
  minimalEnv,
  mkdir,
  real,
  rel,
  scrub,
  atomic,
} from './common.ts'
import { exe, sync } from './process.ts'
import type { Result, Task, Run, WriteFile, WriteStep, WriteTarget } from './types.ts'

const safeGit = [
  '-c',
  'core.hooksPath=' + path.join(dataRoot, 'disabled-git-hooks'),
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'user.name=Agy Orchr',
  '-c',
  'user.email=orchr@localhost.invalid',
  '-c',
  'diff.external=',
  '-c',
  'core.quotepath=false',
  '-c',
  'advice.detachedHead=false',
  '-c',
  'merge.autoStash=false',
  '--no-pager',
  '--no-optional-locks',
  '--literal-pathspecs',
]
const gitEnv = () => ({ ...minimalEnv(), GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1' })
export function git(dir: string, ...args: string[]) {
  return sync(exe('git'), [...safeGit, ...args], dir, {
    timeout: 90000,
    maxBuffer: 64 * 1024 * 1024,
    env: gitEnv(),
  }).stdout.replace(/\r?\n$/, '')
}
export const head = (dir: string) => git(dir, 'rev-parse', '--verify', 'HEAD')
export const dirty = (dir: string) => git(dir, 'status', '--porcelain', '--untracked-files=normal') !== ''
export function checkoutStamp(dir: string) {
  const status = git(dir, 'status', '--porcelain', '-z', '--untracked-files=all')
  const rows = status
    .split('\0')
    .filter(Boolean)
    .map((row) => {
      const name = row.slice(3)
      if (!name || path.isAbsolute(name) || name.includes('..')) return [row]
      const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      return [row, st?.size, st?.mtimeMs]
    })
  return hash(JSON.stringify([head(dir), git(dir, 'branch', '--show-current'), rows]))
}
export function checkoutEvidence(r: Run) {
  const src = r.plan.project,
    dir = r.tree!
  checkTree(src, dir, r.plan.delivery, r.head)
  const originalHead = head(src),
    originalDirty = dirty(src)
  return {
    baseCommit: r.plan.base,
    currentOriginalBranch: git(src, 'branch', '--show-current'),
    originalHead,
    originalStartedDirty: r.plan.dirty,
    originalNowDirty: originalDirty,
    originalHeadUnchanged: originalHead === r.plan.base,
    originalStatusMatches: r.plan.startState
      ? checkoutStamp(src) === r.plan.startState
      : !r.plan.dirty && !originalDirty,
    distinctWorktrees: key(real(src)) !== key(real(dir)),
    deliveryLocalRef: 'refs/heads/' + r.plan.delivery,
    deliveredCommit: git(src, 'rev-parse', '--verify', 'refs/heads/' + r.plan.delivery),
    deliveryClean: !dirty(dir),
    changes: r.tasks
      .filter((t) => t.state === 'done' && t.commit && t.base !== t.commit)
      .map((t) => ({
        task: t.id,
        base: t.base,
        commit: t.commit,
        merged: t.merged,
        changedPaths: changed(dir, t.base!, t.commit),
        started: t.started,
        ended: t.ended,
      })),
    tests: r.tasks
      .filter((t) => t.testedCommit)
      .map((t) => ({ task: t.id, commit: t.testedCommit, passed: t.passed })),
    changedPaths: changed(dir, r.plan.base),
    remoteCount: git(src, 'remote').split('\n').filter(Boolean).length,
    publication:
      'Orchr uses only local git operations; no push, main-branch merge, release or PR is performed by the engine.',
  }
}
export function projectInfo(dir: string) {
  assert(
    fs.existsSync(path.join(dir, '.git')) &&
      key(real(git(dir, 'rev-parse', '--show-toplevel'))) === key(dir),
    '请先进入有提交记录的本地 Git 仓库根目录',
  )
  return { base: head(dir), dirty: dirty(dir) }
}
function namespace(id: string, delivery?: string) {
  // The approved plan fixes the legacy branch and worktree paths. Never infer them from a checkout.
  return delivery === 'orche/' + id + '/delivery' ? 'orche' : 'orchr'
}
export function branchName(id: string, task: string, delivery?: string) {
  return namespace(id, delivery) + '/' + id + '/' + task
}
export function treeBase() {
  return fs.existsSync(path.join(home, '.codex'))
    ? path.join(home, '.codex', 'worktrees')
    : path.join(dataRoot, 'worktrees')
}
export function treePath(root: string, project: string, id: string, task: string, delivery?: string) {
  const short =
    path
      .basename(project)
      .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5.-]/g, '-')
      .slice(0, 42) || 'repo'
  return path.join(root, namespace(id, delivery) + '-' + id + '-' + task, short)
}
export function addTree(project: string, base: string, tree: string, branch: string) {
  assert(!fs.existsSync(tree), '工作树已存在，拒绝覆盖 ' + tree)
  mkdir(path.dirname(tree))
  git(project, 'worktree', 'add', '--quiet', '-b', branch, tree, base)
  checkTree(project, tree, branch, base)
}
export function checkTree(project: string, tree: string, branch: string, expected?: string) {
  assert(key(real(tree)) === key(tree), '工作树发生路径重定向')
  const common = (p: string) => key(real(path.resolve(p, git(p, 'rev-parse', '--git-common-dir'))))
  assert(common(project) === common(tree) && key(real(project)) !== key(real(tree)), '工作树不属于当前仓库')
  assert(git(tree, 'branch', '--show-current') === branch, '工作树分支已更改 ' + tree)
  if (expected) assert(head(tree) === expected, '工作树 HEAD 已变化，需要检查 ' + tree)
}
export function tracked(dir: string, base = 'HEAD', scopes: string[] = []): string[] {
  return git(dir, 'ls-tree', '--full-tree', '-r', '-z', base, '--', ...scopes)
    .split('\0')
    .flatMap((line) => {
      const match = /^100(?:644|755) blob [a-f0-9]+\t(.+)$/.exec(line)
      if (!match) return []
      try {
        return [rel(match[1])]
      } catch {
        return []
      }
    })
}
export function readAt(dir: string, base: string, file: string) {
  const name = rel(file)
  const mode = git(dir, 'ls-tree', base, '--', name)
  assert(/^100(?:644|755) blob /.test(mode), '文件不在当前提交或不是普通文件 ' + name)
  const size = Number(git(dir, 'cat-file', '-s', base + ':' + name))
  assert(size <= 1024 * 1024, '文件过大，请缩小范围 ' + name)
  const text = git(dir, 'cat-file', 'blob', base + ':' + name)
  assert(!text.includes('\0') && !text.includes('\ufffd'), '仅支持 UTF-8 文本 ' + name)
  return scrub(text)
}
export function pageRows(dir: string, scope: string, base = 'HEAD') {
  const path = rel(scope)
  const info = git(dir, 'ls-tree', '-z', base, '--', path)
  if (info.startsWith('040000 tree ')) {
    const names = tracked(dir, base, [path])
      .filter((n) => allowed(n, [path]))
      .sort()
    return { kind: 'directory' as const, rows: names }
  }
  return { kind: 'file' as const, rows: readAt(dir, base, path).split(/\r?\n/) }
}
export function readPage(dir: string, scope: string, start: number, lines: number, base = 'HEAD') {
  const { kind, rows } = pageRows(dir, scope, base)
  const page = rows.slice(start - 1, start - 1 + lines)
  if (kind === 'directory') return { kind, total: rows.length, entries: page }
  return { kind, total: rows.length, content: clip(page.join('\n'), 12000) }
}
export function moduleIndex(names: string[], depth = 2) {
  const map = new Map<string, { path: string; files: number; tests: number; examples: string[] }>()
  for (const name of names) {
    const p = name.split('/'),
      group = p.slice(0, Math.min(depth, p.length - 1)).join('/') || '.'
    const summary = map.get(group) ?? { path: group, files: 0, tests: 0, examples: [] as string[] }
    summary.files++
    if (/(?:^|[./_-])(?:tests?|specs?|__tests__)(?:[./_-]|$)/i.test(name)) summary.tests++
    if (summary.examples.length < 3) summary.examples.push(p.at(-1)!)
    map.set(group, summary)
  }
  return [...map.values()].sort((a, b) => b.files - a.files || a.path.localeCompare(b.path)).slice(0, 80)
}
export function changed(dir: string, from: string, to = 'HEAD') {
  return git(
    dir,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--name-only',
    '-z',
    from,
    to,
    '--',
  )
    .split('\0')
    .filter(Boolean)
    .map(rel)
}
export function diff(dir: string, from: string, to = 'HEAD', scopes: string[] = []) {
  const body = git(
    dir,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--unified=3',
    from,
    to,
    '--',
    ...scopes,
  )
  return scrub(body)
}
export function diffStat(dir: string, base: string) {
  return (
    git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--shortstat', base, 'HEAD', '--').trim() ||
    '0 files'
  )
}
export function verifyPaths(names: string[], scope: string[]) {
  for (const name of names) assert(allowed(rel(name), scope), '越权文件 ' + name)
}
export function filesForContext(
  dir: string,
  scopes: string[],
  spec: string,
  limit = 38000,
  priority: { changed?: string[]; defects?: string[] } = {},
) {
  const names = scopes.length ? tracked(dir, 'HEAD', scopes).filter((p) => allowed(p, scopes)) : []
  const changedNames = new Set(priority.changed)
  const defects = new Set(priority.defects)
  const words = new Set<string>()
  const terms = spec.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  for (const word of terms.match(/[a-z0-9]{3,}|\p{Script=Han}+/gu) || []) {
    words.add(word)
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word)
      for (let i = 1; i < chars.length; i++) words.add(chars[i - 1] + chars[i])
    }
  }
  const tokens = [...words].slice(0, 512)
  const score = (p: string) =>
    (defects.has(p) ? 4000 : changedNames.has(p) ? 2000 : 0) +
    (scopes.includes(p) ? 500 : 0) +
    Math.min(450, tokens.filter((t) => p.toLowerCase().includes(t)).length * 15) +
    (/\.(ts|tsx|js|mjs|cjs|go|rs|py|cs|rb|cpp|java|jsx|vue|md|json|kt|swift|sql)$/i.test(p) ? 10 : 0) -
    (/(lock\.|lock$|\.min\.|\.map$|\.png$|\.pdf$|\.svg$|\.ico$)/.test(p) ? 500 : 0)
  const ranked = names
    .map((p) => ({ p, rank: score(p) }))
    .sort((a, b) => b.rank - a.rank || a.p.localeCompare(b.p))
  let rest = limit
  const files: {
    path: string
    content: string
    start: number
    end: number
    total: number
    truncated: boolean
    next?: { path: string; start: number; lines: number }
  }[] = []
  for (const { p, rank } of ranked.slice(0, 28)) {
    if (rest < 180 || rank < 0) break
    try {
      const filename = checkedFile(dir, p),
        st = fs.statSync(filename)
      if (st.size > 1024 * 1024) continue
      const raw = fs.readFileSync(filename, 'utf8')
      if (raw.includes('\0') || raw.includes('\ufffd')) continue
      const source = scrub(raw.replace(/\r\n/g, '\n'))
      const body = source.replace(/\n$/, '')
      const total = body.split('\n').length
      const cap = Math.min(rest, 10500)
      const cut = body.length > cap ? body.lastIndexOf('\n', cap) : body.length
      const content = cut === body.length ? source : body.slice(0, Math.max(0, cut))
      const end = cut < 0 ? 0 : body.slice(0, cut).split('\n').length
      files.push({
        path: p,
        content,
        start: 1,
        end,
        total,
        truncated: end < total,
        next: end < total ? { path: p, start: end + 1, lines: 250 } : undefined,
      })
      rest -= content.length
    } catch {
      continue
    }
  }
  return {
    fileCount: names.length,
    index: ranked.slice(0, 350).map((x) => x.p),
    indexOmitted: Math.max(0, ranked.length - 350),
    indexReads:
      ranked.length > 350
        ? scopes
            .filter((p) => ranked.slice(350).some((x) => allowed(x.p, [p])))
            .map((path) => ({ path, start: 1, lines: 250 }))
        : undefined,
    modules: moduleIndex(names).slice(0, 35),
    files,
    omitted: Math.max(0, names.length - files.length),
  }
}
export function checkEdits(tree: string, paths: string[], edits: Result['edits'], steps?: WriteStep[]) {
  assert(edits.length <= 48, '一次修改项超过限制')
  const pending = new Map<string, string>(),
    before = new Map<string, string>(),
    styles = new Map<string, string>()
  for (const edit of edits) {
    const name = rel(edit.path)
    assert(allowed(name, paths), '越权写入 ' + name)
    const dest = checkedFile(tree, name)
    assert(
      typeof edit.find === 'string' &&
        typeof edit.replace === 'string' &&
        !/[\0\uFFFD]/.test(edit.find + edit.replace),
      '修改需要 UTF-8 文本',
    )
    assert(
      edit.replace.length < 100000 && !/\[REDACTED/.test(edit.replace + edit.find),
      '修改过大或包含已脱敏内容',
    )
    assert(scrub(edit.replace) === edit.replace, '修改中检测到凭据或不可见控制符，请改用非敏感配置')
    if (!pending.has(name)) {
      assert(![...pending.keys()].some((n) => key(n) === key(name)), '文件大小写冲突')
      const exists = fs.existsSync(dest)
      if (exists)
        assert(
          fs.statSync(dest).isFile() && fs.statSync(dest).size <= 2 * 1024 * 1024,
          '目标不是可修改的小型文本文件',
        )
      const raw = exists ? fs.readFileSync(dest, 'utf8') : ''
      assert(!raw.includes('\0') && !raw.includes('\ufffd'), '不允许修改非文本文件')
      if (!exists) assert(!edit.find, '新建文件 find 必须为空')
      styles.set(name, raw.includes('\r\n') ? '\r\n' : '\n')
      before.set(name, exists ? hash(raw) : '')
      pending.set(name, raw.replace(/\r\n/g, '\n'))
    }
    const current = pending.get(name)!,
      find = edit.find.replace(/\r\n/g, '\n'),
      replace = edit.replace.replace(/\r\n/g, '\n')
    if (find === '') {
      assert(current === '', '仅新建或空文件支持空匹配 ' + name)
      steps?.push({ name, at: 0, remove: 0, insert: replace })
      pending.set(name, replace)
    } else {
      const pos = current.indexOf(find)
      assert(pos >= 0 && current.indexOf(find, pos + 1) === -1, '补丁上下文须唯一匹配 ' + name)
      steps?.push({ name, at: pos, remove: find.length, insert: replace })
      pending.set(name, current.slice(0, pos) + replace + current.slice(pos + find.length))
    }
  }
  return [...pending.entries()].map(([name, content]) => ({
    name,
    content: content.replace(/\n/g, styles.get(name)!),
    prior: before.get(name)!,
  }))
}
// Compute the clean Git blob from the validated bytes, independently of the real index.
function expectedBlob(dir: string, name: string, content: string) {
  const result = spawnSync(exe('git'), [...safeGit, 'hash-object', '--path=' + name, '--stdin'], {
    cwd: dir,
    env: gitEnv(),
    input: content,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
  })
  const oid = result.stdout?.trim() ?? ''
  assert(result.status === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid), '无法计算文件对象 ' + name)
  return oid
}
function checkIgnored(dir: string, name: string) {
  // check-ignore accepts literal file names and reports a non-match with status 1.
  const args = safeGit.filter((arg) => arg !== '--literal-pathspecs')
  const result = spawnSync(exe('git'), [...args, 'check-ignore', '--quiet', '--', name], {
    cwd: dir,
    env: gitEnv(),
    windowsHide: true,
    timeout: 90000,
  })
  assert(result.status !== 0, 'Git 忽略了目标文件 ' + name + '，请核对忽略规则后恢复')
  assert(result.status === 1 && !result.error, '无法核实 Git 忽略规则 ' + name)
}
export function planPatch(t: Task, edits: Result['edits']) {
  const dir = t.tree!
  assert(!dirty(dir) && head(dir) === t.base, '写入前工作树发生变化，保留现场')
  const steps: WriteStep[] = []
  const files = checkEdits(dir, t.paths, edits, steps).map(({ name, content, prior }) => {
    const entry = git(dir, 'ls-tree', '-z', t.base!, '--', name)
    const match = /^(100644|100755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(entry)
    assert(prior ? match && match[3] === name : !entry, '目标与基线不符，保留现场 ' + name)
    if (prior) {
      const raw = fs.readFileSync(checkedFile(dir, name), 'utf8')
      assert(hash(raw) === prior && expectedBlob(dir, name, raw) === match![2], '基线内容已变化 ' + name)
    }
    return {
      name,
      prior,
      after: hash(content),
      mode: match?.[1] ?? '100644',
      before: match?.[2] ?? '',
      blob: expectedBlob(dir, name, content),
    }
  })
  return { files, steps }
}
function checkOperation(dir: string) {
  const admin = path.resolve(dir, git(dir, 'rev-parse', '--git-dir'))
  for (const name of [
    'index.lock',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
  ])
    assert(!fs.existsSync(path.join(admin, name)), '存在未完成的 Git 操作 ' + name)
}
function fileState(dir: string, file: WriteFile) {
  const dest = checkedFile(dir, file.name)
  const st = fs.statSync(dest, { throwIfNoEntry: false })
  assert(!st || (st.isFile() && st.size <= 8 * 1024 * 1024), '目标文件类型或大小发生变化 ' + file.name)
  if (st && process.platform !== 'win32')
    assert(!!(st.mode & 0o100) === (file.mode === '100755'), '文件执行权限发生变化 ' + file.name)
  const bytes = st ? fs.readFileSync(dest) : undefined
  return { dest, st, bytes, digest: bytes ? hash(bytes) : '' }
}
function checkContents(t: Task, files: WriteFile[]) {
  for (const file of files)
    assert(fileState(t.tree!, file).digest === file.after, '文件内容与写入清单不符 ' + file.name)
}
function checkCandidate(t: Task, files: WriteFile[], tree: string) {
  const dir = t.tree!
  const names = changed(dir, t.base!, tree)
  verifyPaths(names, t.paths)
  const expected = files.filter((file) => file.before !== file.blob).map((file) => file.name)
  assert(names.length === expected.length && names.every((n) => expected.includes(n)), '提交路径与清单不符')
  if (!files.length) return
  const entries = git(dir, 'ls-tree', '-z', tree, '--', ...files.map((file) => file.name)).split('\0')
  for (const file of files)
    assert(
      entries.includes(file.mode + ' blob ' + file.blob + '\t' + file.name),
      '提交内容不符 ' + file.name,
    )
}
function checkStatus(dir: string, files: WriteFile[], staged: boolean) {
  const rows = git(dir, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all')
  for (const row of rows.split('\0').filter(Boolean)) {
    assert(
      files.some((file) => file.name === row.slice(3)),
      '发现清单之外的改动 ' + row.slice(3),
    )
    if (staged) assert(row[1] === ' ', '发现未暂存或冲突的改动 ' + row.slice(3))
  }
}
export function stagePatch(t: Task, files: WriteFile[], steps: WriteStep[], seal: string): WriteTarget {
  const dir = t.tree!
  assert(head(dir) === t.base, '写入基线 HEAD 已变化')
  checkOperation(dir)
  verifyPaths(
    files.map((file) => file.name),
    t.paths,
  )
  checkStatus(dir, files, false)
  const names = files.map((file) => file.name)
  const index = new Map<string, string>()
  if (names.length) {
    for (const line of git(dir, 'ls-files', '--stage', '-z', '--', ...names)
      .split('\0')
      .filter(Boolean)) {
      const [entry, name] = line.split('\t')
      assert(!index.has(name) && names.includes(name), '索引中存在冲突或路径歧义')
      index.set(name, entry)
    }
  }
  // Validate every preimage, including ignored and partially staged files, before changing any file.
  const pending = files.flatMap((file) => {
    if (!file.prior) checkIgnored(dir, file.name)
    const { digest, bytes } = fileState(dir, file)
    const entry = index.get(file.name) ?? ''
    const before = file.before ? file.mode + ' ' + file.before + ' 0' : ''
    const after = file.mode + ' ' + file.blob + ' 0'
    assert(entry === before || (digest === file.after && entry === after), '索引已有人工改动 ' + file.name)
    if (digest === file.after) return []
    assert(digest === file.prior, '工作区已有人工改动 ' + file.name)
    const raw = bytes?.toString('utf8') ?? ''
    let text = raw.replace(/\r\n/g, '\n')
    for (const step of steps.filter((step) => step.name === file.name)) {
      assert(step.at >= 0 && step.at + step.remove <= text.length, '写入位置超出原文件')
      text = text.slice(0, step.at) + step.insert + text.slice(step.at + step.remove)
    }
    const content = raw.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text
    assert(hash(content) === file.after, '重建内容与原写入意图不符 ' + file.name)
    return [{ file, content }]
  })
  for (const { file, content } of pending) {
    const { dest, st, digest } = fileState(dir, file)
    assert(digest === file.prior, '文件在写入前已变化 ' + file.name)
    mkdir(path.dirname(dest))
    checkedFile(dir, file.name)
    if (!st) fs.writeFileSync(dest, content, { flag: 'wx', mode: 0o644 })
    else {
      atomic(dest, content)
      if (process.platform !== 'win32') fs.chmodSync(dest, st.mode & 0o777)
    }
  }
  checkContents(t, files)
  assert(head(dir) === t.base, '暂存前 HEAD 已变化')
  if (names.length) git(dir, 'add', '--', ...names)
  checkStatus(dir, files, true)
  checkContents(t, files)
  const tree = git(dir, 'write-tree')
  checkCandidate(t, files, tree)
  if (tree === git(dir, 'rev-parse', t.base + '^{tree}')) return { tree, commit: t.base! }
  // An unreachable object is harmless. Persist its exact identity before moving the branch.
  const commit = git(
    dir,
    'commit-tree',
    tree,
    '-p',
    t.base!,
    '-m',
    'orchr(' + t.id + '): ' + clip(t.title.replace(/[\r\n]/g, ' '), 120),
    '-m',
    writeTrailer(t, seal),
  )
  return { tree, commit }
}
function writeTrailer(t: Task, seal: string) {
  return (t.branch?.startsWith('orche/') ? 'Orche-Write: ' : 'Orchr-Write: ') + seal
}
export function publishPatch(
  t: Task,
  files: WriteFile[],
  target: WriteTarget,
  seal: string,
  published: boolean,
  guard: () => void,
) {
  const dir = t.tree!
  const { tree, commit } = target
  checkOperation(dir)
  const current = head(dir)
  assert(current === commit || (!published && current === t.base), 'HEAD 不是已记录的候选提交')
  assert(git(dir, 'write-tree') === tree, '暂存树与已记录候选树不符')
  checkStatus(dir, files, true)
  checkContents(t, files)
  checkCandidate(t, files, tree)
  const raw = git(dir, '--no-replace-objects', 'cat-file', 'commit', commit)
  const headers = raw.split('\n\n', 1)[0].split('\n')
  assert(headers[0] === 'tree ' + tree, '提交树与写入证据不符')
  if (commit !== t.base) {
    const parents = headers.filter((line) => line.startsWith('parent '))
    assert(parents.length === 1 && parents[0] === 'parent ' + t.base, '候选提交的父提交不符')
    assert(raw.trimEnd().endsWith('\n' + writeTrailer(t, seal)), '候选提交缺少写入标识')
  }
  guard()
  if (current !== commit) {
    const branch = git(dir, 'branch', '--show-current')
    assert(branch && (!t.branch || branch === t.branch), '写入分支发生变化')
    git(dir, 'update-ref', '-m', 'orchr write ' + seal, 'refs/heads/' + branch, commit, t.base!)
  }
  assert(head(dir) === commit && !dirty(dir), '提交后工作树发生变化')
  checkContents(t, files)
  return commit
}
export function applyAndCommit(t: Task, edits: Result['edits']) {
  const { files, steps } = planPatch(t, edits)
  if (!files.length) return t.base!
  const seal = hash(JSON.stringify([t.id, t.dispatch, t.base, files]))
  const target = stagePatch(t, files, steps, seal)
  return publishPatch(t, files, target, seal, false, () => {})
}
export function checkDelivery(r: Run, expected?: string) {
  const dir = r.tree
  assert(
    dir &&
      r.head &&
      dir === treePath(r.plan.treeRoot, r.plan.project, r.id, 'delivery', r.plan.delivery) &&
      r.plan.delivery === branchName(r.id, 'delivery', r.plan.delivery),
    '交付工作树或分支与原方案不符，保留现场',
  )
  checkTree(r.plan.project, dir, r.plan.delivery, expected)
  checkOperation(dir)
  assert(!dirty(dir), '交付工作树有改动或合并冲突，请先检查 ' + dir)
  return dir
}
export function integrate(
  tree: string,
  commit: string,
  expected: string,
  scope: string[],
  context?: { base: string; resume: boolean; guard: () => void },
) {
  checkOperation(tree)
  assert(!dirty(tree), '交付工作树有改动或合并冲突，请先检查 ' + tree)
  const current = head(tree)
  const included = (ref: string) =>
    ref === expected || git(tree, '--no-replace-objects', 'merge-base', expected, ref) === ref
  if (context) assert(included(context.base), '任务基线不属于原交付分支历史')
  if (current === expected) {
    if (included(commit)) {
      assert(!context || commit === context.base, '原交付分支已包含目标提交，无法核实本次合并')
      return expected
    }
    context?.guard()
    assert(head(tree) === expected, '合并前交付分支发生变化')
    git(
      tree,
      '--no-replace-objects',
      'merge',
      '--no-ff',
      '--no-edit',
      '--no-verify',
      '--no-overwrite-ignore',
      commit,
    )
  } else {
    assert(context?.resume && commit !== context.base, '交付分支发生额外变化，请检查')
  }
  // A descendant can contain unrelated commits. Only the exact ordered parents establish this merge.
  const merged = head(tree)
  const parents = git(tree, '--no-replace-objects', 'cat-file', 'commit', merged)
    .split('\n\n', 1)[0]
    .split('\n')
    .filter((line) => line.startsWith('parent '))
  assert(
    parents.length === 2 && parents[0] === 'parent ' + expected && parents[1] === 'parent ' + commit,
    '合并提交的父提交与原交付位置或目标提交不符',
  )
  checkOperation(tree)
  assert(!dirty(tree) && head(tree) === merged, '合并后交付工作树发生变化')
  verifyPaths(changed(tree, expected, merged), scope)
  return merged
}
export function graphOverview(dir: string, goal: string) {
  if (!fs.existsSync(path.join(dir, '.codegraph'))) return ''
  try {
    const result = sync(
      exe('codegraph'),
      ['explore', 'Architecture entrypoints and symbols for ' + clip(scrub(goal), 500)],
      dir,
      { timeout: 22000 },
    )
    return clip(scrub(result.stdout), 7500)
  } catch {
    return '已有 CodeGraph 索引，但查询不可用。请使用当前会话的 codegraph_explore。'
  }
}
