import { createInterface } from 'node:readline'
import path from 'node:path'
import fs from 'node:fs'
import { assert, clip, errorText, scrub } from './common.ts'
import { child, codexFlags, killTree, providerEnv, sync } from './process.ts'
import type { Adapter, Agent, Invocation, Json, Live, ProviderSpec, TokenUsage } from './types.ts'

type Response = Awaited<Live['result']>
type Send = (input: Json) => void
type Channel = {
  send: Send
  end: () => void
  emit: Invocation['emit']
  complete: (r: Response) => void
  fail: (err: unknown) => void
  steer?: (message: string) => Promise<boolean>
  interrupt?: () => void
}
type Driver = (
  q: Invocation,
  io: Channel,
) => { args: string[]; open: () => void; receive: (v: Json) => void }
const usageParts = ['input', 'output', 'cached', 'cacheRead', 'cacheCreation', 'reasoning'] as const
function count(v: unknown) {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
}
export function tokenUsage(v?: Json): TokenUsage | undefined {
  if (!v) return
  const input = count(v.input_tokens ?? v.inputTokens ?? v.promptTokenCount)
  const output = count(v.output_tokens ?? v.outputTokens ?? v.candidatesTokenCount)
  const cacheRead = count(v.cache_read_input_tokens)
  const cacheCreation = count(v.cache_creation_input_tokens)
  const total = count(v.total_tokens ?? v.totalTokens ?? v.totalTokenCount)
  const additive = [input, output, cacheRead, cacheCreation]
  if (total === undefined && additive.every((n) => n === undefined)) return
  const usage: TokenUsage = {
    total: total ?? additive.reduce<number>((sum, n) => sum + (n ?? 0), 0),
  }
  if (!Number.isSafeInteger(usage.total)) return
  const parts = {
    input,
    output,
    cacheRead,
    cacheCreation,
    // Codex reports cached input and reasoning as subsets of input and output.
    cached: count(v.cachedInputTokens ?? v.cached_input_tokens ?? v.cachedContentTokenCount),
    reasoning: count(v.reasoningOutputTokens ?? v.reasoning_output_tokens ?? v.thoughtsTokenCount),
  }
  for (const key of usageParts) if (parts[key] !== undefined) usage[key] = parts[key]
  return usage
}
function combineUsage(a: TokenUsage, b: TokenUsage, sign: 1 | -1): TokenUsage {
  const result: TokenUsage = { total: a.total + sign * b.total }
  for (const key of usageParts) {
    const left = a[key],
      right = b[key]
    if (left !== undefined && right !== undefined && left + sign * right >= 0)
      result[key] = left + sign * right
    else if (left !== undefined && b.total === 0) result[key] = left
    else if (sign === 1 && right !== undefined && a.total === 0) result[key] = right
  }
  return result
}
// undefined means a fresh thread. null means a resumed thread with no trusted baseline.
export function codexUsage(frame?: Json, base?: TokenUsage | null) {
  const total = tokenUsage(frame?.total),
    last = tokenUsage(frame?.last)
  if (base === undefined) return { reported: total ?? last, cursor: total ?? last }
  if (base === null) return { reported: last, cursor: total }
  if (total && total.total >= base.total) {
    const delta = combineUsage(total, base, -1)
    return { reported: last?.total === delta.total ? { ...last, ...delta } : delta, cursor: total }
  }
  return { reported: last, cursor: last ? combineUsage(base, last, 1) : base }
}
export function parseBody(value: unknown) {
  if (typeof value !== 'string') return value
  const body = value
    .trim()
    .replace(/^~~~(?:json)?\s*|\s*~~~$/g, '')
    .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')
  try {
    return JSON.parse(body)
  } catch {
    throw new Error('服务未返回合法的结构化 JSON，请检查该模型的结构化输出能力')
  }
}
function denied(message: string) {
  if (/rate.limit|quota|resource.exhausted|usage.limit|\b429\b/i.test(message))
    return '额度用尽或达到速率限制。请等待额度恢复，或重新确认模型。'
  if (/login|authenticat|sign.in|unauthorized|oauth|not logged|\b401\b/i.test(message))
    return '登录无效或过期，请在对应 CLI 完成登录。'
  if (/permission.denied|soft.denied|denied.*tool|not permitted|access.denied|\b403\b/i.test(message))
    return '权限或服务访问被拒绝，请检查执行范围和账户。'
  if (/timeout|timed out|econn|enotfound|connection|network/i.test(message))
    return '连接中断或服务超时，请检查网络。'
  return clip(scrub(message), 650)
}
function checkModel(v: string | undefined, want: string) {
  if (v) assert(v === want, '模型不匹配。方案 ' + want + '，CLI 返回 ' + scrub(v))
}
function runProtocol(q: Invocation, driver: Driver): Live {
  const name = q.spec.agent
  let settled = false,
    closing = false,
    answer: Response | undefined,
    failure: Error | undefined
  let resolve!: (r: Response) => void, reject!: (err: Error) => void
  const result = new Promise<Response>((ok, no) => {
    resolve = ok
    reject = no
  })
  const io: Channel = {
    send(data) {
      assert(!cp.stdin.destroyed && cp.stdin.writable, 'CLI 标准输入已关闭')
      cp.stdin.write(JSON.stringify(data) + '\n')
    },
    end() {
      if (!cp.stdin.writableEnded) cp.stdin.end()
    },
    emit: q.emit,
    complete(r) {
      if (closing) return
      closing = true
      answer = r
      io.end()
      finishTimer = setTimeout(() => {
        if (!settled) killTree(cp)
      }, 6000)
    },
    fail(e) {
      if (settled || failure) return
      failure = new Error(name + ' · ' + denied(errorText(e)))
      closing = true
      killTree(cp)
    },
  }
  const wire = driver(q, io),
    cp = child(q.spec.path, wire.args, q.cwd, providerEnv(name))
  let finishTimer: NodeJS.Timeout | undefined
  const timer = setTimeout(() => io.fail('模型执行超时，已停止本次派工。'), q.timeout)
  cp.once('error', io.fail)
  cp.stdin.on('error', (e) => {
    if (!closing) io.fail(e)
  })
  let stderr = '',
    softDeny = false
  cp.stderr.on('data', (data) => {
    const s = String(data)
    if (/Authentication required\.|Please visit the URL to log in|OAuth login required/i.test(s))
      return io.fail('authentication failed')
    if (
      /soft.denied|was denied|requires approval|permission (?:was )?denied|blocked by permission/i.test(s)
    )
      softDeny = true
    if (/error|failed|denied|quota|limit|timeout|warn/i.test(s))
      stderr = clip(scrub(s.replace(/https?:\/\/\S+/g, '[URL]')), 500)
  })
  const lines = createInterface({ input: cp.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    if (!line.trim() || closing) return
    try {
      assert(line.length <= 8 * 1024 * 1024, '单条模型事件超过 8 MB')
      let event
      try {
        event = JSON.parse(line)
      } catch {
        throw new Error('CLI 输出非 JSON 事件，拒绝把终端文字当作控制指令')
      }
      wire.receive(event)
    } catch (e) {
      io.fail(e)
    }
  })
  cp.once('close', (code, signal) => {
    settled = true
    clearTimeout(timer)
    clearTimeout(finishTimer)
    if (failure) reject(failure)
    else if (softDeny) reject(new Error(name + ' 发生工具权限拒绝，结果未采纳'))
    else if (!answer || code !== 0 || signal)
      reject(new Error(name + ' 缺失成功结果或进程异常退出 ' + (code ?? signal) + ' ' + denied(stderr)))
    else resolve(answer)
  })
  cp.once('spawn', () => {
    try {
      wire.open()
    } catch (e) {
      io.fail(e)
    }
  })
  return {
    pid: cp.pid,
    result,
    send: async (text) => (!closing && io.steer ? io.steer(text) : false),
    interrupt: () => {
      if (!closing) io.interrupt?.()
    },
    cancel: () => io.fail('用户已停止任务'),
  }
}

