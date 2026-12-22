import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const slug = 'agy-orchr'
const title = 'Agy Orchr'
const plan = 'release-versions.json'
const inputs = new Set()
const initial = [
  '0.1.0',
  '0.2.0',
  '0.2.5',
  '0.2.7',
  '0.3.0',
  '0.3.1',
  '0.3.8',
  '0.4.0',
  '0.4.5',
  '0.4.6',
  '0.4.8',
  '0.5.0',
  '0.5.1',
  '0.5.2',
  '0.5.5',
  '0.5.6',
  '0.6.0',
  '0.6.1',
  '0.6.2',
  '0.6.3',
  '0.6.5',
  '0.7.0',
]

function options() {
  const args = process.argv.slice(2)
  if (!args.length) return {}
  if (args.length === 1 && args[0] === '--next') return { next: true }
  let base
  let dir
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1]
    if (args[i] === '--base') {
      assert(!base && value?.length === 40 && /^[0-9a-f]{40}$/i.test(value))
      base = value.toLowerCase()
    } else {
      assert(args[i] === '--installed' && !dir && value?.trim() && !value.startsWith('-'))
      dir = path.resolve(value)
      assert(!dir.startsWith(path.sep + path.sep))
    }
  }
  assert(base)
  return { base, dir }
}

function read(file) {
  const full = path.join(root, file)
  assert(fs.lstatSync(path.dirname(full)).isDirectory())
  assert(fs.lstatSync(full).isFile())
  inputs.add(file)
  return fs.readFileSync(full, 'utf8')
}

function schedule() {
  const versions = JSON.parse(read(plan))
  assert(Array.isArray(versions))
  assert.deepEqual(versions.slice(0, initial.length), initial)
  let prev = [0, 0, 0]
  for (const v of versions) {
    assert(typeof v === 'string' && /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(v))
    const parts = v.split('.').map(Number)
    const i = parts.findIndex((n, j) => n !== prev[j])
    assert(parts.every(Number.isSafeInteger) && i >= 0 && parts[i] > prev[i])
    prev = parts
  }
  return versions
}

function plugin(data, version) {
  assert(data.name === slug && data.displayName === title && data.version === version)
}

