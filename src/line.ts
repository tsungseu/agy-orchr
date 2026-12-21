import path from 'node:path'
import fs from 'node:fs'
import {
  assert,
  atomic,
  dataRoot,
  duration,
  fmtTime,
  home,
  isWin,
  location,
  mkdir,
  nearest,
  now,
  pluginRoot,
  readJSON,
} from './common.ts'
import type { Json } from './types.ts'

export function statusText(input: Json) {
  const cwd =
    input.workspace?.project_dir ||
    input.workspace?.current_dir ||
    input.cwd ||
    input.workspace?.root ||
    input.project_dir
  if (!cwd) return ''
  const snap = readJSON(path.join(location(nearest(cwd)), 'snapshot.json'))
  if (!snap) return ''
  const pct = (v: unknown) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? `${v}%` : '—'
  const b = snap.budgetPercent
  const budget = b
    ? `  │  预算 调用 ${pct(b.calls)} · 实报 ${pct(b.tokens)} · 时长 ${pct(b.minutes)}`
    : ''
  const stop = snap.budgetStop === 'soft' ? ' 软停' : snap.budgetStop === 'hard' ? ' 硬停' : ''
  const gates =
    Number.isSafeInteger(snap.pendingGates) && snap.pendingGates >= 0
      ? snap.gatesUntil && snap.gatesUntil <= now()
        ? '  门控待复核'
        : `  待决门 ${snap.pendingGates}`
      : ''
  return (
    'Orche  #' +
    snap.id +
    '  ● ' +
    snap.running.length +
    '运行  ✓ ' +
    snap.done +
    '/' +
    snap.total +
    '  ! ' +
    snap.pending +
    '待处理' +
    budget +
    stop +
    gates +
    '  │  ' +
    (snap.running.join(', ') || snap.state) +
    '  │  ' +
    duration(snap.elapsed + (snap.clock ? Math.max(0, now() - snap.clock) : 0)) +
    '  ·  ' +
    fmtTime(snap.updated).slice(11, 19) +
    ' UTC'
  )
}
export function statusConfig(
  action = 'inspect',
  file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
  data = dataRoot,
) {
  const record = path.join(data, 'statusline-previous.json')
  const settings = readJSON(file, {})
  const before = settings.statusLine
  const src = path.join(pluginRoot, 'runtime', 'status.mjs')
  const quote = (s: string) => {
    assert(!/[\r\n"%!]/.test(s), '状态栏路径含特殊字符，请手动设置')
    return isWin ? '"' + s + '"' : "'" + s.replace(/'/g, "'\\''") + "'"
  }
  const command = quote(process.execPath) + ' ' + quote(src)
  const marker = { type: 'command', command, enabled: true, stack_with_default: true }
  const own = before?.command === command
  if (action === 'inspect')
    return {
      active: !!(own && before.enabled !== false),
      hasExisting: !!before?.command && !own,
      template: marker,
      info: '可选。使用 orche_statusline enable 启用，disable 还原。已有自定义状态栏时手动组合输出。',
    }
  if (action === 'enable') {
    if (own && before.enabled !== false) return 'Orche 状态栏已经启用。'
    assert(!before?.command || own, '已存在自定义状态栏，未覆盖。请通过 inspect 查看组合命令。')
    assert(!fs.existsSync(record), '检测到未还原的已有备份，未修改设置。')
    mkdir(path.dirname(file))
    mkdir(data)
    atomic(
      record,
      JSON.stringify({ file, exists: Object.hasOwn(settings, 'statusLine'), value: before, marker }),
    )
    settings.statusLine = marker
  } else {
    assert(action === 'disable', '状态栏仅支持 inspect、enable、disable')
    const saved = readJSON(record)
    if (!saved) return '无 Orche 状态栏备份，保持原设置。'
    assert(
      saved.file === file && JSON.stringify(saved.marker) === JSON.stringify(before),
      '状态栏已被其他程序更新，请手动检查，未覆盖',
    )
    if (saved.exists) settings.statusLine = saved.value
    else delete settings.statusLine
  }
  atomic(file, JSON.stringify(settings, null, 2) + '\n')
  if (action === 'disable') fs.unlinkSync(record)
  return action === 'enable'
    ? '已启用，重启 agy 生效。卸载前请执行 /orche statusline disable。'
    : '原有状态栏已恢复。'
}