const agy: Driver = (q, io) => {
  const file = path.join(q.cwd, 'result-contract.json')
  fs.writeFileSync(file, JSON.stringify(q.schema), { mode: 0o600 })
  const args = [
    '--agent',
    'orche-reader',
    '--model',
    q.spec.model,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--json-schema',
    file,
    '--settings',
    JSON.stringify({ permissions: { deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'mcp(*)'] } }),
    '--print-timeout',
    Math.ceil(q.timeout / 1000) + 's',
  ]
  if (q.spec.effort) args.push('--effort', q.spec.effort)
  if (q.session) args.push('--conversation', q.session)
  let model = '',
    session = '',
    done = false
  return {
    args,
    open() {
      io.send({ event: 'user', message: { content: q.prompt } })
      io.end()
    },
    receive(e) {
      const usage = tokenUsage(e.result?.usage ?? e.error?.usage ?? e.step_update?.usage ?? e.usage)
      if (usage) q.onUsage?.(usage)
      if (e.event === 'init') {
        model = e.init?.model || ''
        session = e.conversation_id || ''
        checkModel(model, q.spec.model)
        io.emit('connected', 'agy · ' + (model || '未报告模型') + ' · orche-reader')
      } else if (e.event === 'step_update') {
        const s = e.step_update
        if (s?.step_type === 'tool' && s.state === 'DONE') {
          const name = s.tool_name || s.tool_info?.name || ''
          assert(name === 'finish', '审查会话出现未授权工具 ' + name)
          assert(!s.tool_info?.error, '审查工具失败 ' + name)
          io.emit('tool', '提交结构化结果')
        }
      } else if (e.event === 'result') {
        const r = e.result
        assert(r?.status === 'SUCCESS' && !r.error, r?.error || 'agy 返回失败状态')
        assert(model, 'agy 没有返回实际模型，无法核验')
        assert(!done, '重复模型结果')
        done = true
        io.complete({
          data: parseBody(r.structured_output ?? r.response),
          usage: usage?.total ?? null,
          model,
          session: r.conversation_id || session,
        })
      } else if (e.event === 'error') io.fail(e.error?.message || e.error || 'agy error')
    },
  }
}
const claude: Driver = (q, io) => {
  const args = [
    '--restricted',
    '--tools',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--model',
    q.spec.model,
    '--max-turns',
    '5',
    '--json-schema',
    JSON.stringify(q.schema),
  ]
  if (q.spec.effort) args.push('--effort', q.spec.effort)
  if (q.session) args.push('--resume', q.session)
  let model = '',
    sid = ''
  const messages = new Map<string, TokenUsage>()
  let observed: TokenUsage | undefined
  return {
    args,
    open() {
      io.send({ type: 'user', message: { role: 'user', content: q.prompt } })
      io.end()
    },
    receive(v) {
      if (v.type === 'system' && v.subtype === 'init') {
        model = v.model || ''
        sid = v.session_id || ''
        checkModel(model, q.spec.model)
        io.emit('connected', 'Claude Code · ' + (model || '未报告模型'))
      } else if (v.type === 'assistant') {
        const usage = tokenUsage(v.message?.usage ?? v.usage)
        if (usage) {
          // Repeated content blocks for the same assistant message are snapshots.
          messages.set(v.message?.id || '', usage)
          observed = [...messages.values()].reduce((sum, item) => combineUsage(sum, item, 1))
          q.onUsage?.(observed)
        }
        if (v.error)
          throw new Error(
            v.error + ' ' + (v.message?.content?.find((x: Json) => x.type === 'text')?.text || ''),
          )
        if (v.message?.model) {
          model = v.message.model
          checkModel(model, q.spec.model)
        }
        for (const c of v.message?.content || [])
          if (c.type === 'tool_use')
            assert(c.name === 'StructuredOutput', 'Claude 调用了非许可工具 ' + c.name)
      } else if (v.type === 'result') {
        const usage = tokenUsage(v.usage) ?? observed
        if (usage) q.onUsage?.(usage)
        assert(
          v.subtype === 'success' && !v.is_error && !v.permission_denials?.length,
          v.errors?.[0] || v.result || 'Claude 缺失成功状态',
        )
        assert(model, 'Claude 没有返回实际模型')
        io.complete({
          data: parseBody(v.structured_output ?? v.result),
          model,
          session: v.session_id || sid,
          usage: usage?.total ?? null,
        })
      }
    },
  }
}

