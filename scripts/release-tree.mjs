import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const root = directory(path.resolve(import.meta.dirname, '..'))
export const slug = 'agy-orchr'
const source = path.join(root, 'plugin')
const dist = path.join(root, 'dist')
const base = path.join(dist, slug)
const archive = base + '.zip'
const manifest = base + '.manifest.json'
const entries = ['mcp', 'hook', 'worker', 'status']
export const entryPoints = entries.map((name) => 'src/' + name + '.ts')
const runtime = entries.map((name) => 'runtime/' + name + '.mjs')
const required = [
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'skills/orchr/SKILL.md',
  'skills/orchr-view/SKILL.md',
]

function directory(dir) {
  const full = (path.isAbsolute(dir) ? dir : process.cwd() + path.sep + dir).replaceAll('/', path.sep)
  assert(!full.startsWith(path.sep + path.sep), 'Network path ' + full)
  const drive = path.parse(full).root
  let current = drive
  for (const part of full.slice(drive.length).split(path.sep)) {
    current = path.join(current, part)
    assert(fs.lstatSync(current).isDirectory(), 'Unsafe directory ' + current)
  }
  const actual = fs.realpathSync.native(full)
  assert.equal(path.relative(full, actual), '', 'Unexpected real path ' + full)
  return actual
}

function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })
}

function regular(file) {
  const info = fs.lstatSync(file)
  assert(info.isFile() && info.nlink === 1, 'Unsafe file ' + file)
  assert.equal(path.relative(file, fs.realpathSync.native(file)), '')
}

function read(file) {
  regular(file)
  return fs.readFileSync(file)
}

function version() {
  directory(root)
  const pkg = JSON.parse(read(path.join(root, 'package.json')).toString('utf8'))
  assert.equal(pkg.name, slug)
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  return pkg.version
}

