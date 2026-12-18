import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { zipSync, unzipSync } from 'fflate'

const base = path.resolve('dist/agy-orche')
const files = {}
const archive = path.resolve('dist/agy-orche.zip')
const mtime = new Date(2020, 0, 1)
const metadata = JSON.parse(fs.readFileSync(path.join(base, 'plugin.json'), 'utf8'))
assert.equal(metadata.name, 'agy-orche')
assert.equal(metadata.version, JSON.parse(fs.readFileSync('package.json', 'utf8')).version)
for (const name of fs.readdirSync(base, { recursive: true }).sort()) {
  const full = path.join(base, name)
  const stat = fs.lstatSync(full)
  assert.ok(!stat.isSymbolicLink(), 'Cannot release symlinks')
  if (stat.isDirectory()) continue
  const file = name.split(path.sep).join('/')
  assert.ok(
    !file.startsWith('.') && !file.includes('/.') && /\.(?:md|svg|json|mjs)$/.test(file),
    'Unexpected release file ' + file,
  )
  files['agy-orche/' + file] = fs.readFileSync(full)
}
for (const entry of [
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'runtime/mcp.mjs',
  'runtime/hook.mjs',
  'runtime/worker.mjs',
  'runtime/status.mjs',
  'skills/orche/SKILL.md',
  'skills/orche-view/SKILL.md',
]) {
  assert.ok(files['agy-orche/' + entry], 'Missing ' + entry)
}
const zip = zipSync(files, { level: 9, mtime })
const check = unzipSync(zip)
for (const [name, bytes] of Object.entries(files))
  assert.ok(bytes.equals(check[name]), 'ZIP verification failed ' + name)
fs.writeFileSync(archive, zip)
console.log('dist/agy-orche.zip · ' + Object.keys(files).length + ' files · ' + zip.byteLength + ' bytes')
console.log('SHA-256 ' + createHash('sha256').update(zip).digest('hex'))
