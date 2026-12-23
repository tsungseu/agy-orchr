import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { serialize, deserialize } from 'node:v8'

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const meta = { name: pkg.name, version: pkg.version, displayName: 'Agy Orchr' }

function put(file, content = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function generated(dir, shared = false) {
  const names = ['mcp.mjs', 'hook.mjs', 'worker.mjs', 'status.mjs']
  if (shared) names.push('shared/chunk-ABCD1234.mjs')
  const outputs = {}
  const outputFiles = []
  for (const name of names) {
    const file = path.join(dir, name)
    const contents = Buffer.from(name)
    outputs[file] = { bytes: contents.length }
    outputFiles.push({ path: file, contents })
  }
  return { metafile: { outputs }, outputFiles }
}

// 用 Node 内置编解码器注入条目异常，独立验证归档核对和替换逻辑。
function unpack(bytes, { filter }) {
  const files = deserialize(bytes)
  for (const name of Object.keys(files)) filter({ name })
  return files
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'orchr-release-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const script = path.join(root, 'scripts', 'release-tree.mjs')
  fs.mkdirSync(path.dirname(script))
  fs.copyFileSync(new URL('../scripts/release-tree.mjs', import.meta.url), script)
  const api = await import(pathToFileURL(script).href)
  assert.equal(api.root, root)
  const plugin = path.join(root, 'plugin')
  const dist = path.join(root, 'dist')
  const base = path.join(dist, pkg.name)
  const archive = base + '.zip'
  const manifest = base + '.manifest.json'
  const installed = path.join(root, 'installed')
  put(path.join(root, 'package.json'), JSON.stringify(meta))
  put(path.join(plugin, 'plugin.json'), JSON.stringify(meta))
  put(path.join(plugin, 'hooks.json'))
  put(path.join(plugin, 'mcp_config.json'))
  for (const name of ['orchr', 'orchr-view']) put(path.join(plugin, 'skills', name, 'SKILL.md'), name)
  const build = (compile = (dir) => generated(dir)) => api.buildRelease(compile)
  const pack = (decode = unpack) => api.packageRelease(serialize, decode)
  const verify = () => api.verifyInstalled(installed, pkg.version)
  return { root, api, plugin, dist, base, archive, manifest, installed, build, pack, verify }
}

async function legacy(t) {
  const f = await fixture(t)
  await f.build((dir) => generated(dir, true))
  fs.unlinkSync(f.manifest)
  put(path.join(f.base, 'plugin.json'), JSON.stringify({ ...meta, version: '0.2.0' }))
  put(path.join(f.base, 'obsolete.md'), 'old')
  put(path.join(f.base, 'assets', 'unrecognized local notes.md'), 'keep')
  return f
}

function snapshot(dir) {
  const entries = new Map()
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, name)
    entries.set(name, fs.lstatSync(file).isDirectory() ? null : fs.readFileSync(file))
  }
  return entries
}

test('incremental output matches a clean build after static and shared files disappear', async (t) => {
  const f = await fixture(t)
  const obsolete = path.join(f.plugin, 'obsolete.md')
  put(obsolete, 'old')
  await f.build((dir) => generated(dir, true))
  await f.pack()
  fs.cpSync(f.base, f.installed, { recursive: true })
  f.verify()
  fs.unlinkSync(obsolete)
  assert.throws(f.verify)
  await assert.rejects(f.pack())
  await f.build()
  await f.pack()
  assert(!fs.existsSync(path.join(f.base, 'obsolete.md')))
  assert(!fs.existsSync(path.join(f.base, 'runtime', 'shared')))
  const bytes = fs.readFileSync(f.archive)
  const names = Object.keys(deserialize(bytes))
  assert.deepEqual(names, [...names].sort())
  assert(names.every((name) => name.startsWith(pkg.name + '/')))
  const clean = await fixture(t)
  await clean.build()
  await clean.pack()
  assert.deepEqual(bytes, fs.readFileSync(clean.archive))
  assert.deepEqual(fs.readFileSync(f.manifest), fs.readFileSync(clean.manifest))
})

