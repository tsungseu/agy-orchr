import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { baseDir, sample, fixture, git, out, root } from './fixture.mjs'
import { adapter, parseBody } from '../src/adapters.ts'
import { minimalEnv, alive } from '../src/common.ts'
import { resultSchema } from '../src/contract.ts'
import { statusText } from '../src/line.ts'

const script = path.join(baseDir, 'fake.mjs')
const result = out()
fs.writeFileSync(
  script,
  [
    "import readline from 'node:readline'",
    'const lines=readline.createInterface({input:process.stdin})',
    "const send=v=>process.stdout.write(JSON.stringify(v)+'\\n')",
    'const mode=process.cwd().split(/[\\\\/]/).at(-1)',
    'const value=' + JSON.stringify(result),
    'for await(const line of lines){',
    ' const v=JSON.parse(line)',
    " if(mode==='hang')continue",
    " if(mode==='disconnect')process.exit(1)",
    " if(mode==='malformed'){console.log('not a protocol frame');continue}",
    " if(v.method==='initialize'){send({id:1,result:{}});continue}",
    " if(v.method==='thread/start'||v.method==='thread/resume'){",
    "   send({id:2,result:{thread:{id:'tid'},model:mode==='changed'?'wrong-model':'model',modelProvider:'openai',sandbox:{type:mode==='unsafe'?'workspaceWrite':'readOnly'}}}); continue",
    ' }',
    " if(v.method==='turn/start'){",
    "   send({id:3,result:{turn:{id:'t'}}})",
    "   if(mode==='approval'){send({id:80,method:'item/commandExecution/requestApproval',params:{}});continue}",
    "   if(mode==='denied')process.stderr.write('Permission denied while testing\\n')",
    "   if(mode==='network'){send({method:'error',params:{error:{message:'connection interrupted'}}});continue}",
    "   if(mode==='quota'){send({method:'error',params:{error:{message:'HTTP 429 quota'}}});continue}",
    "   send({method:'item/completed',params:{item:{type:'reasoning',text:'never store hidden content'}}})",
    "   send({method:'item/completed',params:{item:{type:'agentMessage',text:JSON.stringify(value)}}})",
    "   send({method:'thread/tokenUsage/updated',params:{tokenUsage:{last:{totalTokens:37}}}})",
    "   send({method:'turn/completed',params:{turn:{id:'t',status:mode==='interrupted'?'interrupted':'completed'}}})",
    ' }',
    " if(v.type==='user'){send({type:'system',subtype:'init',model:'model'});send({type:'assistant',message:{model:'model',content:[{type:'tool_use',name:'StructuredOutput'}]}});send({type:'result',is_error:false,subtype:'success',structured_output:value,session_id:'c1',usage:{input_tokens:4,output_tokens:2}})}",
    " if(v.event==='user'){send({event:'init',init:{model:'model'}});send({event:'result',result:{status:'SUCCESS',conversation_id:'a1',structured_output:value,usage:{total_tokens:40}}})}",
    '}',
  ].join('\n'),
)
function request(mode, agent = 'codex', ms = 10000) {
  const cwd = path.join(baseDir, mode)
  fs.mkdirSync(cwd, { recursive: true })
  const seen = []
  const q = {
    spec: { model: 'model', agent, effort: '', path: script, source: 'openai' },
    cwd,
    prompt: 'no commands',
    schema: resultSchema,
    timeout: ms,
    emit: (kind, text) => seen.push([kind, text]),
  }
  return { q, seen, proc: adapter(agent).start(q) }
}
test('adapters parse native frames, usage, resume identifiers and omit reasoning', async () => {
  for (const [a, usage] of [
    ['codex', 37],
    ['agy', 40],
    ['claude', 6],
  ]) {
    const { proc, seen, q } = request(a, a)
    const r = await proc.result
    assert.deepEqual(r.data, result)
    assert.equal(r.usage, usage)
    assert.ok(r.session)
    assert.doesNotMatch(JSON.stringify(seen), /never store/)
    const again = await adapter(a).resume(q, r.session).result
    assert.deepEqual(again.data, result)
  }
  assert.throws(() => parseBody('{"kind":"result"}\n{"kind":"result"}'), /JSON/)
})
test('process exit, malformed, quota, model drift, unsafe sandbox, interrupted turns, denial and network failures', async () => {
  for (const [k, error] of [
    ['disconnect', /异常退出/],
    ['malformed', /非 JSON/],
    ['changed', /不匹配/],
    ['unsafe', /沙箱/],
    ['network', /连接中断/],
    ['quota', /额度/],
    ['approval', /授权/],
    ['denied', /拒绝/],
    ['interrupted', /interrupted/],
  ]) {
    const { proc } = request(k)
    await assert.rejects(proc.result, error, k)
    assert.ok(!alive(proc.pid), k)
  }
})
test('cancel, timeout and stdio EOF release live child processes', async () => {
  const hung = request('hang', 'codex', 800)
  await assert.rejects(hung.proc.result, /超时/)
  assert.ok(!alive(hung.proc.pid))
  const stopping = request('hang')
  setTimeout(() => stopping.proc.cancel(), 150)
  await assert.rejects(stopping.proc.result, /停止/)
  assert.ok(!alive(stopping.proc.pid))
})
test('MCP lifecycle, schema, inaccessible approval and pagination; status line requires no model', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const env = {
    ...minimalEnv(),
    PLUGIN_ROOT: process.env.PLUGIN_ROOT,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
  }
  const runtime = path.join(env.PLUGIN_ROOT, 'runtime'),
    project = f.project
  const payload =
    [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'orchr_view', arguments: { project } } },
      { id: 4, method: 'tools/call', params: { name: 'orchr_approve', arguments: { project } } },
      {
        id: 5,
        method: 'tools/call',
        params: { name: 'orchr_control', arguments: { project, action: 'resume' } },
      },
      {
        id: 6,
        method: 'tools/call',
        params: { name: 'orchr_context', arguments: { project, goal: 'test', shell: 'bad' } },
      },
    ]
      .map((p) => JSON.stringify({ jsonrpc: '2.0', ...p }))
      .join('\n') + '\n'
  const child = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(runtime, 'mcp.mjs')],
    { env, input: payload, encoding: 'utf8', windowsHide: true, timeout: 15000 },
  )
  assert.equal(child.status, 0, child.stderr)
  const output = child.stdout
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x))
  assert.equal(output.length, 6)
  assert.equal(output[0].result.protocolVersion, '2025-06-18')
  assert.equal(output[1].result.tools.length, 9)
  assert.match(output[2].result.content[0].text, /ORCHR OK/)
  for (const item of output.slice(3)) assert.equal(item.result.isError, true)
  assert.equal(f.s.get().state, 'pending')
  const result = spawnSync(process.execPath, [path.join(runtime, 'status.mjs')], {
    env,
    input: JSON.stringify({ cwd: project }),
    windowsHide: true,
    encoding: 'utf8',
  })
  assert.match(result.stdout, new RegExp(f.r.id))
  assert.equal(result.stderr, '')
})
test('hook rejects non-human channels, quoted approval and cross-session replay', (t) => {
  const f = fixture(undefined, { pending: true })
  t.after(f.cleanup)
  const runtime = path.join(process.env.PLUGIN_ROOT, 'runtime')
  const base = {
    hookEventName: 'PreInvocation',
    cwd: f.project,
    conversationId: 'main',
    rootConversationId: 'main',
    lastUserInput: 'ORCHR OK ' + f.r.gate.code,
  }
  for (const diff of [
    { worker: true },
    { conversationId: 'delegated' },
    { lastUserInput: 'quoted ' + base.lastUserInput },
    { lastUserInput: 'ORCHE OK ' + f.r.gate.code },
    { hookEventName: 'PostInvocation' },
    { lastUserInput: 'ORCHR OK ' + 'DEADBEEF1234' },
  ]) {
    const env = {
      ...minimalEnv(),
      PLUGIN_ROOT: process.env.PLUGIN_ROOT,
      PLUGIN_DATA: process.env.PLUGIN_DATA,
    }
    if (diff.worker) env.ORCHR_WORKER = '1'
    const p = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', path.join(runtime, 'hook.mjs')],
      { env, input: JSON.stringify({ ...base, ...diff }), encoding: 'utf8', windowsHide: true },
    )
    assert.equal(p.status, 0)
    JSON.parse(p.stdout)
    assert.equal(f.s.get().state, 'pending')
  }
})