function codex(q: Invocation, io: Channel, totals: Map<string, TokenUsage>): ReturnType<Driver> {
  const args = ['app-server', '--stdio', ...codexFlags()]
  let base: TokenUsage | null | undefined
  let thread = '',
    turn = '',
    answer = '',
    model = '',
    usage: number | null = null,
    source = '',
    req = 40
  const awaiting = new Map<number, (ok: boolean) => void>()
  io.steer = async (text) => {
    if (!thread || !turn) return false
    const id = ++req
    return new Promise<boolean>((done) => {
      const timer = setTimeout(() => {
        awaiting.delete(id)
        done(false)
      }, 6000)
      awaiting.set(id, (v) => {
        clearTimeout(timer)
        done(v)
      })
      io.send({
        id,
        method: 'turn/steer',
        params: { threadId: thread, expectedTurnId: turn, input: [{ type: 'text', text }] },
      })
    })
  }
  io.interrupt = () => {
    if (thread && turn)
      io.send({ id: ++req, method: 'turn/interrupt', params: { threadId: thread, turnId: turn } })
  }
  return {
    args,
    open() {
      io.send({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'agy_orche', title: 'Agy Orche', version: '0.1.0' } },
      })
    },
    receive(e) {
      if (awaiting.has(e.id)) {
        awaiting.get(e.id)!(!e.error)
        awaiting.delete(e.id)
        return
      }
      if (e.id !== undefined && e.method) {
        // Worker RPCs may never grant themselves shell, edits, external MCP access or approval.
        if (e.method.endsWith('/requestApproval')) io.send({ id: e.id, result: { decision: 'decline' } })
        else io.send({ id: e.id, error: { code: -32601, message: 'Unsupported by Orche worker' } })
        io.fail('Codex 请求超出授权范围 ' + e.method)
        return
      }
      if (e.error) throw new Error(e.error.message || 'Codex RPC 失败')
      const p = e.params || {}
      if (e.id === 1) {
        io.send({ method: 'initialized' })
        const params: Json = {
          model: q.spec.model,
          cwd: q.cwd,
          approvalPolicy: 'never',
          sandbox: 'read-only',
          config: { web_search: 'disabled' },
        }
        if (q.session) params.threadId = q.session
        io.send({ id: 2, method: q.session ? 'thread/resume' : 'thread/start', params })
      } else if (e.id === 2) {
        const r = e.result
        model = r.model
        source = r.modelProvider
        thread = r.thread.id
        assert(model && thread, 'Codex 没有返回 thread 或 model')
        base = q.session === thread ? (totals.get(thread) ?? null) : undefined
        if (base === undefined) totals.delete(thread)
        checkModel(model, q.spec.model)
        assert(!source || q.spec.source.split(' · ')[0] === source, 'Codex 返回了未授权服务 ' + source)
        assert(r.sandbox?.type === 'readOnly', 'Codex 未处于只读沙箱')
        io.emit('connected', 'Codex · ' + model + ' · ' + source + ' · readOnly')
        io.send({
          id: 3,
          method: 'turn/start',
          params: {
            threadId: thread,
            input: [{ type: 'text', text: q.prompt }],
            model: q.spec.model,
            ...(q.spec.effort ? { effort: q.spec.effort } : {}),
            outputSchema: q.schema,
          },
        })
      } else if (e.id === 3 || e.method === 'turn/started') turn = e.result?.turn?.id ?? p.turn?.id ?? turn
      else if (e.method === 'thread/tokenUsage/updated') {
        if (!turn || (p.threadId && p.threadId !== thread) || (p.turnId && p.turnId !== turn)) return
        // Every event in this turn uses the same pre-turn cursor, even on failure.
        const { reported, cursor } = codexUsage(p.tokenUsage, base)
        if (reported && (usage === null || reported.total >= usage)) {
          usage = reported.total
          if (cursor) totals.set(thread, cursor)
          q.onUsage?.(reported)
        } else if (!reported && cursor && usage === null) totals.set(thread, cursor)
      } else if (e.method === 'item/completed') {
        const item = p.item
        if (item.type === 'agentMessage' && item.phase !== 'commentary') answer = item.text
        if (
          ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall'].includes(
            item.type,
          )
        )
          io.fail('Codex 请求未授权工具 ' + item.type)
      } else if (e.method === 'error' && !p.willRetry) io.fail(p.error?.message || 'Codex 调用失败')
      else if (e.method === 'turn/completed') {
        assert(p.turn.status === 'completed', p.turn.error?.message || 'Codex ' + p.turn.status)
        assert(!turn || p.turn.id === turn, 'Codex 返回了过期回合')
        assert(answer, 'Codex 没有最终输出')
        io.complete({ data: parseBody(answer), usage, model, session: thread, source })
      }
    },
  }
}
// No thread and no model turn. The doctor asks the installed server for its own catalog.
const catalogue: Driver = (q, io) => {
  let page = 0
  const more = (cursor?: string) => {
    assert(++page <= 15, 'Codex 模型目录分页异常')
    io.send({
      id: 2,
      method: 'model/list',
      params: { includeHidden: true, limit: 100, ...(cursor ? { cursor } : {}) },
    })
  }
  return {
    args: ['app-server', '--stdio', ...codexFlags()],
    open() {
      io.send({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'agy_orche', title: 'Agy Orche', version: '0.1.0' } },
      })
    },
    receive(v) {
      if (v.error) throw new Error(v.error.message || '模型目录 RPC 失败')
      if (v.id === 1) {
        io.send({ method: 'initialized' })
        more()
        return
      }
      if (v.id !== 2) return
      const entry = v.result?.data?.find((x: Json) => x.model === q.spec.model || x.id === q.spec.model)
      if (!entry && v.result?.nextCursor) {
        more(v.result.nextCursor)
        return
      }
      assert(
        entry,
        'Codex 模型目录未列出 ' + q.spec.model + '，请用 /orche team 指定本账户可用的模型标识。',
      )
      const efforts = (entry.supportedReasoningEfforts || [])
        .map((a: Json) => a.reasoningEffort)
        .filter(Boolean)
      assert(
        !efforts.length || !q.spec.effort || efforts.includes(q.spec.effort),
        'Codex 当前模型未列出该推理强度。可选 ' + efforts.join(', '),
      )
      io.complete({ model: q.spec.model, data: efforts, session: '', usage: 0 })
    },
  }
}
export function adapter(agent: Agent): Adapter {
  // Engine.ask owns one adapter per dispatch. No process-global session accounting.
  const totals = new Map<string, TokenUsage>()
  const driver: Driver = agent === 'codex' ? (q, io) => codex(q, io, totals) : { agy, claude }[agent]
  return {
    agent,
    capabilities: { steer: agent === 'codex', resume: true, schema: true },
    async probe(spec: ProviderSpec) {
      const cwd = path.dirname(spec.path),
        env = providerEnv(agent)
      if (agent === 'agy') {
        const info = sync(spec.path, ['models'], cwd, { env, timeout: 35000 })
        assert(
          info.stdout.split(/\r?\n/).some((x) => x.trim().split(/\s+/)[0] === spec.model),
          'agy 模型目录未列出 ' + spec.model,
        )
        return '模型已列出，推理和登录状态需实际任务验证'
      }
      const args = agent === 'codex' ? ['login', 'status'] : ['auth', 'status', '--text']
      const res = sync(spec.path, args, cwd, { env, timeout: 18000, fail: false })
      assert(res.status === 0, 'CLI 登录检查未通过，请在本机检查授权')
      if (agent === 'codex') {
        const { data } = await runProtocol(
          { cwd, spec, prompt: '', schema: {}, timeout: 25000, emit() {} },
          catalogue,
        ).result
        return (
          'App Server 已连接，目录含 ' +
          spec.model +
          '。已列推理强度 ' +
          ((data as string[]).join(', ') || '未提供') +
          '。'
        )
      }
      return 'CLI 登录检查通过，推理需实际任务验证'
    },
    start: (q) => runProtocol(q, driver),
    resume: (q, session) => runProtocol({ ...q, session }, driver),
  }
}