test('migration preserves the entire unmanifested tree outside the release and archive', async (t) => {
  const f = await legacy(t)
  const before = snapshot(f.base)
  fs.cpSync(f.base, f.installed, { recursive: true })
  await assert.rejects(f.pack(), /agy-orchr\.manifest\.json/)
  assert.throws(f.verify, /agy-orchr\.manifest\.json/)
  const warnings = []
  t.mock.method(console, 'warn', (line) => warnings.push(line))
  await f.build()
  const backups = () => fs.readdirSync(f.dist).filter((name) => name.startsWith('.'))
  const saved = backups()
  assert.equal(saved.length, 1)
  const backup = path.join(f.dist, saved[0], 'previous')
  assert(warnings.some((line) => line.includes(backup)))
  assert.deepEqual(snapshot(backup), before)
  assert.throws(f.verify)
  await f.pack()
  const clean = await fixture(t)
  await clean.build()
  await clean.pack()
  assert.deepEqual(snapshot(f.base), snapshot(clean.base))
  assert.deepEqual(fs.readFileSync(f.archive), fs.readFileSync(clean.archive))
  assert.deepEqual(fs.readFileSync(f.manifest), fs.readFileSync(clean.manifest))
  await f.build()
  assert.deepEqual(backups(), saved)
  assert.deepEqual(snapshot(backup), before)
  const local = path.join(f.base, 'local.md')
  put(local, 'keep')
  await assert.rejects(f.build())
  assert.equal(fs.readFileSync(local, 'utf8'), 'keep')
  assert.deepEqual(snapshot(backup), before)
})

test('failure publishing the first manifest restores the entire legacy tree', async (t) => {
  const f = await legacy(t)
  const before = snapshot(f.base)
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.manifest) throw new Error('first manifest failure')
    return rename(from, to)
  })
  await assert.rejects(f.build(), /first manifest failure/)
  assert.deepEqual(snapshot(f.base), before)
  assert(!fs.existsSync(f.manifest))
  assert.deepEqual(fs.readdirSync(f.dist), [pkg.name])
})

test('installation checks reject empty directories, overlap and identical stale files', async (t) => {
  const f = await fixture(t)
  await f.build()
  fs.cpSync(f.base, f.installed, { recursive: true })
  f.verify()
  for (const dir of [f.base, f.dist, f.plugin, path.join(f.base, 'runtime')]) {
    assert.throws(() => f.api.verifyInstalled(dir, pkg.version), /Overlapping/)
  }
  const extra = path.join(f.installed, 'empty')
  fs.mkdirSync(extra)
  assert.throws(f.verify, /Empty directory/)
  fs.mkdirSync(path.join(f.base, 'empty'))
  assert.throws(f.verify, /Empty directory/)
  await assert.rejects(f.pack(), /Empty directory/)
  fs.rmdirSync(extra)
  fs.rmdirSync(path.join(f.base, 'empty'))
  for (const dir of [f.base, f.installed]) put(path.join(dir, 'stale.md'))
  assert.throws(f.verify)
  await assert.rejects(f.pack())
  for (const dir of [f.base, f.installed]) fs.unlinkSync(path.join(dir, 'stale.md'))
  put(path.join(f.installed, 'runtime', 'hook.mjs'), 'changed')
  assert.throws(f.verify)
  put(path.join(f.base, 'runtime', 'hook.mjs'), 'changed')
  assert.throws(f.verify)
  await assert.rejects(f.pack())
})

test('compiler failure, incomplete metafiles and escaped outputs preserve the previous build', async (t) => {
  const f = await fixture(t)
  await f.build()
  const before = fs.readFileSync(f.manifest)
  const fail = () => Promise.reject(new Error('compile failed'))
  await assert.rejects(f.build(fail), /compile failed/)
  const missing = (dir) => {
    const result = generated(dir)
    result.outputFiles.pop()
    return result
  }
  await assert.rejects(f.build(missing), /Missing compiler output/)
  const outside = path.join(f.root, 'escaped.mjs')
  const escaped = (dir) => {
    const result = generated(dir)
    result.metafile.outputs[outside] = { bytes: 1 }
    result.outputFiles.push({ path: outside, contents: Buffer.from('x') })
    return result
  }
  await assert.rejects(f.build(escaped), /Unexpected output/)
  assert(!fs.existsSync(outside))
  assert.deepEqual(fs.readFileSync(f.manifest), before)
  fs.cpSync(f.base, f.installed, { recursive: true })
  f.verify()
})

