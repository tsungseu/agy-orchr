import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fixture, root } from './fixture.mjs'
import { minimalEnv } from '../src/common.ts'
import { invoke, tools } from '../src/api.ts'
import { branchName, treePath } from '../src/git.ts'
import { decisionInput } from '../src/control.ts'
import { approvalText } from '../src/gates.ts'

const read = (f) => fs.readFileSync(path.join(root, 'plugin', f), 'utf8')
const legacy = 'orche'

test('only the new plugin, skills, reader, hooks and MCP namespace are advertised', async () => {
  const meta = JSON.parse(read('plugin.json'))
  assert.equal(meta.name, 'agy-orchr')
  assert.equal(meta.displayName, 'Agy Orchr')
  assert.deepEqual(Object.keys(JSON.parse(read('hooks.json'))), [meta.name])
  assert.deepEqual(Object.keys(JSON.parse(read('mcp_config.json')).mcpServers), ['orchr'])
  const skills = ['orchr', 'orchr-view']
  for (const source of ['plugin', 'dist/agy-orchr']) {
    assert.deepEqual(fs.readdirSync(path.join(root, source, 'skills')).sort(), skills)
    assert.deepEqual(fs.readdirSync(path.join(root, source, 'agents')), ['orchr-reader.md'])
  }
  for (const skill of skills)
    assert.match(read('skills/' + skill + '/SKILL.md'), new RegExp('^name: ' + skill + '$', 'm'))
  assert.deepEqual(
    [...new Set(meta.suggestedPrompts.map((p) => p.split(' ')[0]))].sort(),
    skills.map((x) => '/' + x),
  )
  const operations = [
    'context',
    'control',
    'doctor',
    'propose',
    'report',
    'send',
    'statusline',
    'team',
    'view',
  ]
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    operations.map((n) => 'orchr_' + n),
  )
  for (const n of operations) await assert.rejects(invoke(legacy + '_' + n, {}), /未知工具/)
})

test('root approvals use the current prefix only and neither spelling can ride along in a message', () => {
  const payload = {
    hookEventName: 'PreInvocation',
    cwd: root,
    conversationId: 'root',
    rootConversationId: 'root',
  }
  const code = 'A'.repeat(12)
  const text = ' DECIDE ' + code + ' once'
  const old = legacy.toUpperCase()
  assert.equal(decisionInput({ ...payload, lastUserInput: old + text }), undefined)
  assert.deepEqual(decisionInput({ ...payload, lastUserInput: 'ORCHR' + text }), { code, option: 'once' })
  for (const prefix of [old, 'ORCHR']) {
    assert(approvalText(prefix + text))
    assert(approvalText(prefix + ' OK ' + code))
  }
})

test('the native hook records the two current slash commands and ignores retired inputs', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const env = {
    ...minimalEnv(),
    PLUGIN_ROOT: process.env.PLUGIN_ROOT,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
  }
  const run = (lastUserInput, modelName) => {
    const payload = {
      hookEventName: 'PreInvocation',
      cwd: f.project,
      conversationId: 'main',
      rootConversationId: 'main',
      lastUserInput,
      modelName,
    }
    const reply = execFileSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', path.join(env.PLUGIN_ROOT, 'runtime', 'hook.mjs')],
      { env, encoding: 'utf8', windowsHide: true, timeout: 15000, input: JSON.stringify(payload) },
    )
    assert.deepEqual(JSON.parse(reply), {})
  }
  for (const [i, slash] of ['/orchr doctor', '/orchr-view'].entries()) {
    const model = 'model-' + i
    run(slash, model)
    const before = f.s.pref('currentModel')
    assert.equal(before.model, model)
    for (const retired of [
      '/' + legacy + ' doctor',
      '/' + legacy + '-view',
      'agy-' + legacy,
      legacy + '_propose',
    ]) {
      run(retired, 'ignored')
      assert.deepEqual(f.s.pref('currentModel'), before)
    }
  }
  assert.equal(f.s.get().state, 'pending')
})

test('new worktrees use the new name and recovery only matches the exact frozen legacy delivery', () => {
  const id = '0123456789',
    delivery = legacy + '/' + id + '/delivery'
  for (const source of [
    undefined,
    'orchr/' + id + '/delivery',
    legacy + '/other/delivery',
    delivery + '/extra',
    delivery,
  ]) {
    const name = source === delivery ? legacy : 'orchr'
    assert.equal(branchName(id, 'api', source), name + '/' + id + '/api')
    assert.equal(treePath(root, 'app', id, 'api', source), path.join(root, name + '-' + id + '-api', 'app'))
  }
})
