import path from 'node:path'
import fs from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  assert,
  clip,
  digestFile,
  envCore,
  home,
  includeEnv,
  isWin,
  key,
  minimalEnv,
  networkEnv,
  readJSON,
  real,
  scrub,
} from './common.ts'
import type { Agent, ProviderSpec, Settings } from './types.ts'

const fingerprints = new Map<string, string>()
export function fingerprint(file: string) {
  const s = fs.statSync(file),
    k = file + '|' + s.size + '|' + s.mtimeMs + '|' + s.ctimeMs
  let value = fingerprints.get(k)
  if (!value) {
    value = digestFile(file)
    fingerprints.set(k, value)
  }
  return value
}
export function exe(name: string) {
  assert(/^[a-zA-Z0-9._-]+$/.test(name), '可执行文件名无效')
  if (name === 'node') return real(process.execPath)
  const dirs = (process.env.PATH || '')
    .split(path.delimiter)
    .map((s) => s.replace(/^"|"$/g, ''))
    .filter((s) => s && path.isAbsolute(s))
  for (const dir of dirs) {
    const candidates: string[] = []
    if (isWin) {
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
      const modules = path.join(dir, 'node_modules')
      if (name === 'codex' && fs.existsSync(path.join(dir, 'codex.cmd'))) {
        const triple = (arch === 'x64' ? 'x86_64' : 'aarch64') + '-pc-windows-msvc'
        const base = path.join(modules, '@openai', 'codex')
        for (const root of [path.join(base, 'node_modules', '@openai', 'codex-win32-' + arch), base]) {
          for (const sub of ['bin', 'codex'])
            candidates.push(path.join(root, 'vendor', triple, sub, 'codex.exe'))
        }
        candidates.push(path.join(base, 'bin', 'codex.js'))
      }
      if (name === 'claude' && fs.existsSync(path.join(dir, 'claude.cmd'))) {
        const base = path.join(modules, '@anthropic-ai', 'claude-code')
        candidates.push(
          path.join(base, 'node_modules', '@anthropic-ai', 'claude-code-win32-' + arch, 'claude.exe'),
          path.join(base, 'bin', 'claude.exe'),
          path.join(base, 'cli.js'),
        )
      }
      if (name === 'npm') candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
      if (name === 'pnpm') candidates.push(path.join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'))
      if (name === 'yarn') candidates.push(path.join(dir, 'node_modules', 'yarn', 'bin', 'yarn.js'))
      if (name === 'codegraph')
        candidates.push(path.join(dir, 'node_modules', '@colbymchenry', 'codegraph', 'npm-shim.js'))
      candidates.push(path.join(dir, name + '.exe'))
    } else candidates.push(path.join(dir, name))
    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) return real(candidate)
      } catch {}
    }
  }
  throw new Error('找不到 ' + name + ' 原生程序或受支持的启动脚本，请检查 PATH')
}
export function launch(file: string, args: string[]) {
  return /\.(?:[cm]?js)$/i.test(file)
    ? ([process.execPath, [file, ...args]] as const)
    : ([file, args] as const)
}
export function sync(
  file: string,
  args: string[],
  cwd: string,
  options: { timeout?: number; env?: NodeJS.ProcessEnv; fail?: boolean; maxBuffer?: number } = {},
) {
  const [command, argv] = launch(file, args)
  const r = spawnSync(command, argv, {
    cwd,
    env: options.env || minimalEnv(),
    windowsHide: true,
    timeout: options.timeout || 30000,
    maxBuffer: options.maxBuffer || 16 * 1024 * 1024,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (options.fail !== false) {
    assert(
      !r.error && r.status === 0,
      path.basename(file) +
        ' 失败 ' +
        clip(scrub(r.error?.message || r.stderr || r.stdout || String(r.status)), 500),
    )
  }
  return r
}
export function child(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  const [command, argv] = launch(file, args)
  return spawn(command, argv, {
    cwd,
    env,
    stdio: 'pipe',
    windowsHide: true,
    shell: false,
    detached: !isWin,
  })
}
export function killTree(cp: ChildProcess) {
  if (!cp.pid || cp.exitCode !== null || cp.signalCode !== null) return
  try {
    if (isWin) {
      const bin = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      const r = spawnSync(bin, ['/pid', String(cp.pid), '/t', '/f'], {
        timeout: 8000,
        windowsHide: true,
        stdio: 'ignore',
      })
      if (r.status !== 0) cp.kill('SIGKILL')
    } else process.kill(-cp.pid, 'SIGKILL')
  } catch {
    try {
      cp.kill('SIGKILL')
    } catch {}
  }
}
export function version(file: string, cwd: string) {
  const r = sync(file, ['--version'], cwd, {
    timeout: 16000,
    env: { ...minimalEnv(), ...networkEnv(), DISABLE_AUTOUPDATER: '1' },
  })
  return clip(scrub((r.stdout || r.stderr).trim().split(/\r?\n/)[0]), 160)
}
const claudeKeys = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
  'API_TIMEOUT_MS',
]
export function claudeSettings() {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json')
  const config = readJSON(file, {})
  const env: NodeJS.ProcessEnv = {}
  for (const k of claudeKeys) {
    const val = process.env[k] ?? config.env?.[k]
    if (typeof val === 'string' && val) env[k] = val
  }
  return { env, alias: String(env.ANTHROPIC_MODEL || config.model || 'sonnet') }
}
export function claudeModel(requested: string) {
  const { alias, env } = claudeSettings(),
    name = requested === 'default' ? alias : requested
  return env['ANTHROPIC_DEFAULT_' + name.toUpperCase() + '_MODEL'] || name
}
function origin(url: string) {
  const u = new URL(url)
  assert(['https:', 'http:'].includes(u.protocol) && !u.username && !u.password, '服务 URL 无效')
  return u.origin
}
export function codexConfig() {
  const file = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}
export function codexFlags() {
  const disabled = [
    'shell_tool',
    'apps',
    'hooks',
    'plugins',
    'computer_use',
    'multi_agent',
    'multi_agent_v2',
    'memories',
    'web_search_request',
  ]
  const options = disabled.flatMap((f) => ['--disable', f])
  const cfg = codexConfig()
  for (const m of cfg.matchAll(/^\s*\[mcp_servers\.["']?([a-zA-Z0-9_-]+)["']?\]/gm))
    options.push('-c', 'mcp_servers.' + m[1] + '.enabled=false')
  options.push('-c', 'web_search="disabled"')
  return options
}
export function sourceFor(agent: Agent) {
  if (agent === 'agy') return 'Google Antigravity · agy 登录账户'
  if (agent === 'claude') {
    const url = claudeSettings().env.ANTHROPIC_BASE_URL
    return url ? origin(url) + ' · 自定义 Claude Code 服务' : 'Anthropic · Claude Code 登录账户'
  }
  const cfg = codexConfig()
  const provider = cfg.match(/^\s*model_provider\s*=\s*["']([\w.-]+)["']/m)?.[1] || 'openai'
  const part = cfg.split('[model_providers.' + provider + ']')[1]?.split(/\r?\n\s*\[/)[0]
  const base = process.env.OPENAI_BASE_URL || part?.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m)?.[1]
  return provider + (base ? ' · ' + origin(base) : ' · Codex CLI 登录账户')
}
export function resolveProvider(agent: Agent, settings: Settings, cwd: string): ProviderSpec {
  const file = exe(agent),
    versionString = version(file, cwd)
  const model = agent === 'claude' ? claudeModel(settings.models.claude) : settings.models[agent]
  assert(/^[\w.:\-\/\[\]]{1,120}$/.test(model), '模型标识无效')
  return {
    agent,
    path: file,
    signature: fingerprint(file),
    version: versionString,
    model,
    effort: settings.efforts[agent],
    source: sourceFor(agent),
  }
}
export function verifyProvider(spec: ProviderSpec, settings: Settings) {
  assert(
    key(exe(spec.agent)) === key(spec.path) && fingerprint(spec.path) === spec.signature,
    spec.agent + ' 路径或二进制已变化，需重新确认方案',
  )
  assert(spec.source === sourceFor(spec.agent), '服务地址已变化，请重新确认方案')
  if (spec.agent === 'claude')
    assert(claudeModel(settings.models.claude) === spec.model, 'Claude 服务模型映射发生变化')
}
export function providerEnv(agent: Agent) {
  const common: NodeJS.ProcessEnv = {
    ...includeEnv(envCore),
    ...networkEnv(),
    ORCHE_WORKER: '1',
    NO_COLOR: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
  if (agent === 'claude')
    return {
      ...common,
      ...claudeSettings().env,
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    }
  if (agent === 'codex')
    return {
      ...common,
      ...includeEnv(['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID']),
    }
  return {
    ...common,
    ...includeEnv([
      'GEMINI_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_CLOUD_LOCATION',
      'GOOGLE_GENAI_USE_VERTEXAI',
    ]),
  }
}