test('failed directory, manifest and archive replacements restore prior artifacts', async (t) => {
  const f = await fixture(t)
  await f.build()
  await f.pack()
  const before = fs.readFileSync(f.manifest)
  const archive = fs.readFileSync(f.archive)
  const rename = fs.renameSync
  let failAt
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === failAt) {
      failAt = undefined
      throw new Error('injected rename failure')
    }
    return rename(from, to)
  })
  put(path.join(f.plugin, 'new.md'), 'new')
  for (const target of [f.base, f.manifest]) {
    failAt = target
    await assert.rejects(f.build(), /injected rename failure/)
    assert(!fs.existsSync(path.join(f.base, 'new.md')))
    assert.deepEqual(fs.readFileSync(f.manifest), before)
    assert.equal(fs.readFileSync(path.join(f.base, 'runtime', 'hook.mjs'), 'utf8'), 'hook.mjs')
  }
  await f.build()
  failAt = f.archive
  await assert.rejects(f.pack(), /injected rename failure/)
  assert.deepEqual(fs.readFileSync(f.archive), archive)
  assert(!fs.readdirSync(f.dist).some((name) => name.startsWith('.')))
})

test('archive checks reject missing, extra, repeated and damaged entries before replacement', async (t) => {
  const f = await fixture(t)
  await f.build()
  await f.pack()
  const before = fs.readFileSync(f.archive)
  for (const mode of ['missing', 'extra', 'duplicate', 'damaged']) {
    const corrupt = (bytes, options) => {
      const files = unpack(bytes, options)
      const name = Object.keys(files)[0]
      if (mode === 'missing') delete files[name]
      if (mode === 'extra') files['foreign.md'] = Buffer.from('extra')
      if (mode === 'duplicate') options.filter({ name })
      if (mode === 'damaged') files[name] = Buffer.from('damaged')
      return files
    }
    await assert.rejects(f.pack(corrupt))
    assert.deepEqual(fs.readFileSync(f.archive), before)
  }
})

test('foreign targets, unapproved file types and hard links are left intact', async (t) => {
  const f = await fixture(t)
  const privateFile = path.join(f.base, 'private.md')
  put(privateFile, 'keep')
  put(path.join(f.base, 'plugin.json'), JSON.stringify(meta))
  await assert.rejects(f.build(), /Missing/)
  assert.equal(fs.readFileSync(privateFile, 'utf8'), 'keep')
  const clean = await fixture(t)
  await clean.build()
  const bad = path.join(clean.plugin, 'unexpected.txt')
  put(bad)
  await assert.rejects(clean.build(), /Unexpected release file/)
  await assert.rejects(clean.pack(), /Unexpected release file/)
  fs.unlinkSync(bad)
  const outside = path.join(clean.root, 'outside')
  put(outside, 'keep')
  fs.linkSync(outside, clean.archive)
  await assert.rejects(clean.pack(), /Unsafe file/)
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep')
})

test('directory links in source, installation ancestors and dist cannot redirect writes', async (t) => {
  const f = await fixture(t)
  await f.build()
  const foreign = path.join(f.root, 'foreign')
  const alias = path.join(f.root, 'alias')
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  fs.mkdirSync(foreign)
  fs.cpSync(f.base, path.join(foreign, pkg.name), { recursive: true })
  fs.symlinkSync(foreign, alias, type)
  const installed = path.join(alias, pkg.name)
  assert.throws(() => f.api.verifyInstalled(installed, pkg.version), /Unsafe directory/)
  const linked = path.join(f.plugin, 'linked')
  fs.symlinkSync(foreign, linked, type)
  await assert.rejects(f.build(), /Unexpected release file|Unsafe/)
  fs.unlinkSync(linked)
  fs.renameSync(f.dist, path.join(f.root, 'saved'))
  fs.symlinkSync(foreign, f.dist, type)
  await assert.rejects(f.build(), /Unsafe directory/)
  await assert.rejects(f.pack(), /Unsafe directory/)
  assert.deepEqual(fs.readdirSync(foreign), [pkg.name])
})
