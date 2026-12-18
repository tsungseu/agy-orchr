import fs from 'node:fs'
import path from 'node:path'
import { assert, checkedFile, clip, hash, key, list, num, obj, rel, scrub, str } from './common.ts'
import { exe, fingerprint } from './process.ts'
import { git } from './git.ts'
import type { Command, Settings } from './types.ts'

export const defaults: Settings = {
  models: { agy: 'gemini-4-neon-xhigh', codex: 'gpt-6.3-astra', claude: 'default' },
  efforts: { agy: '', codex: 'max', claude: '' },
  roles: { developer: 'codex', specialist: 'claude', reviewer: 'agy', finalizer: 'codex' },
  specialties: {
    agy: ['架构', '审查', 'review', 'audit'],
    codex: ['后端', '重构', '数据库', 'backend', 'logic', 'core', 'api'],
    claude: ['前端', '文档', '测试', 'frontend', 'docs', 'test', 'ui'],
  },
  parallelism: 4,
  writers: 2,
  rounds: 2,
  minutes: 90,
  calls: 24,
  tokens: 1200000,
}
export function settings(base: Settings, input: unknown): Settings {
  const o = obj(input)
  const result = structuredClone(base)
  for (const [k, v] of Object.entries(o)) {
    if (k === 'roles') {
      for (const [role, a] of Object.entries(obj(v))) {
        assert(
          Object.hasOwn(result.roles, role) &&
            (a === 'codex' || a === 'claude' || (role === 'reviewer' && a === 'agy')),
          '不支持的角色或执行器 ' + role,
        )
        result.roles[role as keyof Settings['roles']] = a as 'codex' | 'claude'
      }
    } else if (k === 'models' || k === 'efforts' || k === 'specialties') {
      for (const [a, s] of Object.entries(obj(v))) {
        assert(a === 'agy' || a === 'codex' || a === 'claude', '未知 CLI ' + a)
        if (k === 'models') {
          assert(typeof s === 'string' && /^[a-zA-Z0-9][\w.\-\/:\[\]]{0,109}$/.test(s), '模型名称不合法')
          result.models[a] = s
        } else if (k === 'efforts') {
          const levels =
            a === 'codex'
              ? ['', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
              : ['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']
          assert(typeof s === 'string' && levels.includes(s), '推理强度不支持')
          result.efforts[a] = s
        } else result.specialties[a] = list(s, k, 20).map((x) => str(x, k, 50))
      }
    } else if (
      k === 'parallelism' ||
      k === 'writers' ||
      k === 'rounds' ||
      k === 'minutes' ||
      k === 'calls' ||
      k === 'tokens'
    ) {
      const max = { parallelism: 4, writers: 2, rounds: 2, minutes: 720, calls: 100, tokens: 10000000 }
      result[k] = num(v, 1, max[k], k)
    } else throw new Error('未知配置 ' + k)
  }
  result.writers = Math.min(result.writers, result.parallelism)
  return result
}
export function cleanData(v: unknown, n: string, max = 2500) {
  const s = str(v, n, max).replace(/\r\n/g, '\n')
  assert(scrub(s) === s, n + ' 包含疑似敏感信息或控制字符，请脱敏后重试')
  return s
}
const packageManagers = ['npm', 'pnpm', 'yarn']
const scripts = [
  'test',
  'test:ci',
  'test:unit',
  'lint',
  'typecheck',
  'check',
  'build',
  'verify',
  'validate',
]
function commandPolicy(args: string[]) {
  const [program, ...rest] = args
  const file = (a: string) => {
    try {
      return !a.startsWith('-') && rel(a) === a
    } catch {
      return false
    }
  }
  if (program === 'node') {
    if (rest[0] === '--test' && rest.slice(1).every((a) => file(a) && /\.(js|mjs|cjs|ts|mts|cts)$/.test(a)))
      return
    if (rest.length === 2 && rest[0] === '--check' && file(rest[1])) return
  }
  if (packageManagers.includes(program)) {
    const name = rest.at(-1) || ''
    if (
      scripts.includes(name) &&
      ((rest.length === 1 && ['test', 'build', 'lint', 'check'].includes(name)) ||
        (rest.length === 2 && rest[0] === 'run'))
    )
      return
  }
  if (
    (program === 'pytest' || (program === 'python' && rest[0] === '-m' && rest[1] === 'pytest')) &&
    rest.slice(program === 'python' ? 2 : 0).every((a) => ['-q', '-x', '-v'].includes(a) || file(a))
  )
    return
  if (program === 'go' && rest[0] === 'test' && ['.', './...'].includes(rest[1]) && rest.length === 2)
    return
  if (
    program === 'cargo' &&
    ['test', 'check', 'build'].includes(rest[0]) &&
    rest.slice(1).every((x) => ['--workspace', '--offline', '--locked', '--all-targets'].includes(x))
  )
    return
  if (
    program === 'dotnet' &&
    ['test', 'build'].includes(rest[0]) &&
    rest.length === 2 &&
    rest[1] === '--no-restore'
  )
    return
  throw new Error(
    '拒绝未支持的命令或参数 ' +
      clip(args.join(' '), 120) +
      '。只能使用明确的本地构建、静态检查或测试命令。',
  )
}
function packageScript(dir: string, argv: string[], base?: string) {
  if (!packageManagers.includes(argv[0])) return { scriptDigest: '' }
  const contents = base
    ? git(dir, 'cat-file', 'blob', base + ':package.json')
    : fs.readFileSync(checkedFile(dir, 'package.json'), 'utf8')
  const p = obj(JSON.parse(contents))
  const name = argv.at(-1)!
  assert(typeof p.scripts?.[name] === 'string', 'package.json 中没有该脚本')
  const seen = new Set<string>(),
    scripts: string[] = []
  function inspect(name: string) {
    if (seen.has(name)) return
    seen.add(name)
    assert(seen.size <= 24, '脚本调用层级过多，请拆分测试')
    for (const label of ['pre' + name, name, 'post' + name]) {
      if (p.scripts[label] === undefined) continue
      const body = cleanData(p.scripts[label], '项目脚本 ' + label, 1200)
      // These checks catch common high-risk entry points, not arbitrary behavior
      // inside project code. All test execution still requires a trusted checkout.
      assert(
        !/(?:^|[;&|\s])(sudo|runas|curl|wget|Invoke-WebRequest|Invoke-RestMethod|npx|ssh|scp|powershell|pwsh|cmd\.exe|eval|Remove-Item|rmdir|rm|del|erase|format|git\s+(?:push|reset|clean|checkout|switch|rebase)|(?:npm|yarn|pnpm|pip|pip3|cargo)\s+(?:ci|install|add|dlx|publish|exec|update|upgrade)|go\s+get)(?:\s|$)/i.test(
          body,
        ),
        '脚本包含安装、联网或高风险操作，已拒绝 ' + label,
      )
      scripts.push(label + ' = ' + body)
      for (const m of body.matchAll(/\b(?:npm|pnpm|yarn)\s+run\s+([a-zA-Z0-9:_-]+)/g)) inspect(m[1])
    }
  }
  inspect(name)
  return { scriptDigest: hash(JSON.stringify([p.scripts, p.packageManager, p.config])), scripts }
}
export function commands(dir: string, base: string, raw: unknown) {
  const listOfTests = list(raw, 'tests', 8)
  assert(listOfTests.length > 0, '请指定至少一个可重复验证的测试或构建命令')
  return listOfTests.map((arr: any) => {
    const argv = list(arr, '命令参数', 20).map((x) => cleanData(x, 'argv', 300))
    assert(argv.length && argv.every((a) => !/[\n\r;&|<>\x60$%!"']/.test(a)), '命令中不允许 Shell 表达式')
    commandPolicy(argv)
    const program = exe(argv[0])
    assert(!key(program).startsWith(key(dir) + path.sep), '不允许直接使用仓库内的可执行文件')
    return { argv, exe: program, signature: fingerprint(program), ...packageScript(dir, argv, base) }
  })
}
export function verifyTest(dir: string, c: Command) {
  commandPolicy(c.argv)
  assert(
    key(exe(c.argv[0])) === key(c.exe) && fingerprint(c.exe) === c.signature,
    '测试程序路径或版本已发生变化，需要重新批准',
  )
  assert(packageScript(dir, c.argv).scriptDigest === c.scriptDigest, '项目测试脚本发生变化，请重新批准')
  if (c.argv[0] === 'node') for (const f of c.argv.slice(2)) checkedFile(dir, f)
}
export function testHints(dir: string, base: string) {
  const files = new Set(git(dir, 'ls-tree', '--name-only', base).split('\n'))
  const hints: string[][] = []
  if (files.has('package.json')) {
    try {
      const manifest = JSON.parse(git(dir, 'cat-file', 'blob', base + ':package.json'))
      const pm = files.has('pnpm-lock.yaml') ? 'pnpm' : files.has('yarn.lock') ? 'yarn' : 'npm'
      for (const name of scripts) if (manifest.scripts?.[name]) hints.push([pm, 'run', name])
    } catch {}
  }
  if (files.has('go.mod')) hints.push(['go', 'test', './...'])
  if (files.has('Cargo.toml')) hints.push(['cargo', 'test', '--offline'])
  if (files.has('pyproject.toml')) hints.push(['python', '-m', 'pytest', '-q'])
  return hints
}
