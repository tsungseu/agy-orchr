import { assert, errorText, exactProject, now } from './common.ts'
import { Store, frozen, isTerminal } from './store.ts'
import { Engine } from './engine.ts'
const project = exactProject(process.argv[2])
const id = process.argv[3],
  lease = process.env.ORCHR_LEASE
assert(lease && /^[a-f0-9]{40}$/.test(lease), '缺少有效的后台执行租约')
delete process.env.ORCHR_LEASE
const store = new Store(project)
try {
  store.edit(id, (r) => {
    frozen(r)
    assert(r.owner?.nonce === lease && [0, process.pid].includes(r.owner.pid), '无效租约')
    r.owner.pid = process.pid
    r.owner.heartbeat = now()
  })
  const requestStop = () => {
    try {
      store.owned(id, lease, (r) => {
        if (!isTerminal(r)) r.state = 'stopping'
      })
    } catch {}
  }
  process.once('SIGTERM', requestStop)
  process.once('SIGINT', requestStop)
  await new Engine(store, id, lease).run()
} catch (e) {
  try {
    store.edit(id, (r) => {
      if (r.owner?.nonce === lease && [0, process.pid].includes(r.owner.pid)) {
        const failure = errorText(e)
        store.event(id, 'worker-error', failure)
        store.checkpoint(r, failure)
      }
    })
  } catch {}
  process.exitCode = 1
} finally {
  store.close()
}
