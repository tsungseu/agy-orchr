import fs from 'node:fs'
import path from 'node:path'
import { errorText, nearest, now } from './common.ts'
import { Store } from './store.ts'
import { consent, launchWorker } from './control.ts'

function processHook() {
  if (process.env.ORCHE_WORKER) return {}
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'))
  if (
    payload.hookEventName !== 'PreInvocation' ||
    !payload.cwd ||
    payload.conversationId !== payload.rootConversationId
  )
    return {}
  const input = String(payload.lastUserInput || '').trim()
  const match = /^ORCHE OK [0-9A-F]{12}$/.test(input)
  const intent = /(?:\/orche\b|agy[- ]orche|多智能体编排|orche_(?:context|propose))/i.test(input)
  if (!match && !intent) return {}
  const project = nearest(payload.cwd)
  if (!fs.existsSync(path.join(project, '.git'))) return {}
  const s = new Store(project)
  try {
    if (payload.modelName && intent)
      s.setPref('currentModel', { model: String(payload.modelName).slice(0, 120), at: now() })
    if (!match) return {}
    const previous = s.maybe()
    if (!previous?.gate) return {}
    const r = consent(s, input, {
      cwd: project,
      conversationId: payload.conversationId,
      rootConversationId: payload.rootConversationId,
    })
    launchWorker(s, r.id)
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              'Agy Orche 已验证本次确认并启动 #' + r.id + '。只调用 orche_view 获取状态，无需重复启动。',
          },
        },
      ],
    }
  } finally {
    s.close()
  }
}
try {
  process.stdout.write(JSON.stringify(processHook()))
} catch (e) {
  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        { systemMessage: { systemMessage: 'Orche 钩子未能完成操作，请检查 /orche-view。' + errorText(e) } },
      ],
    }),
  )
}
