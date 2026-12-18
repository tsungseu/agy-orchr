import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { minimalEnv, scrub } from './common.ts'
import { verifyTest } from './policy.ts'
import { child, killTree } from './process.ts'
import type { Command, Live } from './types.ts'

export function runTest(dir: string, c: Command, timeout: number): Live {
  verifyTest(dir, c)
  // Test commands run only for an approved trusted repository. They never inherit model credentials.
  const cp = child(c.exe, c.argv.slice(1), dir, {
    ...minimalEnv(),
    npm_config_offline: 'true',
    NPM_CONFIG_AUDIT: 'false',
    NPM_CONFIG_FUND: 'false',
    CARGO_NET_OFFLINE: 'true',
    GOPROXY: 'off',
    GOTOOLCHAIN: 'local',
    PIP_NO_INDEX: '1',
    YARN_ENABLE_NETWORK: '0',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: path.join(dir, '.git', 'disabled-hooks'),
  })
  cp.stdin.on('error', () => {})
  cp.stdin.end()
  let out = '',
    failure = '',
    truncated = false
  const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')]
  for (const [i, stream] of [cp.stdout, cp.stderr].entries()) {
    stream.on('data', (d) => {
      out += decoders[i].write(d)
      if (out.length > 180000) {
        truncated = true
        out = out.slice(0, 60000) + '\n…\n' + out.slice(-85000)
      }
    })
  }
  function stop(reason: string) {
    failure = reason
    killTree(cp)
  }
  const result: Live['result'] = new Promise((resolve, reject) => {
    const timer = setTimeout(() => stop('测试超时'), timeout)
    cp.once('error', (e) => {
      failure = e.message
    })
    cp.once('close', (code, signal) => {
      clearTimeout(timer)
      if (failure || signal || code === null) return reject(new Error(failure || '测试收到信号 ' + signal))
      const text =
        JSON.stringify(c.argv) +
        '\nexit=' +
        code +
        (truncated ? ' (输出有截断)' : '') +
        '\n' +
        scrub(out + decoders.map((d) => d.end()).join(''))
      resolve({ data: { ok: code === 0, text, code }, usage: 0, model: 'local', session: '' })
    })
  })
  return {
    pid: cp.pid,
    result,
    send: async () => false,
    interrupt: () => stop('测试已中断'),
    cancel: () => stop('测试已取消'),
  }
}
