import fs from 'node:fs'
import path from 'node:path'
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
import type { Result, Task, Run } from './types.ts'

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
  'user.name=Agy Orche',
  '-c',
  'user.email=orche@localhost.invalid',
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
export function git(dir: string, ...args: string[]) {
  return sync(exe('git'), [...safeGit, ...args], dir, {
    timeout: 90000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...minimalEnv(), GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1' },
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
      'Orche uses only local git operations; no push, main-branch merge, release or PR is performed by the engine.',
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
export function branchName(id: string, task: string) {
  return 'orche/' + id + '/' + task
}
export function treeBase() {
  return fs.existsSync(path.join(home, '.codex'))
    ? path.join(home, '.codex', 'worktrees')
    : path.join(dataRoot, 'worktrees')
}
export function treePath(root: string, project: string, id: string, task: string) {
  const short =
    path
      .basename(project)
      .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5.-]/g, '-')
      .slice(0, 42) || 'repo'
  return path.join(root, 'orche-' + id + '-' + task, short)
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
export function checkEdits(tree: string, paths: string[], edits: Result['edits']) {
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
      pending.set(name, replace)
    } else {
      const pos = current.indexOf(find)
      assert(pos >= 0 && current.indexOf(find, pos + 1) === -1, '补丁上下文须唯一匹配 ' + name)
      pending.set(name, current.slice(0, pos) + replace + current.slice(pos + find.length))
    }
  }
  return [...pending.entries()].map(([name, content]) => ({
    name,
    content: content.replace(/\n/g, styles.get(name)!),
    prior: before.get(name)!,
  }))
}
export function applyAndCommit(t: Task, edits: Result['edits']) {
  const tree = t.tree!
  assert(!dirty(tree) && head(tree) === t.base, '写入前工作树发生变化，保留现场')
  const changes = checkEdits(tree, t.paths, edits)
  for (const { name, content, prior } of changes) {
    const dest = checkedFile(tree, name)
    assert((fs.existsSync(dest) ? hash(fs.readFileSync(dest)) : '') === prior, '文件在写入前已变化 ' + name)
    mkdir(path.dirname(dest))
    checkedFile(tree, name)
    if (!prior) {
      fs.writeFileSync(dest, content, { flag: 'wx', mode: 0o644 })
    } else {
      const mode = fs.statSync(dest).mode & 0o777
      atomic(dest, content)
      if (process.platform !== 'win32') fs.chmodSync(dest, mode)
    }
  }
  if (changes.length) {
    git(tree, 'add', '--', ...changes.map((c) => c.name))
    const names = git(tree, 'diff', '--cached', '--name-only', '-z', '--no-renames', '--')
      .split('\0')
      .filter(Boolean)
    verifyPaths(names, t.paths)
    if (names.length)
      git(
        tree,
        'commit',
        '--no-verify',
        '--quiet',
        '-m',
        'orche(' + t.id + '): ' + clip(t.title.replace(/[\r\n]/g, ' '), 120),
      )
  }
  assert(!dirty(tree), '提交后仍有未确认的变更，暂停处理')
  verifyPaths(changed(tree, t.base!), t.paths)
  return head(tree)
}
export function integrate(tree: string, commit: string, expected: string, scope: string[]) {
  if (head(tree) !== expected) {
    // Reconcile an already completed merge after a crash or a manual conflict resolution.
    assert(
      !dirty(tree) &&
        git(tree, 'merge-base', head(tree), commit) === commit &&
        git(tree, 'merge-base', head(tree), expected) === expected,
      '交付分支发生额外变化，请检查',
    )
  } else {
    assert(!dirty(tree), '交付工作树有改动或合并冲突，请先检查 ' + tree)
    if (commit !== expected) git(tree, 'merge', '--no-ff', '--no-edit', '--no-verify', commit)
  }
  verifyPaths(changed(tree, expected), scope)
  return head(tree)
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
