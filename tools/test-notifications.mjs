/** 只运行构建产物。模拟 Cordis 服务时序、宿主请求和系统通知，不打开真实窗口。 */
import assert from 'node:assert/strict'
import { installNotifier, NotifyStore } from '../lib/client/Notifier.js'
import { composeNotice, NOTIFY_DEFAULTS } from '../lib/client/notify.js'

const saved = new Map()
function stub(name, value) {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
}
const intervals = new Set()
const fired = []
const focus = []
const polls = []
const pending = new Map()
const listeners = new Set()
const flush = () => new Promise((resolve) => setImmediate(resolve))
const tick = async () => {
  for (const run of intervals) run()
  await flush()
}
let dispose
try {
  stub('setInterval', (fn, ms) => {
    assert.equal(ms, 4000)
    intervals.add(fn)
    return fn
  })
  stub('clearInterval', (fn) => intervals.delete(fn))
  stub('Notification', class {
    static permission = 'granted'
    constructor(title, options) { this.title = title; this.options = options; fired.push(this) }
    close() { this.closed = true }
  })
  stub('dshDesktop', {})
  let fetchError = false
  stub('fetch', async (url, options) => {
    if (url === '/dsh-pixel/focus') {
      assert.equal(options.method, 'POST')
      return new Promise((resolve) => focus.push((body) => resolve({ ok: true, json: async () => body })))
    }
    polls.push(url)
    if (fetchError === 'malformed') return { ok: true, json: async () => ({}) }
    if (fetchError) return { ok: false, status: 503 }
    const cursor = polls.length
    const events = [{ id: cursor, category: 'done', label: '已完成', sessionId: 'other', turn: cursor }]
    return { ok: true, json: async () => ({ config: NOTIFY_DEFAULTS, cursor, events }) }
  })
  const opened = []
  let selected = 'current'
  let address
  let failOpen = false
  const workspace = { openSession(target) {
    if (failOpen) throw new Error('已删除')
    opened.push(target)
  } }
  const services = {
    uiWorkspace: workspace,
    sessions: {
      list: { getSnapshot: () => ({ byId: {
        unrelated: { retainedBy: { mainView: 0 } },
        ...(selected && { [selected]: { retainedBy: { mainView: 1 } } }),
      } }) },
      subagentAddress: () => address,
    },
  }
  const store = new NotifyStore()
  const ctx = {
    get: (name) => services[name],
    effect(fn) { dispose = fn() },
  }
  assert.ok(installNotifier(ctx, store))
  const early = store.publishTest()
  assert.equal(early.silentTest, true)
  assert.equal(fired.pop().options.silent, true)
  await flush()
  assert.equal(store.running, true)
  assert.equal(store.pendingState, 'waiting')
  assert.equal(fired.length, 0, '第一轮不得重播旧消息')
  assert.ok(store.lastPollAt > 0)

  services.uiSession = { get sessionStatus() { throw new Error('without inject') } }
  await tick()
  assert.match(store.pendingError, /without inject/)
  assert.equal(fired.length, 1, '属性受保护不能阻断后续轮询')
  assert.equal(polls[1], '/dsh-pixel/notify?since=1')
  let fault = 'subscribe'
  let subscriptions = 0
  const status = {
    subscribe(fn) {
      if (fault === 'subscribe') throw new Error('订阅失败')
      subscriptions++
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getSnapshot() {
      if (fault === 'read') throw new Error('读取失败')
      return pending
    },
  }
  // Cordis 的可跟踪服务会返回不同代理，快照引用不变时不应重复订阅。
  Object.defineProperty(services, 'uiSession.sessionStatus', { configurable: true, get: () => ({ ...status }) })
  await tick()
  assert.match(store.pendingError, /订阅失败/)
  assert.equal(fired.length, 2)
  fault = ''
  pending.set('approval-session', { pendingInteraction: { kind: 'approval', key: 'ask' } })
  await tick()
  assert.equal(store.pendingState, 'subscribed')
  assert.equal(store.pendingError, '')
  assert.equal(store.pending[0].sessionId, 'approval-session')
  assert.equal(fired.filter((n) => n.title.includes('授权')).length, 1)
  const lastPollAt = store.lastPollAt
  fetchError = true
  await tick()
  assert.match(store.error, /503/)
  assert.equal(store.lastPollAt, lastPollAt)
  fetchError = 'malformed'
  await tick()
  assert.match(store.error, /日志格式/)
  assert.equal(store.lastPollAt, lastPollAt, '错误的响应不能更新最后成功时间')
  assert.equal(polls.at(-1), polls.at(-2), '失败不得推进游标')
  assert.equal(subscriptions, 1)
  fault = 'read'
  for (const fn of listeners) fn()
  assert.match(store.pendingError, /读取失败/)
  assert.equal(listeners.size, 0)
  fetchError = false
  fault = ''
  await tick()
  assert.equal(store.error, '')
  assert.equal(listeners.size, 1)
  assert.equal(fired.filter((n) => n.title.includes('授权')).length, 1, '补订不得重复派发')
  delete services['uiSession.sessionStatus']
  pending.clear()
  pending.set('legacy', { key: 'q', kind: 'question', questions: [] })
  services.uiSession.pendingInteractions = status
  await tick()
  assert.equal(store.pending[0].sessionId, 'legacy')
  assert.equal(listeners.size, 1)

  // 点击以发送时的会话为准；请求焦点不阻塞导航，命令失败也不应让跳转状态误报失败。
  const sent = store.publishTest('session')
  assert.equal(store.recent[0].recordId, sent.recordId)
  selected = 'another'
  const test = fired.at(-1)
  test.onclick()
  assert.deepEqual(opened, ['current'])
  assert.equal(test.closed, true)
  assert.equal(store.lastClick.focus, 'pending')
  focus.shift()({ ok: false, attempted: true, detail: '唤起失败' })
  await flush()
  assert.equal(store.lastClick.ok, true)
  assert.equal(store.lastClick.source, '系统通知')
  assert.equal(store.lastClick.focus, 'failed')
  assert.equal(store.lastClick.focusError, '唤起失败')
  selected = undefined
  const count = fired.length
  assert.match(store.publishTest('session').error, /先打开/)
  assert.equal(fired.length, count, '不能猜测测试目标')

  const child = composeNotice({ subagent: true, sessionId: 'child', parentSessionId: 'direct', category: 'done' })
  store.publish(child)
  const earlier = fired.at(-1)
  store.publish(child)
  earlier.onclick()
  assert.deepEqual(opened.at(-1), { parentSessionId: 'direct', childSessionId: 'child', mode: 'unknown' })
  assert.equal(store.recent[1].clickOk, true)
  assert.equal(store.recent[0].clickOk, undefined, '同一会话的回执不能串行')
  address = { parentSessionId: 'direct', childSessionId: 'child', mode: 'one-shot' }
  fired.at(-1).onclick()
  assert.deepEqual(opened.at(-1), address)
  focus.pop()({ attempted: true, ok: true })
  focus.pop()({ attempted: true, ok: false })
  await flush()
  assert.equal(store.lastClick.focus, 'requested', '晚返回的旧结果不能覆盖新状态')
  address = { ...address, parentSessionId: 'wrong' }
  assert.equal(store.openSession('child', store.recent[0]), false)
  assert.equal(opened.length, 3)
  address = undefined
  assert.equal(store.openSession('child', store.recent[0]), true)
  assert.equal(store.lastClick.source, '最近通知')
  assert.equal(opened.at(-1).parentSessionId, 'direct')
  failOpen = true
  delete globalThis.dshDesktop
  store.publish(child)
  fired.at(-1).onclick()
  assert.equal(store.lastClick.ok, false)
  assert.match(store.recent[0].clickFailed, /已删除/)
  assert.equal(focus.length, 0, 'Web 不应唤起宿主所在电脑的窗口')
  fired.at(-1).onerror()
  assert.match(store.recent[0].failed, /系统未能显示/)
  assert.equal(store.toast.sessionId, 'child')
  dispose()
  assert.equal(store.running, false)
  assert.equal(intervals.size, 0)
  assert.equal(listeners.size, 0)
  assert.equal(store.onTest, undefined)
  assert.equal(store.toast, undefined)
  assert.equal(test.onclick(), false, '已卸载的运行时不得再处理旧点击')
  console.log('✓ 通知：订阅故障与恢复、增量轮询、跳转、桌面 / Web 聚焦隔离、卸载清理')
} finally {
  dispose?.()
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  }
}