function inventory(folder) {
  const dirs = new Set()
  const files = new Map()
  function walk(dir, prefix) {
    directory(dir)
    const names = fs.readdirSync(dir).sort()
    assert(names.length, 'Empty directory ' + dir)
    const seen = new Set()
    for (const name of names) {
      assert(!name.startsWith('.') && !name.includes('\\'), 'Unsafe entry ' + name)
      assert(!/[\x00-\x1f<>:"|?*]|[. ]$/.test(name), 'Unsafe entry ' + name)
      assert(!/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name))
      assert(!seen.has(name.toLowerCase()), 'Ambiguous entry ' + name)
      seen.add(name.toLowerCase())
      const full = path.join(dir, name)
      const rel = prefix + name
      if (fs.lstatSync(full).isDirectory()) {
        dirs.add(rel)
        walk(full, rel + '/')
      } else {
        assert(/\.(?:md|svg|json|mjs)$/.test(rel), 'Unexpected release file ' + rel)
        files.set(rel, read(full))
      }
    }
  }
  walk(folder, '')
  return { dirs, files }
}

function checkPlugin(tree, expected) {
  for (const name of required) assert(tree.files.has(name), 'Missing ' + name)
  const data = JSON.parse(tree.files.get('plugin.json').toString('utf8'))
  assert.equal(data.name, slug)
  assert.equal(data.displayName, 'Agy Orchr')
  assert.match(data.version, /^\d+\.\d+\.\d+$/)
  if (expected !== undefined) assert.equal(data.version, expected)
}

function staticTree(expected) {
  const tree = inventory(source)
  checkPlugin(tree, expected)
  for (const dir of tree.dirs) assert.notEqual(dir.toLowerCase(), 'runtime')
  return tree
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function hashes(files) {
  const result = new Map()
  for (const name of [...files.keys()].sort()) result.set(name, digest(files.get(name)))
  return result
}

function generatedFiles(files) {
  return new Map([...files].filter(([name]) => name.startsWith('runtime/')))
}

function runtimeDirs(outputs) {
  const dirs = new Set(['runtime'])
  for (const name of runtime) assert(outputs.has(name), 'Missing ' + name)
  for (const name of outputs.keys()) {
    if (runtime.includes(name)) continue
    assert(/^runtime\/shared\/chunk-[A-Z0-9]{8}\.mjs$/.test(name), 'Unexpected output ' + name)
    dirs.add('runtime/shared')
  }
  return dirs
}

function collect(next, { metafile, outputFiles }) {
  function relative(file) {
    assert(!file.replaceAll('\\', '/').split('/').includes('..'))
    return path.relative(next, path.resolve(root, file)).split(path.sep).join('/')
  }
  const expected = new Map()
  for (const [file, info] of Object.entries(metafile.outputs)) {
    const name = relative(file)
    assert(!expected.has(name), 'Duplicate output ' + name)
    expected.set(name, info.bytes)
  }
  runtimeDirs(expected)
  const files = new Map()
  for (const file of outputFiles) {
    const name = relative(file.path)
    const bytes = Buffer.from(file.contents)
    assert.equal(expected.get(name), bytes.length, 'Invalid output ' + name)
    assert(expected.delete(name))
    files.set(name, bytes)
  }
  assert.equal(expected.size, 0, 'Missing compiler output')
  return files
}

function compare(tree, plugin, outputs) {
  const dirs = new Set([...plugin.dirs, ...runtimeDirs(outputs)])
  const expected = new Map([...hashes(plugin.files), ...outputs])
  const actual = hashes(tree.files)
  assert.deepEqual(tree.dirs, dirs)
  assert.deepEqual(actual, expected)
  return actual
}

function readManifest(file) {
  const data = JSON.parse(read(file).toString('utf8'))
  assert.equal(data.name, slug)
  const files = new Map(Object.entries(data.files))
  for (const name of required) assert(files.has(name))
  for (const hash of files.values()) assert.match(hash, /^[a-f0-9]{64}$/)
  runtimeDirs(generatedFiles(files))
  return files
}

function release(expected) {
  const tree = inventory(base)
  const known = readManifest(manifest)
  const actual = compare(tree, staticTree(expected), generatedFiles(known))
  assert.deepEqual(actual, known)
  return tree
}

// 仅清理本次创建的暂存目录。回滚失败时保留原目录及其完整内容。
async function staged(run) {
  directory(dist)
  const work = fs.mkdtempSync(path.join(dist, '.' + slug + '-'))
  const backup = path.join(work, 'previous')
  const id = fs.lstatSync(work, { bigint: true })
  try {
    return await run(work, backup)
  } finally {
    try {
      directory(work)
      const current = fs.lstatSync(work, { bigint: true })
      assert(current.dev === id.dev && current.ino === id.ino)
      if (stat(backup)) console.warn('保留原产物备份 ' + backup)
      else fs.rmSync(work, { recursive: true, force: true })
    } catch (error) {
      console.warn('暂存目录清理失败 ' + work, error)
    }
  }
}

function retire(backup, old) {
  try {
    for (const name of old.files.keys()) {
      const file = path.join(backup, name)
      directory(path.dirname(file))
      fs.unlinkSync(file)
    }
    for (const name of [...old.dirs].reverse()) fs.rmdirSync(path.join(backup, name))
    fs.rmdirSync(backup)
  } catch (error) {
    console.warn('旧产物清理失败 ' + backup, error)
  }
}

function publish(next, record, backup) {
  directory(dist)
  const known = stat(manifest) && readManifest(manifest)
  const old = stat(base) && inventory(base)
  if (old) {
    checkPlugin(old)
    runtimeDirs(generatedFiles(old.files))
    if (known) assert.deepEqual(hashes(old.files), known)
    fs.renameSync(base, backup)
  }
  try {
    fs.renameSync(next, base)
    try {
      fs.renameSync(record, manifest)
    } catch (error) {
      fs.renameSync(base, next)
      throw error
    }
  } catch (error) {
    if (old) {
      assert(!stat(base), 'Cannot restore over unexpected target ' + base)
      fs.renameSync(backup, base)
    }
    throw error
  }
  // 无清单时无法确认旧文件归属，交给 staged 保留整个备份并提示路径。
  if (old && known) retire(backup, old)
}

export async function buildRelease(compile) {
  const expected = version()
  const plugin = staticTree(expected)
  if (!stat(dist)) fs.mkdirSync(dist)
  return staged(async (work, backup) => {
    const next = path.join(work, slug)
    const result = await compile(path.join(next, 'runtime'), expected)
    directory(work)
    const outputs = collect(next, result)
    fs.mkdirSync(next)
    for (const dir of [...plugin.dirs, ...runtimeDirs(outputs)]) fs.mkdirSync(path.join(next, dir))
    for (const [name, bytes] of [...plugin.files, ...outputs]) {
      fs.writeFileSync(path.join(next, name), bytes, { flag: 'wx' })
    }
    assert.equal(version(), expected)
    const files = compare(inventory(next), staticTree(expected), hashes(outputs))
    const record = path.join(work, 'manifest.json')
    const data = { name: slug, files: Object.fromEntries(files) }
    fs.writeFileSync(record, JSON.stringify(data) + '\n', { flag: 'wx' })
    assert.deepEqual(readManifest(record), files)
    publish(next, record, backup)
  })
}

export async function packageRelease(zipSync, unzipSync) {
  const expected = version()
  const tree = release(expected)
  if (stat(archive)) regular(archive)
  const files = Object.create(null)
  for (const name of [...tree.files.keys()].sort()) files[slug + '/' + name] = tree.files.get(name)
  return staged((work) => {
    const next = path.join(work, slug + '.zip')
    const zip = zipSync(files, { level: 9, mtime: new Date(2020, 0, 1) })
    fs.writeFileSync(next, zip, { flag: 'wx' })
    const stored = read(next)
    assert(stored.equals(zip), 'ZIP write verification failed')
    const seen = []
    const check = unzipSync(stored, {
      filter({ name }) {
        seen.push(name)
        return true
      },
    })
    const names = Object.keys(files)
    assert.deepEqual(seen, names)
    assert.deepEqual(Object.keys(check).sort(), names)
    for (const name of names) assert(files[name].equals(check[name]), 'ZIP verification failed ' + name)
    assert.equal(version(), expected)
    assert.deepEqual(hashes(release(expected).files), hashes(tree.files))
    if (stat(archive)) regular(archive)
    const result = { count: names.length, size: stored.length, hash: digest(stored) }
    fs.renameSync(next, archive)
    return result
  })
}

function contains(parent, child) {
  const rel = path.relative(parent, child)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

export function verifyInstalled(dir, expected) {
  const installed = directory(dir)
  for (const other of [directory(base), directory(source)]) {
    assert(!contains(other, installed) && !contains(installed, other), 'Overlapping release paths')
  }
  const built = release(expected)
  const actual = inventory(installed)
  assert.deepEqual(actual.dirs, built.dirs)
  assert.deepEqual(hashes(actual.files), hashes(built.files))
}
