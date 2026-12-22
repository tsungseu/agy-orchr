import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Json } from './types.ts'

export const isWin = process.platform === 'win32'
export const home = os.homedir()
const ownDir = path.dirname(fileURLToPath(import.meta.url))
const moduleRoot = path.resolve(ownDir, path.basename(ownDir) === 'shared' ? '../..' : '..')
export const pluginRoot = process.env.PLUGIN_ROOT || moduleRoot
export const dataRoot = path.resolve(
  process.env.PLUGIN_DATA || path.join(home, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-orchr'),
)
export const now = () => Date.now()
export const uid = (length = 10) => crypto.randomBytes(length).toString('hex')
export const hash = (v: string | Buffer) => crypto.createHash('sha256').update(v).digest('hex')
export const safeId = (s: string) => /^[a-zA-Z0-9_-]{1,90}$/.test(s)
export function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
export function obj(v: unknown, name = '输入'): Json {
  assert(v && typeof v === 'object' && !Array.isArray(v), name + ' 需要是 JSON 对象')
  return v as Json
}
export function str(v: unknown, name: string, max = 3200) {
  assert(
    typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/\0/.test(v),
    name + ' 为空或超过 ' + max + ' 字符',
  )
  return v.trim()
}
export function num(value: any, min: number, max: number, name: string) {
  assert(
    Number.isSafeInteger(value) && value >= min && value <= max,
    name + ' 应为 ' + min + '–' + max + ' 的整数',
  )
  return value as number
}
export function list(v: unknown, name: string, max = 32): any[] {
  assert(Array.isArray(v) && v.length <= max, name + ' 应为最多 ' + max + ' 项的数组')
  return v
}
export const clip = (v: string, n = 1200) =>
  v.length > n ? v.slice(0, n) + '… [截断 ' + (v.length - n) + ' 字符]' : v
export const fmtTime = (v: number) => new Date(v).toISOString()
export const duration = (ms: number) =>
  Math.floor(ms / 60000) + 'm' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + 's'
export function readJSON(file: string, fallback: any = null): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (e: any) {
    if (e.code === 'ENOENT') return fallback
    throw new Error('无法解析 ' + path.basename(file) + '，请检查 JSON 格式')
  }
}
export function mkdir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}
export function atomic(file: string, body: string) {
  const tmp = file + '.' + uid(6) + '.tmp'
  try {
    fs.writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
  }
}
export const real = (p: string) => fs.realpathSync.native(path.resolve(p))
export const key = (p: string) => (isWin ? p.toLowerCase() : p)
export const projectKey = (p: string) => hash(key(p)).slice(0, 20)
export const location = (p: string) => path.join(dataRoot, 'projects', projectKey(p))
export function alive(pid?: number) {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e.code !== 'ESRCH'
  }
}
export function scrub(input: unknown): string {
  return String(input ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
      '[REDACTED KEY]',
    )
    .replace(
      /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[\w]{15,}|AIza[\w-]{18,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{10,}\.[\w-]{8,}\.[\w-]{5,}|xox[baprs]-[\w-]{10,})\b/g,
      '[REDACTED]',
    )
    .replace(/\b(Bearer|Basic)\s+[a-z0-9._~+\/=-]{5,}/gi, '$1 [REDACTED]')
    .replace(
      /(\b(?:token|passwd|passphrase|client[_-]?secret|auth[_-]?key|session[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(
      /((?:"|')?[\w.-]*(?:password|api[_-]?key|secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|authorization|cookie|private[_-]?key)(?:"|')?\s*(?:=|:)\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/(https?:\/\/)(?:[^@\s/]+@)?([^/\s?#]+)([^\s?#]*)(?:[?#][^\s]+)?/gi, '$1$2$3')
    .replace(/^\s*(?:set |export )?[A-Z][A-Z0-9_]{2,}\s*=.*$/gm, '[REDACTED ENV]')
}
export function errorText(e: any) {
  return clip(scrub(e?.message ?? e), 1000)
}
const forbidden =
  /(?:^|\/)(?:\.git(?:$|\/)|\.env(?:[./]|$)|\.ssh|\.aws|\.config|\.claude|\.codex|\.gemini|\.agents|\.npmrc|\.netrc|\.pypirc|\.docker|\.gnupg|\.kube|\.codegraph|\.gitmodules|\.gitattributes|\.gitconfig|\.github\/workflows|\.husky|node_modules|credentials?(?:[.-]|\/|$)|secrets?(?:[.-]|\/|$)|id_(?:rsa|dsa|ed25519)|.*\.(?:pem|key|pfx|p12|kdbx|jks|crt|der|sqlite|db)$)/i
export function rel(v: unknown) {
  const s = str(v, '相对路径', 360)
  assert(
    s === v &&
      !/[\x00-\x1f<>:"\\|?*]/.test(s) &&
      !forbidden.test(s) &&
      !/(?:^|\/)(?:\.envrc|\.direnv|\.git-credentials|\.vault|\.terraform|\.htpasswd|\.yarnrc|\.pnpmfile|\.bash_history|\.zsh_history|\.pgpass|\.authinfo|\.vscode\/(?:settings|tasks|launch)\.json)(?:[./]|$)/i.test(
        s,
      ),
    '受保护或不安全的路径 ' + clip(s, 90),
  )
  for (const p of s.split('/'))
    assert(
      p &&
        p !== '.' &&
        !/[. ]$/.test(p) &&
        !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p) &&
        !/~\d/.test(p),
      '不允许的路径 ' + clip(s, 90),
    )
  return s
}
export function allowed(s: string, prefixes: string[]) {
  return prefixes.some((p) => key(s) === key(p) || key(s).startsWith(key(p) + '/'))
}
export function overlap(a: string[], b: string[]) {
  return a.some((s) => allowed(s, b)) || b.some((s) => allowed(s, a))
}
export function checkedFile(root: string, file: string) {
  const parts = rel(file).split('/')
  let dest = root
  for (const p of parts) {
    dest = path.join(dest, p)
    const st = fs.lstatSync(dest, { throwIfNoEntry: false })
    assert(
      !st?.isSymbolicLink() && !(st?.isFile() && st.nlink > 1),
      '拒绝符号链接、目录联接或硬链接 ' + file,
    )
    if (st) assert(key(real(dest)) === key(dest), '路径发生重定向 ' + file)
  }
  return dest
}
export function exactProject(p: unknown) {
  const raw = str(p, 'project', 2048)
  assert(path.isAbsolute(raw), 'project 必须为绝对路径')
  const root = real(raw)
  assert(
    fs.statSync(root).isDirectory() && !key(root).startsWith(key(dataRoot) + path.sep),
    '无效的项目目录',
  )
  return root
}
export function nearest(p: string) {
  let dir = real(p)
  while (!fs.existsSync(path.join(dir, '.git')) && path.dirname(dir) !== dir) dir = path.dirname(dir)
  return fs.existsSync(path.join(dir, '.git')) ? dir : real(p)
}
export function digestFile(file: string) {
  const fd = fs.openSync(file, 'r')
  try {
    const h = crypto.createHash('sha256'),
      buf = Buffer.allocUnsafe(1024 * 512)
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)); ) h.update(buf.subarray(0, n))
    return h.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}
export function includeEnv(keys: string[]) {
  const output: NodeJS.ProcessEnv = {}
  for (const k of keys) if (process.env[k] !== undefined) output[k] = process.env[k]
  return output
}
export const envCore = [
  'Path',
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LOCALAPPDATA',
  'APPDATA',
  'LOGNAME',
  'USER',
  'USERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMFILES',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'ProgramData',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CACHE_HOME',
  'TERM',
  'TZ',
]
export const minimalEnv = () => ({
  ...includeEnv(envCore),
  NO_COLOR: '1',
  CI: '1',
  GIT_TERMINAL_PROMPT: '0',
})
export const networkEnv = () =>
  includeEnv([
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ])