// 保留字符串边界，跳过注释，只检查指定握手对象中的字面量。
const token = /\/\/.*|\/\*[^]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[\w$]+|\S/g
const unquote = (s) => s.replace(/^(['"])(.*)\1$/, '$2')

function checkInfo(file, key, expected, count) {
  const all = read(file).match(token)
  const tokens = all.filter((t) => !t.startsWith('//') && !t.startsWith('/*'))
  let seen = 0
  for (let i = 0; i < tokens.length; i++) {
    if (unquote(tokens[i]) !== key || tokens[i + 1] !== ':') continue
    seen++
    assert(tokens[i + 2] === '{')
    const left = new Set(Object.keys(expected))
    let j = i + 3
    while (tokens[j] !== '}') {
      const field = unquote(tokens[j++])
      assert(left.delete(field) && tokens[j++] === ':')
      const value = tokens[j++]
      assert(/^['"]/.test(value) && unquote(value) === expected[field])
      if (tokens[j] !== '}') assert(tokens[j++] === ',')
    }
    assert(!left.size)
  }
  assert(seen === count)
}

function sources(versions) {
  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  const version = pkg.version
  assert(versions.includes(version))
  for (const item of [pkg, lock, lock.packages['']]) {
    assert(item.name === slug && item.version === version)
  }
  plugin(JSON.parse(read('plugin/plugin.json')), version)
  const intro = read('README.md').split(/^##[ \t]+/m, 1)[0]
  assert(/^# Agy Orchr[ \t]*\r?\n/.test(intro))
  const hits = [...intro.matchAll(/\bAgy Orchr[ \t]+(\d\S*)/g)]
  assert(hits.length === 1 && hits[0][1] === version)
  assert(intro[hits[0].index - 1] === '\n')
  checkInfo('src/mcp.ts', 'serverInfo', { name: slug, version }, 1)
  checkInfo('src/adapters.ts', 'clientInfo', { name: 'agy_orchr', title, version }, 2)
  return version
}

function checkBase(base, versions, index) {
  const flags = [
    '--no-optional-locks',
    '--no-replace-objects',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'diff.autoRefreshIndex=false',
  ]
  function git(args, input = '') {
    return execFileSync('git', [...flags, ...args], {
      cwd: root,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      stdio: 'pipe',
      input,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
      },
    })
  }

  assert(!git(['rev-parse', '--show-prefix']).trim())
  const header = git(['cat-file', 'commit', 'HEAD']).split('\n\n', 1)[0]
  const parents = header.split('\n').filter((s) => s.startsWith('parent '))
  assert.deepEqual(parents, ['parent ' + base])

  const records = git(['ls-files', '-v', '-z']).split('\0')
  for (const file of inputs) {
    assert(records.includes('H ' + file))
  }
  const names = records.map((s) => {
    assert(!s || s.startsWith('H '))
    return s.slice(2)
  })
  // 避免工作区比较调用外部内容过滤器。
  const attrs = git(['check-attr', '-z', '--stdin', 'filter'], names.join('\0')).split('\0')
  for (let i = 2; i < attrs.length; i += 3) {
    assert(['unspecified', 'unset'].includes(attrs[i]))
  }
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--quiet', '--ignore-submodules=none']
  git([...diff, '--cached', 'HEAD', '--'])
  git([...diff, '--'])

  const old = JSON.parse(git(['cat-file', 'blob', base + ':package.json'])).version
  assert(index > 0 && old === versions[index - 1])
  if (git(['ls-tree', '--name-only', base, '--', plan])) {
    const prior = JSON.parse(git(['cat-file', 'blob', base + ':' + plan]))
    assert(Array.isArray(prior) && prior.includes(old))
    assert.deepEqual(versions.slice(0, prior.length), prior)
  } else assert(old === initial[0])
}

function inventory(dir, version, expected) {
  const drive = path.parse(dir).root
  let current = drive
  for (const part of dir.slice(drive.length).split(path.sep)) {
    current = path.join(current, part)
    assert(fs.lstatSync(current).isDirectory())
  }
  assert(fs.lstatSync(path.join(dir, 'plugin.json')).isFile())
  const files = new Map()
  function walk(folder, prefix) {
    for (const name of fs.readdirSync(folder)) {
      const full = path.join(folder, name)
      const rel = prefix + name
      const stat = fs.lstatSync(full)
      assert(!stat.isSymbolicLink() && !name.startsWith('.'))
      if (stat.isDirectory()) {
        walk(full, rel + '/')
        continue
      }
      assert(stat.isFile() && stat.nlink === 1)
      assert(!files.has(rel) && (!expected || expected.has(rel)))
      const bytes = fs.readFileSync(full)
      if (rel === 'plugin.json') plugin(JSON.parse(bytes.toString('utf8')), version)
      files.set(rel, createHash('sha256').update(bytes).digest('hex'))
    }
  }
  walk(dir, '')
  assert(files.has('plugin.json'))
  return files
}

let stage = '参数'
try {
  const { base, dir, next } = options()
  stage = '版本清单'
  const versions = schedule()
  stage = '项目名称、版本和握手信息'
  const version = sources(versions)
  const index = versions.indexOf(version)
  if (next) {
    stage = '已到清单末项，请维护者追加版本'
    assert(index + 1 < versions.length)
    process.stdout.write(versions[index + 1])
  }
  if (base) {
    stage = '发布提交、跟踪内容和升版顺序'
    checkBase(base, versions, index)
    if (dir) {
      stage = '全局安装与构建产物'
      const dist = path.join(root, 'dist', slug)
      assert(path.relative(dist, dir))
      const expected = inventory(dist, version)
      assert.deepEqual(inventory(dir, version, expected), expected)
    }
  }
} catch {
  console.error('发布校验失败（' + stage + '）')
  process.exitCode = 1
}
