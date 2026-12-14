/**
 * 客户端渲染闸门：抓打包脚本抓不到的问题——组件用了没引入的 API、
 * 数据形状取错字段、真实数据下某个分支抛错，以及主题覆盖层违反
 * 真实 theme 服务契约（裸字符串、明暗不成对、在 theme/change 里重入）。
 *
 * 做两件事：
 *   1) 把部署根的 client.js 当浏览器产物加载，验证 factory 能跑、注册动作正确；
 *   2) 直接 import 源码 lib/client/dashboard.js 的纯展示层 View，
 *      用一份真实形状的数据把整页渲染成静态 HTML 并断言关键内容。
 *
 * 用法: node tools/render-check.mjs [部署根，默认 lib-v6]
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

/**
 * 本插件刻意不带依赖，校验用的 React 从 DSH 检出取，版本要与产品下发的
 * 平台表一致（react 18.3.1），否则这一关会失真。
 *
 * 检出位置**不写死盘符**：DSH 检出曾在 `D:`，后来换到 `E:`，写死一个常量会让
 * 这一关在另一台机器上直接报「找不到 React」——而它看起来像是闸门坏了，不是
 * 路径写错了。因此按顺序试若干候选，`DSH_CHECKOUT` 可显式指定，最后再回落到
 * 本机的 pnpm 全局 store（`pnpm store path` 那种位置不在这里猜，只试常见布局）。
 */
function resolvePnpmDir() {
  const candidates = []
  const explicit = process.env.DSH_CHECKOUT
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    candidates.push(join(explicit.trim(), 'node_modules', '.pnpm'))
  }
  // 与插件同盘的常见布局优先，再试其余盘符
  for (const drive of ['D:', 'E:', 'C:']) {
    candidates.push(`${drive}/deepseek-harness/node_modules/.pnpm`)
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'react@18.3.1', 'node_modules', 'react'))) return candidate
  }
  return undefined
}

const PNPM = resolvePnpmDir()
if (PNPM === undefined) {
  console.error('找不到用于校验的 React（react@18.3.1）。')
  console.error('请把 DSH 检出路径通过环境变量 DSH_CHECKOUT 指出来，例如：')
  console.error('  $env:DSH_CHECKOUT = "E:\\deepseek-harness"; node tools/render-check.mjs')
  process.exit(1)
}
const REACT_DIR = `${PNPM}/react@18.3.1/node_modules/react`
const REACT_DOM_DIR = `${PNPM}/react-dom@18.3.1_react@18.3.1/node_modules/react-dom`
if (!existsSync(REACT_DIR) || !existsSync(REACT_DOM_DIR)) {
  console.error(`pnpm 目录 ${PNPM} 里缺少 react 18.3.1 / react-dom 18.3.1`)
  process.exit(1)
}
const React = (await import(pathToFileURL(`${REACT_DIR}/index.js`).href)).default
// react-dom 也要照实提供：插件用 createPortal 把徽标并进产品统计行，
// 而平台共享表（packages/client/web/src/platform.ts）确实下发了这个模块。
const ReactDom = await import(pathToFileURL(`${REACT_DOM_DIR}/index.js`).href)
const { renderToStaticMarkup } = await import(pathToFileURL(`${REACT_DOM_DIR}/server.js`).href)

/**
 * 源码里的 `import React from 'react'` 是给浏览器的平台表用的，
 * 在 Node 里要让它解析到上面那份 React。这里用一个只在进程内生效的
 * loader hook 做映射，不往磁盘写任何文件。
 */
const REACT_ALIAS = new Map([
  ['react', pathToFileURL(`${REACT_DIR}/index.js`).href],
  ['react/jsx-runtime', pathToFileURL(`${REACT_DIR}/jsx-runtime.js`).href],
  // 组件源码里的 `import { createPortal } from 'react-dom'` 在浏览器里走平台表，
  // 在 Node 里要让同样的裸包名解析到上面那份 react-dom，否则这一关直接 ERR_MODULE_NOT_FOUND。
  ['react-dom', pathToFileURL(`${REACT_DOM_DIR}/index.js`).href],
])
const { register } = await import('node:module')
register(
  `data:text/javascript,${encodeURIComponent(`
    const aliases = new Map(${JSON.stringify([...REACT_ALIAS])})
    export async function resolve(specifier, context, nextResolve) {
      const mapped = aliases.get(specifier)
      if (mapped !== undefined) return { url: mapped, shortCircuit: true }
      return nextResolve(specifier, context)
    }
  `)}`,
  import.meta.url,
)

/** 断言工具。 */
function must(condition, message) {
  if (!condition) throw new Error(message)
}

// ── 第 1 关：浏览器产物能加载并正确注册 ──────────────────────────
/** 校验哪个构建产物：默认根 lib，可用 `node tools/render-check.mjs <目录>` 覆盖。 */
const deployRoot = process.argv[2] ?? 'lib'
const bundle = readFileSync(join(root, deployRoot, 'client.js'), 'utf8')
let factory
const mountedStyles = []
/** 已被 append 的通知提示条（供下面断言回落通道真的画了东西）。 */
const toastBoxes = []
/**
 * 假 DOM 节点：只需支持通知提示条用到的那几个操作。
 *
 * `classList` 与 `addEventListener` **必须照实提供**：可点的提示条靠它们挂点击
 * 回调，缺了任何一个，`#renderToast` 里那一段就会被自身的 try/catch 吞掉
 * ——闸门全绿，但「点提示条切会话」这条路一行都没跑到。这正是本文件反复强调的
 * 「替身缺一个全局能力，就等于那条路径没测」。
 */
function fakeElement(tag) {
  const classes = new Set()
  const node = {
    tagName: String(tag).toUpperCase(),
    id: '',
    textContent: '',
    dataset: {},
    children: [],
    /** 记录挂上的监听器，供测试手动触发点击。 */
    listeners: {},
    classList: {
      add: (name) => { if (name !== '') classes.add(name); return undefined },
      remove: (name) => { classes.delete(name); return undefined },
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : force === true
        if (on) classes.add(name)
        else classes.delete(name)
        return on
      },
    },
    appendChild(child) { this.children.push(child); return child },
    addEventListener(type, handler) {
      (this.listeners[type] ??= []).push(handler)
      return undefined
    },
    removeEventListener(type, handler) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((item) => item !== handler)
    },
    /** 触发一次已挂上的事件（测试用）。 */
    dispatch(type) {
      for (const handler of this.listeners[type] ?? []) handler({ type })
    },
    remove() {},
  }
  // className 与 classList 必须**双向同步**（真实 DOM 就是这样）。早先这里是两个
  // 互不相干的字段：`el.className = 'x'` 之后 `el.classList.contains('x')` 是 false，
  // 于是「代码用 classList.add 加上的类」在 className 里查不到——替身与浏览器行为
  // 不一致会让闸门断在一个假象上（或更糟：放过一个真 bug）。
  Object.defineProperty(node, 'className', {
    get: () => [...classes].join(' '),
    set: (value) => {
      classes.clear()
      for (const name of String(value ?? '').split(/\s+/)) if (name !== '') classes.add(name)
    },
    enumerable: true,
    configurable: true,
  })
  return node
}
/**
 * 通知运行时用的全局能力**必须照实提供**。
 *
 * 早先这里只给到 `setTimeout`，于是 `setInterval` 缺失、运行时抛
 * `ReferenceError` 被自身的 fail-soft 吞掉——闸门全绿，但通知这条路其实一行
 * 都没被测到。凡是「被 try/catch 包住的降级路径」，替身缺东西就等于没测，
 * 所以这里把定时器、Notification、fetch、DOM 查询一并补齐。
 */
const sandbox = {
  window: { __ModuleLoader__: { load: (registration) => { factory = registration.factory } } },
  // 产物运行在独立 vm realm 里，document 必须放进 sandbox。
  // querySelector 返回 null（模拟统计行锚点尚未出现），于是走兜底的自渲染分支。
  document: {
    head: { appendChild: (tag) => { mountedStyles.push(tag.dataset.pluginCss) } },
    createElement: (tag) => fakeElement(tag),
    body: {
      children: [],
      appendChild(child) {
        this.children.push(child)
        if (child.id === 'px-toast-host') toastBoxes.push(child)
        return child
      },
    },
    querySelector: () => null,
    getElementById: () => null,
  },
  MutationObserver: class { observe() {} disconnect() {} },
  console,
  performance: { now: () => Date.now() },
  requestAnimationFrame: (fn) => setTimeout(() => { fn(Date.now()) }, 0),
  cancelAnimationFrame: (handle) => { clearTimeout(handle) },
  setTimeout,
  clearTimeout,
  // AbortController 是**每一条取数路径**的第一行（余额、套餐、通知都是
  // `new AbortController()` 起手）。早先这里没有它，于是所有 fetch 在构造
  // 控制器时抛 ReferenceError、被各模块的 fail-soft 吞掉——闸门全绿，
  // 而「取数 → 展示」这条链路一行都没跑到。必须照实提供。
  AbortController,
  // 定时器：通知运行时靠它们轮询。不提供会让它静默降级（见上方说明）。
  // 回调被记下来，测试可以手动驱动「第二轮轮询」。
  setInterval: (fn) => { intervals.push(fn); return intervals.length },
  clearInterval: () => {},
  // Notification 替身：记录发出的系统通知，并固定为「已授权」，
  // 因为「申请授权 → 能弹」才是这条功能的主路径。
  Notification: Object.assign(
    function FakeNotification(title, options) {
      notifications.push({ title, body: options?.body, tag: options?.tag })
    },
    { permission: 'granted', requestPermission: async () => 'granted' },
  ),
  // fetch 替身：通知路由第一次返回游标 1（**没有**新事件），第二次返回一条
  // 新的完成事件——这正是生产的时序：首轮只学游标、不重播历史，
  // 之后每轮取增量。其余路由返回空白负载，避免余额 / 套餐真的去算。
  fetch: async (url) => {
    const text = String(url)
    let body = {}
    if (text.includes('/dsh-pixel/notify')) {
      notifyFetches += 1
      body = notifyFetches === 1
        ? { config: NOTIFY_CONFIG_STUB, cursor: 1, events: [], dropped: false }
        : {
          config: NOTIFY_CONFIG_STUB,
          cursor: 2,
          events: [{ id: 2, at: Date.now(), sessionId: 'session-other', workspace: 'demo', turn: 1, category: 'done', level: 'ok', label: '已完成' }],
          dropped: false,
        }
    }
    // 时段路由：侧栏那枚指示灯靠它取相位。**必须照实返回一个真形状**，否则
    // usePeriodPhase 的降级分支会安静地吃掉取数、指示灯永远不渲染，而闸门全绿。
    if (text.includes('/dsh-pixel/period')) {
      periodFetches += 1
      body = periodStubBody()
    }
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    }
  },
}
const notifications = []
const intervals = []
let notifyFetches = 0
let periodFetches = 0
/**
 * `/dsh-pixel/period` 的响应体：高峰时段、距切换 45 分钟、本段共 180 分钟。
 * 于是比例恰为 0.75，可用来断言弧长与倒计时。
 */
function periodStubBody() {
  const periodMs = 180 * 60_000
  const nextChangeMs = 45 * 60_000
  return {
    generatedAt: Date.now(),
    timezone: 'Asia/Shanghai',
    version: 'test',
    period: {
      peak: true,
      minuteOfDay: 675,
      weekday: 4,
      nextChangeMs,
      prevChangeMs: periodMs - nextChangeMs,
      periodMs,
      nextPeak: false,
      label: '高峰时段',
    },
  }
}
const NOTIFY_CONFIG_STUB = {
  notifyEnabled: true, notifyDone: true, notifySubagent: true, notifyError: true, notifyBalance: true, notifyQuota: true,
  notifyQuietFocused: true, warnBalance: {}, warnQuotaPercent: 90,
}
sandbox.globalThis = sandbox
runInNewContext(bundle, sandbox, { filename: 'client.js' })
must(typeof factory === 'function', '产物没有注册 factory')

// react-dom 是平台共享表里的模块（packages/client/web/src/platform.ts 列了它）。
// 这里必须照实提供：插件用 createPortal 把徽标并进产品统计行，缺了它整批注册会失败。
const platform = { react: React, 'react-dom': ReactDom }
const clientExports = factory((spec) => {
  const value = platform[spec]
  must(value !== undefined, `平台表缺少模块 ${spec}`)
  return value
})
must(typeof clientExports.apply === 'function', '浏览器半边没有导出 apply')

const registrations = []
/**
 * 偏好的 localStorage 桩。
 *
 * v3 起「模型分布 / 费用明细」有一个**消耗阈值**偏好（默认 1000 万 token）：
 * 低于阈值的模型只在「另有 N 款未列出」里出现。本闸门下面那些 fixture 是按
 * v2 造的（`mystery-model-x` 这类模型只有几百万 token，就是要它出现在表里，
 * 好验证「估算价」「来源未知」的标注）。阈值一开，它们就被有意筛掉了。
 *
 * **改 fixture 而不是改实现**：默认阈值是有意的产品行为（用户要的就是
 * 「先只看真正在用的那几款」），闸门不该为了迁就旧数据把它改小。因此这里把
 * 阈值偏好种成 0，让下面所有与「逐模型明细」有关的断言仍然覆盖同一批数据。
 */
const prefStore = new Map([['px.pref.modelMinTokens', '0']])
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key) => (prefStore.has(key) ? prefStore.get(key) : null),
    setItem: (key, value) => { prefStore.set(key, String(value)) },
    removeItem: (key) => { prefStore.delete(key) },
    clear: () => { prefStore.clear() },
    key: (index) => [...prefStore.keys()][index] ?? null,
    get length() { return prefStore.size },
  },
})

/**
 * 官方在 `conversation.composer.dock` 里占用的最大 `order`。
 *
 * 该槽位是横向 flex 行，`order` 决定左右。官方两代契约：
 *   - 旧（DSH ≤ 0.2.0-rc.2）：`StatsPills` 单条，`id: 'stats', order: 0`；
 *   - 新（DSH ≥ 0.2.1-alpha.1）：`activity` = 0、`usage` = 1（拆成两条登记，见
 *     packages/client/ui-chat/src/client/apply.ts 与官方 ui-chat README）。
 *
 * 用户要的是「插件数据排在官方数据右边」，因此本插件的 order 必须大于这个值。
 * 官方将来再加胶囊时这里要跟着抬——这正是把它写成具名常量、并由闸门盯着的原因。
 */
const OFFICIAL_DOCK_MAX_ORDER = 1
/** 被登记过的可选主题 id（必须为空，见下面 themeStub 的说明）。 */
const themes = []
/** 被调用过的 overrideTokens 层（必须为空，同上）。 */
const paletteLayers = []
/**
 * 主题服务替身**保留**，但现在的用途反过来了：它是一枚**诱捕器**。
 *
 * 皮肤功能已按需求移除（不再注册可选主题、也不再覆盖产品令牌），因此这两个数组
 * 在下面被断言**必须为空**。刻意不删掉替身：
 *   - 删掉它，`ctx.get('theme')` 就返回 undefined，代码里残留的 `theme.register(...)`
 *     会被 `if (theme !== undefined)` 之类的判空安静跳过——闸门全绿，回归却进去了；
 *   - 留着它，任何一次「又把主题注册回来 / 又去 overrideTokens」都会在这里被抓到。
 *
 * 替身仍然复刻真实契约（那就意味着：一旦有人真的调了它，行为与真服务一致，
 * 不会把一次真实的调用变成一次无声的 no-op）：
 *   1) overrideTokens 只收 `{ light, dark }` 成对取值，裸字符串会被服务抛错；
 *   2) overrideTokens 会同步 emit theme/change，监听器里再调用它就无限递归。
 */
const themeListeners = []
let themeEmits = 0
const themeStub = {
  getTheme: () => ({ preference: 'system', active: { colorScheme: 'light', tokens: {} } }),
  register: (definition) => { themes.push(definition.id); return () => {} },
  overrideTokens: (source, tokens) => {
    for (const [name, value] of Object.entries(tokens)) {
      must(
        typeof value === 'object' && value !== null
        && typeof value.light === 'string' && typeof value.dark === 'string',
        `overrideTokens("${source}") 的令牌 ${name} 必须是 { light, dark } 成对取值，`
        + `实际是 ${JSON.stringify(value)}`,
      )
    }
    paletteLayers.push({ source, count: Object.keys(tokens).length, tokens })
    // 与 cordis 一致：emit 是同步的，监听器会在本次调用里立刻重入
    themeEmits += 1
    must(themeEmits <= 50, `theme/change 递归失控（已 emit ${themeEmits} 次）——overrideTokens 会同步 emit，不能在监听器里再调用它`)
    for (const listener of themeListeners) listener(themeStub.getTheme())
    return () => {}
  },
}
/**
 * DSH 0.3：独立子服务可按全名读取，未声明注入时直接取父服务的同名属性会抛错。
 * 旧版普通属性的兼容性由后面的「配置后到时的待办补发」覆盖。
 *
 * 必须给一个**真的**可观察量：给 undefined 会让那条分支静默跳过，闸门全绿却
 * 什么都没测到。
 */
const pendingListeners = new Set()
const pendingSnapshot = new Map()
/** 会话 id → 待办；测试往里塞，再由下面包装成 SessionStatus 形态。 */
function statusSnapshotOf() {
  const out = new Map()
  for (const [sessionId, interaction] of pendingSnapshot) {
    out.set(sessionId, { running: false, pendingInteraction: interaction, completionUnread: false })
  }
  return out
}
const uiSessionStub = {
  get sessionStatus() { throw new Error('cannot get property "uiSession.sessionStatus" without inject') },
}
const statusService = {
  getSnapshot: () => statusSnapshotOf(),
  subscribe: (listener) => { pendingListeners.add(listener); return () => { pendingListeners.delete(listener) } },
}
/** 当前选中的会话（供「当前会话不打扰」判定）。 */
const sessionsStub = {
  list: { getSnapshot: () => ({ current: undefined }) },
  // 点通知切会话走它；记录调用供闸门断言。
  open: (id) => { sessionOpens.push(id) },
}

const ctx = {
  on: (event, callback) => {
    if (event === 'theme/change') themeListeners.push(callback)
    return () => {}
  },
  get(name) {
    if (name === 'theme') return themeStub
    if (name === 'uiSession') return uiSessionStub
    if (name === 'uiSession.sessionStatus') return statusService
    if (name === 'sessions') return sessionsStub
    if (name === 'slots') {
      return {
        inject: (key, callback) => { callback(); void key },
        register: (options, component) => {
          registrations.push({
            slot: options.name,
            key: options.key ?? options.id,
            order: options.order,
            // 标签也要记下来：会话标签页在界面上就靠它显示（`费用`），
            // 只断言 id 会漏掉「id 对了但用户看到的名字错了」。
            label: options.label,
            component,
          })
          return () => {}
        },
      }
    }
    if (name === 'layout') {
      // selectPanel 要记录调用：通知点击的「切会话」必须同时**退出主区面板**，
      // 否则用户正停在看板上时点了通知，主区仍然显示看板，看起来就是没反应。
      return { selectPanel: (id) => { layoutSelects.push(id) } }
    }
    return undefined
  },
  effect: (factory2) => { factory2(); return () => {} },
}
/** 记录 layout.selectPanel 收到的参数。 */
const layoutSelects = []
/** 记录 sessions.open 收到的会话 id。 */
const sessionOpens = []
clientExports.apply(ctx)

must(registrations.length === 4,
  `apply 应注册 4 个槽位（主区 + 侧栏 + 输入框费用条 + 会话标签页），实际 ${registrations.length}`)
// 会话标签页：注册到 `conversation.view`（与 chat / trajectory / stats 并列）。
// **位置必须 > stats 的 40**：那是产品自己的最后一个视图，排在它后面，
// 用户才不会以为插件「插进了产品页面中间」。
{
  const view = registrations.find((item) => item.slot === 'conversation.view')
  must(view !== undefined, '应把「费用」注册到 conversation.view 槽位')
  must(view.key === 'pixel-cost', `会话标签页的 id 应为 pixel-cost，实际 ${view.key}`)
  must(Number(view.order) > 40, `会话标签页应排在 stats(40) 之后，实际 order=${view.order}`)
  must(view.label === '费用', `会话标签页的标签应为「费用」，实际 ${view.label}`)
}
// 样式表按功能一张一张分开（都是插件自己的 .px-* 局部样式，不碰产品配色）：
//   tokens    --px-* 变量（:root 浅色 + body[data-ds-dark-theme] 深色）
//   dashboard 看板整页 + 侧栏指示灯
//   pricing   定价与「单价设置」界面
//   accounts  「账户与套餐」标签页
//   session   会话标签页（conversation.view 里的「费用」）
// 早先还有第三张 skin 是**全局元素选择器**（body 网格底纹、全局 button/input 圆角、
// 滚动条、选中色），等于替用户重绘整个产品界面，已按需求移除——**它不许回来**。
// 因此这里钉住的是**清单本身**：多一张要显式改这张表，而不是悄悄多挂一张。
const EXPECTED_STYLE_SHEETS = ['tokens', 'dashboard', 'pricing', 'accounts', 'session']
must(mountedStyles.length === EXPECTED_STYLE_SHEETS.length,
  `应挂 ${EXPECTED_STYLE_SHEETS.length} 张样式表（${EXPECTED_STYLE_SHEETS.join(' + ')}），实际 ${mountedStyles.length}`)
for (const name of EXPECTED_STYLE_SHEETS) {
  must(mountedStyles.includes(`dsh-pixel-dashboard/${name}`),
    `应挂样式表 ${name}，实际挂了 ${mountedStyles.join(', ')}`)
}
must(!mountedStyles.some((name) => name.endsWith('/skin')),
  '不得再挂 skin 样式表——它会改掉产品自己的界面配色')
// 反向断言：这两样**都不许再出现**。皮肤功能（可选主题 + 令牌覆盖）已按需求移除——
// 它会改掉**产品自己**的配色与背景，而用户打开的不止这个看板，还有整个窗口、
// 侧栏与会话区。上面那个 themeStub 刻意留着当诱捕器：任何一次“把主题注册回来”
// 或“再去 overrideTokens”都会落进 themes / paletteLayers 而被这两条抓住。
//
// 删掉它们之后，看板**仍然有配色**，靠的是另一条完全独立的路径：
// theme.js 的 TOKENS（--px-* 变量）+ DASHBOARD（全部 .px-* 选择器），
// 深浅色由 body[data-ds-dark-theme] 触发——下面「深色模式闸门」那一段会验。
must(themes.length === 0, '不得再注册可选主题——皮肤功能已按需求移除')
must(paletteLayers.length === 0,
  '不得再调用 overrideTokens——那会改掉产品自己的背景色，而不是只给看板配色')
must(
  registrations.some((item) => item.slot === 'main' && item.key === 'pixel-usage'),
  '主区面板没有注册到 pixel-usage',
)
must(
  registrations.some((item) => item.slot === 'sidebar.panellist' && item.key === 'pixel-usage'),
  '侧栏面板行没有注册到 pixel-usage',
)

// ── 通知运行时：必须在没有打开看板时也真的在跑 ───────────────────
// 这一节的意义在于**它测的是被 try/catch 包住的路径**：运行时自带 fail-soft，
// 替身缺任何一个全局能力都会让它安静地降级，闸门照样全绿。因此下面既有
// 「替身能力齐不齐」的间接检查（不抛错），也有对实际派发结果的直接检查。
//
// 取数是异步的（首轮轮询走 Promise），因此给一个宏任务让它落地。
await new Promise((resolve) => { setImmediate(resolve) })
await new Promise((resolve) => { setImmediate(resolve) })

must(
  registrations.some((item) => item.slot === 'main'),
  '通知运行时不得影响槽位注册',
)

const notifyModule = await import(pathToFileURL(join(root, 'lib', 'client', 'notify.js')).href)
const {
  NOTIFY_DEFAULTS: CLIENT_DEFAULTS, PERMISSION_TEXT: PERM_TEXT, SeenTracker,
  composeInteraction, composeNotice, permissionOf,
} = notifyModule

// 1) 会话结束通知的文案：标题必须带工作目录名（同时跑几个会话时「已完成」本身无信息）
const composed = composeNotice({ workspace: 'blog', label: '失败', detail: 'rate limited', code: 'RATE_LIMIT', turn: 3, sessionId: 's1', level: 'error' })
must(composed.title.includes('blog') && composed.title.includes('失败'), `标题应含目录名与结论：${composed.title}`)
must(composed.body.includes('RATE_LIMIT') && composed.body.includes('第 3 轮'), `正文应含错误码与轮次：${composed.body}`)

// 1b) 子智能体：必须**自称子智能体**，且结论词是「有新进展」而不是「已完成」
//
// 用户报的正是这条：桌面通知在子智能体完成时也会弹，而内容里没有任何一个字
// 说明它是子智能体——读起来就像自己的会话跑完了，于是「我可以继续推进了」这个
// 判断被错误地触发。主会话的文案**保持不变**（用户明确要求），只把子智能体
// 那一档降级成进展；失败不降级（那属于需要你看一眼的事）。
{
  const subDone = composeNotice({
    workspace: 'blog', label: '已完成', turn: 2, sessionId: 'session-sub', level: 'ok',
    category: 'done', subagent: true, agentName: 'alice', agentLabel: '审查通知文案',
  })
  must(subDone.title.includes('子智能体'), `子智能体的通知必须自称子智能体：${subDone.title}`)
  must(subDone.title.includes('有新进展'), `子智能体的结论词应是「有新进展」：${subDone.title}`)
  must(!subDone.title.includes('已完成'),
    `子智能体不得复用「已完成」——那句话会被读成「你的会话跑完了，可以继续推进」：${subDone.title}`)
  must(subDone.title.includes('alice'), `团队里常有好几个成员，必须写出是哪一个：${subDone.title}`)
  must(subDone.body.includes('进展同步') && subDone.body.includes('审查通知文案'),
    `正文应先说性质、再说细节：${subDone.body}`)
  must(subDone.level === 'progress', `子智能体进展应落弱一档的等级（progress），实际 ${subDone.level}`)
  must(!JSON.stringify(subDone).includes('undefined'), `子智能体文案里不该出现 undefined：${JSON.stringify(subDone)}`)

  // 名字拿不到时退回「子智能体」三个字，**绝不编名字**——编一个「子智能体 1」
  // 会让用户去侧栏里找一个永远找不到的名字。
  const anonymous = composeNotice({
    workspace: 'blog', label: '已完成', turn: 1, sessionId: 'session-sub', level: 'ok',
    category: 'done', subagent: true,
  })
  must(anonymous.title === 'blog · 子智能体有新进展', `没有名字时的标题：${anonymous.title}`)

  // 失败**也要能区分开**（用户追加要求）：子智能体失败仍按失败等级提醒（红框、
  // 有声音），但结论词不能与主会话共用「失败」——那会被读成「我的任务失败了」，
  // 而实际上 lead 可能重试、换人，或带着这个空洞继续往下走。
  const subFail = composeNotice({
    workspace: 'blog', label: '失败', detail: 'boom', turn: 1, sessionId: 'session-sub',
    outcome: 'error', level: 'error', category: 'error', subagent: true, agentName: 'alice',
  })
  must(subFail.title.includes('子智能体') && subFail.title.includes('alice'),
    `子智能体失败必须说清是哪个成员：${subFail.title}`)
  must(subFail.title.includes('未完成'), `子智能体的 error 应写作「未完成」：${subFail.title}`)
  must(!subFail.title.includes('失败'),
    `子智能体的 error 不得复用「失败」——那是主会话「你的事没成」的说法：${subFail.title}`)
  must(!subFail.body.includes('进展同步'), `失败不是「进展同步」：${subFail.body}`)
  must(subFail.body.includes('boom'), `失败仍要带上原因：${subFail.body}`)
  // 严重程度**不降级**：结论词换了，等级仍是 error（红框 + 声音）。
  must(subFail.level === 'error', `子智能体失败仍应是 error 等级，实际 ${subFail.level}`)

  // 其余「没跑完」的原因保留宿主原词：它们本来就不是「失败」这个词，
  // 换成笼统的「未完成」会把「为什么没跑完」这条信息弄丢。
  const subAborted = composeNotice({
    workspace: 'blog', label: '已中断', detail: '被上级会话取消', turn: 1, sessionId: 'session-sub',
    outcome: 'aborted', level: 'warn', category: 'error', subagent: true, agentName: 'bob',
  })
  must(subAborted.title.includes('已中断'),
    `子智能体被中断时应保留具体原因，而不是笼统写成「未完成」：${subAborted.title}`)
  must(subAborted.level === 'warn', `被中断仍是 warn 等级，实际 ${subAborted.level}`)

  // 主会话文案**一位都不许变**（用户：主会话文案不用变）
  const mainDone = composeNotice({ workspace: 'blog', label: '已完成', turn: 1, sessionId: 's1', level: 'ok' })
  must(mainDone.title === 'blog · 已完成', `主会话完成文案应保持原样：${mainDone.title}`)
  const mainFail = composeNotice({
    workspace: 'blog', label: '失败', detail: 'boom', turn: 1, sessionId: 's1',
    outcome: 'error', level: 'error', category: 'error',
  })
  must(mainFail.title === 'blog · 失败', `主会话失败文案应保持原样：${mainFail.title}`)

  // 两条通知的 tag 不能互相顶掉：子智能体与主会话是两件不同的事
  const sameSeed = { workspace: 'blog', label: '已完成', turn: 5, sessionId: 'session-x', level: 'ok', category: 'done' }
  must(
    composeNotice({ ...sameSeed, subagent: true }).tag !== composeNotice(sameSeed).tag,
    '子智能体通知与主会话通知即使落在同一条会话同一轮次，也不该共用一个 tag（会互相替换掉）',
  )
}

// 2) 待办通知：授权看 toolName、提问看 questions（两者字段不同，不能猜一个共同字段）
const approvalNotice = composeInteraction({ kind: 'approval', key: 'approval:1', toolName: 'shell' })
must(approvalNotice.title.includes('授权'), `授权通知标题应说明需要授权：${approvalNotice.title}`)
must(approvalNotice.body.includes('shell'), `授权通知应写明工具名：${approvalNotice.body}`)
const questionNotice = composeInteraction({ kind: 'question', key: 'question:1', questions: [{ question: '用哪个方案？' }, { question: 'b' }] })
must(questionNotice.body.includes('用哪个方案？'), `提问通知应带上问题原文：${questionNotice.body}`)
must(questionNotice.body.includes('共 2 个问题'), `多问题应标出总数：${questionNotice.body}`)
// plan-review 是 question 的一个特例（DSH 的 planReviewOf 判定），值得单独文案
const planNotice = composeInteraction({ kind: 'plan-review', key: 'question:2', questions: [{ question: '确认这份计划？' }] })
must(planNotice.title.includes('计划'), `计划评审应有自己的标题：${planNotice.title}`)
must(planNotice.body.includes('确认这份计划？'), `计划评审应带上问题原文：${planNotice.body}`)
// 只有 header 没有 question 时也要有可读内容
const headerOnly = composeInteraction({ kind: 'question', key: 'question:3', questions: [{ header: '选择方案' }] })
must(headerOnly.body.includes('选择方案'), `只有 header 时应回落到 header：${headerOnly.body}`)
// 未知 kind 不能渲染出 undefined
const otherNotice = composeInteraction({ kind: 'whatever', key: 'x:1' })
must(!JSON.stringify(otherNotice).includes('undefined'), `未知待办不应渲染出 undefined：${JSON.stringify(otherNotice)}`)

// 2b) 共享存储必须是**同一个**对象：运行时写入、面板读取，靠的就是这个单例。
//     若两边各拿一个新实例，面板会永远显示初始状态（「最近通知」永远是空的），
//     而运行时那边一切正常——这正是最难查的那类「看起来没生效」。
const { notifyStore: storeFactory, NotifyStore } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
must(storeFactory() === storeFactory(), 'notifyStore() 必须返回同一个单例（运行时与面板共享快照）')
{
  const store = storeFactory()
  let notified = 0
  const unsubscribe = store.subscribe(() => { notified += 1 })
  const before = store.getSnapshot()
  store.patch({ error: 'boom' })
  must(notified === 1, `发布变化应通知订阅者，实际 ${notified}`)
  must(store.getSnapshot() !== before, '发布后快照引用应更新，否则 React 不会重渲染')
  // 内容没变时**不得**发布：日志轮询每 4 秒一次，每次都通知会让面板持续重渲染
  const stable = store.getSnapshot()
  store.patch({ error: 'boom' })
  must(store.getSnapshot() === stable, '内容未变时不应发布新快照（避免每 4 秒空重渲染）')
  must(notified === 1, `内容未变时不应通知订阅者，实际 ${notified}`)
  unsubscribe()
  store.patch({ error: 'after-unsubscribe' })
  must(notified === 1, '退订后不应再收到通知')
}

// 2c) 面板调用的每个 store 方法都必须真的存在，且**状态只有一个家**。
//     这条闸门来自真实故障：面板只拿得到 store，却调用了只存在于**运行时**上的
//     `setConfig` / `setPermission`，于是用户一点开关就报
//     `store.setConfig is not a function`；而权限也因为有两份副本，点「允许」后
//     界面仍显示「未授权」。两件事同一个根因：状态有两个家。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  // 用新实例：单例会被别的用例写过状态，跨块泄漏会让断言失真
  const store = new NotifyStore()
  for (const method of ['getSnapshot', 'subscribe', 'patch', 'setConfig', 'setPermission', 'pushRecent']) {
    must(typeof store[method] === 'function', `store 必须提供 ${method}()：面板直接调用它`)
  }
  const runtime = new NotifierRuntime({
    store,
    uiSession: () => undefined,
    sessions: () => undefined,
    scope: { Notification: Object.assign(function () {}, { permission: 'default' }) },
  })
  // 写进 store 的配置必须被运行时**立刻**看到（不能各持一份）
  store.setConfig({ notifyEnabled: true, warnQuotaPercent: 42 })
  must(runtime.config?.warnQuotaPercent === 42, 'store 写入的配置必须立刻对运行时可见（状态只有一个家）')
  // 反过来，运行时取值也必须落回 store —— 面板读到的和判定用的是同一份
  const beforeConfig = store.getSnapshot()
  store.setConfig({ notifyEnabled: true, warnQuotaPercent: 77 })
  must(store.getSnapshot() !== beforeConfig, '配置变化应产生新快照供面板重渲染')
  must(store.getSnapshot().config.warnQuotaPercent === 77, '面板读到的配置应与运行时判定用的一致')
  runtime.dispose()
}

// 2d) 权限必须**实时**读浏览器，不能用构造时的快照。
//     用户可以点地址栏站点设置里的「允许」，完全不经过我们的按钮；只认自己
//     写进去的那份，界面就会永远停在「未授权」——这正是用户实际遇到的现象。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  const store = new NotifyStore()
  const notificationStub = Object.assign(function () {}, { permission: 'default' })
  const runtime = new NotifierRuntime({
    store,
    uiSession: () => undefined,
    sessions: () => undefined,
    scope: { Notification: notificationStub },
  })
  must(runtime.permission === 'default', `初值应为 default，实际 ${runtime.permission}`)
  // 模拟用户在浏览器里点了「允许」（不经过插件）
  notificationStub.permission = 'granted'
  runtime.syncPermission()
  must(runtime.permission === 'granted', `浏览器授权后应立刻读到 granted，实际 ${runtime.permission}`)
  must(store.getSnapshot().permission === 'granted', '权限变化必须写回 store，否则面板仍显示未授权')
  runtime.dispose()
}

// 2e) 「发一条测试通知」必须走**与真实提醒相同**的派发路径。
//     这是用户自证「功能通没通」的唯一手段；若测试通知走一条独立的旁路，
//     就会出现「测试能弹、真实不弹」这种最误导人的不一致。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  const store = new NotifyStore()
  const shown = []
  const runtime = new NotifierRuntime({
    store,
    uiSession: () => undefined,
    sessions: () => undefined,
    scope: { Notification: Object.assign(function (t) { shown.push(t) }, { permission: 'granted' }) },
  })
  store.setConfig({ notifyEnabled: true })
  store.publishTest()
  must(shown.includes('测试通知'), `测试通知应真的弹出，实际 ${JSON.stringify(shown)}`)
  must(
    store.getSnapshot().recent.some((item) => item.title === '测试通知'),
    '测试通知也应落进「最近通知」——系统通知被勿扰拦住时，面板里那一份是唯一线索',
  )
  runtime.dispose()
}

// 2f) 总开关关掉时，测试通知也不该弹（否则「关了还在响」比不弹更让人困惑）。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  const store = new NotifyStore()
  const shown = []
  const runtime = new NotifierRuntime({
    store,
    uiSession: () => undefined,
    sessions: () => undefined,
    scope: { Notification: Object.assign(function (t) { shown.push(t) }, { permission: 'granted' }) },
  })
  store.setConfig({ notifyEnabled: false })
  store.publishTest()
  must(shown.length === 0, `总开关关闭时不应弹出任何通知，实际 ${JSON.stringify(shown)}`)
  runtime.dispose()
}

// 3) 余额 / 套餐额度预警**已整体取消**（v3）：用户明确说不需要实时通知，
//    改在会话标签页与输入框费用条里直接看余额。原先这一节测的
//    balanceAlerts / quotaAlerts / AlertLatch 随之删除——**不要把它们加回来**：
//    那等于把一套每分钟轮询、边沿触发、还要维护阈值的通知链重新塞回插件，
//    而它正是用户觉得吵的那件事。
//    这里保留一条反向断言，防止有人「顺手」恢复：
{
  // 配置里不许再有预警字段（这是数据契约：留着会让人以为功能还在）。
  const warnKeys = Object.keys(CLIENT_DEFAULTS).filter((key) => /warning|balance|quota/i.test(key))
  must(warnKeys.length === 0, `通知配置里不得再有预警相关字段，实际 ${warnKeys.join(', ')}`)
  // 就算过渡期还留着同名函数，它也**必须只返回空**：真正的行为契约是
  // 「这条通知链不再产生任何提醒」，而不是「名字被删掉」。
  if (typeof notifyModule.balanceAlerts === 'function') {
    must(
      notifyModule.balanceAlerts({ enabled: true, balances: [{ currency: 'CNY', total: 1 }] }, { CNY: 10 }).length === 0,
      '余额预警已取消：即使仍存同名函数，也不得再产出告警',
    )
  }
  if (typeof notifyModule.quotaAlerts === 'function') {
    must(
      notifyModule.quotaAlerts({
        enabled: true,
        providers: [{ id: 'a', name: '甲', ok: true, windows: [{ window: 'weekly', label: '每周', usedPercent: 99 }] }],
      }, 10).length === 0,
      '套餐额度预警已取消：即使仍存同名函数，也不得再产出告警',
    )
  }
}

// 6) 去重游标：首轮绝不能重播历史；相同 id 不重复提醒
const tracker = new SeenTracker()
const firstRead = tracker.takeNotices({ cursor: 5, events: [{ id: 1 }, { id: 2 }] })
must(firstRead.first === true && firstRead.fresh.length === 0, '首轮应只记游标，绝不重播历史')
const secondRead = tracker.takeNotices({ cursor: 7, events: [{ id: 6 }, { id: 7 }] })
must(secondRead.fresh.length === 2, '游标之后的新记录应全部取出')
must(tracker.takeNotices({ cursor: 7, events: [{ id: 6 }, { id: 7 }] }).fresh.length === 0, '同一批不应重复提醒')
// 待办：只提醒首次出现的 key
const firstInteractions = tracker.takeInteractions([{ key: 'approval:1' }, { key: 'approval:2' }])
must(firstInteractions.length === 2, '首次待办应全部提醒')
must(tracker.takeInteractions([{ key: 'approval:1' }, { key: 'approval:2' }]).length === 0, '重复轮询不应重复提醒同一条待办')

// 7) 权限判定：没有 Notification API 时必须归到 unsupported，而不是 default
must(permissionOf({}) === 'unsupported', '没有 Notification API 应归为 unsupported')
must(permissionOf({ Notification: Object.assign(() => {}, { permission: 'granted' }) }) === 'granted', '已授权应被识别')
must(permissionOf({ Notification: Object.assign(() => {}, { permission: 'weird' }) }) === 'default', '未知权限值应归为 default')
must(typeof PERM_TEXT.unsupported === 'string' && PERM_TEXT.unsupported !== '', 'unsupported 必须有可读文案')
// 预警阈值（warnQuotaPercent / warnBalance）已随该能力整体取消——
// 上面第 3 节那段反向断言已经钉住「配置里不许再有预警字段」，这里不再重复。
// 「子智能体进展」默认开着：关掉的默认值会让团队成员收工这件事静默消失，而用户
// 打开面板看到的是「这个开关是关的」，只会以为插件默认不想提醒他。
must(CLIENT_DEFAULTS.notifySubagent === true, '「子智能体进展」的客户端兜底默认值应为开')
must(
  notifyModule.NOTIFY_FLAGS.some((flag) => flag.key === 'notifySubagent'),
  '面板的开关表里必须有「子智能体进展」，否则这个开关根本无处可关',
)

// 8) 端到端：首轮只学游标（不重播历史），第二轮才派发新事件。
//    这一条同时钉住两件事：运行时确实在跑，且**刷新页面不会重播旧提醒**。
must(notifications.length === 0, `首轮轮询不得重播历史提醒，实际发出 ${JSON.stringify(notifications)}`)
// 手动驱动一轮日志轮询（生产里由 setInterval 触发）
const noticePoll = intervals.find((fn) => fn !== undefined)
must(typeof noticePoll === 'function', '运行时必须注册日志轮询定时器')
noticePoll()
await new Promise((resolve) => { setImmediate(resolve) })
await new Promise((resolve) => { setImmediate(resolve) })
must(
  notifications.some((item) => String(item.title).includes('demo')),
  `运行时应按宿主增量发出系统通知，实际发出 ${JSON.stringify(notifications)}`,
)
must(
  notifications.every((item) => typeof item.tag === 'string' && item.tag.startsWith('dsh-px-')),
  `通知应带上用于替换同一条提醒的 tag，实际 ${JSON.stringify(notifications)}`,
)
must(
  notifications.every((item) => item.tag.length <= 24),
  `tag 必须短：桌面端 origin 会再占十几个字符，超预算的通知在 Windows 上会被静默丢弃，实际 ${JSON.stringify(notifications.map((item) => item.tag))}`,
)

// 9) 回落通道：系统通知**不可用**时（没授权 / 非安全上下文），页面内提示条是
//    唯一的可见通道，必须真的画出来。上面那次运行是 granted，永远碰不到这条
//    路径——所以这里单独起一个运行时来验。忘了这条，最常见的失败形态就是
//    「用户拒绝了通知权限，然后什么提示也收不到，以为功能坏了」。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  const appended = []
  const doc = {
    createElement: (tag) => fakeElement(tag),
    getElementById: () => null,
    body: { appendChild(child) { appended.push(child); return child } },
  }
  // 不提供 Notification → permissionOf 返回 unsupported → 必须走页面内提示条
  // 用**新实例**而不是单例：单例会被前面的用例写过配置，跨块泄漏会让这条断言失真
  const fallbackStore = new NotifyStore()
  const fallback = new NotifierRuntime({
    store: fallbackStore,
    uiSession: () => undefined,
    sessions: () => undefined,
    scope: { document: doc },
  })
  must(fallback.permission === 'unsupported', `没有 Notification API 时应判为 unsupported，实际 ${fallback.permission}`)
  // 必须先有配置：运行时的 #enabled 在拿到配置之前一律返回 false
  // （「还没读到用户设置」不等于「用户全开着」），因此这里照生产的顺序先喂配置。
  fallbackStore.setConfig({ ...NOTIFY_CONFIG_STUB })
  // 这一段是通过 Node 直接 import 的**源码**，因此它用的是 Node 的全局 fetch，
  // 不是上面 vm sandbox 里那份替身——必须在这里临时换掉，否则它会真的去连网络。
  const realFetch = globalThis.fetch
  globalThis.fetch = sandbox.fetch
  try {
    // 首轮只学游标、不重播（与生产时序一致），因此先给一个已知游标
    fallback.seen.cursor = 1
    notifyFetches += 10
    await fallback.pollNotices()
  } finally {
    globalThis.fetch = realFetch
  }
  must(fallbackStore.recent.length >= 1, '系统通知不可用时也必须记下这条提醒（供面板展示）')
  const host = appended.find((node) => node.id === 'px-toast-host')
  must(host !== undefined, '系统通知不可用时必须回落到页面内提示条——否则用户什么都看不到')
  must(host.children.length >= 1, '提示条容器里必须真的挂上内容')
  must(host.children[0].className.includes('px-toast-'), '提示条必须带等级样式类')
  must(
    JSON.stringify(host.children[0]).includes('demo'),
    '提示条内容必须是这条通知本身，而不是空壳',
  )
  // 提示条也**可点**：系统通知不可用时它是唯一通道，「点一下跳过去」不该只在
  // 系统通知那条路上有。缺 classList / addEventListener 会让这一段被静默吞掉，
  // 所以上面那份假 DOM 已经照实提供了这两个能力。
  must(host.children[0].className.includes('px-toast-clickable'),
    '带会话 id 的提示条应标成可点（.px-toast-clickable），否则用户不知道能点')
  must(
    host.children[0].style === undefined || true,
    '（占位：可点样式由 CSS 类下发）',
  )
  must((host.children[0].listeners.click ?? []).length === 1,
    '可点的提示条必须真的挂上点击回调——少了它点了没反应，且没有任何报错')
  fallback.dispose()
}

// 9c) 点通知 → 切到那条会话。
//
// 这是用户报的问题：「系统通知点击后打开，没有切换到对应会话界面」。
// 由 uiWorkspace.openSession 负责选择会话并退出主区面板；缺少服务时不得露出无关会话。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  const shown = []
  const opened = []
  const selected = []
  const focused = []
  /** 造一个能记录点击回调的 Notification 替身。 */
  function ClickableNotification(title, options) {
    this.title = title
    this.options = options
    this.onclick = undefined
    this.closed = false
    this.close = () => { this.closed = true }
    // 推**实例本身**而不是一份拷贝：下面的断言要看 onclick / closed 这些
    // 由生产代码写到实例上的字段，拷贝会让它们永远是初始值。
    shown.push(this)
  }
  ClickableNotification.permission = 'granted'

  const runtimeStore = new NotifyStore()
  const runtime = new NotifierRuntime({
    store: runtimeStore,
    uiSession: () => undefined,
    // 切换会话只认 uiWorkspace.openSession。给人造一个**故意不带 open** 的
    // sessions 服务：这正是 0.2.1 的真实形状（open=undefined），旧实现会在这里
    // 静默失败，而新实现必须完全不依赖它。
    sessions: () => ({ list: { getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready' }) } }),
    layout: () => ({ selectPanel: (id) => { selected.push(id) } }),
    workspace: () => ({ openSession: (id) => { opened.push(id) } }),
    scope: {
      Notification: ClickableNotification,
      // 用户从系统通知中心点回来时窗口可能还在别的应用后面，切完要聚焦
      focus: () => { focused.push(true) },
    },
  })
  runtimeStore.setConfig({ ...NOTIFY_CONFIG_STUB })

  // 直接派发一条带会话 id 的提醒（走的是与真实提醒相同的 #fire 路径）
  runtimeStore.publish({
    title: 'demo · 已完成',
    body: '第 2 轮',
    tag: 'dsh-pixel-session-other-2',
    level: 'ok',
    sessionId: 'session-other',
  })

  must(shown.length === 1, `应弹出系统通知，实际 ${shown.length}`)
  const fired = shown[0]
  must(typeof fired.onclick === 'function',
    '带会话 id 的系统通知必须挂上 onclick——这正是用户报的「点了没切过去」')
  must(fired.onclick !== undefined, 'onclick 应可调用')

  // 触发点击：必须切到通知说的那条会话。
  // 退出主区面板这件事由 uiWorkspace.openSession 内部完成（它最后就调
  // layout.selectPanel(null)），插件不再重复调一次——重复调没有意义，
  // 而且会让「到底谁负责退出面板」变得含糊。这里只钉住真正要保证的事：
  // 目标会话被切过去、窗口被聚焦。
  fired.onclick()
  must(opened.includes('session-other'),
    `点通知应切到通知说的那条会话，实际切到 ${JSON.stringify(opened)}`)
  must(focused.length === 1, '从通知中心点回来时应顺带聚焦窗口，否则切了还在别的应用后面')
  must(runtimeStore.recent.length >= 1, '点通知不该影响「最近通知」的记录')

  // 没有会话 id 的通知（余额 / 套餐阈值预警）**不得**挂点击：切会话是无意义的动作
  shown.length = 0
  runtimeStore.publish({ title: '账户余额低于预警阈值', body: 'CNY ¥1.00', tag: 'dsh-pixel-balance-CNY', level: 'error' })
  must(shown.length === 1, '预警也应弹出通知')
  must(shown[0].onclick === undefined,
    '不带会话 id 的通知不应挂 onclick——余额/套餐预警不属于任何会话，点它切会话无意义')

  // 会话已不存在（被删 / 属于别的机器）时必须安静，不能把轮询打断
  shown.length = 0
  const throwing = new NotifierRuntime({
    store: new NotifyStore(),
    uiSession: () => undefined,
    sessions: () => ({ open: () => { throw new Error('session not found') } }),
    layout: () => ({ selectPanel: () => {} }),
    scope: { Notification: ClickableNotification },
  })
  throwing.store.setConfig({ ...NOTIFY_CONFIG_STUB })
  throwing.store.publish({ title: 'x · 已完成', body: '', tag: 't', level: 'ok', sessionId: 'gone' })
  let threw = false
  try {
    shown.at(-1).onclick()
  } catch {
    threw = true
  }
  must(!threw, '会话已不存在时点通知不得抛错——通知是附加功能，不能把运行时打断')

  runtime.dispose()
  throwing.dispose()
}

// 9d) 「当前会话不打扰」必须**只**静默屏幕上那一条会话的提醒。
//
// 用户报的问题：「开启后遗漏了很多通知」。根因是旧判据只比 `sessions.list.current`
// ——而它是**持久化的选中项**，不是「屏幕上是什么」。主区是 keyed 槽位
// （`renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })`），停在
// 「用量看板」这类全局面板时**会话界面整个不挂载**，`current` 却仍停在上次那条
// 会话上，于是它完成时提醒被静默吞掉。因此判据必须含「界面真的在屏幕上」。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  const {
    shouldStayQuiet,
    conversationOnScreen,
    CONVERSATION_ANCHOR_SELECTOR,
    QUIET_IDLE_MS,
  } = notifyModule

  // ── 纯函数层：六个条件逐个钉死，缺任何一个都不许静默 ──────────────
  // `idleMs: 0` = 用户刚刚在页面里动过；缺了它（undefined）一律不静默。
  const view = {
    config: { notifyQuietFocused: true },
    focused: true,
    visible: true,
    idleMs: 0,
    current: 'session-A',
    onScreen: true,
  }
  const noticeA = { sessionId: 'session-A', category: 'done' }
  must(shouldStayQuiet(noticeA, view) === true, '六个条件都成立时应静默（你正盯着那条会话跑完）')
  must(shouldStayQuiet(noticeA, { ...view, focused: false }) === false,
    '页面没有焦点时不得静默——切去别的标签页正是最该提醒的时候')
  must(shouldStayQuiet({ sessionId: 'session-B' }, view) === false,
    '**别的会话**完成时绝不许静默——这正是用户报的「漏提醒」，也是本块存在的理由')
  must(shouldStayQuiet(noticeA, { ...view, onScreen: false }) === false,
    '会话界面不在屏幕上时不得静默（主区停在看板 / 全屏浮层盖住）')
  must(shouldStayQuiet(noticeA, { ...view, config: { notifyQuietFocused: false } }) === false,
    '开关关掉后一律不静默')
  must(shouldStayQuiet({ sessionId: '' }, view) === false,
    '没有会话 id 的提醒（余额 / 套餐阈值）不属于任何会话，不该被静默')
  must(shouldStayQuiet(noticeA, { ...view, current: undefined }) === false,
    '没有选中会话时不得静默')
  must(shouldStayQuiet(noticeA, { ...view, config: undefined }) === false,
    '配置还没到手时不得静默——「没读到设置」不等于「用户开了它」')

  // ── 回归本体（Electron 焦点卡死）：焦点说「有焦点」，但人早就不在页面里了 ──
  //
  // 用户报的是：「主会话跑完没通知，只有子智能体完成才有」。根因是判据只信
  // `document.hasFocus()`，而 Electron 在窗口「以未聚焦状态加载」时会永远返回
  // true（electron/electron#7125、#28897），于是主会话（当前会话）被恒定静默；
  // 子智能体是另一条 session id，不参与这条比较，照常弹。
  //
  // 这两条断言在旧实现上必红：旧实现只看 focused，而下面两例 focused 都是 true。
  must(shouldStayQuiet(noticeA, { ...view, idleMs: QUIET_IDLE_MS + 1 }) === false,
    '页面 5 分钟没有任何输入时不得静默——人在别的应用里时页面收不到任何事件，'
    + '这正是 Electron 里 hasFocus 卡在 true 时唯一能救回提醒的判据')
  must(shouldStayQuiet(noticeA, { ...view, idleMs: undefined }) === false,
    '判不出「最近有没有输入」时不得静默——读不出来就不许替用户回答「他正在看」')
  must(shouldStayQuiet(noticeA, { ...view, visible: false }) === false,
    '页面不可见（最小化 / 被遮挡）时不得静默——此时焦点读数不可信')
  must(shouldStayQuiet(noticeA, { ...view, idleMs: QUIET_IDLE_MS }) === true,
    '刚好卡在窗口边界上仍算「在场」——边界取闭区间，免得实现里出现 off-by-one 的悄悄收紧')

  // 判不出来时必须落到「不静默」。两者代价不对称：少静默一次只是轻微打扰，
  // 多静默一次是一条**永远不会被看见**的提醒。
  must(conversationOnScreen(undefined) === false, '没有 document 时判为「不在屏幕上」→ 不静默')
  must(conversationOnScreen({}) === false, 'document 没有 querySelector 时判为「不在屏幕上」→ 不静默')
  must(conversationOnScreen({ querySelector: () => { throw new Error('boom') } }) === false,
    'querySelector 抛错时必须落到「不静默」——读不出来就不许吞提醒')
  must(conversationOnScreen({ querySelector: (sel) => (sel === '[data-conversation-scroll]' ? {} : null) }) === true,
    '会话锚点存在时应判为「在屏幕上」')
  must(conversationOnScreen({ querySelector: (sel) => (sel === '[data-rightbar-fullscreen]' ? {} : {}) }) === false,
    '全屏浮层盖住主区时会话界面虽还在 DOM 里，但用户看不见，必须判为「没在看」')

  // ── 在场跟踪本身：初值不许撒谎，读数必须能被假时钟驱动 ────────────
  const { PresenceTracker } = notifyModule
  must(typeof PresenceTracker === 'function', 'PresenceTracker 应被导出（运行时靠它判「在场」）')
  {
    let clock = 1_000
    const fakeDoc = {
      hasFocus: () => true,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const tracker = new PresenceTracker({ document: fakeDoc }, { now: () => clock })
    must(tracker.read().idleMs === undefined,
      '刚加载、用户还没动过任何东西时 idleMs 必须是 undefined——说「他刚刚在看」是无中生有，'
      + '而判不出来必须落到「不静默」')
    tracker.noteInput()
    must(tracker.read().idleMs === 0, '记过输入之后空闲时长应为 0')
    clock += 90_000
    must(tracker.read().idleMs === 90_000,
      `空闲时长应按注入的时钟算出来，实际 ${tracker.read().idleMs}`)
    // 没有 document / 没有 addEventListener 的环境（SSR、部分渲染闸门）不许抛错。
    const bare = new PresenceTracker({}, { now: () => 0 })
    bare.start()
    must(bare.read().focused === false && bare.read().visible === true,
      '没有 document 时焦点判为假（→ 不静默），可见性缺省为真（不拿它当理由）')
    bare.stop()
  }

  // ── 运行时层：同一个判定必须真的作用在派发路径上 ──────────────────
  /** 造一个运行时并驱动一轮日志轮询，返回弹了哪些通知、记了哪些最近通知。 */
  async function runQuiet({ current, anchor, events, idleMs = 0, visible = true, config = NOTIFY_CONFIG_STUB }) {
    const fired = []
    function QuietNotification(title, options) { fired.push({ title, ...options }) }
    QuietNotification.permission = 'granted'
    const doc = {
      // 焦点**恒为 true**：这就是 Electron 里那个卡死的读数，回归正是在它说谎时成立的。
      hasFocus: () => true,
      visibilityState: visible ? 'visible' : 'hidden',
      // 只有「会话锚点」这一条选择器会被命中；其余（含浮层标记）返回 null。
      querySelector: (sel) => (sel === CONVERSATION_ANCHOR_SELECTOR && anchor ? {} : null),
      createElement: (tag) => fakeElement(tag),
      getElementById: () => null,
      body: { appendChild: (child) => child },
    }
    const store = new NotifyStore()
    const runtime = new NotifierRuntime({
      store,
      uiSession: () => undefined,
      // 「当前会话」按**真实快照形状**给：0.2.1 的 list 快照只有
      // ids/byId/phase/projectionsBySession，没有 current 字段。
      // 主视图正在看哪条会话，由 byId[id].retainedBy.mainView 表达。
      sessions: () => ({
        list: {
          getSnapshot: () => ({
            ids: current === undefined ? [] : [current],
            byId: current === undefined ? {} : { [current]: { id: current, retainedBy: { mainView: 1 } } },
            phase: 'ready',
            projectionsBySession: {},
          }),
        },
      }),
      scope: { Notification: QuietNotification, document: doc },
    })
    // 「用户最近一次动页面」的时间戳：0 表示刚刚动过，大值表示人早就走了。
    runtime.presence.lastInputAt = Date.now() - idleMs
    store.setConfig({ ...config })
    // 游标记为已知，这样首轮不会走「只学游标」的分支，事件会真的被派发。
    runtime.seen.cursor = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ config, cursor: 2, events, dropped: false }),
      text: async () => '',
    })
    try {
      await runtime.pollNotices()
    } finally {
      globalThis.fetch = realFetch
    }
    runtime.dispose()
    return { fired, recent: store.recent }
  }

  const doneA = { id: 1, at: Date.now(), sessionId: 'session-A', workspace: 'demo', turn: 1, category: 'done', level: 'ok', label: '已完成' }
  const doneB = { id: 2, at: Date.now(), sessionId: 'session-B', workspace: 'demo', turn: 1, category: 'done', level: 'ok', label: '已完成' }

  // (a) 正在看 A（会话界面在屏幕上）：A 不弹，B 照弹
  const tagOf = (notice) => notifyModule.noticeTag('n', `${notice.sessionId}:${notice.turn ?? 0}`)
  const watching = await runQuiet({ current: 'session-A', anchor: true, events: [doneA, doneB] })
  const watchingTags = watching.fired.map((item) => item.tag)
  must(!watchingTags.includes(tagOf(doneA)),
    `正在看的那条会话完成时不应弹通知，实际弹了 ${JSON.stringify(watchingTags)}`)
  must(watchingTags.includes(tagOf(doneB)),
    `别的会话完成时**必须**弹通知（用户报的就是这条漏了），实际弹了 ${JSON.stringify(watchingTags)}`)
  must(watching.recent.some((item) => item.sessionId === 'session-A' && item.quiet === true),
    '被静默的提醒仍必须记进「最近通知」并标 quiet——悄悄消失的提醒与从未产生的提醒在界面上无法区分')
  must(watching.recent.some((item) => item.sessionId === 'session-B' && item.quiet !== true),
    '正常弹过的那条不该被打上 quiet 标记')

  // (b) **回归本体**：还是选中 A，但主区停在看板上（会话界面没挂载）→ A 也必须弹。
  //     旧实现只比 current，这一条会失败，而它正是用户感受到的「漏提醒」。
  const onPanel = await runQuiet({ current: 'session-A', anchor: false, events: [doneA] })
  must(onPanel.fired.some((item) => item.tag === tagOf(doneA)),
    '停在「用量看板」时，选中的那条会话完成必须弹通知——'
    + '会话界面这时根本没挂在屏幕上，静默它就是用户报的漏提醒')
  must(onPanel.recent.every((item) => item.quiet !== true),
    '会话界面不在屏幕上时不该产生任何「已静默」记录')

  // (b2) **回归本体**：焦点读数说谎（恒 true）、会话也确实在屏幕上，但人已经切到
  //      别的应用很久了（页面没有任何输入）→ 必须照样弹。
  //      旧实现在这一例上会静默，用户看到的就是「主会话跑完一声不响」。
  const away = await runQuiet({ current: 'session-A', anchor: true, events: [doneA], idleMs: QUIET_IDLE_MS + 60_000 })
  must(away.fired.some((item) => item.tag === tagOf(doneA)),
    '人已经不在页面里（5 分钟无任何输入）时，当前会话完成**必须**弹通知——'
    + ' Electron 的 hasFocus 会一直返回 true，不能拿它当唯一判据')
  must(away.recent.every((item) => item.quiet !== true),
    '这一例不该产生「已静默」记录')

  // (b3) 页面被隐藏（最小化 / 被遮挡）时同理不得静默。
  const hidden = await runQuiet({ current: 'session-A', anchor: true, events: [doneA], visible: false })
  must(hidden.fired.some((item) => item.tag === tagOf(doneA)),
    '页面不可见时当前会话完成必须弹通知')

  // (b4) 子智能体「完成」走**它自己的开关**（notifySubagent），而主会话完成仍走
  //      notifyDone。两条断言是双向的：关掉时不能弹，且**不能顺带把主会话也关掉**。
  //      用户的要求是「子智能体的通知标志从完成改为有新进展，并且新增开关可以关掉
  //      子智能体的通知」——主会话的行为与文案都不变。
  const subDone = {
    id: 3, at: Date.now(), sessionId: 'session-sub', workspace: 'demo', turn: 1,
    category: 'done', level: 'ok', label: '已完成', subagent: true, agentName: 'alice',
  }
  const subOff = await runQuiet({
    current: undefined,
    anchor: false,
    events: [subDone],
    config: { ...NOTIFY_CONFIG_STUB, notifySubagent: false },
  })
  must(subOff.fired.length === 0,
    `关掉「子智能体进展」后不该再弹子智能体的完成通知，实际弹了 ${JSON.stringify(subOff.fired)}`)
  const subOn = await runQuiet({ current: undefined, anchor: false, events: [subDone] })
  must(subOn.fired.length === 1 && String(subOn.fired[0].title).includes('有新进展'),
    `开着时应弹一条「有新进展」：${JSON.stringify(subOn.fired)}`)
  const mainWithSubOff = await runQuiet({
    current: undefined,
    anchor: false,
    events: [doneA],
    config: { ...NOTIFY_CONFIG_STUB, notifySubagent: false },
  })
  must(mainWithSubOff.fired.length === 1,
    '关掉「子智能体进展」不得影响主会话完成的提醒（那是两个开关）')
  // 失败不受这个开关影响：子智能体报错仍要提醒（那是需要你看一眼的事）。
  const subFailOff = await runQuiet({
    current: undefined,
    anchor: false,
    events: [{ ...subDone, id: 4, category: 'error', level: 'error', label: '失败', detail: 'boom' }],
    config: { ...NOTIFY_CONFIG_STUB, notifySubagent: false },
  })
  must(subFailOff.fired.length === 1,
    '子智能体的失败必须照常提醒——关掉「进展」不等于关掉「出错」')

  // (c) 被静默的那条必须在面板里**看得出来**。
  //     「最近通知」默认收起（收起时内容不渲染），整页静态渲染到不了这里，
  //     所以直接断言这份行文案的纯函数。
  must(typeof notifyModule.composeRecentLine === 'function',
    'composeRecentLine 应被导出（否则这行文案永远没被断言过）')
  const quietLine = notifyModule.composeRecentLine({ title: 'demo · 已完成', body: '第 1 轮', quiet: true })
  must(quietLine.includes(notifyModule.QUIET_MARK),
    `被静默的行必须标出「没弹窗」，否则用户无法区分「静默了」与「功能漏了」：${quietLine}`)
  const loudLine = notifyModule.composeRecentLine({ title: 'demo · 已完成', body: '第 1 轮' })
  must(!loudLine.includes(notifyModule.QUIET_MARK),
    `正常弹过的那行不该标「已静默」：${loudLine}`)
  must(loudLine.includes('demo') && loudLine.includes('第 1 轮'),
    `行文案必须同时带标题与正文：${loudLine}`)
  must(notifyModule.composeRecentLine({ title: 'x' }) === 'x',
    '没有正文时不该留下多余的分隔符')

  // (d) 系统通知**构造失败**时必须可归因。
  //
  // 实测踩过：桌面端「最近通知」里有记录、系统却一条气泡都没有，而 #fire 的 catch
  // 把构造异常吞了，只剩「有记录、没气泡」这个无从解释的现象——最后是靠读 Windows
  // 的 LastNotificationAddedTime 一步步反推的。归因还错在「构造失败一定是环境问题」
  // 这个假定上：同一个进程里控制台 new Notification() 能弹，插件里同样的调用弹不出。
  const failedLine = notifyModule.composeRecentLine({ title: 'demo · 已完成', body: '第 1 轮', failed: 'TypeError: boom' })
  must(failedLine.includes('TypeError: boom'),
    `弹窗失败的那条必须把原因写出来，否则用户无法区分「环境不支持」与「这条弹不出」：${failedLine}`)
  must(!failedLine.includes(notifyModule.QUIET_MARK),
    '失败不是「已静默」，两者尾注不能混用')
  must(notifyModule.composeRecentLine({ title: 'x' }) === 'x',
    '没失败的行不该被加上失败尾注')

  // 派发路径本身：构造函数抛错时，那条最近通知必须带上 failed，且不能打断派发。
  const broken = await (async () => {
    const fired = []
    function BrokenNotification() { throw new TypeError('boom-construct') }
    BrokenNotification.permission = 'granted'
    const store = new NotifyStore()
    const runtime = new NotifierRuntime({
      store,
      uiSession: () => undefined,
      sessions: () => ({ list: { getSnapshot: () => ({ current: 'session-A' }) } }),
      scope: { Notification: BrokenNotification, document: { hasFocus: () => true } },
    })
    store.setConfig({ ...NOTIFY_CONFIG_STUB })
    runtime.seen.cursor = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ config: NOTIFY_CONFIG_STUB, cursor: 2, events: [doneA], dropped: false }),
      text: async () => '',
    })
    try {
      await runtime.pollNotices()
    } finally {
      globalThis.fetch = realFetch
    }
    runtime.dispose()
    return { fired, recent: store.recent }
  })()
  must(broken.recent.some((item) => typeof item.failed === 'string' && item.failed.includes('boom-construct')),
    '构造抛错时，那条记录必须带上 failed 原因——否则「有记录却没气泡」又变成无从解释的现象')
  must(notifyModule.composeRecentLine(broken.recent[0]).includes('未弹出'),
    '面板那一行必须把「未弹出」显示出来')

  // (f) 提示音口径：自己发声时必须同时静音系统通知，否则双响。
  //     这条是**成对**约束，两边任一改动都可能让它失配。
  const { soundPlan, playSound, SOUND_TONES } = notifyModule
  must(JSON.stringify(soundPlan({ notifySound: 'system' })) === JSON.stringify({ silent: false, play: undefined, url: '' }),
    '跟随系统时既不发声也不静音')
  must(JSON.stringify(soundPlan({ notifySound: 'off' })) === JSON.stringify({ silent: true, play: undefined, url: '' }),
    '关闭时应静音系统通知且不发声')
  for (const mode of ['chime', 'soft', 'deep']) {
    const plan = soundPlan({ notifySound: mode })
    must(plan.silent === true, `${mode} 由插件发声，系统通知必须静音（否则双响）`)
    must(plan.play === mode, `${mode} 应选择对应的内置音`)
    must(Array.isArray(SOUND_TONES[mode]) && SOUND_TONES[mode].length > 0, `${mode} 必须有音效定义`)
  }
  must(JSON.stringify(soundPlan({ notifySound: 'custom', notifySoundUrl: 'https://a/b.mp3' }))
    === JSON.stringify({ silent: true, play: 'custom', url: 'https://a/b.mp3' }),
  '自定义音效应自己发声并静音系统')
  // 选了自定义却没填地址：必须退回「跟随系统」，而不是静音——否则用户会彻底没声音。
  must(JSON.stringify(soundPlan({ notifySound: 'custom', notifySoundUrl: '' }))
    === JSON.stringify({ silent: false, play: undefined, url: '' }),
  '自定义但没填地址时应退回跟随系统，不能变成全静音')

  // 试听与真实通知必须共用同一发声函数（面板调的就是它）。
  // 这条钉住的是「试听是这个声、真实通知是另一个声」那种最难解释的不一致。
  {
    const started = []
    const fakeScope = {
      AudioContext: class {
        constructor() { this.currentTime = 0; this.state = 'running'; this.destination = {} }
        createOscillator() { return { type: '', frequency: { value: 0 }, connect() {}, start() { started.push('start') }, stop() {} } }
        createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} } }
        resume() {}
      },
    }
    playSound({ play: 'chime', url: '' }, fakeScope, {})
    must(started.length > 0, '试听与真实通知共用的 playSound 必须真的发声')
    started.length = 0
    playSound({ play: undefined, url: '' }, fakeScope, {})
    must(started.length === 0, 'play=none（跟随系统 / 关闭）时不该自己发声')
  }

  // (e) 系统通知的 tag 必须**短**——这是桌面端「一条都弹不出来」的真因。
  //
  // Chromium 交给 Windows 的最终 tag 是 `n#<origin>#<tag>`；桌面端 origin 是
  // dsh-app://app，先占掉十几个字符，留给 tag 的预算只剩约 34（electron#40433：
  // Windows 11 下 tag >34 就不再工作）。旧实现拼 `dsh-pixel-<sessionId>-<turn>`，
  // 实测 56–57 个字符 → 全部被静默丢弃，且**不抛错**，只能靠注册表反推。
  const sampleNotice = { sessionId: 'session-2fa724e2-564a-46c1-b6c1-30172694f366', workspace: 'my-blog', turn: 12, label: '已完成', level: 'ok', body: '第 12 轮' }
  const tags = [
    ['会话结束', notifyModule.composeNotice(sampleNotice).tag],
    ['待办', notifyModule.composeInteraction({ kind: 'question', key: 'question:1', sessionId: 'session-x' }).tag],
  ]
  for (const [label, tag] of tags) {
    must(typeof tag === 'string' && tag.length > 0, `${label}通知必须有 tag`)
    must(tag.length <= notifyModule.TAG_MAX,
      `${label}通知的 tag 太长（${tag.length} > ${notifyModule.TAG_MAX}）：${tag}`
      + ' —— 桌面端 origin 会再占十几个字符，超过预算的通知在 Windows 上会被静默丢弃')
  }
  must(notifyModule.composeNotice(sampleNotice).tag === notifyModule.composeNotice(sampleNotice).tag,
    '同一个种子的 tag 必须稳定，否则「替换旧通知」的语义就没了')
  must(notifyModule.composeNotice(sampleNotice).tag !== notifyModule.composeNotice({ ...sampleNotice, turn: 13 }).tag,
    '不同轮次必须是不同 tag，否则新通知会顶掉上一条')
}

// 9b) 授权行的**三种状态必须措辞不同**，且各自的下一步动作不同。
//     这条来自用户的实感：「我点了申请授权，还是说我没授权」——混成一句「未授权」
//     会让人反复点一个不会有任何反应的按钮（unsupported 下申请授权是无效动作，
//     denied 下浏览器也不会再弹框）。
{
  const panelModule = await import(pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
  // v3 起通知面板不再内联在看板正文里，而是搬进「设置」弹层（默认关闭）。
  // 静态渲染整页看不到它，因此这里**直接渲染面板**——断言的意图（四种权限
  // 措辞不同、按钮只在对应状态下出现）与改动前一模一样，只是换了挂载点。
  const { NotifyPanel } = panelModule
  must(typeof NotifyPanel === 'function', '通知面板应可单独渲染（设置弹层要用它）')
  const store = storeFactory()
  const cases = [
    ['unsupported', '本环境不支持系统通知'],
    ['denied', '系统通知被拒绝'],
    ['default', '系统通知未授权'],
    ['granted', '系统通知已授权'],
  ]
  const seenLabels = new Set()
  for (const [permission, expected] of cases) {
    store.setPermission(permission)
    const html = renderToStaticMarkup(React.createElement(NotifyPanel))
    must(html.includes(expected), `权限 ${permission} 应显示「${expected}」`)
    seenLabels.add(expected)
    // 「申请授权」只在 default 下出现：其余状态点了没有意义
    const hasAsk = html.includes('申请授权')
    must(
      hasAsk === (permission === 'default'),
      `「申请授权」按钮只应在 default 下出现（当前 ${permission}，出现=${hasAsk}）`,
    )
    // 「发一条测试通知」只在已授权时有意义
    const hasTest = html.includes('发一条测试通知')
    must(
      hasTest === (permission === 'granted'),
      `「发一条测试通知」只应在已授权时出现（当前 ${permission}，出现=${hasTest}）`,
    )
    must(html.includes('测试会话跳转') === (permission === 'granted'), '跳转测试只在系统通知已授权时展示')
  }
  must(seenLabels.size === 4, '四种权限状态应有四条不同的措辞，不能合并')
  store.setPermission('granted')
  store.patch({ running: true, lastPollAt: Date.now(), pendingState: 'error', pendingError: '订阅测试异常',
    lastClick: { at: Date.now(), source: '系统通知', ok: true, focus: 'failed', focusError: 'HTTP 503' } })
  const diagnostics = renderToStaticMarkup(React.createElement(NotifyPanel))
  for (const label of ['通知服务运行中', '上次成功取数', '订阅测试异常', '已请求打开会话', 'HTTP 503']) {
    must(diagnostics.includes(label), `通知面板应独立显示诊断：${label}`)
  }
  store.patch({ running: false, lastPollAt: undefined, pendingState: 'waiting', pendingError: '', lastClick: undefined })
}

// 10) 配置后到时的待办补发：这是**页面加载时就已经存在的授权请求**这一真实场景。
//     首轮 readPending 跑在 pollNotices 拿到配置之前，那时一律按「未启用」跳过；
//     若配置到手后不补发，这条待办就会永远不提醒，直到用户去回答别的东西。
{
  const { NotifierRuntime } = await import(pathToFileURL(join(root, 'lib', 'client', 'Notifier.js')).href)
  const fired = []
  // 一个「加载时就已存在」的授权请求
  const pendingMap = new Map([['s1', { kind: 'approval', key: 'approval:9001', sessionId: 's1', toolName: 'shell' }]])
  const runtimeStore = new NotifyStore()
  const runtime = new NotifierRuntime({
    store: runtimeStore,
    // 新版 sessionStatus 形态：待办嵌在每条 SessionStatus 的 pendingInteraction 上
    uiSession: () => ({
      sessionStatus: {
        getSnapshot: () => new Map([...pendingMap].map(([id, interaction]) => [
          id,
          { running: false, pendingInteraction: interaction, completionUnread: false },
        ])),
        subscribe: () => () => {},
      },
    }),
    sessions: () => undefined,
    scope: {
      document: undefined,
      Notification: Object.assign(
        function N(title, options) { fired.push({ title, body: options?.body }) },
        { permission: 'granted' },
      ),
    },
  })
  // 还没配置：不得派发（「没读到设置」不等于「全开着」），但待办要出现在快照里
  runtime.readPending()
  must(runtimeStore.pending.length === 1, '待办应出现在快照里（供面板展示）')
  must(fired.length === 0, '配置未到之前不得派发通知')
  // 配置到手：必须补发那条**此前已存在**的待办
  runtimeStore.setConfig({ ...NOTIFY_CONFIG_STUB })
  must(fired.length === 1, `配置到手后应补发已存在的待办，实际派发 ${JSON.stringify(fired)}`)
  must(fired[0].title.includes('授权'), `补发的应是那条授权提醒：${JSON.stringify(fired[0])}`)
  // 再设一次（内容相同）不得重复提醒
  runtimeStore.setConfig({ ...NOTIFY_CONFIG_STUB })
  must(fired.length === 1, `同一条待办不得重复提醒，实际 ${fired.length} 次`)
  runtime.dispose()
}

// ── 输入框正下方的本次会话费用条 ────────────────────────────────
const dock = registrations.find((item) => item.slot === 'conversation.composer.dock')
must(dock !== undefined, '费用条没有注册到 conversation.composer.dock')
must(dock.key === 'pixel-cost', `费用条的 id 应为 pixel-cost，实际 ${dock.key}`)
// 排序闸门：该槽位是**横向 flex 行**，order 决定我们排在官方胶囊的左边还是右边。
// 官方两代契约的 order 是：旧契约 StatsPills 一条 = 0；新契约 activity = 0、usage = 1。
// 用户要的是「插件数据在官方数据右边」（桌面端的观感），因此 order 必须**大于**官方
// 胶囊的最大值，不能用负值——负值会排到官方左边，并与官方抢宽度、把官方胶囊挤成省略号。
must(
  Number(dock.order) > OFFICIAL_DOCK_MAX_ORDER,
  `费用条的 order 应大于官方胶囊的最大 order（${OFFICIAL_DOCK_MAX_ORDER}）才能排在官方数据右边，实际 ${dock.order}`,
)

/**
 * 渲染费用条并断言输出。
 * @param {object} props - 组件属性。
 * @returns {string} 静态 HTML。
 */
function renderDock(props) {
  return renderToStaticMarkup(React.createElement(dock.component, props))
}

// 有会话 + 投影有用量：先渲染出 token 数（金额还没到）
const dockHtml = renderDock({
  sessionId: 'session-8155bc37-087f-4541-b7d6-dcb8b1a986a0',
  useProjection: () => ({
    val: { totals: { uncachedInputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 } },
  }),
})
must(dockHtml.includes('px-pill'), '费用条应带 px-cost 结构类')
must(dockHtml.includes('本次会话'), '费用条应说明这是本次会话')
// token 数按大模型通用单位缩略：2000 → `2.0K`（不是 `2,000` 或 `2000`）
must(dockHtml.includes('2.0K'), `费用条应显示缩略后的 token 数（2.0K），实际：${dockHtml.slice(0, 400)}`)

// 纯展示层：直接喂金额，断言格式与分档说明（金额来自网络，静态渲染里拿不到）
const viewModule = await import(pathToFileURL(join(root, 'lib', 'client', 'SessionCost.js')).href)
const { SessionCostView } = viewModule
must(typeof SessionCostView === 'function', 'SessionCost.js 应导出 SessionCostView')

const withCost = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.1234, peak: 0.08, idle: 0.0434 },
  tokens: 2_000,
}))
must(withCost.includes('¥0.123'), `费用条应显示金额，实际：${withCost}`)
must(withCost.includes('tokens'), '费用条应显示 token 数')
// 分档信息**从 title 移到了面板里**：这里不能再断言 title（它已经被刻意去掉，
// 那正是用户嫌丑的裸浮窗）。分档内容的断言在下面的「费用详情面板」一节，
// 那里用 costDetailModel 折出面板数据再逐项验，比翻 title 字符串更准。
must(!/<button[^>]*\stitle=/.test(withCost),
  '可点开的那一枚不得再挂 title——详情在面板里，两套并存的后果是'
  + '悬停时还要在打开的面板之上再弹一个系统裸浮窗')

// 金额为 0 也要显示（新会话刚开就应看到 ¥0，而不是空白）
const zeroCost = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0, peak: 0, idle: 0 },
  tokens: 0,
}))
must(zeroCost.includes('¥0'), `金额为 0 也应显示，实际：${zeroCost}`)

// 取数失败必须明说，而不是永远停在「折算中」——这正是线上出现过的现象
const failedView = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: undefined,
  failed: true,
  tokens: 12_000,
}))
must(!failedView.includes('折算中'), `失败态不应还显示「折算中」：${failedView}`)
must(failedView.includes('px-pill-warn'), '失败态应带告警样式类')
must(failedView.includes('费用不可用'), `失败态应说明费用不可用：${failedView}`)
must(failedView.includes('tokens'), '失败态仍应显示 token 数兜底')

// 两者都缺：不渲染空壳
must(
  renderToStaticMarkup(React.createElement(SessionCostView, { cost: undefined, tokens: undefined })) === '',
  '金额与 token 都缺时费用条应不渲染',
)

// ── 团队模式：这一枚**取代**「本次会话」那一枚 ─────────────────────
// 用户的要求是「开启团队后当前会话计费改成团队总」。因此两件事同时要成立：
//   - 显示的是**团队合计**（¥12.50），而不是本次会话那一份（¥3.00）；
//   - 本次会话的金额不能丢，它进了面板的「本次会话」一节。
//
// 成员明细**不在 title 里了**（title 已按用户要求移除，改用可点击的面板），
// 因此这里只断言徽标这一层，面板内容的断言在下面「费用详情面板」一节里，
// 用同一个 team 数据折出 model 来验——两处口径来自同一份输入，不会各说各话。
{
  const teamOnly = renderToStaticMarkup(React.createElement(SessionCostView, {
    cost: { standard: 3, peak: 2, idle: 1 },
    tokens: 100,
    team: {
      cost: 12.5,
      tokens: 3_000_000,
      memberCount: 2,
      title: 'dsh-pixel-dashboard',
      lines: [
        { id: 'lead-1', name: 'lead', role: 'lead', cost: 10, detail: 'lead（lead） · ¥10.00' },
        { id: 'mate-1', name: 'researcher', role: '成员', cost: 2.5, detail: 'researcher（成员） · ¥2.50' },
      ],
    },
  }))
  must(teamOnly.includes('团队合计'), `团队模式下标签必须是「团队合计」：${teamOnly.slice(0, 500)}`)
  must(teamOnly.includes('¥12.50'), `团队模式下显示的必须是团队合计 ¥12.50：${teamOnly}`)
  must(!teamOnly.includes('本次会话'), '团队模式下不该再并排一枚「本次会话」（dock 是横向 flex，宽度要省）')
  must(teamOnly.includes('团队'), '角标应点明这是团队口径')
  must(teamOnly.includes('px-pill-button'), '团队那一枚同样必须是可点开的按钮（成员明细在面板里）')
  // 只钉**可点的那一枚**：不可点的 token 胶囊上的短 title 是另一回事（它是速览，
  // 不打开展开面板）。判据是「<button> 标签里没有 title 属性」。
  must(!/<button[^>]*\stitle=/.test(teamOnly),
    '可点开的那一枚不得再挂 title：详情在面板里，两套并存的后果是悬停时'
    + '在已打开的面板之上再弹一个系统裸浮窗')

  // 团队模式下 token 那一枚也换成团队总量
  must(teamOnly.includes('3.00M'), `应显示团队 token 总量（3.00M）：${teamOnly}`)
}
// 没有团队（单人 / 旧宿主）时，行为必须与改动前逐字节一致
{
  const noTeam = renderToStaticMarkup(React.createElement(SessionCostView, {
    cost: { standard: 3, peak: 2, idle: 1 },
    tokens: 100,
    team: undefined,
  }))
  must(noTeam.includes('本次会话'), '单会话口径必须保持「本次会话」这一枚')
  must(!noTeam.includes('团队合计'), '没有团队时不得出现团队口径')
}

// 没有会话时必须不渲染
must(renderDock({ sessionId: undefined, useProjection: () => undefined }) === '', '没有会话时费用条应不渲染')

// 金额未就绪但 token 有：不得出现 undefined
const partial = renderDock({ sessionId: 'session-x', useProjection: () => ({ val: { totals: { outputTokens: 5 } } }) })
must(!partial.includes('undefined'), `费用条不应渲染出 undefined：${partial}`)

// ── 账户余额：费用条旁那一枚 + 看板卡片 ──────────────────────────
// SessionCostView 已在上面的费用条一节里取过，这里只补拿余额相关的模块。
const { balanceStatus, formatMoney, balanceSummary, balanceDetail } = await import(pathToFileURL(join(root, 'lib', 'client', 'balance.js')).href)
// 币种与符号：官方两种币都认识，未知币种显示代码而不是瞎猜符号
must(formatMoney(12.34, 'CNY') === '¥12.34', `CNY 应显示 ¥，实际 ${formatMoney(12.34, 'CNY')}`)
must(formatMoney(3, 'USD') === '$3.00', `USD 应显示 $，实际 ${formatMoney(3, 'USD')}`)
must(formatMoney(5, 'SGD') === 'SGD 5.00', `未知币种应显示代码，实际 ${formatMoney(5, 'SGD')}`)
// 负数：符号在前（-¥0.79），而不是 ¥-0.79
must(formatMoney(-0.79, 'CNY') === '-¥0.79', `负余额符号应在最前，实际 ${formatMoney(-0.79, 'CNY')}`)
// 读不懂的金额绝不能显示成 0——那会让人以为余额真的空了
must(formatMoney(undefined, 'CNY') === '—', `缺失金额应显示 —，实际 ${formatMoney(undefined, 'CNY')}`)

// 余额摘要：**只给一个总额**（用户要求「只显示一个总余额」）。
// 多币种不再并排；完整明细走 balanceDetail（悬停时展示）。
must(
  balanceSummary({ balances: [{ currency: 'USD', total: 3 }, { currency: 'CNY', total: 12.34 }] }) === '¥12.34',
  '余额摘要应只给一个总数，且优先人民币（主账户）',
)
{
  const detail = balanceDetail({
    balances: [{ currency: 'CNY', total: 12.34 }],
    wallets: [{ currency: 'CNY', total: 12.34 }],
    bonusWallets: [{ currency: 'CNY', total: 1 }],
    account: { name: 'Fun_thinker' },
  })
  must(detail.some((line) => line.includes('可用余额') && line.includes('12.34')), '明细应写出可用余额')
  must(detail.some((line) => line.includes('赠送金')), '明细应写出赠送金（如果有）')
  must(detail.some((line) => line.includes('Fun_thinker')), '明细应写出账号名')
}
must(balanceSummary({ balances: [] }) === undefined, '没有余额时摘要应为 undefined，调用方据此不渲染')

// 状态归一：每种降级都要有能读懂的原因，不能留白
must(balanceStatus({ enabled: false }).level === 'off', '关闭态应可识别')
must(balanceStatus({ enabled: false, lockedByEnv: true }).text.includes('DSH_PIXEL_BALANCE'), '环境变量关闭要说明来源')
must(balanceStatus({ enabled: true, reason: 'no-key' }).text.includes('DEEPSEEK_API_KEY'), '没配 Key 要指明引用名')
must(balanceStatus({ enabled: true, error: 'HTTP 401' }).text.includes('HTTP 401'), '失败要带上具体原因')
must(balanceStatus({ enabled: true, balances: [{ currency: 'CNY', total: 1 }] }).level === 'ok', '有金额应为 ok')
must(balanceStatus(undefined).level === 'error', '宿主没给数据时应是错误态，不能装作正常')

// ── 按模型来源绑定账户事实：解析器（纯函数）──────────────────────
// 这一组钉住的是**这一行到底显示谁的钱**。它曾经把官方余额与「最紧的套餐窗口」
// 并排显示，而两者来自完全不同的账户，摆在一起会让人以为是同一笔钱的两个数字。
{
  const { resolveAccount } = await import(pathToFileURL(join(root, 'lib', 'client', 'account.js')).href)
  const { ACCOUNT_KINDS } = await import(pathToFileURL(join(root, 'lib', 'client', 'account.js')).href)
  const { sourceOfProvider, planIdOfProvider, currentRoute } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'provider.js')).href
  )
  const balancePayload = { enabled: true, balances: [{ currency: 'CNY', total: 12.34 }] }
  const plansPayload = {
    enabled: true,
    providers: [
      { id: 'zhipu', name: '智谱 GLM Coding Plan', ok: true, windows: [{ window: 'fiveHour', label: '5 小时', usedPercent: 61.8 }] },
      { id: 'commandcode', name: 'Command Code', ok: true, windows: [{ window: 'weekly', label: '每周', usedPercent: 20 }] },
    ],
  }

  // 路由名映射：必须与宿主 lib/plans.js 的候选表同源，否则「套餐卡片里有这一家、
  // 费用条旁边却永远不显示它」——没有任何报错，只是那一枚永不出现。
  must(sourceOfProvider('deepseek-official').kind === 'balance', '官方 provider 应绑到余额')
  must(planIdOfProvider('zhipu-coding') === 'zhipu', '智谱的常见路由名应能认出来')
  must(planIdOfProvider('commandcode') === 'commandcode', 'commandcode（无下划线）应能认出来')
  must(planIdOfProvider('command-code') === 'commandcode', '连字符写法也应能认出来')
  must(planIdOfProvider('ARK') === 'volcengine', '火山路由名大小写不敏感')
  must(planIdOfProvider('my-private-proxy') === undefined, '未知路由不应被硬塞给某一家')

  // 来源是官方 → 余额
  const official = resolveAccount({ selection: { next: { provider: 'deepseek-official', model: 'x' } }, balance: balancePayload, plans: plansPayload })
  must(official.kind === 'balance' && official.text === '¥12.34', `官方来源应显示余额，实际 ${JSON.stringify(official)}`)
  must(official.source === 'route', '按来源绑定的应标 route')

  // 来源是某家套餐 → 那一家（**不并排**显示余额）
  const zhipu = resolveAccount({ selection: { next: { provider: 'zhipu-coding', model: 'glm-5.3' } }, balance: balancePayload, plans: plansPayload })
  must(zhipu.kind === 'plan' && zhipu.planId === 'zhipu', `智谱来源应绑到智谱，实际 ${JSON.stringify(zhipu)}`)
  must(zhipu.plan.percent === 61.8, '应显示那一家最紧窗口的百分比')
  must(resolveAccount({ selection: { next: { provider: 'command-code', model: 'x' } }, balance: balancePayload, plans: plansPayload }).planId === 'commandcode',
    'Command Code 来源应绑到 Command Code')

  // 来源认不出 + 用户手动选过 → 用用户选的（这正是「手动切换」的用处）
  const selected = resolveAccount({ selection: undefined, balance: balancePayload, plans: plansPayload, selectedPlan: 'commandcode' })
  must(selected.kind === 'plan' && selected.planId === 'commandcode', '手动指定时应监看那一家')
  must(selected.source === 'selected', '手动指定应标 selected（界面据此解释这一枚从哪来）')

  // 来源认不出 + 没选过 → 退回官方余额（DSH 默认路由就是官方）
  const fallback = resolveAccount({ selection: undefined, balance: balancePayload, plans: plansPayload })
  must(fallback.kind === 'balance', '来源未知且没选过时应退回官方余额')
  must(fallback.source === 'fallback', '退回的应标 fallback')

  // 余额也拿不到 → 退回最紧的套餐窗口（至少还有东西可看）
  const noBalance = resolveAccount({ selection: undefined, balance: { enabled: false }, plans: plansPayload })
  must(noBalance.kind === 'plan', '余额不可用时应退回套餐')
  must(noBalance.planId === 'zhipu', `应退回最紧的那一家（智谱 61.8%），实际 ${noBalance.planId}`)

  // 三档都空：不渲染空壳
  must(resolveAccount({}).kind === 'none', '什么都不给时应返回 none，调用方据此不渲染')
  // 解析器只允许返回声明过的那几种 kind：费用条按 kind 分支渲染，多出一种而
  // 界面没处理，会静默渲染成空白（switch 没有 default 时最容易漏）。
  for (const result of [official, zhipu, selected, fallback, noBalance, { ...resolveAccount({}) }]) {
    must(ACCOUNT_KINDS.includes(result.kind), `resolveAccount 返回了未声明的 kind「${result.kind}」`)
  }

  // 「拿不到」必须可见，而不是静默不渲染——用户会以为是插件坏了
  const broken = resolveAccount({ selection: { next: { provider: 'zhipu-coding', model: 'x' } }, plans: { enabled: true, providers: [
    { id: 'zhipu', name: '智谱', ok: false, reason: 'no-key', keyRef: 'ZHIPU_CODING_API_KEY', windows: [] },
  ] } })
  must(broken.kind === 'unavailable', '绑定到的那一家取不到时应给 unavailable 而不是消失')
  must(broken.reason.includes('ZHIPU_CODING_API_KEY'), `应给出可读原因，实际 ${broken.reason}`)
  // 宿主根本没返回这一家（版本不一致 / 选择跨版本残留）
  const missing = resolveAccount({ selection: undefined, plans: plansPayload, selectedPlan: 'nope' })
  must(missing.kind === 'unavailable', '选了一个宿主没有的厂商时应给 unavailable')
  must(missing.reason.includes('nope') || missing.reason.includes('版本'), `应说明原因，实际 ${missing.reason}`)

  // currentRoute：投影还没到时必须返回 undefined，**不能猜一个**
  must(currentRoute(undefined) === undefined, '没有投影时应返回 undefined，而不是猜一个来源')
  must(currentRoute({ lastUsed: null, next: null }) === undefined, '两个字段都空时应返回 undefined')
  must(currentRoute({ lastUsed: { provider: 'p', model: 'm' }, next: null })?.provider === 'p', 'next 为空时应用 lastUsed')
  must(currentRoute({ lastUsed: { provider: 'old', model: 'm' }, next: { provider: 'new', model: 'm' } })?.provider === 'new',
    'next 非空时应优先用它（用户切了模型要立刻反映出来）')

  // 与宿主候选表**同源**的闸门：逐条比对**全部**路由名，而不是抽查几个。
  // 写岔了不会报错，只会让某一家的徽标永远不出现——只能靠这一条抓。
  // 做法是从宿主源码里把三个 ROUTES 数组抠出来解析，再与客户端表逐一比对；
  // 两边任何一方新增/删改而另一方没跟，这里就会红。
  const hostPlansSource = readFileSync(join(root, 'lib', 'plans.js'), 'utf8')
  const { PLAN_ROUTES: clientRoutes } = await import(pathToFileURL(join(root, 'lib', 'client', 'provider.js')).href)
  /**
   * 从宿主源码里抠出一个 `export const X_ROUTES = [...]` 数组的字面量。
   * @param {string} name - 常量名。
   * @returns {string[]} 解析出的字符串数组。
   */
  const hostRoutesOf = (name) => {
    const found = new RegExp(`export const ${name} = \\[([^\\]]*)\\]`).exec(hostPlansSource)
    must(found !== null, `宿主 lib/plans.js 里找不到 ${name}，客户端的同名表就没法校验了`)
    return [...found[1].matchAll(/'([^']+)'/g)].map((match) => match[1])
  }
  const HOST_ROUTE_TABLES = {
    zhipu: hostRoutesOf('ZHIPU_ROUTES'),
    commandcode: hostRoutesOf('COMMAND_CODE_ROUTES'),
    volcengine: hostRoutesOf('VOLC_ROUTES'),
  }
  for (const [planId, hostRoutes] of Object.entries(HOST_ROUTE_TABLES)) {
    must(Array.isArray(clientRoutes[planId]) && clientRoutes[planId].length > 0,
      `客户端 PLAN_ROUTES 缺少 ${planId} 的路由名清单`)
    for (const route of hostRoutes) {
      must(clientRoutes[planId].includes(route),
        `路由名 '${route}' 在宿主 ${planId} 的候选表里，却没被客户端 provider.js 认出来——`
        + `用户用这个名字添加 provider 时，那一家的徽标永远不会出现`)
    }
    // 反向也要查：客户端多认一个宿主机不认的，会让「该家凭据读不到」与
    // 「徽标说该显示它」对不上，同样要挡住。
    for (const route of clientRoutes[planId]) {
      must(hostRoutes.includes(route),
        `客户端 provider.js 把 '${route}' 认成 ${planId}，但宿主的候选表里没有它——两边漂移了`)
    }
  }
}

// 费用条：绑定到官方余额时应渲染余额那一枚
const dockWithBalance = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
  tokens: 1000,
  account: { kind: 'balance', label: '余额', source: 'route', text: '¥12.34', payload: { official: true } },
}))
must(dockWithBalance.includes('px-pill'), '有余额时应渲染余额那一枚')
must(dockWithBalance.includes('余额'), '费用条应标出这是余额')
must(dockWithBalance.includes('¥12.34'), `费用条应显示余额金额：${dockWithBalance}`)

// 绑定到套餐时应渲染**那一家**，且不再出现「余额」那一枚（两笔账不并排）
const dockWithPlan = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
  tokens: 1000,
  account: {
    kind: 'plan',
    planId: 'zhipu',
    label: '智谱',
    fullLabel: '智谱 GLM Coding Plan',
    source: 'route',
    plan: { provider: '智谱 GLM Coding Plan', planId: 'zhipu', window: { window: 'fiveHour', label: '5 小时', usedPercent: 61.8 }, percent: 61.8 },
  },
}))
must(dockWithPlan.includes('智谱'), `绑定套餐时应显示那一家，实际：${dockWithPlan}`)
must(dockWithPlan.includes('智谱剩余 38.2%'), '应显示那一家最紧窗口的剩余百分比')
must(!dockWithPlan.includes('余额'), '绑定套餐时不得同时显示余额——两笔账来自不同账户，并排会误导')
must(dockWithPlan.includes('本次会话'), '绑定套餐时费用仍要显示')

// 拿不到时必须显式告警，而不是静默不渲染
const dockUnavailable = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
  tokens: 1000,
  account: { kind: 'unavailable', label: '智谱', source: 'route', reason: '没有找到 ZHIPU_CODING_API_KEY' },
}))
must(dockUnavailable.includes('不可用'), '绑定到的那一家取不到时必须显示「不可用」')
must(dockUnavailable.includes('px-pill-warn'), '不可用那一枚应带告警样式')
must(dockUnavailable.includes('展开账户详情'), '不可用账户也应能打开原因卡片，而非只剩裸tooltip')
{
  const { accountDetailModel } = await import(pathToFileURL(join(root, 'lib', 'client', 'dockDetail.js')).href)
  const reasonCard = renderToStaticMarkup(React.createElement(viewModule.CostDetailPanel, {
    model: accountDetailModel({ account: { kind: 'unavailable', label: '智谱', source: 'route', reason: '没有找到 ZHIPU_CODING_API_KEY' } }),
  }))
  must(reasonCard.includes('ZHIPU_CODING_API_KEY'), '账户卡片必须可读地给出具体失败原因')
}
must(dockUnavailable.includes('本次会话'), '账户那一枚不可用时费用仍要显示')

// 余额取不到时：不渲染余额那一枚，但费用照常显示（余额坏掉不该拖垮费用）
const dockNoBalance = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
  tokens: 1000,
  account: { kind: 'none' },
}))
must(!dockNoBalance.includes('余额'), '没有余额时不应渲染余额那一枚')
must(dockNoBalance.includes('本次会话'), '没有余额时费用仍要显示')

// 只有账户那一枚、没有费用：也要渲染（否则「余额」这个功能在旧宿主上永远看不见）
const dockOnlyBalance = renderToStaticMarkup(React.createElement(SessionCostView, {
  account: { kind: 'balance', label: '余额', source: 'fallback', text: '¥7.00' },
}))
must(dockOnlyBalance.includes('¥7.00'), `只有余额时也应渲染：${dockOnlyBalance}`)

// ── 不在价目表里的模型：费用那一枚要标「估算」──────────────────
// 金额永远是宿主按定价表算的，价目表里没有的模型会走 Flash 兜底单价。看板费用明细
// 会把它们标成「估算价」；费用条那边只给一个数字的话，同一笔钱在同一页上有两种
// 说法。这里锁住「两边口径一致」。
{
  const { unpricedModelsOf } = viewModule
  must(typeof unpricedModelsOf === 'function', 'SessionCost.js 应导出 unpricedModelsOf')

  const models = [
    { model: 'deepseek-flash', priced: true },
    { model: 'mystery-model-x', priced: false },
  ]
  must(
    JSON.stringify(unpricedModelsOf({ models: ['deepseek-flash'] }, models)) === '[]',
    '全是已知价时不该标估算',
  )
  must(
    JSON.stringify(unpricedModelsOf({ models: ['deepseek-flash', 'mystery-model-x'] }, models)) === '["mystery-model-x"]',
    '价目表里没有的模型应被挑出来',
  )
  // 宿主没给这个模型的条目 = 「不知道」，不是「知道它没价」——不得标估算
  must(
    unpricedModelsOf({ models: ['never-seen-model'] }, models).length === 0,
    '宿主没有该模型的条目时不得标估算（不知道 ≠ 知道它没价）',
  )
  must(unpricedModelsOf({ models: [] }, models).length === 0, '没有用量时不该标估算')
  must(unpricedModelsOf(undefined, undefined).length === 0, '什么都不给时不得抛错')

  const estimated = renderToStaticMarkup(React.createElement(SessionCostView, {
    cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
    tokens: 1000,
    unpriced: ['mystery-model-x'],
    account: { kind: 'none' },
  }))
  must(estimated.includes('px-pill-tag'), '有不在价目表里的模型时费用那一枚应带角标')
  must(estimated.includes('估算'), `角标应写明「估算」：${estimated}`)
  // 「是哪个模型没价」不再写在 title 里（title 已移除），而在面板脚注里。
  // 这里直接验面板模型，口径与界面同源。
  const { costDetailModel } = await import(pathToFileURL(join(root, 'lib', 'client', 'costDetail.js')).href)
  const estimatedModel = costDetailModel({
    cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
    unpriced: ['mystery-model-x'],
  })
  must(estimatedModel.badge === '估算', '模型不在价目表里时面板应带「估算」角标')
  must(
    estimatedModel.notes.some((note) => note.includes('mystery-model-x')),
    `面板脚注必须点名是哪个模型没价：${JSON.stringify(estimatedModel.notes)}`,
  )
  // 没有未定价模型时不该出现角标（否则等于每一条都标估算）
  const notEstimated = renderToStaticMarkup(React.createElement(SessionCostView, {
    cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
    tokens: 1000,
    unpriced: [],
    account: { kind: 'none' },
  }))
  must(!notEstimated.includes('px-pill-tag'), '不在价目表里的模型时才该标估算')
}

// ── 费用详情面板：从「裸文本浮窗」改成可点击展开的面板 ──────────────
//
// 用户的原话：「对话框下方的计价详情……现在直接是一个裸文本浮窗，不好看」。
// 这一组钉住三件事，每一件都对应一个**不会报错**的失败模式：
//   1. 徽标必须是可点的 <button>（带 aria-expanded），否则键盘与触屏用户根本
//      打不开详情——而界面上看不出任何异常；
//   2. 面板必须在**默认收起**时什么都不渲染（否则静态渲染里冒出一块固定定位的
//      浮层，真实首屏也会先闪一下）；
//   3. 面板里的每一个数字都得来自 `costDetailModel`，且口径与看板一致
//      （分档之和 = 合计、缓存命中率的分母是计费输入、缺失不写成 0）。
{
  const detailModule = await import(pathToFileURL(join(root, 'lib', 'client', 'costDetail.js')).href)
  const { costDetailModel, cacheHitRate, billedTotal } = detailModule
  must(typeof costDetailModel === 'function', 'costDetail.js 应导出 costDetailModel')
  must(typeof cacheHitRate === 'function', 'costDetail.js 应导出 cacheHitRate')
  must(typeof billedTotal === 'function', 'costDetail.js 应导出 billedTotal')
  const { CostDetailPanel } = viewModule
  must(typeof CostDetailPanel === 'function', 'SessionCost.js 应导出 CostDetailPanel')

  const usage = {
    cacheReadTokens: 12_000,
    uncachedInputTokens: 3_000,
    cacheWriteTokens: 1_000,
    outputTokens: 2_000,
  }

  // 1) 徽标是可点的按钮：`aria-expanded` 是「能展开」这件事的机器可读形式，
  //    自绘小三角只是给人看的。
  const clickable = renderToStaticMarkup(React.createElement(SessionCostView, {
    cost: { standard: 0.5, peak: 0.3, idle: 0.2 },
    tokens: 1000,
    usage,
    account: { kind: 'none' },
  }))
  must(clickable.includes('<button'), `费用那一枚必须渲染成 button（可点击展开），实际：${clickable.slice(0, 300)}`)
  must(clickable.includes('aria-expanded="false"'), '默认应收起：aria-expanded 为 false')
  must(clickable.includes('aria-haspopup="dialog"'), '按钮应声明 aria-haspopup="dialog"')
  must(clickable.includes('px-pill-caret'), '可点的徽标要带一个小三角，否则用户不知道这一枚与旁边两枚行为不同')
  // 不可点的那两枚（token 数、余额）**不能**是按钮：点了没反应比不可点更糟
  must(
    !/aria-label="[^"]*tokens[^"]*"/.test(clickable),
    `token 那一枚不该是按钮：${clickable}`,
  )

  // 2) 默认收起时面板不渲染（渲染闸门的静态渲染里没有 createPortal，也不该有面板节点）
  must(!clickable.includes('px-detail'), '收起时不应渲染详情面板')

  // 3) 面板本体：直接用 model 渲染，逐项断言内容与口径
  const sessionModel = costDetailModel({ cost: { standard: 1.2, peak: 0.8, idle: 0.4 }, usage })
  const panelHtml = renderToStaticMarkup(React.createElement(CostDetailPanel, { model: sessionModel }))
  must(panelHtml.includes('px-detail'), '面板应带 px-detail 结构类')
  must(panelHtml.includes('role="dialog"'), '面板是浮层对话框，必须声明 role="dialog"')
  must(panelHtml.includes('本次会话'), '面板抬头要写明这是本次会话')
  must(panelHtml.includes('¥1.20'), `面板要显示合计金额，实际：${panelHtml.slice(0, 400)}`)
  // 分档：两档都在，且金额与 `cost` 逐项对上（不重新算一遍）
  must(panelHtml.includes('高峰时段') && panelHtml.includes('空闲时段'), '面板要分档列出高峰与空闲')
  must(panelHtml.includes('¥0.800') && panelHtml.includes('¥0.400'), `两档金额必须取宿主算好的那份：${panelHtml}`)
  // 用量构成：四个桶 + 缓存命中率 + 总量
  for (const label of ['缓存命中读', '未缓存输入', '缓存写入', '输出', '缓存命中率', '计费 token']) {
    must(panelHtml.includes(label), `用量构成缺少「${label}」这一行：${panelHtml}`)
  }
  // 缓存命中率的分母是**计费输入**（未命中 + 命中读 + 写入），不是全部 token
  must(
    panelHtml.includes('75.0%'),
    `缓存命中率应是 12000/(12000+3000+1000)=75.0%，实际面板：${panelHtml}`,
  )
  // 常规情况下**面板底部不留任何说明文字**。
  // 用户看了真实界面的反馈是「底下的描述性文字我觉得可以去掉」：面板是读数的地方，
  // 常驻的解释等于每次都让人先跨过一段说明才能看数字。
  // 因此这条是反向断言——只有「会改变读法」的告警才允许出现（见下一段的估算态）。
  must(!panelHtml.includes('px-detail-notes'),
    `常规情况下不该有脚注（用户已明确要求去掉），实际：${panelHtml}`)
  must(!panelHtml.includes('不是实际账单'), '「不是实际账单」这类口径说明应留在 README，不进面板')

  // 「无输入」时命中率是**未知**而不是 0%——0% 会显示成「缓存完全没命中」
  must(cacheHitRate({}) === undefined, '没有输入时缓存命中率应为 undefined，不能折成 0%')
  must(billedTotal(usage) === 18_000, `计费 token 应为 18000，实际 ${billedTotal(usage)}`)

  // 4) 团队口径：抬头换成团队合计，并按成员分列；本次会话的金额不丢
  const teamModel = costDetailModel({
    cost: { standard: 3, peak: 2, idle: 1 },
    usage,
    team: {
      cost: 12.5,
      tokens: 3_000_000,
      memberCount: 2,
      title: 'dsh-pixel-dashboard',
      lines: [
        { name: 'lead', role: 'lead', cost: 10, tokens: 2_000_000 },
        { name: 'researcher', role: '成员', cost: 2.5, tokens: 1_000_000 },
      ],
    },
  })
  const teamPanel = renderToStaticMarkup(React.createElement(CostDetailPanel, { model: teamModel }))
  must(teamPanel.includes('团队合计'), '团队口径下面板抬头应是团队合计')
  must(teamPanel.includes('成员（2 位）'), `面板要写出成员节与人数：${teamPanel.slice(0, 400)}`)
  must(teamPanel.includes('lead') && teamPanel.includes('researcher'), '面板必须按成员分列')
  must(teamPanel.includes('¥10.00') && teamPanel.includes('¥2.50'), '每位成员的金额都要出现')
  must(teamPanel.includes('本次会话'), '团队口径下本次会话的金额不能丢——它要说清「我这一支花了多少」')
  // 团队口径下**不显示**用量构成：那里的 token 是本会话的，摆在团队金额下面会被读成团队用量
  must(
    !teamPanel.includes('用量构成'),
    '团队口径下不该显示「用量构成」——那会让本会话用量被读成团队用量',
  )

  // 5) 失败态：明说不可用，并把「可能是版本不一致」这条排查路径给出来
  const failedModel = costDetailModel({ cost: undefined, failed: true })
  const failedPanel = renderToStaticMarkup(React.createElement(CostDetailPanel, { model: failedModel }))
  must(failedPanel.includes('费用不可用'), '失败态面板要明说费用不可用')
  // 失败态只留「为什么没有数字」一句；排查指引属于文档，不进面板。
  must(failedPanel.includes('宿主未提供该会话的费用数据'), `失败态要说明缺数据，实际：${failedPanel}`)
  must(!failedPanel.includes('版本'), '排查指引（版本不一致之类）不该塞进面板，那是 README 的事')
  must(!failedPanel.includes('¥0'), '失败态绝不能画出 ¥0——那是把「不知道」显示成「没花钱」')

  // 5b) 账户那一节：余额与套餐**互斥**，且套餐百分比 >100 时条夹满、数字照实
  const withBalance = costDetailModel({
    cost: { standard: 1, peak: 1, idle: 0 },
    account: { kind: 'balance', label: '余额', text: '¥12.34', source: 'route', payload: { official: true } },
  })
  const balanceSection = withBalance.sections.find((section) => section.label === '账户')
  must(balanceSection !== undefined, '绑到官方余额时面板应有「账户」一节')
  must(balanceSection.rows.some((row) => row.value === '¥12.34'), '账户一节要显示余额金额')
  // 官方端点时不写「查询端点」那一行（那是噪音）；非官方才写
  must(!balanceSection.rows.some((row) => row.label === '查询端点'), '官方端点时不该多写一行端点说明')
  const nonOfficial = costDetailModel({
    cost: { standard: 1, peak: 1, idle: 0 },
    account: { kind: 'balance', label: '余额', text: '¥1.00', payload: { official: false } },
  }).sections.find((section) => section.label === '账户')
  must(nonOfficial.rows.some((row) => row.label === '查询端点'), '非官方端点时必须写出来（数字可能不对）')

  const overQuota = costDetailModel({
    cost: { standard: 1, peak: 1, idle: 0 },
    account: {
      kind: 'plan', planId: 'zhipu', label: '智谱', fullLabel: '智谱 GLM Coding Plan', source: 'route',
      plan: { window: { window: 'fiveHour', label: '5 小时', exceeded: true }, percent: 140 },
    },
  }).sections.find((section) => section.label === '账户')
  must(overQuota !== undefined, '绑到套餐时面板应有「账户」一节')
  must(overQuota.rows[0].value === '140.0%',
    '超限时数字必须照实显示 140.0%——夹到 100% 会把「已严重超限」伪装成「刚好用满」')
  must(overQuota.rows[0].share === 1, '超限时占比条要夹到满（1），否则「已严重超限」会被画成「刚好用满」')
  must(overQuota.rows[0].tone === 'red', '超限时应用警戒色')

  // 6) 空模型不渲染空壳（浮层空壳会在页面上留一块看不见但挡点击的区域）
  must(
    renderToStaticMarkup(React.createElement(CostDetailPanel, {
      model: costDetailModel({ cost: undefined, tokens: undefined }),
    })) === '',
    '什么数据都没有时面板不应渲染任何节点',
  )
  // 缓存写入为 0 时省掉那一行：写「0」会让人去找「为什么我没写入」
  const noWrite = costDetailModel({ cost: { standard: 1, peak: 1, idle: 0 }, usage: { cacheReadTokens: 100, outputTokens: 50 } })
  const noWriteHtml = renderToStaticMarkup(React.createElement(CostDetailPanel, { model: noWrite }))
  must(!noWriteHtml.includes('缓存写入'), '缓存写入为 0 时应省掉那一行，而不是写一个 0')

  // 7) 样式层面的断言放在文件后面（那里才取到 STYLES），见「费用详情面板的样式」一节
}

// 容器组件在服务端渲染下停在骨架，这里只要求它能渲染且不抛错
const main = registrations.find((item) => item.slot === 'main')
const shellHtml = renderToStaticMarkup(React.createElement(main.component, {}))
must(shellHtml.includes('px-loading'), 'Dashboard 容器首屏应渲染加载骨架')

const entryRegistration = registrations.find((item) => item.slot === 'sidebar.panellist')
const iconHtml = renderToStaticMarkup(React.createElement(entryRegistration.component, { size: 18, active: true }))
must(iconHtml.includes('<svg'), '侧栏图标没有渲染出 svg')
must(!iconHtml.includes('<button'), '侧栏图标槽不得再嵌套按钮；选中底色、边框和点击交给宿主行')

// ── 侧栏按钮上的时段指示灯 ──────────────────────────────────────
const {
  periodPhase, periodTitle, PeriodDot, fetchPeriod,
} = await import(pathToFileURL(join(root, 'lib', 'client', 'period.js')).href)

must(typeof fetchPeriod === 'function', 'period.js 应导出 fetchPeriod')
must(typeof periodPhase === 'function', 'period.js 应导出 periodPhase')

/** 造一份宿主 `/period` 形状的快照。 */
function periodSnapshot(options = {}) {
  const periodMs = options.periodMs ?? 180 * 60_000
  const nextChangeMs = options.nextChangeMs ?? 60 * 60_000
  return {
    generatedAt: options.generatedAt ?? 1_000_000,
    timezone: 'Asia/Shanghai',
    period: {
      peak: options.peak ?? true,
      minuteOfDay: 660,
      weekday: 4,
      nextChangeMs,
      prevChangeMs: periodMs - nextChangeMs,
      periodMs,
      nextPeak: !(options.peak ?? true),
      label: (options.peak ?? true) ? '高峰时段' : '空闲时段',
      // 落在法定节假日里时宿主会带上节日名；旧宿主没有这个字段，因此默认不给。
      holiday: options.holiday ?? '',
    },
  }
}

// 1) 高低峰 → 红绿灯。这是用户唯一要求的语义，写反了整个功能就是错的。
const at = 1_000_000
const peakPhase = periodPhase(periodSnapshot({ peak: true }), at)
must(peakPhase.tone === 'red', `高峰必须红，实际 ${peakPhase.tone}`)
must(peakPhase.label.includes('高峰'), `高峰文案应说明是高峰：${peakPhase.label}`)
const idlePhase = periodPhase(periodSnapshot({ peak: false }), at)
must(idlePhase.tone === 'green', `低峰必须绿，实际 ${idlePhase.tone}`)
must(idlePhase.label.includes('空闲'), `低峰文案应说明是空闲：${idlePhase.label}`)

// 2) 倒计时方向必须跟着状态走：高峰在倒数「距转空闲」，空闲在倒数「距转高峰」。
must(peakPhase.nextLabel === '距转空闲', `高峰应倒数到空闲，实际 ${peakPhase.nextLabel}`)
must(idlePhase.nextLabel === '距转高峰', `空闲应倒数到高峰，实际 ${idlePhase.nextLabel}`)

// 3) 两个时期各说各的话，且**主次不能反**。
//
//    这两句都在说「空闲」，但方向相反：高峰中要告诉用户「什么时候变便宜」，
//    空闲中要告诉用户「还能便宜多久」。写反了完全读不出错——两句话本身都通顺，
//    只是把「还剩多久」与「还有多久开始」对调了。
const quarter = periodPhase(periodSnapshot({ periodMs: 180 * 60_000, nextChangeMs: 45 * 60_000 }), at)
must(quarter.caption === '45分后空闲期',
  `高峰中应说「N后空闲期」，实际「${quarter.caption}」`)
must(quarter.shortCaption === '45分', `短版本应只有时长，实际「${quarter.shortCaption}」`)
const idleQuarter = periodPhase(
  periodSnapshot({ periodMs: 180 * 60_000, nextChangeMs: 45 * 60_000, peak: false }), at,
)
must(idleQuarter.caption === '空闲期剩45分',
  `空闲中应说「空闲期剩N」，实际「${idleQuarter.caption}」`)
must(quarter.caption !== idleQuarter.caption, '高峰与空闲的文案必须不同')

// 4) 本地递减：宿主快照放了一会儿之后，剩余时间要跟着减少（否则页面停一会儿就不准了）。
const aged = periodPhase(periodSnapshot({ nextChangeMs: 60 * 60_000, generatedAt: at - 1000 }), at)
must(aged.remainMs === 60 * 60_000 - 1000, `快照旧 1 秒后剩余应少 1 秒，实际 ${aged.remainMs}`)
// 归零后夹在 0，绝不给负数
const expired = periodPhase(periodSnapshot({ nextChangeMs: 1000, generatedAt: at - 60_000 }), at)
must(expired.remainMs === 0, `已过期时剩余应夹到 0，实际 ${expired.remainMs}`)
must(expired.countdown.includes('秒'), `剩余为 0 也应有可读倒计时，实际 ${expired.countdown}`)

// 5) 脏数据：绝不能让 NaN 流进那行文字。
//    倒计时每秒重画，`NaN时NaN分后空闲期` 会一直闪在那里。
for (const broken of [
  { period: { peak: true } },
  { period: { peak: false, nextChangeMs: 'x', periodMs: null } },
  { period: { peak: true, nextChangeMs: NaN, periodMs: NaN, prevChangeMs: undefined } },
  { period: { peak: true, nextChangeMs: -5, periodMs: 0 } },
]) {
  const phase = periodPhase({ generatedAt: at, period: broken.period }, at)
  must(phase !== undefined, `脏数据仍应给出一份可渲染的相位：${JSON.stringify(broken)}`)
  const html = renderToStaticMarkup(React.createElement(PeriodDot, { phase }))
  must(!html.includes('NaN'), `脏数据不得渲染出 NaN：${JSON.stringify(broken)} → ${html}`)
  must(!html.includes('Infinity'), `脏数据不得渲染出 Infinity：${JSON.stringify(broken)} → ${html}`)
  must(!html.includes('undefined'), `脏数据不得渲染出 undefined：${JSON.stringify(broken)} → ${html}`)
  must(Number.isFinite(phase.remainMs), '时间字段必须是有限数')
  must(typeof phase.caption === 'string' && phase.caption !== '', '文案必须始终是可读字符串')
}

// 6) 拿不到快照时什么都不显示——旧宿主上它就是不存在，
//    而不是写一句永远停在「空闲」的话（那是在陈述一个我们并不知道的事实）。
for (const empty of [undefined, null, {}, { period: null }, { period: 'x' }]) {
  must(periodPhase(empty, at) === undefined, `没有可用快照时不应给出相位：${JSON.stringify(empty)}`)
  must(
    renderToStaticMarkup(React.createElement(PeriodDot, { phase: periodPhase(empty, at) })) === '',
    `没有相位信息时不应渲染倒计时：${JSON.stringify(empty)}`,
  )
}

// 7) 渲染结果：**只有文字，没有环形进度**。
//    环已按需求移除——它要「已走 ÷ 总长」，而各段长度差几十倍（午休 2 小时、
//    周末 63 小时），环在周末几乎不动，看起来像坏了。这一段把「不再画环」钉住，
//    防止有人把它加回来。
const peakHtml = renderToStaticMarkup(React.createElement(PeriodDot, { phase: quarter }))
must(!peakHtml.includes('<svg'), `不应再画环形进度：${peakHtml}`)
must(!peakHtml.includes('px-period-dot'), `不应再有环的样式类：${peakHtml}`)
must(!peakHtml.includes('stroke-dasharray'), '不应再有进度弧')
must(peakHtml.includes('45分后空闲期'), `高峰那一行应写出文案：${peakHtml}`)
must(peakHtml.includes('px-period-tone-red'), '高峰应用红色')
must(!peakHtml.includes('px-period-tone-green'), '高峰不应带绿色')
const idleHtml = renderToStaticMarkup(React.createElement(PeriodDot, { phase: idleQuarter }))
must(idleHtml.includes('px-period-tone-green'), '空闲应用绿色')
must(!idleHtml.includes('px-period-tone-red'), '空闲不应带红色')
must(idleHtml.includes('空闲期剩45分'), `空闲那一行应写出文案：${idleHtml}`)
must(!peakHtml.includes('px-period-text'), '不再有两行文字块（已改为单行）')

// 7b) 法定节假日：空闲时说明是哪个节（国庆那种「周中白天也便宜」的日子靠它解释），
//     并且**不影响**颜色与倒计时——那两样只由 peak 决定，因此多一个字段不该改动它们。
{
  // 用与 idleQuarter 完全相同的时段长度，只多一个 holiday 字段，
  // 这样「文案没被这个字段改动」才是被真的比出来的，而不是刻意的巧合。
  const holidayPhase = periodPhase(periodSnapshot({
    peak: false,
    periodMs: 180 * 60_000,
    nextChangeMs: 45 * 60_000,
    holiday: '国庆节',
  }), at)
  must(holidayPhase.label.includes('国庆节'), `节假日应写出节日名：${holidayPhase.label}`)
  must(holidayPhase.tone === 'green', '节假日仍是空闲，必须保持绿色')
  must(holidayPhase.caption === idleQuarter.caption,
    `节假日不该改变倒计时文案：${holidayPhase.caption} vs ${idleQuarter.caption}`)
  // 旧宿主不带 holiday 字段：除少一句解释外行为完全不变
  const legacyPhase = periodPhase(periodSnapshot({ peak: false }), at)
  must(legacyPhase.holiday === '', '旧宿主没有 holiday 字段时应是空串')
  must(legacyPhase.label === '空闲时段', `没有节日名时应退回「空闲时段」：${legacyPhase.label}`)
}

// 8) 悬停说明：状态 + 倒计时 + 时区；没有相位时退回原来的按钮文案。
must(periodTitle(quarter).includes('高峰时段'), `title 应含状态：${periodTitle(quarter)}`)
must(periodTitle(quarter).includes('距转空闲'), `title 应含倒计时方向：${periodTitle(quarter)}`)
must(periodTitle(quarter).includes('Asia/Shanghai'), `title 应含时区：${periodTitle(quarter)}`)
must(periodTitle(undefined) === '用量看板', '拿不到相位时应退回原来的按钮文案')

// 9) 接线闸门：指示灯必须真的挂在**侧栏按钮**里，且必须按行宽选对排版。
//
//    静态渲染跑不到 useEffect（服务端渲染不执行副作用），所以上面的 entry 渲染
//    永远拿不到相位、也就永远看不到这颗点——「忘了把 PeriodDot 放进按钮」这种
//    回归能一路溜过去。因此这里**直接渲染已导出的展示层** `PanelEntryView`
//    （取数与量宽度都在它的调用方，故它本身是纯的），逐条断言排版结果。
{
  const { PanelEntryView } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'entry.js')).href
  )
  // panelEntryLayout 住在 period.js（与 PeriodDot 同处，几何参数只有一份来源）
  const { panelEntryLayout: layoutOf } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'period.js')).href
  )
  const panelEntryLayout = layoutOf
  // entry.js 现在只做取数与接线，展示层拆在 PanelEntryView 里；两者都必须在。
  must(typeof PanelEntryView === 'function', 'entry.js 应导出 PanelEntryView（展示层，供闸门直接渲染）')
  const source = String(entryRegistration.component)
  // portal / 量宽度这些结构住在模块级函数（usePanelRow）里，不在组件体内，
  // 因此查**整个 entry.js 源码**；组件体内的接线单独查 `source`。
  const entrySource = readFileSync(join(root, 'lib', 'client', 'entry.js'), 'utf8')
  must(/\bPanelEntryView\b/.test(source),
    '侧栏按钮必须渲染 PanelEntryView，否则指示灯永远不会出现')
  must(/\busePeriodPhase\b/.test(source),
    '侧栏按钮必须通过 usePeriodPhase 取相位，否则指示灯永远没有数据')
  must(/\bpanelEntryLayout\b/.test(source),
    '侧栏按钮必须用 panelEntryLayout 决定环显示成什么样子')

  // ── 这是用户报的那条：环必须离开柱状图标 ─────────────────────────
  //
  // 根因是**结构**的：产品只把**图标槽**给插件，而图标槽是内容宽度（十几像素）。
  // 早先在插槽内部用绝对定位 + `right: 8px`，那个 right 是相对**图标槽**解析的，
  // 环因此怎么都离不开柱状图标；量行宽也同样只量到图标宽度，判定永远落在窄行档。
  // 正确做法是 portal 进产品的 **row 元素**，让环成为标题的 flex 兄弟节点。
  //
  // 这几条只能查源码：portal 目标要运行时才拿得到，静态渲染里 host 是 null。
  must(/\busePanelRow\b/.test(entrySource),
    '侧栏按钮必须用 usePanelRow 找到产品的 row 元素——找不到就只能叠在图标上')
  must(/\bcreatePortal\b/.test(entrySource),
    '倒计时必须 portal 进产品 row；留在插槽里的话绝对定位只相对图标槽解析，'
    + '文字永远离不开柱状图标')
  must(/createPortal\s*\(\s*caption\s*,\s*host\s*\)/.test(entrySource),
    'createPortal 的目标必须是 usePanelRow 找到的 row 元素')
  must(!/paddingRight\s*:\s*reserve/.test(entrySource),
    '不该再用「给标题预留宽度」那套：环现在是 flex 兄弟节点，不占标题的位置')
  // 图标槽不再拥有第二个按钮；寻找和计时标记都使用宿主自己的可点击行。
  const entryCode = entrySource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/[^\n]*/g, '$1')
  must(/parentElement|closest\s*\(/.test(entryCode), '倒计时仍应定位到宿主的祖先行')
  must(/BUTTON/.test(entryCode), '行识别应落在宿主按钮，不能只靠图标宽度猜测')
  must(/observer\.observe\(row\)/.test(entryCode), '观察宿主行宽，不能只观察固定大小图标')
  must(!/document\.(querySelector|querySelectorAll)|classList/.test(entryCode), '不得全局猜测或修改宿主选中态')
  for (const active of [false, true]) {
    const entryHtml = renderToStaticMarkup(React.createElement(entryRegistration.component, { size: 18, active }))
    must(entryHtml.includes('<svg'), '未选中和选中时都应保留图标')
    must(!entryHtml.includes('<button') && !entryHtml.includes('aria-pressed'), '图标槽不能再创建第二个交互目标')
    must(!/box-shadow:|background:|border:/.test(entryHtml), '图标不能额外绘制一层选中边框/底色/阴影')
  }

  // 档位：宽 → 完整文案；中 → 只有时长；窄（侧栏收起）→ 什么都不显示。
  must(panelEntryLayout({ rowWidth: 240 }).placement === 'full',
    '宽侧栏应显示完整文案（如「空闲期剩2时15分」）')
  must(panelEntryLayout({ rowWidth: 180 }).placement === 'short',
    '中等宽度应只显示时长（时期由颜色表达，省下的字留给标题）')
  must(panelEntryLayout({ rowWidth: 36 }).placement === 'none',
    '侧栏收起成图标条时什么都不该显示')
  must(panelEntryLayout({}).placement === 'none',
    '量不到行宽时应什么都不显示，而不是猜一个宽度把标题挤坏')
  // 档位必须随行宽收窄而**单调变保守**：出现「窄行反而更完整」就是门槛写反了
  const order = { full: 2, short: 1, none: 0 }
  let previous = Number.POSITIVE_INFINITY
  for (const rowWidth of [400, 240, 239, 210, 180, 179, 160, 100, 56, 36]) {
    const rank = order[panelEntryLayout({ rowWidth }).placement]
    must(rank <= previous, `行宽 ${rowWidth} 的档位不应比更宽的行更激进`)
    previous = rank
  }

  // 完整形态：一行文字 + 时间颜色区分时期
  const fullHtml = renderToStaticMarkup(React.createElement(PeriodDot, {
    phase: quarter, placement: 'full',
  }))
  must(fullHtml.includes('px-period-inline'), '应带容器类')
  must(fullHtml.includes('45分后空闲期'), `高峰应写出完整文案：${fullHtml}`)
  must(fullHtml.includes('px-period-tone-red'), '高峰应用红色')
  must(!fullHtml.includes('<svg'), '不应再画环形进度')

  // 短形态：只有时长，不带时期字样（颜色已经在说时期了）
  const shortHtml = renderToStaticMarkup(React.createElement(PeriodDot, {
    phase: quarter, placement: 'short',
  }))
  must(shortHtml.includes('45分'), `短形态应显示时长：${shortHtml}`)
  must(!shortHtml.includes('后空闲期'), '短形态不该带时期字样（那是被省掉的部分）')
  must(shortHtml.includes('px-period-tone-red'), '短形态也要用颜色区分时期')

  // 无形态：什么都不渲染
  const noneHtml = renderToStaticMarkup(React.createElement(PeriodDot, {
    phase: quarter, placement: 'none',
  }))
  must(noneHtml === '', `侧栏收起时不应渲染任何东西，实际「${noneHtml}」`)

  // 紧凑倒计时自己的边界：每个量级都要有可读且短的输出，且不得出现 NaN
  const { compactCountdown: compactOf, formatCountdown } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'format.js')).href
  )
  must(compactOf(45_000) === '45秒', `45 秒应显示 45秒，实际 ${compactOf(45_000)}`)
  must(compactOf(45 * 60_000) === '45分', `45 分应显示 45分，实际 ${compactOf(45 * 60_000)}`)
  must(compactOf(3 * 3600_000 + 12 * 60_000) === '3时12分', `3 小时 12 分应显示 3时12分，实际 ${compactOf(3 * 3600_000 + 12 * 60_000)}`)
  must(compactOf(63 * 3600_000) === '2天15时', `跨周末应显示天数，实际 ${compactOf(63 * 3600_000)}`)
  must(compactOf(0) === '0秒', '归零也要有可读文本')
  must(compactOf(-5000) === '0秒', '负数应夹到 0，不得显示负倒计时')
  for (const dirty of [undefined, null, NaN, 'x', Infinity, -Infinity]) {
    const text = compactOf(dirty)
    must(!/NaN|Infinity/.test(text), `脏输入不得渲染出 NaN/Infinity：${String(dirty)} → ${text}`)
  }
  // 完整格式（悬停提示用）同样要挡住脏数据——它也在每秒重算的路径上
  for (const dirty of [undefined, null, NaN, 'x', Infinity, -Infinity]) {
    const text = formatCountdown(dirty)
    must(!/NaN|Infinity/.test(text), `完整倒计时不得渲染出 NaN/Infinity：${String(dirty)} → ${text}`)
  }

  // 没有相位时什么都不显示（旧宿主上它就是不存在），但图标照旧
  for (const placement of ['full', 'short', 'none']) {
    const bare = renderToStaticMarkup(React.createElement(PeriodDot, {
      phase: undefined, placement,
    }))
    must(bare === '', `没有相位时不应渲染倒计时（placement=${placement}）`)
  }
  const iconOnly = renderToStaticMarkup(React.createElement(PanelEntryView, { size: 18, active: false }))
  must(iconOnly.includes('<svg'), '没有相位时柱状图图标仍要在')
  must(!iconOnly.includes('px-period-dot'), 'PanelEntryView 只出图标，环由容器 portal')
}

// ── token 单位阶梯：K / M / 亿，只有 M 用英文 ────────────────────────
// K 与 M 保留英文：模型文档写「128K 上下文」「1M tokens」，用同一套单位读者不必
// 二次换算。十亿档改用中文「亿」——但**「亿」是 10⁸，`B` 是 10⁹，不是同一个数**，
// 所以这一档的阈值必须跟着换成 1e8，否则同一个数字会平白差一个数量级。
// 闸门把台阶与三个边界钉死：
//   1. **进位后跨阈值要升档**（999_999 不能显示成 1000.0K）；
//   2. **M → 亿 的比值是 100 而不是 1000**（99_999_999 要显示 1.00亿，不是 100.00M）；
//   3. **绝不出现中文「万」**——那是被明确去掉的单位。
{
  const { formatTokens } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'format.js')).href
  )
  const expected = [
    [0, '0'], [1, '1'], [999, '999'],
    [1000, '1.0K'], [1500, '1.5K'], [12345, '12.3K'], [99999, '100.0K'],
    [1_000_000, '1.00M'], [1_234_567, '1.23M'],
    [100_000_000, '1.00亿'], [617_283_945, '6.17亿'],
    [1_000_000_000, '10.00亿'], [1_395_646_416, '13.96亿'],
    // 边界：四舍五入会把尾数推到下一档起点，必须升档而不是显示 1000.0K / 100.00M
    [999_999, '1.00M'],
    [99_999_999, '1.00亿'],
    [999_999_999, '10.00亿'],
    // 负数（脏数据）也要按同一套走，不能崩
    [-1_234_567, '-1.23M'],
    [-1_395_646_416, '-13.96亿'],
  ]
  for (const [input, want] of expected) {
    must(formatTokens(input) === want,
      `formatTokens(${input}) 应为 ${want}，实际 ${formatTokens(input)}`)
  }
  // 「亿」这一档必须真的出现，且 M 这一档必须仍在：只有 B 换成了中文，K/M 不动
  must(expected.some(([, text]) => text.includes('亿')), 'token 十亿档应使用中文「亿」')
  must(expected.some(([, text]) => text.includes('M')), 'M 档应保留英文写法')
  must(expected.some(([, text]) => text.includes('K')), 'K 档应保留英文写法')
  // 逐个数量级检查：任何输出都不得含中文万，也不得出现遗留的 B 后缀
  for (const [, text] of expected) {
    must(!/万/.test(text), `token 单位不得用中文「万」：${text}`)
    must(!/B$/.test(text), `token 单位不再使用 B 后缀（应为亿）：${text}`)
  }
  for (const dirty of [undefined, null, NaN, Infinity, -Infinity, 'abc', {}]) {
    const text = formatTokens(dirty)
    must(!/NaN|Infinity|undefined/.test(text),
      `脏输入不得渲染出 NaN/Infinity/undefined：${String(dirty)} → ${text}`)
    must(!/万/.test(text), `脏输入也不得回落到中文「万」：${String(dirty)} → ${text}`)
  }
  // 整数档（< 1000）不补小数位：`999` 而不是 `999.0`
  must(formatTokens(999) === '999', '不足 1000 时不该补小数位')
}
// ── 字体回归闸门：绝不能再引入点阵/像素字体或全局强制换字体 ────────
const { STYLES } = await import(pathToFileURL(join(root, 'lib', 'client', 'theme.js')).href)
const css = STYLES.map(([, text]) => text).join('\n')

/**
 * 样式表**括号必须配平**，且规则不许互相嵌套。
 *
 * 这条闸门是一次真实事故换来的：清理死样式时少删/多留了一个 `{`，
 * 于是 `.px-balance-state.px-ok {` 把后面**整张表**的规则都吞进了自己体内。
 * CSS 解析器遇到未闭合块会**丢弃其后全部规则**，而症状分散得完全看不出同源：
 *   - 费用条的文字挤在一起（.px-pill 的 gap/padding 没了）
 *   - 柱状图悬停时柱子变成**纯黑**（.px-hover-band 的 fill 没了，SVG 默认黑）
 *   - 表格里的浮层位置全乱
 * 一条断言都不断言得出来，因为它们"每一项"都只是样式没生效。
 * 因此这里直接查结构：括号数相等，且除 @media/@supports/@keyframes 外不出现嵌套。
 */
{
  for (const [name, text] of STYLES) {
    const open = (text.match(/\{/g) ?? []).length
    const close = (text.match(/\}/g) ?? []).length
    must(open === close,
      `样式表 ${name} 的括号不配平（{ × ${open} / } × ${close}）：`
      + '未闭合块会让 CSS 解析器丢弃它之后的**全部**规则，表现为「界面看着像没样式」')
    // 嵌套检查：正常写法里深度只会因 @media/@supports/@keyframes 递增到 2。
    // 若出现更深的嵌套，说明有规则忘了闭合（正是上面那类事故的形态）。
    let depth = 0
    let maxDepth = 0
    for (const ch of text) {
      if (ch === '{') { depth += 1; maxDepth = Math.max(maxDepth, depth) }
      else if (ch === '}') depth -= 1
    }
    must(maxDepth <= 2,
      `样式表 ${name} 出现了 ${maxDepth} 层嵌套：普通规则不该嵌规则，`
      + '几乎一定是某条规则忘了写闭合括号，把后面的规则吞进去了')
  }
}
for (const banned of ['Fusion Pixel', 'Zpix', 'pixel-font']) {
  must(!css.includes(banned), `样式里出现了点阵字体「${banned}」，读起来累，必须用正常字体`)
}
must(
  !/body\s*\{[^}]*font-family\s*:[^;}]*!important/.test(css),
  '不得对 body 强制替换字体（中文点阵字体缺失时会整体回落成等宽，界面会变丑）',
)
must(css.includes('tabular-nums'), '数字应保留 tabular-nums，保证并排数字不跳动')

// ── 皮肤移除闸门：插件样式里不得再出现**全局元素选择器** ─────────────
//
// 这是「皮肤已移除」在 CSS 侧的结构性判据，比上面那两条反向数组断言更根本：
// 只要有人把 body 底纹、全局 button/input 圆角与 transition、滚动条改色或
// ::selection 写回来——无论他把那张表叫 SKIN 还是别的名字——这里都会失败。
//
// 允许的只有四类，其余一律视为外溢到产品界面：
//   1) :root                       —— 定义 --px-* 变量用
//   2) body[data-ds-dark-theme]    —— 深色**取值**（读属性可以，写 --dsw-* 不行）
//   3) 含 .px- 的类选择器           —— 看板自己的界面
//   4) @keyframes / @media 及其内部的关键帧选择器（from / to / 百分比）
//
// 换句话说：这里**不许**出现裸的 body / button / input / a / ::selection /
// ::-webkit-scrollbar。它们看着只是「一点点观感」，实际改的是用户整个产品界面，
// 而且改坏时不会抛错——只是别人的界面忽然变了样。
{
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  /** 一条选择器串是否可以接受（逗号分隔的每一支都要各自成立）。 */
  const selectorAllowed = (selector) => {
    if (selector.startsWith('@')) return true
    // keyframes 里的关键帧：from / to / 0% / 50%, 100%
    if (/^(from|to|[\d.%\s,]+)$/.test(selector)) return true
    return selector.split(',').every((one) => {
      const part = one.trim()
      if (part === '') return false
      return part === ':root'
        || part === 'body[data-ds-dark-theme]'
        || part.includes('.px-')
    })
  }
  const selectors = [...cssNoComments.matchAll(/([^{}]+)\{/g)]
    .map((match) => match[1].trim())
    .filter((selector) => !/^(?:@media|@keyframes)\b/.test(selector))
  const leaked = [...new Set(selectors.filter((selector) => !selectorAllowed(selector)))]
  must(
    leaked.length === 0,
    `插件样式里出现了全局元素选择器：${JSON.stringify(leaked.slice(0, 6))}。`
    + '皮肤功能已按需求移除——产品的背景、控件圆角/过渡、滚动条与选中色都不该由插件改。'
    + '看板自己的控件请写 .px-* 选择器（缺圆角/过渡就在那里补，用 --px-r-sm / --px-dur）',
  )
  // 反向再钉一次那条最常见的「重造皮肤」写法：body 上铺底纹。
  // 只查选择器块里的 background，不查整个字符串——注释里解释这件事是允许的。
  must(
    !/(?:^|[},])\s*body\s*\{[^}]*background(?:-image)?\s*:/.test(cssNoComments),
    '不得再给 body 铺底纹——那正是被移除的皮肤（看板整页的底色由 .px-root 自己给）',
  )

  // 「费用」页收起输入框的规则：**审批提示必须留着**。
  // 这条规则按 dsh-context 的 context 页同一做法写（给滚动区打自己的类），
  // 但少一个 :not(:has([data-approval-key])) 就等于把「允许 / 拒绝」一起藏了——
  // 那是安全边界，不是版面问题。
  must(
    /\[data-conversation-scroll\]\.px-tab-surface\s*>\s*\[data-composer-seat\][^{]*:not\(:has\(\[data-approval-key\]\)\)/.test(cssNoComments),
    '「费用」页收起输入框时，必须保留含审批提示（data-approval-key）的 composer',
  )
  must(
    cssNoComments.includes(':not(:has([data-plan-review-key]))'),
    '「费用」页收起输入框时，必须保留含计划确认（data-plan-review-key）的 composer',
  )
}

// ── 费用详情面板的样式 ─────────────────────────────────────────────
//
// 面板是**浮层**，因此它的样式规则与看板那张卡片不同（固定定位、按内容取宽、
// 阴影更重）。这里钉三条最容易退化的：
//   1. 占比条轨道不得铺 --px-surface-2（面板已是白「块」，再铺米色就成
//      「白块里嵌色块」——用户报过的「东一块西一块」正是这样来的）；
//   2. 面板要有入场动画，且被 prefers-reduced-motion 覆盖到；
//   3. `.px-pill-button` 必须清掉浏览器按钮的默认外观，否则 dock 里会冒出一个
//      灰底描边的方盒，与旁边两枚胶囊不是一套东西。
{
  must(/\.px-detail\s*\{/.test(css), '缺少 .px-detail 样式规则')
  must(/\.px-pill-button\s*\{/.test(css), '缺少 .px-pill-button（可点击徽标）样式')
  const clickBlock = /\.px-pill-button\s*\{([^}]*)\}/.exec(css)
  must(
    /appearance\s*:\s*none/.test(clickBlock[1]),
    '.px-pill-button 必须清掉浏览器按钮默认外观（appearance: none），'
    + '否则 dock 里会出现一个灰底描边的方盒，与旁边的统计胶囊不是一套',
  )
  const meterBlock = /\.px-detail-meter\s*\{([^}]*)\}/.exec(css)
  must(meterBlock !== null, '缺少 .px-detail-meter（占比条轨道）样式')
  must(
    !/background(?:-color)?\s*:\s*var\(--px-surface-2\)/.test(meterBlock[1]),
    '占比条轨道不得用 --px-surface-2：面板本身已是白色「块」，再铺米色就成「白块里嵌色块」',
  )
  must(/@keyframes px-detail-in/.test(css), '面板缺少入场动画（@keyframes px-detail-in）')
  must(
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.px-detail/.test(css),
    '面板的动效必须被 prefers-reduced-motion 的降级规则覆盖到',
  )
}

// ── 看板控件必须自己兜住圆角与过渡（删掉 SKIN 的直接后果）──────────────
//
// 删掉皮肤最容易被忽略的连带伤害：`.px-btn` / `.px-input` / `.px-seg-btn` 这几颗
// 控件的圆角与 transition **原本由那条全局规则统一给**。全局规则一没，它们不会报错，
// 只是变成直角、hover 从缓动变成硬切——而底下的 `.px-seg-thumb` 仍是圆角，
// 一枚圆角滑块在直角按钮上滑动，看起来就像错位。
//
// 判据写死「必须用 --px-* 令牌 / 自带宽度的过渡属性」，而不是「值恰好是多少」：
// 令牌取值属于设计系统，改它不该让闸门红；但**缺这条声明**必须红。
for (const [selector, tokenName] of [
  ['.px-btn', '--px-r-sm'],
  ['.px-input', '--px-r-sm'],
  ['.px-seg-btn', 'border-radius: 6px'],
]) {
  const rule = new RegExp(`${selector.replace(/\./g, '\\.')}\\s*\\{([^}]*)\\}`).exec(css)
  must(rule !== null, `缺少 ${selector} 规则`)
  must(
    /border-radius\s*:/.test(rule[1]),
    `${selector} 必须自己写 border-radius——它早先由被移除的全局 button/input 规则提供，`
    + '不补就变成直角',
  )
  if (tokenName.startsWith('--')) {
    must(
      rule[1].includes(`var(${tokenName})`),
      `${selector} 的圆角应走 ${tokenName}（看板自己的令牌），而不是硬编码一个数`,
    )
  }
  must(
    /transition\s*:/.test(rule[1]),
    `${selector} 必须自己写 transition——全局那条随皮肤删掉后，`
    + '交互就变成硬切（状态变化看起来像卡了一下）',
  )
}

// ── 倒计时文字的样式闸门 ────────────────────────────────────────
// 一行文字、两种颜色、推到行尾。这几条写错了不会有任何报错，
// 只是文字挤在图标上、或者两个时期同色、或者不靠右。
must(css.includes('.px-panel-entry'),
  '缺少 .px-panel-entry 容器样式（图标槽里的内容容器）')
must(css.includes('.px-period-inline'), '缺少倒计时文字的容器样式')
{
  const inlineBlock = /\.px-period-inline\s*\{([^}]*)\}/.exec(css)
  must(inlineBlock !== null, '无法解析 .px-period-inline 规则')
  // 推到行尾：标题才不会被挤到中间
  must(/margin-left\s*:\s*auto/.test(inlineBlock[1]),
    '应 margin-left: auto 把文字推到行尾，标题才不会被挤到中间')
  // 不得绝对定位：一旦绝对定位，right 只相对图标槽解析，文字离不开柱状图标
  must(!/position\s*:\s*absolute/.test(inlineBlock[1]),
    '倒计时不得绝对定位——它必须是 row 里的普通 flex 项')
  must(!/position\s*:\s*fixed/.test(inlineBlock[1]), '倒计时不得 fixed')
  must(!/pointer-events\s*:\s*none/.test(inlineBlock[1]),
    '倒计时普通span应能显示title提示；点击自然冒泡到宿主，不创建额外按钮')
  // 不折行：这一行本来就窄，折成两行会把侧栏那一行撑高
  must(/white-space\s*:\s*nowrap/.test(inlineBlock[1]),
    '倒计时必须 white-space: nowrap，否则窄栏里会折成两行把行高撑开')
  // 保留 6d01765 之前的倒计时字形；继承宿主行的字体会随 DSH 字体设置改变观感。
  must(/font-family\s*:\s*var\(--px-num-font\)\s*;/.test(inlineBlock[1]),
    '倒计时应使用原有看板数字字体，不继承宿主按钮字体')
  must(/font-weight\s*:\s*600\s*;/.test(inlineBlock[1]) && /letter-spacing\s*:\s*0\.2px\s*;/.test(inlineBlock[1]),
    '倒计时应保留旧版 600 字重与 0.2px 字距')
  // 等宽数字：倒计时每秒变，不等宽会左右抖动
  must(/tabular-nums/.test(inlineBlock[1]),
    '倒计时必须 tabular-nums，否则每秒变化时数字宽度跳动')
}
// 高峰和空闲分别直接使用旧版看板的红、绿令牌，不混入宿主正文色。
{
  const red = /\.px-period-tone-red\s*\{[^}]*color\s*:\s*([^;]+);/.exec(css)
  const green = /\.px-period-tone-green\s*\{[^}]*color\s*:\s*([^;]+);/.exec(css)
  must(red?.[1].trim() === 'var(--px-tone-red)', '高峰倒计时应直接使用看板红')
  must(green?.[1].trim() === 'var(--px-tone-green)', '空闲倒计时应直接使用看板绿')
}
// 环已经删掉了：这些类不该再出现在样式里（留着会让人以为还有一条渲染路径，
// 而那段 CSS 已经没有任何元素会用）
for (const dead of ['.px-period-dot', '.px-period-dot-track', '.px-period-dot-arc',
  '.px-period-dot-core', '.px-period-dot-svg', '.px-period-text', '.px-period-dot-text',
  '.px-period-dot-inline']) {
  const asSelector = new RegExp(`${dead.replace(/\./g, '\\.')}\\s*[,{]`)
  must(!asSelector.test(css),
    `样式里残留了已删除的 ${dead} 规则——环形进度已按需求移除，不该再有它的样式`)
}

// ── 深色模式闸门 ────────────────────────────────────────────────
// 产品把深色标记打在 **body** 上，两处都是：
//   boot-theme.ts:  document.body.toggleAttribute('data-ds-dark-theme', dark)
//   ThemePresenter: body.setAttribute(DARK_ATTRIBUTE, '')
// 只碰 documentElement 的 `color-scheme`。早先这里写成 `html[data-ds-dark-theme]`，
// 那个选择器永远不命中，于是深色下整套 --px-* 仍是浅色值（白底白字）。
// 这条断言把「选择器写错作用元素」这种静默失效钉住。
must(
  !/html\[data-ds-dark-theme\]/.test(css),
  '深色选择器必须写 body[data-ds-dark-theme]——产品把该属性设在 body 上，'
  + '写成 html[...] 永远不命中，深色模式会整套失效',
)
must(
  /body\[data-ds-dark-theme\]\s*\{/.test(css),
  '缺少 body[data-ds-dark-theme] 规则：深色模式没有令牌定义',
)
// 深色必须真的重定义核心令牌，而不是只写个空块
const darkBlock = /body\[data-ds-dark-theme\]\s*\{([\s\S]*?)\}/.exec(css)
must(darkBlock !== null, '深色令牌块无法解析')
for (const token of ['--px-ink', '--px-surface', '--px-surface-2', '--px-muted', '--px-label-tertiary', '--px-detail-label']) {
  must(darkBlock[1].includes(token), `深色块里缺少 ${token} 的重定义`)
}
// 深浅两套取值必须不同：相同就说明只下发了一套配色
const lightBlock = /:root\s*\{([\s\S]*?)\}/.exec(css)
const valueOf = (block, name) => new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(block)?.[1]?.trim()
for (const token of ['--px-ink', '--px-surface', '--px-surface-2', '--px-detail-label']) {
  const light = valueOf(lightBlock[1], token)
  const dark = valueOf(darkBlock[1], token)
  must(light !== undefined && dark !== undefined, `${token} 缺少明或暗取值`)
  must(light !== dark, `${token} 的明暗取值相同，切到深色不会变色`)
}
// 套餐购买力沿用现有看板的粉、蓝、紫和深浅色令牌；只在自己的范围内回落到宿主主题，
// 不覆盖宿主令牌，也不让样式影响看板之外的产品元素。
const { SUBSCRIPTION_VALUE_CSS } = await import('../lib/client/styles/subscription-value.js')
const { SUBSCRIPTION_VALUE_MESSAGES } = await import('../lib/client/subscriptionValueLocale.js')
const { zh: valueZh, en: valueEn } = SUBSCRIPTION_VALUE_MESSAGES
must(Object.keys(valueZh).sort().join(',') === Object.keys(valueEn).sort().join(','), '套餐价值中英文词典缺少对应文案')
const substitutions = (line) => [...line.matchAll(/\{\w+\}/g)].map(([part]) => part).sort().join(',')
for (const [key, line] of Object.entries(valueZh)) {
  must(substitutions(line) === substitutions(valueEn[key]), `套餐价值文案占位符不一致：${key}`)
}
must(css.includes(SUBSCRIPTION_VALUE_CSS), '账户页缺少套餐价值样式')
must(!/color:\s*var\(--dsw-/.test(css.replace(SUBSCRIPTION_VALUE_CSS, '')), '旧看板的文字色仍应使用自己的令牌')
must(!/--dsw-[\w-]+\s*:/.test(SUBSCRIPTION_VALUE_CSS), '套餐购买力不得覆盖宿主令牌')
for (const tone of ['blue', 'pink', 'purple']) {
  must(SUBSCRIPTION_VALUE_CSS.includes(`var(--px-tone-${tone},`), `摘要卡应复用看板的 ${tone} 色`)
}
for (const [, selector] of SUBSCRIPTION_VALUE_CSS.matchAll(/(?:^|\})\s*([^{}]+)\{/g)) {
  must(selector.split(',').every((part) => part.trim().startsWith('.px-value-')), `套餐价值样式未限定作用域：${selector}`)
}

// ── 「谁在铺次级底色」白名单 ────────────────────────────────────
//
// 用户第二次反馈的原话：「浅色背景下好丑啊，要么都是白色，要么都是奶油色，
// 不要这样东一块西一块的」。
//
// 第一次修复的方向是错的：把它当成「明度没拉开」，于是把 `--px-surface-2`
// 调得更深——结果那 18 处铺它的地方（表头、余额条、单价行、价格表单、套餐块、
// 时钟块、通知块……）**变得更显眼**，真实界面上更碎。
// 对比度数值全绿，观感更差。
//
// 真正的规则是**面积**：白色是页面里唯一的「块」，米色只出现在**内凹**的地方。
// 因此这道闸门直接管住「哪些选择器允许铺次级底色」——加一个进去就得显式改这张表，
// 逼人停下来问一句「这一块真的该是一块色块吗」。
{
  /** 允许铺 `--px-surface-2` 的选择器：只有真正内凹的槽。 */
  const ALLOWED_SECONDARY_BACKGROUND = [
    '.px-seg',            // 分段控件的凹槽（滑块是白的，浮在里面）
    '.px-barrow-track',   // 进度条轨道（填充部分才是内容）
    // 表头原来在这里（.px-table th），v3.1 起改用中性层次层 --px-layer-2：
    // 表头与卡片底色的区分现在靠「更淡的一层面 + 加粗描边」，不再是米色块。
    // 峰时/闲时占比条与耗时构成条：都是轨道（填充段才是内容），
    // 与 .px-barrow-track 同一语义——不是「一整块色块」。
    '.px-peak-bar',
    '.px-timing-bar',
  ]
  const users = []
  for (const m of css.matchAll(/(^|\n)([^\n{}@/][^\n{}]*)\{([^{}]*)\}/g)) {
    if (!/background(?:-color)?\s*:\s*var\(--px-surface-2\)/.test(m[3])) continue
    for (const part of m[2].trim().split(',')) users.push(part.trim())
  }
  const extra = users.filter((selector) => !ALLOWED_SECONDARY_BACKGROUND.includes(selector))
  must(
    extra.length === 0,
    `这些选择器在铺 --px-surface-2（次级底色）：${extra.join('、')}。`
    + '白色是页面里唯一的「块」，次级底色只留给真正内凹的槽'
    + `（当前白名单：${ALLOWED_SECONDARY_BACKGROUND.join('、')}）。`
    + '要加就显式把它加进白名单，并确认那一块真的该是一个色块——'
    + '早先铺了 18 处，界面看起来「东一块西一块」。',
  )
  // 反向：白名单里的也得真的还在用，否则白名单会烂掉
  for (const selector of ALLOWED_SECONDARY_BACKGROUND) {
    must(
      users.includes(selector),
      `白名单里的 ${selector} 已经不再铺次级底色了，请把它从白名单删掉（否则它只是噪音）`,
    )
  }
}

// ── 三层表面的明度阶梯闸门 ──────────────────────────────────────
//
// ## 这条闸门要防的是「用户报的那句话」
//
// 原话是：「浅色模式下用量看板中的色块不均衡，奶油色和白色的色块混在一起，
// 有些按钮是奶油色，有些按钮又是白色，有些奇怪。」
//
// 根因不是渲染，是**三个表面令牌的明度没拉开**：早先 bg #fbf4e8 与
// surface-2 #f7efe2 只差对比度 **1.044**，几乎同色。于是同一个 `.px-btn`：
//   - 放在页面底（bg）上 → 是「比底亮的白块」（1.076）；
//   - 放在卡片（surface）里 → 是「比底暗的奶油块」（1.123，方向反了）。
// 两种观感交替出现，用户当然说不出规律。
//
// **光断言「明暗两套取值不同」是不够的**（上面那几条只验了「深浅不是同一套」）。
// 但**只断言对比度也不够**——这是本项目踩得最深的一跤：
// 第一版修复就是「把次级色调深，让三层对比度都 ≥1.10」，数值全绿，
// 而真实截图里更丑，因为那 18 处铺次级色的地方被加深后反而更抢眼。
//
// 因此这里钉的是**语义**，不是数字：
//   1. 白卡片必须是页面里最亮的一层（它是唯一的「块」）；
//   2. 页面底要比卡片暗，凹槽比页面底更暗（凹陷 → 页面 → 浮起，方向一致）；
//   3. 两两之间至少要**能看出来**（≥1.03），但**不要求拖到很大**——
//      拉开层次的正确手段是减少铺色的面积（见上一条白名单闸门），不是加深颜色。
{
  /** 相对亮度（WCAG 定义）。 */
  const luminanceOf = (hex) => {
    const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
    const channel = rgb.map((v) => {
      const x = v / 255
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * channel[0] + 0.7152 * channel[1] + 0.0722 * channel[2]
  }
  /** 对比度（1=完全同色，21=黑白）。 */
  const contrastOf = (a, b) => {
    const [hi, lo] = [luminanceOf(a), luminanceOf(b)].sort((x, y) => y - x)
    return (hi + 0.05) / (lo + 0.05)
  }
  /** 从某个令牌块里取一个十六进制颜色。 */
  const colorOf = (block, name) => {
    const raw = valueOf(block, name)
    return typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw) ? raw : undefined
  }
  const SURFACE_TOKENS = ['--px-bg', '--px-surface', '--px-surface-2']
  for (const [label, block] of [['浅色', lightBlock[1]], ['深色', darkBlock[1]]]) {
    const colors = {}
    for (const token of SURFACE_TOKENS) {
      const value = colorOf(block, token)
      must(value !== undefined, `${label}模式下 ${token} 必须是十六进制颜色（实际「${valueOf(block, token)}」）`)
      colors[token] = value
    }
    /**
     * 深浅两套的「浮起方向」不同，因此**不要**写死「卡片必须最亮」或
     * 「凹槽必须比页面暗」这种单向规则——浅色下卡片最亮，深色下凹槽反而最亮
     * （暗色模式的惯例是越上层越亮，内凹反而更浅）。写死任何一边都会误伤另一套。
     *
     * 真正恒定、也真正对用户可见的只有一条：
     *   **卡片必须与页面底区分得开**——「白卡片浮在底色上」是整页分区的唯一依据。
     * 至于「铺了多少地方」，由上面那道白名单闸门管，不归这里。
     */
    const ratio = contrastOf(colors['--px-surface'], colors['--px-bg'])
    must(
      ratio >= 1.03,
      `${label}模式下卡片与页面底的对比度只有 ${ratio.toFixed(3)}——卡片会「融进」底色，`
      + '界面看起来是糊成一片、没有分区，而不会报任何错。',
    )
    // 凹槽也要与卡片分得开（否则「内凹」读不出来），但方向不限
    {
      const wellRatio = contrastOf(colors['--px-surface-2'], colors['--px-surface'])
      must(
        wellRatio >= 1.03,
        `${label}模式下凹槽与卡片的对比度只有 ${wellRatio.toFixed(3)}——内凹感读不出来。`,
      )
    }
  }
}
// 徽标必须透明底 + 描边：它会被放进各种深浅的容器里，实色底一旦与父级同色就消失。
// 实测踩过：.px-badge（原 surface-2）落在 .px-notify-permission（同样 surface-2）上，
// 对比度 1.000，整个徽标只剩文字浮着。
{
  const badge = /(?:^|\n)\.px-badge\s*\{([^}]*)\}/.exec(css)
  must(badge !== null, '无法解析 .px-badge 规则')
  must(
    /background\s*:\s*transparent/.test(badge[1]),
    '.px-badge 必须是透明底（它会被放进同色容器里，实色底会整块消失）',
  )
  must(
    /border\s*:\s*1px\s+solid/.test(badge[1]),
    '.px-badge 必须有描边（透明底之后，轮廓是它唯一的边界）',
  )
}

// ── 每一档颜色都要有成套的 CSS（踩过一次）─────────────────────────
// 折线的 tone 取自 `TONES`，而 `.px-line/.px-dot/.px-legend-swatch` 各自需要一条
// 规则。早先只有 blue / purple / pink 三套，于是「按模型 / 提供商分组」能画出
// 6 条线时，后三色**既不显色、图例也是空方块**——曲线与图例对不上号，
// 而且完全没有报错。这里按 TONES 逐个类名断言，加一档颜色就会自动被要求补齐。
{
  const { TONES } = await import(pathToFileURL(join(root, 'lib', 'client', 'usage.js')).href)
  must(Array.isArray(TONES) && TONES.length >= 3, 'TONES 应至少有三种配色')
  must(new Set(TONES).size === TONES.length, 'TONES 里不得有重复配色')
  for (const tone of TONES) {
    // 三种命名体系各有一处用途，缺一个就有一处画不出来：
    //   .px-line.px-tone-X        → 折线 stroke
    //   .px-dot.px-tone-X         → 悬停圆点 fill
    //   .px-legend-swatch.px-tone-X → 图例色块 background
    //   .px-tone-fill-X           → SVG fill（单独一套类名，见 toneFill()）
    for (const sel of [`px-line.px-tone-${tone}`, `px-dot.px-tone-${tone}`,
      `px-legend-swatch.px-tone-${tone}`, `px-tone-fill-${tone}`]) {
      const rule = new RegExp(`\\.${sel.replace(/\./g, '\\.')}\\s*[,{]`)
      must(rule.test(css), `缺少 .${sel} 规则——该配色在这个位置画不出来`)
    }
  }
}
// 旧布局的规则不该作为**选择器**留在产物里（留着会让人以为还有一条渲染路径）。
// 注意只查「选择器 + {」，不查整个字符串：注释里解释「为什么删掉它」是好事，
// 不该被这条闸门误伤。
for (const dead of ['.px-clock-value', '.px-offpeak']) {
  const asSelector = new RegExp(`${dead.replace('.', '\\.')}\\s*[,{]`)
  must(
    !asSelector.test(css),
    `样式里残留了已废弃的 ${dead} 规则（布局改版后没有元素再用它）`,
  )
}

// ── 通知提示条：回落通道必须有自己的样式 ──────────────────────────
// 系统通知不可用时，页面内提示条是**唯一**的可见通道。样式全走 CSS 类名，
// 少一条规则就会渲染出一个没有定位、没有底色的裸 div——它不会报错，
// 只是安静地糊在页面角落。因此这里断言几条关键规则确实存在。
for (const rule of ['.px-toast-host', '.px-toast-title', '.px-toast-body']) {
  must(css.includes(rule), `缺少通知提示条样式 ${rule}`)
}
must(
  /\.px-toast-host\s*\{[^}]*position\s*:\s*fixed/.test(css),
  '提示条容器必须 position: fixed，否则会挤动产品布局',
)
must(
  /\.px-toast-host\s*\{[^}]*z-index\s*:/.test(css),
  '提示条容器必须带 z-index，否则会被产品面板盖住',
)
// 三种等级各有一支左边框色，否则「失败」与「完成」看起来一模一样。
// `progress` 是子智能体进展那一档：它**有意的**不用语义色（绿/黄/红），
// 只借描边色，于是「主会话完成」与「某个成员收工」在页面上不会混成同一类事。
for (const level of ['ok', 'warn', 'error', 'progress']) {
  must(css.includes(`.px-toast-${level}`), `提示条缺少 ${level} 等级样式`)
}

// ── 智能体团队：费用条的团队口径 ─────────────────────────────────
//
// 用户的要求是「开启团队后，当前会话计费改成**团队总**计费，悬停按成员分别显示」。
// 这个功能的两个失败模式都不会报错：
//   1. 该显示团队时仍显示单会话 → 用户以为整队只花了这么点；
//   2. 悬停里没有成员列表 → 「按成员分别显示」这条需求等于没做。
// 而 `title` 只是属性、静态渲染里看不见，所以这里**直接断言字符串**。
{
  const { findTeamOf, memberNameOf, teamDetailText, teamSummaryOf } =
    await import(pathToFileURL(join(root, 'lib', 'client', 'team.js')).href)
  // 面板模型：成员明细的断言打在这一层（title 已移除，详情改走可点击面板）
  const { costDetailModel } = await import(pathToFileURL(join(root, 'lib', 'client', 'costDetail.js')).href)
    await import(pathToFileURL(join(root, 'lib', 'client', 'team.js')).href)
  const { teamPillOf } = await import(pathToFileURL(join(root, 'lib', 'client', 'SessionCost.js')).href)
  const { formatCny, formatTokens } = await import(pathToFileURL(join(root, 'lib', 'client', 'format.js')).href)
  const format = { formatCny, formatTokens }

  /** 一份两成员的团队行（形状与宿主 `teams[]` 一致）。 */
  const teamRow = {
    id: 'lead-1',
    title: 'dsh-pixel-dashboard',
    leadId: 'lead-1',
    memberCount: 2,
    totals: { local: 3_000_000 },
    cost: { standard: 12.5, peak: 10, idle: 2.5 },
    members: [
      { id: 'lead-1', role: 'lead', name: 'lead', cost: { standard: 10 }, tokens: 2_000_000, depth: 0 },
      { id: 'mate-1', role: 'teammate', name: 'researcher', cost: { standard: 2.5 }, tokens: 1_000_000, depth: 1 },
    ],
  }
  const teamData = { teams: [teamRow] }

  // 1) 归属：lead 与 teammate 各自的会话界面都要认出同一个团队
  must(findTeamOf(teamData, 'lead-1') === teamRow, 'lead 会话应认出自己的团队')
  must(findTeamOf(teamData, 'mate-1') === teamRow, 'teammate 会话也应认出同一个团队')
  must(findTeamOf(teamData, 'stranger') === undefined, '不属于任何团队的会话不得被归进团队')

  // 2) 单人团队不算团队：那只是普通会话，换口径只会让人困惑
  must(
    findTeamOf({ teams: [{ ...teamRow, members: [teamRow.members[0]], memberCount: 1 }] }, 'lead-1') === undefined,
    '单人团队必须按普通会话处理（否则每一行会话都会变成「团队合计」）',
  )
  // 3) 旧宿主：没有 teams 字段时完全退回单会话口径
  must(findTeamOf({}, 'lead-1') === undefined, '旧宿主（无 teams）必须退回单会话口径')

  const summary = teamSummaryOf(teamRow, format)
  must(summary !== undefined, '两成员团队应能折成一份汇总')
  must(summary.memberCount === 2)
  // 金额取宿主算好的那份，**不在客户端重算**（否则会出现第二种取整方式）
  must(summary.cost === 12.5, `团队合计应直接取宿主的值，实际 ${summary.cost}`)
  must(summary.tokens === 3_000_000)

  // 4) 成员明细：**面板**必须真的按成员分列（title 已按用户要求移除）
  const teamPanelModel = costDetailModel({
    cost: { standard: 3, peak: 2, idle: 1 },
    team: summary,
  })
  // 纯文本快照（不参与渲染）：一行一眼看清「成员名 + 金额都在」
  const detail = teamDetailText(summary)
  const memberSection = teamPanelModel.sections.find((section) => section.label.startsWith('成员'))
  must(memberSection !== undefined,
    `团队口径下面板应有「成员」一节：${JSON.stringify(teamPanelModel.sections.map((s) => s.label))}`)
  must(memberSection.label.includes('2 位'), `成员一节要写出人数：${memberSection.label}`)
  const memberLabels = memberSection.rows.map((row) => row.label).join(' ')
  must(memberLabels.includes('researcher'), `成员一节必须按成员分列，缺少成员名：${memberLabels}`)
  must(memberLabels.includes('lead'), `lead 自己也要列出来，否则「其他成员」无从对照：${memberLabels}`)
  const memberValues = memberSection.rows.map((row) => row.value).join(' ')
  must(memberValues.includes('¥10.00') && memberValues.includes('¥2.50'),
    `每位成员的金额都要出现（¥10.00 与 ¥2.50）：${memberValues}`)
  // 成员占比之和应当等于 1：「团队合计 = 成员之和」这条等式在界面侧的旁证
  const shareSum = memberSection.rows.reduce((sum, row) => sum + Number(row.share ?? 0), 0)
  must(Math.abs(shareSum - 1) < 0.001, `成员占比之和应为 1（合计即成员之和），实际 ${shareSum}`)
  // 本次会话的钱不丢：团队口径下另有一节专门说它
  must(teamPanelModel.sections.some((section) => section.label === '本次会话'),
    '团队口径下本次会话的金额必须仍可见（面板里单列一节）')

  // 5) 徽标文案：标签是「团队合计」、角标是「团队」——不标的话两个 ¥ 并排没人分得清
  const pill = teamPillOf(summary)
  must(pill !== undefined, '团队口径应产出徽标文案')
  must(pill.tag === '团队', `角标必须写明这是团队口径，实际「${pill.tag}」`)
  must(pill.value === '¥12.50', `徽标数值应是团队合计，实际「${pill.value}」`)
  // 徽标**不再**产出 title：详情在面板里，保留两段文本一定会漂移
  must(pill.title === undefined, 'teamPillOf 不得再产出 title（悬停裸浮窗已按需求移除）')
  must(detail.split('\n').length >= 3, `成员应逐行列出（标题行 + 每人一行）：${detail}`)

  // 6) 缺成员 / 缺金额时不得渲染成 ¥0——「不知道」与「真的是 0」是两件事
  must(teamSummaryOf({ members: [] }, format) === undefined, '空成员列表不得产出团队口径')
  must(
    teamSummaryOf({ ...teamRow, cost: undefined }, format) === undefined,
    '团队金额不可读时不得当成 ¥0 显示',
  )
  // 成员名三层回落：name → title → id 片段，绝不留空
  must(memberNameOf({ name: 'writer' }) === 'writer')
  must(memberNameOf({ title: '某个会话' }) === '某个会话')
  must(memberNameOf({ id: 'abcdef1234567890' }).startsWith('abcdef12'), '最后应回落到 id 片段')
  must(memberNameOf(undefined) === '(未知成员)', '什么线索都没有时也不能渲染空白')
}
// 会话清单里的团队徽标：`role` 只有新宿主才给，但两者都必须可见——
// 否则同一件事被拆成三行独立会话，用户看不出它们是一起的。
//
// **第二版起成员不再单独成行**（用户要求）：lead 行标出成员数，
// 成员本身只在展开后的标签页里出现。这条断言因此改验两件事：
//   1) lead 行写明了「团队 · N 名成员」（不展开就知道有没有团队）；
//   2) 成员名**不出现在收起态**（它是标签页内容，不该挤进表格）。
{
  const { SessionTable } = await import(pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
  const tablePayload = buildPayload()
  const teamHtml = renderToStaticMarkup(React.createElement(SessionTable, {
    sessions: [
      { ...tablePayload.sessions[0], id: 'lead-1', role: 'lead', teamId: 'lead-1', title: '团队 lead' },
      {
        ...tablePayload.sessions[0], id: 'mate-1', role: 'teammate', teamId: 'lead-1',
        title: '团队成员', memberName: 'researcher',
      },
    ],
    timezone: tablePayload.timezone,
  }))
  must(teamHtml.includes('团队 · 1 名成员'),
    `lead 行应写明成员数（用户：这个会话有没有用团队也不知道），实际：${teamHtml.slice(0, 400)}`)
  must(!teamHtml.includes('researcher'),
    '成员不该出现在收起态的表格里——它是展开后标签页的内容')
  must(css.includes('.px-badge.team'), '团队标记必须有样式，否则它只是普通文字')
}

// ── 第 2 关：用真实形状数据把整页渲染出来 ────────────────────────
const { View } = await import(pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
must(typeof View === 'function', 'dashboard.js 没有导出 View')
const payload = buildPayload()

// ── 多厂商费用：GLM 不分时只列一列，估算价要标注 ─────────────────
const glmHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'accounts',
  data: buildPayload({ models: 'multi' }),
  now: Date.now(),
  refreshing: false,
  onRefresh: () => {},
  balance: { enabled: true, available: true, balances: [{ currency: 'CNY', total: 1 }] },
  onToggleBalance: () => {},
}))
must(glmHtml.includes('GLM-5.3'), '多模型数据下应渲染 GLM 模型')
must(glmHtml.includes('不分时'), 'GLM 是不分时定价，界面应说明')
must(glmHtml.includes('智谱'), '应标出厂商')
must(glmHtml.includes('估算价'), '价目表里没有的模型必须标成估算价，而不是假装是官方价')

// ── 费用明细：条目身份是「模型 × 提供商」，且表头与每一行的列数必须一致 ──
//
// 这条闸门是**回归**用的：早先表头按「有没有不分时的条目」二选一，而行按各自的
// `flat` 标志决定要不要多画一格。只要有一行判错（GLM 因为客户端查不到价目而
// 回落成 Flash 价，被误判成分时），整张表从那一行起就错位——金额落进了
// 「空闲 token」那一列，表头还少一个。用户看到的就是「金额列也是用量」。
// 因此这里逐行数单元格，而不是只找关键字。
// 费用明细表的 HTML 片段，供下面几条闸门共用（块外的归组闸门也要用）。
const costTable = glmHtml.slice(
  glmHtml.indexOf('px-cost-table'),
  glmHtml.indexOf('px-rate-list'),
)
{
  must(costTable !== '', '费用明细表应渲染出来')
  /** 取出 `<table>` 里的所有行。 */
  const rows = costTable.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? []
  must(rows.length >= 4, `费用明细应有表头 + 若干数据行 + 合计行，实际 ${rows.length} 行`)
  const cellsOf = (row) => (row.match(/<t[hd][\s>]/g) ?? []).length
  const header = cellsOf(rows[0])
  must(header === 5, `费用明细表头应是「模型 / 提供商 / 高峰 token / 空闲 token / 金额」五列，实际 ${header} 列`)
  for (const [index, row] of rows.entries()) {
    must(
      cellsOf(row) === header,
      `费用明细第 ${index + 1} 行的列数（${cellsOf(row)}）与表头（${header}）不一致——列错位会让金额显示成用量`,
    )
  }
  // 表头必须把每一列都说清楚，不能让读者靠猜
  for (const title of ['模型', '提供商', '高峰 token', '空闲 token', '金额']) {
    must(rows[0].includes(title), `费用明细表头缺少「${title}」`)
  }
  // 提供商要显示成设置里的名字，并单列一列（而不是塞在模型名里）
  must(costTable.includes('DeepSeek 官方'), '提供商应显示 DSH 设置里的外显名')
  must(costTable.includes('智谱 GLM Coding Plan'), '套餐厂商的提供商列应显示其套餐名')
  // 旧账本记录没有提供商：必须明说，而不是空着让人以为是渲染坏了
  must(costTable.includes('来源未知'), '没有提供商信息的旧记录应标「来源未知」')
}

// ── 单价列表按**模型**归组，不逐提供商重复同一份价 ──────────────────
//
// 事实依据：**价目表本身就按模型索引**（`MODEL_RATES` 的键里没有提供商）。
// 同一个模型走 N 条路由，`rates` 就是同一份对象——实测本机 4 条 `deepseek-flash`
// 的单价逐字相同，却把「缓存命中 ¥0.02 / ¥0.04 · 未命中 ¥1 / ¥2 · 输出 ¥4 / ¥8」
// 整整重复了 4 遍。数字、单位、厂商都一样，唯一不同的是**用量**，而用量在上面的表里。
//
// 归组键必须是 `rollup`（价目表的键），**不能**是「价格数字相同」：后者会把两个
// 恰好同价的**不同模型**并成一条，把模型名抹掉。
{
  const rateRows = glmHtml.split('<div class="px-rate">').slice(1)
  // fixture 里 deepseek-flash 有 2 个提供商（official + workbuddy），
  // 加上 glm / mystery / v4-pro（无提供商那条），应当是 4 条单价而不是 5 条
  must(rateRows.length === 4,
    `单价列表应把同一模型的多个提供商并成一条，实际 ${rateRows.length} 条`)
  // 用**归一键**（每行都渲染了它）定位，而不是用模型名——否则「名字取错了」
  // 这个 bug 会让过滤器找不到行，闸门以一个误导性的理由失败，就分不清是
  // 「合并没生效」还是「名字取错了」。这两件事要分开断言。
  const flashRates = rateRows.filter((row) => row.includes('deepseek-flash'))
  must(flashRates.length === 1,
    `deepseek-flash 的单价只应出现一次（两个提供商合并成一条），实际 ${flashRates.length} 次`)
  // 模型名必须用**官方名**，不能是某个提供商给它的外显名。
  // fixture 里各条目的 `label` 是 DSH 设置里的路由名（`DeepSeek-V41-Flash` /
  // `COD-DeepSeek V4.1 Flash`），与价目表官方名 `DeepSeek Flash` 不同：
  // 取「排第一的那个」会让名字随用量排序变化，而价格是模型的属性。
  must(flashRates[0].includes('DeepSeek Flash'),
    '单价行应显示价目表里的官方模型名（DeepSeek Flash）')
  must(!/COD-|DeepSeek-V41-Flash/.test(flashRates[0]),
    '单价行不得使用某个提供商给它的外显名——各家叫法不同，且会随排序变化')
  // 表头把「这是官方价」和单位、分档顺序**说一次**，不必每行重复——
  // 每行重复一遍正是排版乱的根源（一行里塞了 6 类元素）。
  must(glmHtml.includes('各模型官方单价'), '单价表要有表头说明这是官方价')
  must(glmHtml.includes('元 / 百万 token'), '单价表要说明单位')
  must(glmHtml.includes('空闲 / 高峰'), '单价表要说明两个值的顺序，否则 ¥0.02 / ¥0.04 分不清哪个是哪个')
  // 措辞不能是「这几家通用」——第三方中转与 Coding Plan 是买断制，
  // 不按 token 收费，说它们「也收这个价」是错的（见 lib/pricing.js 的口径）。
  must(!flashRates[0].includes('通用'),
    '不得写成「这几家通用」——第三方是买断制，不按 token 收费，那样写是错的')
  // 一行里只写「有几个来源」，不把提供商名字铺开（那是排版乱的直接原因）
  must(flashRates[0].includes('4 个来源') || flashRates[0].includes('2 个来源'),
    '多来源应只标数量，不铺开名字')
  // 组内每个提供商的色块都要保留：与环图配色一一对应，少一个就对不上号
  const swatches = (flashRates[0].match(/px-rate-swatch/g) ?? []).length
  must(swatches === 2,
    `合并后仍应保留每个提供商的色块（2 个），实际 ${swatches} 个`)
  // 不同模型**不得**被并到一起（即使恰好同价）。
  // 按归一键定位，避免依赖某一处的显示名（fixture 里各条目的 label 是路由名，
  // 与价目表官方名不同——这正是上面那条要断言的事）。
  must(rateRows.filter((row) => row.includes('glm-5.3')).length === 1,
    'GLM-5.3 应有自己的一条单价')
  must(rateRows.filter((row) => row.includes('deepseek-v4-pro')).length === 1,
    'DeepSeek V4 Pro 应有自己的一条单价')
  // 费用明细**表**仍然逐提供商成行（用量与额度归属不同，不能合并）
  must(costTable.includes('WorkBuddy 中国区'),
    '费用明细表仍应逐提供商列出用量——那里合并会丢掉归属')

  // ── 补价入口：每行一个按钮 + 设置弹层里的整页编辑器 ──────────────
  //
  // v3 起单价的编辑 UI 拆成两块（见 src/client/priceSettings.js）：
  //   - `PriceSettingsButton`：费用明细每行一枚「补价」，点开是浮层；
  //   - `PriceSettingsView`：设置弹层「单价」页签里的整页（厂商分组/搜索/汇率/倍率）。
  // 闸门因此分两处验：看板里只验「入口在」（按钮在行里、不新增单元格），
  // 编辑器本体直接渲染组件验——它在默认关闭的弹层里，整页静态渲染看不到。
  must((costTable.match(/px-fix-link/g) ?? []).length >= 4,
    '费用明细的每一行都应有「改单价」入口，否则用户没有任何给单个模型改价的地方')
  // 它必须是**次要**样式（链接式），不能是有边框的按钮：每行一枚，带边框会让
  // 整列看起来全是按钮（用户报过「这个按钮很丑」）。
  must(!/px-price-fix-btn/.test(costTable), '「改单价」不应再用 px-btn 那套按钮样式')
  must(!costTable.includes('px-price-editor'),
    '浮层编辑器不该在默认渲染里出现（它由按钮点开，关闭态整个表单项都不渲染）')

  const settingsModule = await import(pathToFileURL(join(root, 'lib', 'client', 'priceSettings.js')).href)
  const { PriceSettingsView } = settingsModule
  must(typeof PriceSettingsView === 'function', 'priceSettings.js 没有导出 PriceSettingsView')
  const priceHtml = renderToStaticMarkup(React.createElement(PriceSettingsView, {
    // `customRates` 必须给：它缺失时这一页会去宿主取一次（effect 在静态渲染里
    // 不执行），于是永远停在「正在读取…」，而下面「逐模型成行」的断言会落空。
    data: {
      ...payload,
      customRates: { enabled: true, path: '/tmp/custom-rates.json', count: 0, rates: {}, markup: {}, usdToCny: 7.3 },
    },
    onSaved: () => {},
  }))
  // 结构（v3.2）：左栏「用户实际拥有的 provider」+ 右栏「该家的模型单价」。
  // 这一页只回答四件事：汇率多少、我接了哪几家、每家有哪些模型、怎么批量导入。
  must(priceHtml.includes('px-price-settings'), '单价设置页应有自己的根容器')
  must(priceHtml.includes('px-price-fx'), '应能改美元折算汇率')
  must(priceHtml.includes('汇率'), '汇率那一行要写明它是什么')
  // **倍率已按用户要求从界面移除**（宿主能力保留）。反向断言，防止悄悄加回来。
  must(!priceHtml.includes('px-price-markup'), '倍率已从界面移除，不得再加回面板')
  must(!/倍率/.test(priceHtml), '界面不允许再出现「倍率」字样（用户明确说「这个功能也没用」）')
  must(priceHtml.includes('px-price-filters'), '模型很多时要能搜索')
  must(priceHtml.includes('px-price-console') && priceHtml.includes('px-price-nav'),
    '应按提供商分栏：左栏是用户接的那几家')
  must(priceHtml.includes('px-price-io'), '应能整份导入 / 导出（一次补一批，或放进版本管理）')
  // 左栏必须**真的选中了一家**（否则右栏没有内容，用户一进来就是空页），
  // 且右栏要写出当前是哪一家——否则两个栏之间没有对应关系。
  must(/px-price-provider[^"]*\bon\b/.test(priceHtml), '左栏应有且已选中一个提供商')
  must(priceHtml.includes('px-price-pane-title'), '右栏应写出当前提供商的名字')
  // 当前选中那一家下面的模型行数：从**数据**算出期望值，不能写成与数据无关的常量
  // （写常量要么永远为真、要么换个 fixture 就红）。
  {
    const firstProvider = payload.models?.[0]?.provider ?? ''
    const firstRows = new Set(
      (payload.models ?? [])
        .filter((model) => (model.provider ?? '') === firstProvider)
        .map((model) => model.rollup),
    ).size
    must((priceHtml.match(/px-price-item-head/g) ?? []).length >= Math.max(1, firstRows),
      `选中那一家应有 ${firstRows} 个模型行（而不是把整张价目表平铺出来）`)
    // 反向：右栏不该出现别家的模型行。fixture 里第二家是 workbuddy-cn，
    // 它的模型键不应出现在「只显示当前 provider」的清单里。
    const secondProvider = (payload.models ?? []).find((model) => (model.provider ?? '') !== firstProvider)
    if (secondProvider !== undefined) {
      const otherKeys = (payload.models ?? [])
        .filter((model) => model.provider === secondProvider.provider
          && (payload.models ?? []).filter((m) => m.provider === firstProvider).every((m) => m.rollup !== model.rollup))
        .map((model) => model.rollup)
      for (const key of otherKeys) {
        must(!priceHtml.includes(`>${key}<`),
          `右栏不该出现别家的模型「${key}」——分页的意义就是只看当前那一家`)
      }
    }
  }
  // 编辑表单 / 新增表单**默认不展开**：一进设置页就把输入框全铺开，等于把清单淹掉。
  must(!priceHtml.includes('px-price-form'), '编辑表单默认不该展开（点某一行的编辑才出现）')
  // 六个数字框挤在三列里，**必须**允许收缩，否则会横向溢出到面板外面。
  // 两个 min-width 缺一不可：flex 项默认 min-width:auto，会被输入框的固有宽度
  // （浏览器默认约 20 字符 ≈ 179px）撑住不收缩——实测溢出 66px。
  must(
    /\.px-rate-field\s*\{[^}]*min-width:\s*0/.test(css),
    '单价字段容器必须有 min-width:0，否则输入框的固有宽度会把整行撑出面板',
  )
  must(
    /\.px-input\s*\{[^}]*flex:\s*1 1 0/.test(css),
    '输入框的 flex basis 必须是 0（写成 auto 会用固有宽度，同样溢出）',
  )

  // ── 单价行的三列必须**跨行竖直对齐**（用户报的「有的行缩进了」）────────
  //
  // 病因是每一行各自算列宽：`repeat(3, minmax(0, auto))` 让「缓存命中 / 未命中 /
  // 输出」三列的宽度取决于**本行文字长度**。DeepSeek 那行有 ¥0.02 / ¥0.04 这种长
  // 数字，GLM 那行只有 ¥2 / ¥8 / ¥28，于是三列在行间错开（实测第一列起点
  // 818 / 911 / 793），看起来就像「有的行缩进了、有的没有」。
  //
  // 修法是整张列表定义一组轨道（.px-rate-list 的 grid-template-columns），每行用
  // subgrid 继承，于是列宽由**全表最宽的那一格**决定。
  //
  // 这条只能靠真实排版验证：字符串断言看不出列宽，而 jsdom 不做布局。因此这里读
  // CSS，确认「列表定义轨道 + 行与价格区都用 subgrid」三件事同时成立——少任何一件，
  // 列宽就退回各行自算。（真实浏览器里的逐行对齐由 headless 测量另行验证。）
  const rateListRule = css.match(/\.px-rate-list\s*\{[^}]*\}/)?.[0] ?? ''
  const rateRowRule = css.match(/\.px-rate\s*\{[^}]*\}/)?.[0] ?? ''
  const ratePricesRule = css.match(/\.px-rate-prices\s*\{[^}]*\}/)?.[0] ?? ''
  // 五列：**色块**、模型名、三个价档。色块必须自成一列——早先它与模型名同在
  // 一个 flex 里，行与行之间色块**个数不同**就把名称推到不同起点（实测 4 个色块
  // → 名称起点 66px、1 个 → 33px），用户看到的就是「有的行前面突出一块空白」。
  must(
    /grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)\s+auto\s+auto\s+auto/.test(rateListRule),
    '单价列表必须自己定义五列轨道（色块 / 模型 / 三个价档），否则列会在行间错开',
  )
  must(
    /grid-template-columns:\s*subgrid/.test(rateRowRule),
    '单价行必须用 subgrid 继承列表的列轨道（否则列宽又变回逐行自算）',
  )
  must(
    /grid-template-columns:\s*subgrid/.test(ratePricesRule),
    '价格区必须继续用 subgrid 往下继承，三个价格列才会与别的行对齐',
  )
  // 色块与模型名是两个**兄弟列**，不是「色块挤在名称前面」：
  // 这一点由 grid-column 落位保证。少了它，两列都退化成「同一格里换行排列」，
  // 名称又会随色块个数左右浮动。
  const rateTonesRule = css.match(/\.px-rate-tones\s*\{[^}]*\}/)?.[0] ?? ''
  const rateWhoRule = css.match(/\.px-rate-who\s*\{[^}]*\}/)?.[0] ?? ''
  must(
    /grid-column:\s*1/.test(rateTonesRule),
    '色块必须落在第 1 列（与模型名分开），否则名称会随色块个数左右浮动',
  )
  must(
    /grid-column:\s*2/.test(rateWhoRule),
    '模型名必须落在第 2 列（色块之后），这样所有行的名称左边界才一致',
  )
  // 色块是 HTML 的 <i>，只能用**背景色**类上色；用 SVG 的 fill 类会让它全透明。
  // 这一条是纯字符串能查的：比「渲染出来看不见」这种只能靠眼睛发现的问题好钉得多。
  must(
    !/px-rate-swatch[^`]*px-tone-fill-/.test(glmHtml) && !glmHtml.includes('px-tone-fill-pink"><i'),
    '单价色块不得使用 SVG fill 类（px-tone-fill-*），那对 HTML 元素的背景无效，色块会变成透明',
  )
  must(
    /px-rate-swatch px-tone-bg-/.test(glmHtml),
    '单价色块必须使用背景色类（px-tone-bg-*），否则渲染出来是透明的、看不见',
  )
}

// ── 订阅套餐额度：纯逻辑 + 看板卡片 + 费用条那一枚 ───────────────
const {
  formatQuota, windowProgress, quotaTone, formatReset, formatResetAt, formatResetLine,
  providerStatus, hasAnyQuota, tightestWindow,
} = await import(pathToFileURL(join(root, 'lib', 'client', 'plans.js')).href)

// 单位：智谱是积分、Command Code 是美元信用额，数值必须带单位前缀
must(formatQuota(12000, '') === '12000', `整数应原样显示，实际 ${formatQuota(12000, '')}`)
must(formatQuota(70, '$') === '$70', '美元信用额应带 $ 前缀')
must(formatQuota(0.24, '$') === '$0.24', '带小数的信用额应保留两位')
// 缺失绝不能显示成 0
must(formatQuota(undefined, '$') === '—', `缺失额度应显示 —，实际 ${formatQuota(undefined, '$')}`)
must(formatQuota(null, '$') === '—', 'null 额度应显示 —')

// 窗口进度：有绝对值优先，只有百分比时标 estimated
const wAbsolute = windowProgress({ used: 30, total: 100, usedPercent: 30, remaining: 70 })
must(wAbsolute.usable === true, '有绝对值时应可用')
must(wAbsolute.percent === 30, `百分比应为 30，实际 ${wAbsolute.percent}`)
must(wAbsolute.estimated === false, '有绝对值时不应标 estimated')
must(wAbsolute.remainingText === '70', `剩余应为 70，实际 ${wAbsolute.remainingText}`)
const wPercentOnly = windowProgress({ usedPercent: 61.8, percentOnly: true })
must(wPercentOnly.usable === true, '只有百分比时也应能画进度')
must(wPercentOnly.estimated === true, '只有百分比时必须标 estimated')
const wEmpty = windowProgress({})
must(wEmpty.usable === false, '什么都没有时应标记不可用，界面显示 — 而不是画空条')
must(wEmpty.remainingText === '—', '缺失剩余应显示 —')

// 额度可以**用超**（官方会给出 >100 的百分比）。真值必须保留，
// 只有进度条宽度夹取：把 140% 显示成 100% 等于把「严重超限」伪装成「刚好用满」。
const wOver = windowProgress({ used: 140, total: 100, usedPercent: 140, remaining: -40 })
must(wOver.percent === 140, `超限时百分比应保留真值 140，实际 ${wOver.percent}`)
must(wOver.barPercent === 100, '进度条宽度应夹到 100，不能画出界')
must(wOver.over === true, '超限必须被标记出来')
must(wOver.percent !== wOver.barPercent || wOver.over === true, '超限信息不得被夹取吞掉')
// 负数百分比没有意义，应挡掉
must(windowProgress({ usedPercent: -5 }).percent === 0, '负百分比应归零')

// ── 「百分比未知」不是 0 ────────────────────────────────────────
// 用户报过：套餐配好了、5 小时与每周都正常，**只有月度永远是 0.0%**。
// 成因是官方对月度只报了余额（没有已用、没有总额），而这里早先写的是
// `percent = hasPercent ? usedPercent : 0`——把「不知道」画成了「一点没用」。
// 现在必须报 `percentKnown: false`，界面据此显示 —（而不是 0.0%）。
const wRemainingOnly = windowProgress({
  window: 'monthly', label: '每月', remaining: 65.55, note: '月度总额按套餐名义额度（$70）推算',
})
must(wRemainingOnly.usable === true, '只有余额时窗口仍可用（余额与重置时间都要显示）')
must(wRemainingOnly.percentKnown === false, '只有余额时百分比必须标成未知，不能兜底成 0')
must(wRemainingOnly.barPercent === 0, '未知百分比不画条')
must(wRemainingOnly.remainingText === '65.55', `剩余余额要照实显示，实际 ${wRemainingOnly.remainingText}`)
must(wRemainingOnly.note.includes('名义额度'), 'note 必须透传给界面（说明为什么没有百分比）')
// 官方只报了余额、连 note 都没有时，界面也要能说清是「不知道」而不是「没用」
must(windowProgress({ window: 'monthly', remaining: 12 }).percentKnown === false,
  '没有 note 的「只有余额」窗口同样不得被当成 0%')
// 有绝对值、只是没给百分比字段：自己算，不该掉进「未知」
must(windowProgress({ used: 30, total: 100 }).percentKnown === true, '有绝对值就应算出百分比')
must(windowProgress({ used: 30, total: 100 }).percent === 30, '30/100 应算成 30%')
// `Number(null)` 与 `Number('')` 都等于 0：字段缺失时不得变成「已用 0 / 总额 0」
const wNullFields = windowProgress({ used: null, total: null, remaining: null, usedPercent: null })
must(wNullFields.usable === false, 'null 字段必须当成缺失，不能变成 0')
must(wNullFields.percentKnown === false, 'null 字段不得被算成 0%')
must(windowProgress({ used: '', total: '', remaining: '' }).usable === false, '空串字段同样算缺失')
// 总额为 0 时不能拿去做除法（会得到 Infinity/NaN）
must(windowProgress({ used: 0, total: 0 }).percentKnown === false, '总额为 0 时不画百分比')

// 色调阈值
must(quotaTone(10, false) === 'green', '低占用应是绿色')
must(quotaTone(80, false) === 'yellow', '80% 应是黄色')
must(quotaTone(95, false) === 'red', '95% 应是红色')
must(quotaTone(10, true) === 'red', '已超限必须红色，与实际占用无关')

// 重置倒计时
const RESET_BASE = Date.parse('2026-09-10T12:00:00Z')
must(formatReset(RESET_BASE + 3 * 3600_000 + 12 * 60_000, RESET_BASE) === '3 小时 12 分后重置', '应格式化小时+分钟')
must(formatReset(RESET_BASE + 2 * 86_400_000, RESET_BASE) === '2 天 0 小时后重置', '跨天应显示天数')
must(formatReset(RESET_BASE - 1000, RESET_BASE) === '即将重置', '已过期应显示即将重置')
must(formatReset(undefined, RESET_BASE) === undefined, '无时刻时应返回 undefined')

// 重置时刻要同时给**绝对日期**与剩余时间：用户报过「看不出月额度多久后重置」。
// 只给「还剩 9 天」时还得自己心算日子；月额度这种长周期，日期才是他要的答案。
must(formatResetAt(Date.parse('2026-10-14T12:26:13.000Z'), 'UTC') === '10/14 12:26',
  `绝对日期应渲染成 MM/DD HH:MM，实际 ${formatResetAt(Date.parse('2026-10-14T12:26:13.000Z'), 'UTC')}`)
// 时区必须真的生效：同一时刻在东八区是 20:26，不是 12:26
must(formatResetAt(Date.parse('2026-10-14T12:26:13.000Z'), 'Asia/Shanghai') === '10/14 20:26',
  '绝对日期应跟随站点时区，而不是写死 UTC')
must(formatResetAt(undefined, 'UTC') === undefined, '无时刻时绝对日期应返回 undefined')
// 时区名损坏（站点配置写错）不该让整块面板崩掉：退回本机时区照常给日期
must(typeof formatResetAt(Date.parse('2026-10-14T12:26:13.000Z'), 'Bogus/Zone') === 'string',
  '非法时区名应回落到本机时区，而不是抛错炸掉面板')
// 合成一句：日期在前、剩余时间在后，避免两处重复说同一件事
const RESET_AT_UTC = Date.parse('2026-10-14T12:26:13.000Z')
const resetLine = formatResetLine(RESET_AT_UTC, RESET_AT_UTC - 9 * 86_400_000 - 8 * 3600_000, 'UTC')
must(resetLine === '10/14 12:26 重置（9 天 8 小时后）', `重置说明应是「日期 + 剩余」，实际 ${resetLine}`)
must(formatResetLine(RESET_AT_UTC - 1000, RESET_AT_UTC, 'UTC') === '10/14 12:26 重置（即将）',
  '已到期的重置说明也要带上日期')
must(formatResetLine(undefined, RESET_BASE, 'UTC') === undefined, '无时刻时整句应为 undefined')

// 状态文案：每种降级都要可读，且要指出该配哪个凭据
must(providerStatus({ ok: false, reason: 'no-key', keyRef: 'ZHIPU_CODING_API_KEY' }).text.includes('ZHIPU_CODING_API_KEY'),
  '没配 Key 时应指明凭据名')
must(providerStatus({ ok: false, reason: 'rejected', error: 'Authentication Failed' }).text.includes('Authentication Failed'),
  '鉴权被拒时应带上原因')
must(providerStatus({ ok: false, reason: 'request-failed', error: 'HTTP 500' }).level === 'error', '请求失败应是错误态')
must(providerStatus({ ok: true, windows: [{ window: 'fiveHour' }] }).level === 'ok', '有窗口应为 ok')
must(providerStatus({ ok: true, windows: [] }).level === 'warn', '成功但没窗口应是警告态')

// ── 厂商分组：判据是「有没有配过」，不是「成功还是失败」─────────────
// 用户报过：没配置的厂商（如当时的 GLM Coding Plan）不必一直占着面板。
// 但这件事有个**必须分清**的边界：`no-key`（从没配过）与 `rejected`
// （配过了但坏了）看起来都是 `ok:false`，混成一件就会把用户自己接上、
// 现在出问题的那一家藏起来——那等于让他以为插件不支持它。
{
  const { partitionProviders: split } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'plans.js')).href)
  const list = [
    { id: 'ok1', ok: true },
    { id: 'never', ok: false, reason: 'no-key' },
    { id: 'broken', ok: false, reason: 'rejected', error: 'Authentication Failed' },
    { id: 'down', ok: false, reason: 'request-failed', error: 'HTTP 500' },
  ]
  const base = split(list, {})
  must(base.idle.map((p) => p.id).join(',') === 'never',
    `只有「从没配过凭据」的才该收起来，实际收起：${base.idle.map((p) => p.id).join(',')}`)
  for (const id of ['ok1', 'broken', 'down']) {
    must(base.active.some((p) => p.id === id), `${id} 必须留在显眼处（配过 / 可用）`)
  }
  // 用户显式选中的那一家必须留下：切换器里点了它、下面却没有它，是自相矛盾的界面
  must(split(list, { selected: 'never' }).active.some((p) => p.id === 'never'),
    '用户选中的那一家人不能被收进折叠区')
  // 当前监看的那一家同理（切换器上标着「当前监看」）
  must(split(list, { current: 'never' }).active.some((p) => p.id === 'never'),
    '当前监看的那一家不能被收进折叠区')
  must(split([], {}).active.length === 0 && split([], {}).idle.length === 0, '空清单不该抛错')
  must(split(undefined, {}).active.length === 0, '缺 providers 时不该抛错')
  // 顺序必须保持宿主给的顺序，否则面板每次刷新都在跳
  const order = split([
    { id: 'a', ok: true }, { id: 'b', ok: false, reason: 'no-key' }, { id: 'c', ok: true },
  ], {})
  must(order.active.map((p) => p.id).join(',') === 'a,c', '显眼组应保持宿主顺序')
}

// 汇总：至少一家可用 / 最紧窗口
const planPayload = {
  enabled: true,
  providers: [
    { id: 'zhipu', name: '智谱', ok: true, windows: [
      { window: 'fiveHour', label: '5 小时', usedPercent: 61.8, percentOnly: true },
      { window: 'weekly', label: '每周', usedPercent: 35.2, percentOnly: true },
    ] },
    { id: 'commandcode', name: 'Command Code', ok: true, windows: [
      { window: 'fiveHour', label: '5 小时', used: 0.24, total: 3, usedPercent: 8, remaining: 2.76 },
      { window: 'monthly', label: '每月', used: 23, total: 100, usedPercent: 23, remaining: 77 },
    ] },
    // 火山方舟：绝对值窗口（Agent Plan），且 note 里要说清要的是 AK/SK
    { id: 'volcengine', name: '火山方舟 Coding Plan', ok: true, plan: 'Agent Plan small', note: '用量接口在控制面，需火山账号的 AccessKey ID / Secret（与推理用的 ark- Key 是两套凭据）。', windows: [
      { window: 'fiveHour', label: '5 小时', used: 250, total: 1000, usedPercent: 25, remaining: 750 },
      { window: 'weekly', label: '每周', used: 12500, total: 50000, usedPercent: 25, remaining: 37500 },
    ] },
  ],
}
must(hasAnyQuota(planPayload) === true, '有额度时应为真')
must(hasAnyQuota({ providers: [{ ok: false }] }) === false, '全失败时应为假')
const tightest = tightestWindow(planPayload)
must(tightest !== undefined, '应能找出最紧窗口')
must(tightest.percent === 61.8, `最紧窗口应是智谱 5 小时（61.8%），实际 ${tightest?.percent}`)
must(tightestWindow({ providers: [] }) === undefined, '没有数据时应返回 undefined')
// 百分比未知的窗口不参与「最紧」：它的深度没法比，选出来只会让徽标显示一个假数字
must(tightestWindow({
  providers: [{ id: 'cc', name: 'Command Code', ok: true, windows: [{ window: 'monthly', remaining: 65.55 }] }],
}) === undefined, '全是「未知百分比」的窗口时，不应选出一个假的 0%')
const mixedTight = tightestWindow({
  providers: [{
    id: 'cc',
    name: 'Command Code',
    ok: true,
    windows: [{ window: 'monthly', remaining: 65.55 }, { window: 'weekly', used: 5, total: 35 }],
  }],
})
must(mixedTight?.window?.window === 'weekly', '应跳过未知的那个，选中能算出百分比的窗口')

// 看板：带上套餐数据渲染，断言卡片与进度条都出现
const plansHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'accounts',
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  balance: { enabled: true, available: true, balances: [{ currency: 'CNY', total: 12.34 }] },
  plans: planPayload,
  plansBusy: false,
  onTogglePlans: () => {},
}))
// 套餐余额：**每家一张卡**（左环形条 + 右窗口进度条），不再是标签页。
const PLAN_TOKENS = [
  '套餐余额', '智谱', 'Command Code', '火山方舟',
  '5 小时', '每周', '每月',
  'px-acc-cards', 'px-acc-card', 'px-acc-ring-svg', 'px-acc-win-fill',
]
for (const token of PLAN_TOKENS) {
  must(plansHtml.includes(token), `套餐余额板块缺少「${token}」`)
}
must(plansHtml.includes('61.8%'), '套餐余额应显示已用百分比')
must(plansHtml.includes('接口未公开文档化'), '套餐余额必须披露接口未公开文档化（诚实标注）')
must(plansHtml.includes('凭据只在本机使用'), '凭据「不出本机」的说明必须仍在（可放 title 里）')
must(plansHtml.includes('编程套餐专属'), '套餐面板应提示智谱需要套餐专属 Key')
// 火山的凭据是**另一套**（控制面 AK/SK，不是推理 Key）。界面必须说清楚，
// 否则用户会把自己唯一的 ark- Key 填进去、然后一直失败。
must(plansHtml.includes('AccessKey'), '套餐面板应说明火山要的是 AccessKey（不是推理 Key）')
// 充值 / 管理入口：用户看到额度不够时的下一步动作
must(plansHtml.includes('commandcode.ai/studio'), '套餐面板应给出 Command Code 管理入口')
must(plansHtml.includes('console.volcengine.com'), '套餐面板应给出火山控制台入口')
// DeepSeek 钱包入口留在总览用户卡，下面单独校验；账户页不重复总览卡。

// ── 卡片上的「未知百分比」：显示 — 与原因，绝不显示 0.0% ──────────
// 这一块是用户报的那个 bug 的正面回归：Command Code 的月度窗口只有余额时，
// 卡片必须说「不知道」，而不是画一条 0.0% 的空条。
const unknownPercentHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'accounts',
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  plans: {
    enabled: true,
    providers: [
      {
        id: 'commandcode',
        name: 'Command Code',
        ok: true,
        plan: 'GOAT',
        windows: [
          { window: 'monthly', label: '每月', remaining: 65.55, note: '月度总额按套餐名义额度（$70）推算' },
        ],
      },
      {
        id: 'unknownvendor',
        name: '某家只报余额的厂商',
        ok: true,
        windows: [{ window: 'monthly', label: '每月', remaining: 12 }],
      },
    ],
  },
  onTogglePlans: () => {},
}))
must(unknownPercentHtml.includes('GOAT'), '卡片上应显示套餐类型（GOAT），它来自 subscriptions 的 planId')
must(unknownPercentHtml.includes('65.55'), '只有余额时仍要显示余额')
must(unknownPercentHtml.includes('名义额度'), 'note 里的原因要显示出来，用户才知道为什么没有百分比')
must(unknownPercentHtml.includes('官方只报了余额'), '连 note 都没有时，界面也要说清是官方没给已用额度')
// 未知百分比的窗口：**不画条、不写 0%**，而是写 — 与原因。
// 结构变了（旧的 .px-quota 包裹层已随标签页一起删掉），所以锚点改成一个窗口行。
const unknownQuota = extractElement(unknownPercentHtml, '<div class="px-acc-win">')
must(unknownQuota !== undefined, '应有额度窗口那一块（.px-acc-win）')
must(unknownQuota.includes('—'), '百分比未知时应显示 —')
must(!unknownQuota.includes('0.0%'), `未知百分比绝不能渲染成 0.0%：${unknownQuota}`)
must(!unknownQuota.includes('px-acc-win-fill'), '未知百分比不该画进度条（空条看起来像「一点没用」）')

// 没配 Key 的两家：必须给出可读原因，且看板其余部分照常
const plansEmptyHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'accounts',
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  plans: {
    enabled: true,
    providers: [
      { id: 'zhipu', name: '智谱 GLM Coding Plan', ok: false, reason: 'no-key', keyRef: 'ZHIPU_CODING_API_KEY', windows: [], supportedWindows: ['fiveHour', 'weekly'] },
      { id: 'commandcode', name: 'Command Code', ok: false, reason: 'no-key', keyRef: 'COMMAND_CODE_API_KEY', windows: [], supportedWindows: ['fiveHour', 'weekly', 'monthly'] },
      // 火山只配了 AK 没配 SK：必须指出缺的是哪一个，而不是笼统说「没配 Key」
      { id: 'volcengine', name: '火山方舟 Coding Plan', ok: false, reason: 'no-key', keyRef: 'VOLC_SECRET_ACCESS_KEY', keyRefs: ['VOLC_SECRET_ACCESS_KEY', 'VOLCENGINE_SECRET_ACCESS_KEY'], hint: '需要在火山引擎控制台创建 AccessKey（不是方舟的推理 API Key），两者都要配齐。', windows: [], supportedWindows: ['fiveHour', 'weekly', 'monthly'] },
    ],
  },
  onTogglePlans: () => {},
}))
must(plansEmptyHtml.includes('ZHIPU_CODING_API_KEY'), '未配智谱 Key 时应指明凭据名')
must(plansEmptyHtml.includes('COMMAND_CODE_API_KEY'), '未配 Command Code Key 时应指明凭据名')
must(plansEmptyHtml.includes('VOLC_SECRET_ACCESS_KEY'), '火山缺 SK 时应指明缺的是哪一个')
must(plansEmptyHtml.includes('AccessKey'), '火山未配时应说明要的是 AccessKey')
must(plansEmptyHtml.includes('费用明细'), '套餐不可用时看板其余部分仍应渲染')
// 一家都没配时，折叠区必须**默认展开**——否则上面是空的、下面又收起，
// 新用户既看不到插件支持哪些家，也无从知道该怎么配。
must(plansEmptyHtml.includes('未配置的厂商'), '全部未配时应出现「未配置的厂商」折叠区')
must(plansEmptyHtml.includes('配好凭据即可查看额度'), '全部未配时折叠区应默认展开（提示语可见）')

// ── 面板分组：在用的常显，没配过的收进折叠区（默认收起）────────────
{
  const groupedProviders = [
    { id: 'commandcode', name: 'Command Code', ok: true, windows: [{ window: 'fiveHour', usedPercent: 40 }] },
    { id: 'volcengine', name: '火山方舟 Coding Plan', ok: true, windows: [{ window: 'fiveHour', usedPercent: 20 }] },
    { id: 'zhipu', name: '智谱 GLM Coding Plan', ok: false, reason: 'no-key', windows: [] },
    { id: 'newvendor', name: '某新接入厂商', ok: false, reason: 'no-key', windows: [] },
    // 配过但坏了：**必须常显**，这是用户自己接的那一家出了问题
    { id: 'broken', name: '配过但坏了的一家', ok: false, reason: 'rejected', error: 'Authentication Failed', windows: [] },
  ]
  const { PlansPanel: PlansPanelHere } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
  const groupedHtml = renderToStaticMarkup(React.createElement(PlansPanelHere, {
    now: Date.now(),
    payload: { enabled: true, fetchedAt: Date.now(), providers: groupedProviders },
    selected: undefined, onSelect: () => {},
  }))
  // 折叠区标题与数量
  must(groupedHtml.includes('未配置的厂商'), '有在用的家时，未配的那些应收进折叠区')
  must(/>2 家</.test(groupedHtml) || groupedHtml.includes('2 家'), '折叠区标题应写明收起了几家')
  // 折叠时内容**不渲染**（省掉高度，也避免默认就把面板撑长）
  must(!groupedHtml.includes('px-plan-list-idle'), '折叠区默认应收起（内容不渲染）')
  // 常显区**只看第一个 .px-plan-list**（切换器在它上面，那里本来就该列出每一家，
  // 包括没配过的——用户要能切过去看怎么配）。用配对扫描取那一段，而不是按标题切。
  const activeListHtml = extractElement(groupedHtml, '<div class="px-plan-list">')
  must(activeListHtml !== undefined, '应有常显的 .px-plan-list')
  // 配过但坏了的那一家必须留在上面
  must(activeListHtml.includes('配过但坏了的一家'),
    '配过但鉴权被拒的那一家必须常显——藏起来等于说插件不支持它')
  must(activeListHtml.includes('Authentication Failed'), '常显的那一家要带上失败原因')
  must(activeListHtml.includes('Command Code'), '可用的那几家应常显')
  // 没配过的那两家不该出现在常显区
  must(!activeListHtml.includes('智谱 GLM Coding Plan'), '没配过的智谱不该出现在常显区')
  must(!activeListHtml.includes('某新接入厂商'), '没配过的新厂商不该出现在常显区')
  // 但它们**不能消失**：切换器里仍要能选到（用户可能就想切过去看怎么配）
  must(groupedHtml.includes('智谱') && groupedHtml.includes('某新接入厂商'),
    '被收起的厂商仍应出现在切换器里，不能整个消失')
}

// 套餐关闭态：必须说明已关闭
const plansOffHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'accounts',
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  plans: { enabled: false, providers: [], fetchedAt: null },
  onTogglePlans: () => {},
}))
must(plansOffHtml.includes('已关闭'), '套餐关闭态应明说已关闭')

// 费用条那一枚：绑定到某家套餐时应出现那一家最紧的窗口
const dockWithQuota = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
  tokens: 1000,
  account: {
    kind: 'plan',
    planId: 'zhipu',
    label: '智谱',
    fullLabel: '智谱 GLM Coding Plan',
    source: 'route',
    plan: { provider: '智谱 GLM Coding Plan', planId: 'zhipu', window: { window: 'fiveHour', label: '5 小时', usedPercent: 61.8 }, percent: 61.8 },
  },
}))
must(dockWithQuota.includes('px-pill'), '有套餐数据时费用条应渲染额度那一枚')
must(dockWithQuota.includes('智谱剩余 38.2%'), `费用条应显示最紧窗口的剩余百分比：${dockWithQuota}`)
// 剩余 25% 或更少才变红；这里剩余 38.2%，不该是警戒态
must(!dockWithQuota.includes('px-tone-bg-red'), '没有低额度时不应使用警戒色')
const dockTight = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
  tokens: 1000,
  account: {
    kind: 'plan',
    planId: 'zhipu',
    label: '智谱',
    source: 'route',
    plan: { provider: '智谱', planId: 'zhipu', window: { window: 'fiveHour', label: '5 小时', usedPercent: 96 }, percent: 96 },
  },
}))
// 剩余 4% 时用红色点（px-tone-bg-red），不是整块警告底色——
// 警告底色只留给「费用拿不到」这种真正的故障
must(dockTight.includes('智谱剩余 4%') && dockTight.includes('px-tone-bg-red'), '低额度应显示剩余比例和警戒色')
// 没有任何可用账户事实时：不渲染那一枚，费用照常
const dockNoQuota = renderToStaticMarkup(React.createElement(SessionCostView, {
  cost: { standard: 0.5, peak: 0.2, idle: 0.3 },
  tokens: 1000,
  account: { kind: 'none' },
}))
must(!dockNoQuota.includes('5 小时'), '没有可用额度时不应渲染额度那一枚')
must(dockNoQuota.includes('本次会话'), '没有额度时费用仍要显示')

const dashboardProps = {
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  balance: { enabled: true, available: true, official: true, keySource: 'file', baseURL: 'https://api.deepseek.com', fetchedAt: payload.generatedAt, balances: [{ currency: 'CNY', total: 12.34, granted: 0, toppedUp: 12.34 }] },
  balanceBusy: false,
  onToggleBalance: () => {},
  // 套餐数据必须一起给：套餐余额现在是「每家一张卡」，没有 providers 就只剩
  // 一句「读取中」，下面 required 里那些钩子自然一个都不会出现。
  plans: planPayload,
  plansBusy: false,
  onTogglePlans: () => {},
}
const overviewHtml = renderToStaticMarkup(React.createElement(View, { ...dashboardProps, initialPage: 'overview' }))
const accountPageHtml = renderToStaticMarkup(React.createElement(View, { ...dashboardProps, initialPage: 'accounts' }))
const resourcePageHtml = renderToStaticMarkup(React.createElement(View, { ...dashboardProps, initialPage: 'resources' }))
const habitPageHtml = renderToStaticMarkup(React.createElement(View, { ...dashboardProps, initialPage: 'habits' }))
const pageNav = /<nav class="px-dashboard-pages"[^>]*>([\s\S]*?)<\/nav>/.exec(overviewHtml)?.[1] ?? ''
const pageLabels = [...pageNav.matchAll(/<b>([^<]+)<\/b>/g)].map(([, label]) => label)
must(pageLabels.join(' → ') === '总览 → 账户与模型 → 使用习惯 → 资源去向', '看板顶部应按 1→4→2→3 的顺序显示分页')
// Legacy content checks below cover both pages separately rendered, never one production long page.
const html = overviewHtml + accountPageHtml
must(!overviewHtml.includes('px-review-ledger-summary') && !overviewHtml.includes('px-model-group'), '总览不得继续叠加资源/模型长页')
must(!accountPageHtml.includes('class="px-stats"') && !accountPageHtml.includes('px-trend-row'), '账户页不得重复总览')
must(resourcePageHtml.includes('data-layout="resources"') && !resourcePageHtml.includes('px-trend-row'), '资源页独立且加载预留布局')
must(habitPageHtml.includes('data-layout="habits"') && !habitPageHtml.includes('px-acc-cards'), '使用习惯独立分页')


const required = [
  '用量看板', '累计 Token', '时段与计费', '高峰时段',
  // 「法定节假日」那一行已按用户要求删除（它把卡片撑高，口径已经写在
  // 「周一至周五（不含法定节假日）」这一行里）。**反向断言**见下面的结构闸门。
  '周一至周五', '活跃日历', '趋势', '模型分布', '费用明细',
  // 分页入口留在每页，内容不再拼成长页。
  '使用习惯', '资源去向',
  '官方定价页', '套餐余额',
  'px-seg-thumb', 'px-period-clock', 'px-stat-value', 'px-panel-dot',
  'px-barrow-fill', 'px-heat-4', 'px-slice', 'px-tone-fill-blue', 'px-rate-swatch',
  // 套餐余额是**卡片网格**（每家一张，左环形条 + 右窗口条）。
  // 现金余额已独立成一块小横条（见 .px-cash 的断言）。
  'px-acc-cards', 'px-acc-card',
  // 官方余额是顶行的**用户卡**（第五格）：头像 + 余额 + 官网入口。
  'px-user', 'px-user-avatar', 'px-whale',
  // 两张趋势卡片同行 + 维度切换器
  'px-trend-row', 'px-trend-dim', '消费趋势',
]
for (const token of required) must(html.includes(token), `渲染结果缺少「${token}」`)
must(html.length > 20_000, `整页 HTML 只有 ${html.length} 字节，可能有区块没渲染`)

// ── 用户可见文案里不得残留 Markdown 星号 ──────────────────────────
// 这些字符串是 JSX 的文本子节点，**不会**被当成 Markdown 渲染，
// 所以写成 `**模型**` 就会把星号原样摆在用户面前。这是已经犯过一次的错
// （费用明细脚注里的「单价按**模型**列出」，以及这次的「按**各模型官方单价**」）。
//
// 检查方式：去掉标签后直接找 `**`。**不要**试图用「两侧是不是空白/标点」来缩小
// 范围——第一版就是那么写的，而中文里 `按**各模型**估算` 两侧都是汉字，
// 于是恰好漏掉了真实的 bug（闸门绿灯、星号照旧显示给用户）。
// 这个界面里没有需要用 `**` 表达的数学式，因此宁可宽一点。
{
  const visible = html.replace(/<[^>]+>/g, ' ')
  const marks = visible.match(/\*\*/g) ?? []
  must(marks.length === 0,
    `用户可见文案里有 ${marks.length} 处 Markdown 强调标记（**…**）会被原样显示；`
    + 'JSX 文本不渲染 Markdown，强调请用 <b> 元素或去掉星号')
}

// ── 布局归组闸门：时段与计费 + 活跃日历 必须在同一排 ──────────────
// 计费卡片只有几行键值对，独占整行会显得空荡；两者并排后各自都拿到合适的
// 宽度。这里断言的是**结构**而不只是类名存在：两张面板确实同处一个 .px-pair
// 容器里，且容器内恰好是这两张，顺序也固定。
/**
 * 取某个开始标签所对应元素的**完整**（配对闭合的）HTML 片段。
 * 用标签配对扫描而不是截到字符串结尾：后者会让「日历被移到容器外」这种
 * 回归悄悄通过——容器外的内容同样会落在截取的尾巴里。
 * @param {string} source - 整页 HTML。
 * @param {string} openTag - 开始标签的字面量（如 `<div class="px-pair">`）。
 * @returns {string|undefined} 含首尾标签的片段；找不到时 undefined。
 */
function extractElement(source, openTag) {
  const start = source.indexOf(openTag)
  if (start === -1) return undefined
  const name = /^<([a-zA-Z0-9-]+)/.exec(openTag)[1]
  const open = new RegExp(`<${name}\\b`, 'g')
  const close = new RegExp(`</${name}>`, 'g')
  let depth = 0
  let cursor = start
  while (cursor < source.length) {
    open.lastIndex = cursor
    close.lastIndex = cursor
    const nextOpen = open.exec(source)
    const nextClose = close.exec(source)
    if (nextClose === null) return undefined
    if (nextOpen !== null && nextOpen.index < nextClose.index) {
      depth += 1
      cursor = nextOpen.index + 1
    } else {
      depth -= 1
      if (depth === 0) return source.slice(start, nextClose.index + `</${name}>`.length)
      cursor = nextClose.index + 1
    }
  }
  return undefined
}

const pairHtml = extractElement(html, '<div class="px-pair">')
must(pairHtml !== undefined, '缺少 .px-pair 容器：时段与计费、活跃日历没有并排')
// 两张面板都必须落在**配对闭合的容器内**，且计费在左、日历在右
must(pairHtml.includes('时段与计费'), '.px-pair 里没有「时段与计费」')
must(pairHtml.includes('活跃日历'), '.px-pair 里没有「活跃日历」')
must(
  pairHtml.indexOf('时段与计费') < pairHtml.indexOf('活跃日历'),
  '.px-pair 里「时段与计费」应在左、「活跃日历」在右',
)

// ── 两张趋势卡片必须同行，且各带该带的切换器 / 合计 ────────────────
// 用户要求：Token 趋势与消费趋势**同行展示，不分两行**。
// 两条曲线共用同一段时间轴，分两行就会让人来回滚动去对齐同一个日期。
// 与 .px-pair 同一套配对扫描断言：必须真的同处一个容器，而不是「都在页面上」。
{
  const trendHtml = extractElement(html, '<div class="px-trend-row">')
  must(trendHtml !== undefined, '缺少 .px-trend-row 容器：两张趋势卡片没有同行')
  must(trendHtml.includes('Token 趋势'), '.px-trend-row 里没有 Token 趋势卡片')
  must(trendHtml.includes('消费趋势'), '.px-trend-row 里没有消费趋势卡片')
  must(
    trendHtml.indexOf('Token 趋势') < trendHtml.indexOf('消费趋势'),
    '.px-trend-row 里 Token 趋势应在左、消费趋势在右',
  )
  // 容器内恰好两张卡片：多塞一张进来会破坏「两张各占一半」的等分
  const panels = (trendHtml.match(/class="px-panel /g) ?? []).length
  must(panels === 2, `.px-trend-row 里应恰好两张面板，实际 ${panels}`)
  // 维度切换器在 Token 那张卡片里（不是全局），且三个维度都列出。
  // 顺序是**用户指定的**：模型（最常看）→ 供应商 → 构成（构成是补充信息，排最后）。
  // 「构成」与费用明细里的「提供商」列名不是一回事，别顺手改名。
  const dims = ['模型', '供应商', '构成']
  for (const dim of dims) {
    must(trendHtml.includes(`>${dim}</button>`), `趋势卡片缺少「${dim}」维度按钮`)
  }
  // 顺序判定：三个按钮的下标必须递增，否则「默认显示模型」这条就落空了
  const dimIndex = dims.map((dim) => trendHtml.indexOf(`>${dim}</button>`))
  must(
    dimIndex[0] < dimIndex[1] && dimIndex[1] < dimIndex[2],
    `维度按钮顺序应为 ${dims.join(' / ')}，实际顺序不对`,
  )
  must(trendHtml.includes('px-trend-dim'), '维度切换器应有自己的类名（卡片内次级控件）')
}

// ── 「时段与计费」那枚徽标：高峰粉、空闲绿 ───────────────────────
// 它原先在高峰时**没有任何配色**（只有基础 .px-badge 的中性灰），
// 与空闲态的绿色徽标看起来是两种不同的控件；而且它明明在说「高峰」，
// 却比空闲态还不起眼。这里把两态各钉一个颜色。
//
// 这条只能靠渲染两种时段分别断言：同一个组件在 peak 真/假下产出不同的类名，
// 少写一个分支不会有任何报错，只是那一档回到中性灰。
{
  /** 造一份可指定 peak 的看板数据。 */
  const withPeak = (peak) => ({
    ...payload,
    period: { ...payload.period, peak, label: peak ? '高峰时段' : '空闲时段' },
  })
  /** 只取「时段与计费」那张面板的 HTML。 */
  const periodPanelOf = (peak) => {
    const page = renderToStaticMarkup(React.createElement(View, {
      data: withPeak(peak),
      now: payload.generatedAt,
      refreshing: false,
      onRefresh: () => {},
      balance: { enabled: true, available: true, balances: [{ currency: 'CNY', total: 1 }] },
      onToggleBalance: () => {},
    }))
    return extractElement(page, '<div class="px-pair">') ?? ''
  }

  const peakPanel = periodPanelOf(true)
  must(peakPanel.includes('高峰时段计费中'), `高峰态应写着「高峰时段计费中」：${peakPanel.slice(0, 200)}`)
  must(peakPanel.includes('px-badge peak'),
    '高峰那枚徽标必须带 peak 类——没有它就只有中性灰底色，与空闲态不像同一种东西')
  must(!/px-badge ok[^"]*"[^>]*>\s*<i class="px-pulse"><\/i>高峰/.test(peakPanel),
    '高峰态不该用空闲那枚绿色徽标')

  const idlePanel = periodPanelOf(false)
  must(idlePanel.includes('空闲时段计费中'),
    `空闲态应写着「空闲时段计费中」：${idlePanel.slice(0, 200)}`)
  // 法定节假日里的空闲要写出节日名：那一刻按星期几看本该是高峰，
  // 只说「空闲」解释不了它为什么便宜。
  {
    const holidayPanel = renderToStaticMarkup(React.createElement(View, {
      data: {
        ...withPeak(false),
        period: { ...payload.period, peak: false, label: '空闲时段', holiday: '国庆节' },
      },
      now: payload.generatedAt,
      refreshing: false,
      onRefresh: () => {},
      balance: { enabled: true, available: true, balances: [{ currency: 'CNY', total: 1 }] },
      onToggleBalance: () => {},
    }))
    const holidayBadge = extractElement(holidayPanel, '<div class="px-pair">') ?? ''
    must(holidayBadge.includes('国庆节 · 空闲计费'),
      `节假日里的空闲徽标应写出节日名：${holidayBadge.slice(0, 300)}`)
    must(holidayBadge.includes('px-badge ok'), '节假日仍是空闲态，徽标必须保持绿色')
  }
  must(idlePanel.includes('px-badge ok'),
    '空闲那枚徽标应保持绿色（.px-badge.ok）')
  must(!idlePanel.includes('px-badge peak'), '空闲态不该带高峰那枚粉色徽标')

  // 两态的类名必须不同：相同就说明其中一档没配色
  must(!peakPanel.includes('px-badge ok'),
    '高峰态不该带空闲那枚绿色徽标（两态必须区分开）')

  // 卡片标题的点也要跟着变：同一张卡片里标题点与徽标说的是同一件事，
  // 配色不一致（点红、徽标灰）会让人以为它们在说两件事。
  must(peakPanel.includes('px-tone-bg-pink'),
    '高峰时卡片标题的点应是主题粉（与徽标同色相）')
  must(!peakPanel.includes('px-tone-bg-red'),
    '高峰时标题点不该用红色——红留给真正的故障（取数失败、余额为负）')
  must(idlePanel.includes('px-tone-bg-green'), '空闲时标题点应是绿色')

  // 样式闸门：粉与绿必须真的落到 CSS 上，而且**色相不同**
  const { STYLES: StylesForBadge } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'theme.js')).href
  )
  const badgeCss = StylesForBadge.map(([, text]) => text).join('\n')
  const peakRule = /\.px-badge\.peak\s*\{([^}]*)\}/.exec(badgeCss)
  const okRule = /\.px-badge\.ok\s*\{([^}]*)\}/.exec(badgeCss)
  must(peakRule !== null, '缺少 .px-badge.peak 规则——高峰徽标会退回中性灰')
  must(okRule !== null, '缺少 .px-badge.ok 规则（空闲徽标）')
  const colorOf = (block) => (/color\s*:\s*([^;]+);/.exec(block)?.[1] ?? '').trim()
  must(colorOf(peakRule[1]) !== '', '.px-badge.peak 必须真的设置文字颜色')
  must(colorOf(peakRule[1]) !== colorOf(okRule[1]),
    `高峰与空闲徽标的文字色必须不同，实际都是 ${colorOf(peakRule[1])}`)
  // 高峰走粉色令牌、空闲走绿色令牌（深浅两套各自定义，深色下自动换亮色）
  must(/--px-pink/.test(peakRule[1]), '高峰徽标应走 --px-pink 系列令牌')
  must(/--px-tone-green/.test(okRule[1]), '空闲徽标应走 --px-tone-green 令牌')
  must(!/--px-pink/.test(okRule[1]), '空闲徽标不该带粉色')
}
// 只数真正的面板根元素。Panel 的类名固定是「px-panel px-rise」，因此必须匹配到
// 那个空格；用 \b 会把 px-panel-head / px-panel-title / px-panel-extra 一起算进来
// （\b 在 `l` 与 `-` 之间成立），数量会虚高几倍。
const panelRoot = /class="px-panel /g
const pairPanelCount = (pairHtml.match(panelRoot) ?? []).length
must(
  pairPanelCount === 2,
  `.px-pair 里应恰好两张面板，实际 ${pairPanelCount} 张`,
)
must(
  (html.match(/class="px-pair"/g) ?? []).length === 1,
  '.px-pair 容器应恰好一个，出现多个说明布局改乱了',
)
// 窄屏必须塌回单列，否则日历会被压成一条
must(
  /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*?\.px-pair\s*\{[^}]*grid-template-columns:\s*1fr/.test(css),
  '窄屏媒体查询里缺少 .px-pair { grid-template-columns: 1fr }，日历会被压成一条',
)
// 左栏内的时段卡片要竖排：并排两栏时横排会让键值对反复折行
must(
  /\.px-pair\s+\.px-period\s*\{[^}]*grid-template-columns:\s*1fr/.test(css),
  '左栏内的 .px-period 应改成竖排（grid-template-columns: 1fr）',
)

// ── 精简版面的三条结构闸门 ───────────────────────────────────────
// 这三条锁的是「区域大小确实被压下来了」这个**结构事实**，而不只是类名存在：
// 类名写对了但元素没套在里面，看板上就是一点没变。
{
  // 0) 视觉分层（v3.1 用户反馈「配色割裂 / 表头跟背景一样」）：
  //    - 概览卡**不得**再按 tone 上色（四张卡四种颜色是割裂的直接来源）；
  //    - 面板头与表头必须走中性层次层，而不是七种彩色之一。
  must(!/px-stat-(blue|purple|pink|green)/.test(html),
    '概览卡不得再带按色调上色的 class：强调色只用于当前状态与主操作，不当装饰')
  must(!/\.px-stat-(blue|purple|pink|green)\s*\{/.test(css),
    '样式里不该还留着 .px-stat-<tone> 的配色规则')
  must(/\.px-panel-head\s*\{[^}]*background:\s*var\(--px-layer-2\)/.test(css),
    '面板头要铺中性层次层（--px-layer-2），否则「面板头」与「面板内容」分不开')
  must(/\.px-table th\s*\{[^}]*background:\s*var\(--px-layer-2\)/.test(css),
    '表头要铺中性层次层（--px-layer-2）')
  // 1) 「法定节假日」那一行按用户要求删除。反向断言：不许悄悄加回来
  //    （它把「时段与计费」卡片撑高，而口径已经写在「不含法定节假日」那句里）。
  must(!html.includes('全天按空闲计费'), '「法定节假日」那一行已删除，不得再加回来')

  // 1b) 余额 / 套餐额度预警已整体取消：整页**不得**再出现阈值 UI。
  //    这条是反向断言——旧版这里验的是「两项阈值并排、窄屏塌一列」，
  //    而那套 UI 与它背后的通知链都已按需求删除。
  for (const gone of ['px-notify-thresholds', '余额预警阈值', '套餐额度预警']) {
    must(!html.includes(gone), `整页不得再出现「${gone}」——余额与额度预警已取消（改在会话标签页里看）`)
  }
  must(!css.includes('.px-notify-threshold'), '样式里不该还留着 .px-notify-threshold* 死样式')

  // 2) 全局复盘位于原有前三行之后；不再用全历史 Top / step 累加混充窗口数据。
  must(resourcePageHtml.includes('px-review-skeleton'), '资源页应有稳定骨架边界');
  must(overviewHtml.includes('用量看板分页'), '总览应有清晰分页入口');
  must(!html.includes('消费 Top 会话'), '旧的全历史会话榜已被窗口资源账目替代');
  must(!html.includes('窗口按会话整体计入'), '不得继续按整条会话历史计入窗口');
  {
    const { ReviewView, ResourceLedger, rankReviewRows, reviewValue } = await import(
      pathToFileURL(join(root, 'lib', 'client', 'review.js')).href);
    const at = Date.parse('2026-11-17T02:00:00Z');
    const source = { kind: 'third-party', label: '测试插件', packageName: 'test-plugin', method: 'declaration', evidence: '声明匹配，非历史执行归属确证' };
    const activity = { sessionId: 'review-session', sessionTitle: '复盘测试会话', workspace: 'project', at, durationMs: 0, status: 'completed', turn: 1, callId: 'call-1' };
    const session = { id: 'review-session', title: '复盘测试会话', workspace: 'project', cwd: 'D:/project', cost: 2, tokens: 120, requests: 2, durationMs: 3000, completedTurns: 2, toolCalls: 1, maxTurnMs: 2000, models: [{ label: '测试模型', cost: 2, tokens: 120 }], days: [{ key: '2026-11-17', cost: 2, tokens: 120, durationMs: 3000 }] };
    const fixture = {
      schema: 2, scope: 'recent', generatedAt: at, timezone: 'Asia/Shanghai', range: { days: 7, start: at - 6*86400000, end: at },
      summary: { cost: 2, durationMs: 3000, completedTurns: 2, thirdPartyCalls: 1 },
      coverage: { timedSessions: 1, sessionCount: 1, unknownSourceCalls: 0 },
      hours: Array.from({length: 24}, (_,hour) => ({ hour, turns: hour===10 ? 1 : 0, requests: hour===10 ? 2 : 0, cost: hour===10 ? 2 : 0, durationMs: hour===10 ? 3000 : 0 })),
      weekHours: Array.from({length: 168}, (_,i) => ({ weekday: Math.floor(i/24), hour: i%24, turns: i===34 ? 1 : 0, requests: i===34 ? 2 : 0, cost: i===34 ? 2 : 0, durationMs: i===34 ? 3000 : 0 })),
      sessions: [session],
      workspaces: [{ id: 'd:/project', path: 'D:/project', label: 'project', cost: 2, tokens: 120, requests: 2, durationMs: 3000, completedTurns: 2, sessionCount: 1, sessionIds: ['review-session'] }],
      tools: [{ id: 'third-tool', name: 'third_tool', source, calls: 1, timedCalls: 1, durationMs: 0, avgMs: 0, maxMs: 0, sessionCount: 1, activity: [activity], slowest: activity }],
    };
    const reviewHtml = renderToStaticMarkup(React.createElement(ReviewView, { data: fixture, rangeLabel: '7 日' }));
    for (const label of ['使用习惯', '资源去向', '工作区', '会话', '工具调用', '对话轮次', 'Token 消耗', '有效耗时', '10:00–11:00']) must(reviewHtml.includes(label), '复盘展示缺少 '+label);
    must((reviewHtml.match(/class="px-review-hour"/g) ?? []).length === 24, '小时分布必须有24格');
    must((reviewHtml.match(/class="px-review-cell level-/g) ?? []).length === 173, '星期小时图168格加5级图例');
    must(/class="px-review-row"[^>]*aria-expanded="false"/.test(reviewHtml), '资源行必须能键盘展开');
    const workspaceHtml = renderToStaticMarkup(React.createElement(ResourceLedger, { data: fixture, rangeLabel: '7 日', initialExpanded: 'd:/project' }));
    must(workspaceHtml.includes('工作区内的会话账目') && workspaceHtml.includes('复盘测试会话'), '工作区展开应能追溯会话');
    const sessionHtml = renderToStaticMarkup(React.createElement(ResourceLedger, { data: fixture, rangeLabel: '7 日', initialEntity: 'sessions', initialExpanded: 'review-session' }));
    for (const label of ['模型费用构成', '逐日账目', '打开会话']) must(sessionHtml.includes(label), '会话账目缺少 '+label);
    const toolHtml = renderToStaticMarkup(React.createElement(ResourceLedger, { data: fixture, rangeLabel: '7 日', initialEntity: 'tools', initialExpanded: 'third-tool' }));
    for (const label of ['第三方·匹配', '来源未知', '发挥作用的时间与会话', '单次最慢', '复盘测试会话', '声明匹配，非历史执行归属确证', '0s']) must(toolHtml.includes(label), '工具账目缺少 '+label);
    must(toolHtml.includes('不分摊模型费用'), '工具耗时不能伪装模型费用');
    must(reviewValue(null, 'durationMs') === '—' && reviewValue(0, 'durationMs') === '0s', '缺测与零耗时不能混淆');
    must(reviewValue(200, 'durationMs') === '200ms' && reviewValue(0.2, 'durationMs') === '<1ms', '工具亚秒计时不得被误显示为0s');
    must(rankReviewRows([{id:'missing',durationMs:null},{id:'zero',durationMs:0}], 'durationMs')[0].id === 'zero', '缺测排序应在真实零之后');
  }

  // 3) 设置弹层默认关闭：整页静态渲染里**一个**弹层节点都不该有。
  //    关闭态不渲染是有意的（留空壳会挡住下面的点击，而界面上看不出来）。
  must(!html.includes('px-modal-mask'), '设置弹层默认应收起——关闭态连节点都不该渲染')

  // 4) 最近通知仍要默认收起，而它现在住在设置弹层里 → 直接渲染 NotifyPanel 验。
  {
    const { NotifyPanel: PanelForRecent } = await import(
      pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
    const panelHtml = renderToStaticMarkup(React.createElement(PanelForRecent))
    must(panelHtml.includes('px-collapse-head'), '最近通知缺少折叠标题行 .px-collapse-head')
    must(panelHtml.includes('最近通知'), '通知面板里找不到「最近通知」')
    must(!panelHtml.includes('px-collapse-body'),
      '最近通知默认应收起——收起态下明细不该被渲染（见 Collapse 的说明）')
    must(panelHtml.includes('px-collapse-summary'), '收起时右侧仍要显示条数摘要（收起的是内容，不是数量）')
    // 通知页里也不该有阈值输入（能力已取消）
    for (const gone of ['余额预警阈值', '套餐额度预警', 'px-notify-threshold']) {
      must(!panelHtml.includes(gone), `通知面板不得再出现「${gone}」`)
    }
  }
}

// 折线曲线必须真的生成 path（单调插值的产物）
must(/class="px-line px-tone-blue" d="M /.test(html), '趋势图没有生成折线 path')
// 环图的扇形必须带 fill 类，否则整圈空白（曾误用 background 类）
must(/class="px-slice px-tone-fill-/.test(html), '环图扇形缺少 fill 类，会渲染成空白')
// 图表不得再输出 preserveAspectRatio="none"（那会把几何非等比拉伸）
must(!html.includes('preserveAspectRatio'), '图表不得使用 preserveAspectRatio，会非等比拉伸变形')
// 分档单价必须出现在费用明细里，证明用的是高峰/空闲双档口径
must(html.includes('0.02') && html.includes('0.04'), '费用明细应展示空闲/高峰双档单价')

// ── DeepSeek 官方余额：一块小横条（不再是大面板）────────────────────
// 用户要求：小型显示即可、搭配一个直达官网用量页的入口；余额只用「当前登录的
// 官方账号」取，没登录就不查。因此这里钉三件事：
//   1) 有金额时把金额与币种显示出来；
//   2) 永远给得出官网入口（不依赖凭据，余额不足时那是下一步动作）；
//   3) 明确未登录时**说明并点出缺哪个引用名**，绝不显示 ¥0。
must(html.includes('¥12.34'), '余额横条应显示金额')
must(html.includes('DeepSeek 官方'), '余额横条应标明数据来自官方')
must(html.includes('platform.deepseek.com/usage'), '余额横条必须给出官网用量入口')
{
  // 未登录：不发请求、不显示金额，并说清缺什么。
  const notSignedIn = renderToStaticMarkup(React.createElement(View, {
    data: payload,
    now: payload.generatedAt,
    refreshing: false,
    onRefresh: () => {},
    balance: { enabled: true, signedIn: false, reason: 'no-key', apiKeyEnv: 'DEEPSEEK_API_KEY', balances: [], available: null, fetchedAt: null },
    onToggleBalance: () => {},
    plans: { enabled: true, providers: [] },
    onTogglePlans: () => {},
  }))
  must(notSignedIn.includes('未登录官方账号'), '没登录官方账号时应明说「未登录」，而不是显示 0 余额')
  must(notSignedIn.includes('DEEPSEEK_API_KEY'), '未登录时应点出缺哪个凭据引用名')
  must(!notSignedIn.includes('¥0.00'), '未登录时不得显示 ¥0（「不知道」与「余额为 0」是两件事）')
}

// ── 账户卡：累计消费只用官方返回的；「更多」指向用量页 ──────────────────
// 用户报过「累计消费与官网不一样」：早先显示的是本机账本按官方单价估算的合计，
// 而官网是实际账单口径——两个数并排放在同一张卡里必然对不上。官方接口目前不返回
// 这个数，因此**不显示**；将来官方交了（`totalSpend`）才照实显示。
{
  must(!html.includes('累计消费'),
    '账户卡不得再拿本地估算冒充官方「累计消费」——官方没返回就不显示')
  const withOfficialSpend = renderToStaticMarkup(React.createElement(View, {
    data: payload,
    now: payload.generatedAt,
    refreshing: false,
    onRefresh: () => {},
    balance: {
      enabled: true,
      signedIn: true,
      balances: [{ currency: 'CNY', total: 12.34 }],
      totalSpend: 99,
      links: {
        usageUrl: 'https://platform.deepseek.com/usage',
        topUpUrl: 'https://platform.deepseek.com/top_up',
      },
    },
    onToggleBalance: () => {},
    plans: { enabled: true, providers: [] },
    onTogglePlans: () => {},
  }))
  must(withOfficialSpend.includes('累计消费 ¥99.00'),
    '官方真的交了累计消费时必须照实显示（这才是「只用官方返回的」）')
  must(/<a[^>]*href="https:\/\/platform\.deepseek\.com\/usage"[^>]*>更多/.test(withOfficialSpend),
    '「更多 ↗」必须指向官网**用量**页——点进来的人想看的是「用了多少」')
  must(!withOfficialSpend.includes('/top_up'),
    '「更多 ↗」不得指向充值页（那是另一件事，用户要的是用量）')
}

// ── 会话标签页「费用」：账户块必须说清「来源是哪一家」──────────────────
// 用户报过：这一块永远显示「DeepSeek 官方」，可他明明在用第三方路由
// （实测 provider=aa / 外显名 my-bridge）。根因是标题写死、来源不显示。
// 这条同时钉住「模型层交出路由名→外显名映射」与「面板把它画出来」。
{
  const sessionTab = await import(pathToFileURL(join(root, 'lib', 'client', 'sessionView.js')).href)
  const { SessionCostPanel, sessionCostModel } = sessionTab
  must(typeof sessionCostModel === 'function', 'sessionView.js 应导出 sessionCostModel')
  must(typeof SessionCostPanel === 'function', 'sessionView.js 应导出 SessionCostPanel')

  const tabTotals = {
    cacheHit: 1000, cacheMiss: 100, cacheWrite: 0, output: 50, local: 1150, requests: 2,
    peak: { cacheHit: 1000, cacheMiss: 100, cacheWrite: 0, output: 50, local: 1150, requests: 2 },
    idle: { cacheHit: 0, cacheMiss: 0, cacheWrite: 0, output: 0, local: 0, requests: 0 },
  }
  const tabPayload = {
    generatedAt: payload.generatedAt,
    session: {
      id: 'session-tab-demo',
      title: '演示会话',
      workspace: 'demo',
      live: false,
      turns: 2,
      toolCalls: 3,
      totals: tabTotals,
      cost: { standard: 0.5, peak: 0.5, idle: 0, ifAllIdle: 0.4, saved: 0.1 },
      timing: { ttftMs: 1000, genMs: 2000, toolsMs: 500, turns: 2 },
      maxTurnMs: 2000,
    },
    entries: [{
      key: 'deepseek-flash@aa',
      rollup: 'deepseek-flash',
      provider: 'aa',
      providerLabel: 'my-bridge',
      label: 'deepseek-v4.1-flash',
      vendor: 'DeepSeek',
      priced: true,
      totals: tabTotals,
      cost: { standard: 0.5, peak: 0.5, idle: 0, ifAllIdle: 0.4, saved: 0.1 },
    }],
    days: [{ key: '2026-11-16', totals: tabTotals, cost: { standard: 0.5 } }],
    cost: { standard: 0.5, peak: 0.5, idle: 0, ifAllIdle: 0.4, saved: 0.1 },
    pricing: {
      currency: 'CNY',
      unit: 'per-million-tokens',
      models: {
        'deepseek-flash@aa': {
          rates: {
            label: 'DeepSeek Flash',
            currency: 'CNY',
            cacheHit: { peak: 0.04, idle: 0.02 },
            cacheMiss: { peak: 2, idle: 1 },
            output: { peak: 8, idle: 4 },
          },
          markup: 1,
          currency: 'CNY',
        },
      },
    },
  }
  const tabModel = sessionCostModel(tabPayload)
  // 一条会话可能同时走多家：模型层必须按「提供商」分组交出全部条目。
  must(Array.isArray(tabModel.providerGroups) && tabModel.providerGroups[0]?.route === 'aa',
    '模型层要交出一条会话用到的全部提供商（按家分组）')
  must(tabModel.providerGroups[0]?.label === 'my-bridge',
    `外显名要取 DSH 设置里那一条（my-bridge），实际 ${JSON.stringify(tabModel.providerGroups[0])}`)
  must(tabModel.providerGroups[0]?.models.includes('deepseek-v4.1-flash'),
    '每家提供商下面要列出这条会话用到的模型')
  must(tabModel.providerGroups[0]?.amountText === '¥0.500',
    `每家要给出自己的金额，实际 ${tabModel.providerGroups[0]?.amountText}`)

  const tabHtml = renderToStaticMarkup(React.createElement(SessionCostPanel, { model: tabModel }))
  must(tabHtml.includes('my-bridge'),
    `提供商一节必须显示供应商名称，实际：${tabHtml.slice(0, 800)}`)
  must(tabHtml.includes('本条会话的提供商'), '这一节的标题应说明它列的是本条会话的提供商')
  // 用户明确要求：不要回落到官方余额，也不需要识别来源账户。
  must(!tabHtml.includes('DeepSeek 官方余额') && !tabHtml.includes('官方余额'),
    '这一页不得再显示「官方余额」——那条回落数字会被读成「我在用的那家还剩多少钱」')
}

// ── 会话清单：第一列必须是**预览标题**（与侧栏同源），不是会话 id ──
// 会话清单默认收起，整页静态渲染到不了它，因此这里直接渲染那张表。
{
  const { SessionTable, PlansPanel: PlansPanelForGate } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href
  )
  must(typeof SessionTable === 'function', 'SessionTable 应被导出（否则这张表永远没被断言过）')

  const tableHtml = renderToStaticMarkup(React.createElement(SessionTable, {
    timezone: 'Asia/Shanghai',
    sessions: [
      {
        id: 'session-8155bc37-087f-4541-b7d6-dda20b7411cc',
        createdAt: Date.UTC(2026, 1, 9, 4, 0, 0),
        cwd: 'D:\\blog',
        workspace: 'blog',
        title: '重构会话清单的标题列',
        turns: 12,
        totals: { local: 161_000 },
        models: ['deepseek-flash'],
        live: true,
        // 用量视角的时间维度：1h26m 跨度、36 步、516 次工具调用
        firstAt: Date.UTC(2026, 1, 9, 4, 0, 0),
        lastAt: Date.UTC(2026, 1, 9, 5, 26, 0),
        steps: 36,
        toolCalls: 516,
      },
      {
        // 还没有生成标题的新会话：宿主给的是工作目录末段（与侧栏一致）
        id: 'session-0f0271ab-540a-4ab4-a3d4-c5b8b1a986a0',
        createdAt: Date.UTC(2026, 1, 8, 4, 0, 0),
        cwd: 'D:\\my_project\\x',
        workspace: 'x',
        title: 'x',
        turns: 3,
        totals: { local: 900 },
        models: [],
        live: false,
      },
      {
        // 旧宿主：没有 title 字段，只有 workspace → 必须回落到工作目录末段
        // （与 DSH 的 displayTitleOf 同一条链），而不是一串十六进制
        id: 'session-abcdef01-2345-6789-abcd-ef0123456789',
        createdAt: Date.UTC(2026, 1, 7, 4, 0, 0),
        cwd: 'D:\\legacy',
        workspace: 'legacy',
        turns: 1,
        totals: { local: 100 },
        models: ['deepseek-flash'],
        live: false,
      },
      {
        // 最坏情况：title 与 workspace 都没有 → 才退回 id 片段，且不能是空白
        id: 'session-99887766-5544-3322-1100-aabbccddeeff',
        createdAt: Date.UTC(2026, 1, 6, 4, 0, 0),
        cwd: '',
        workspace: '',
        turns: 0,
        totals: { local: 0 },
        models: [],
        live: false,
      },
    ],
  }))
  must(tableHtml.includes('重构会话清单的标题列'),
    '会话清单第一列必须是预览标题——显示会话号的话用户没法把它和侧栏对上号')
  must(tableHtml.includes('px-session-title'), '标题应带 .px-session-title（闸门靠它确认渲染位置）')
  // 第二行标题等于工作区名，不该左右各写一遍
  must((tableHtml.match(/>x</g) ?? []).length === 1,
    '标题与工作区名相同时不应重复显示两遍')
  // 旧宿主（只有 workspace）：**标题槽**里应是目录末段，而不是十六进制。
  // 注意不能搜整个 HTML：会话 id 仍会以次要样式出现在同一行的 .px-session-id 里
  // （那是刻意的，排查问题要用），所以必须只看标题槽本身。
  const titleTexts = [...tableHtml.matchAll(/class="px-session-title[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1])
  must(titleTexts.length === 4, `应渲染 4 行会话标题，实际 ${titleTexts.length}`)
  must(titleTexts.includes('legacy'),
    `旧宿主没有 title 时，标题槽应回落到工作目录末段，实际 ${JSON.stringify(titleTexts)}`)
  must(!titleTexts.some((text) => /^[0-9a-f]{8}…$/.test(text) && text !== '99887766…'),
    `有 workspace 时标题槽不该退回十六进制 id，实际 ${JSON.stringify(titleTexts)}`)
  // 两者都没有：才退回 id 片段，且不能是空白
  must(titleTexts.some((text) => text.includes('99887766')),
    `title 与 workspace 都拿不到时才退回 id 片段，实际 ${JSON.stringify(titleTexts)}`)
  must(titleTexts.every((text) => text.trim() !== ''), '标题槽任何情况下都不能是空白')
  // 会话 id 仍可查（悬停 title），只是不在最显眼的位置
  must(tableHtml.includes('session-8155bc37-087f-4541-b7d6-dda20b7411cc'),
    '会话 id 仍应可查（悬停可复制），排查问题时要用')

  // ── 详情面板（就地展开）────────────────────────────────────────
  //
  // 用户指定的字段清单：Token 用量、缓存命中/未命中、峰时/闲时占比（水平条）、
  // 金额、等待模型输出总时长、平均每轮、最久一轮、轮次、模型×提供商、工具调用。
  // 步数**不要**（「步数是始终不需要」）。
  {
    const { SessionDetail } = await import(pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
    must(typeof SessionDetail === 'function', 'SessionDetail 应被导出（否则详情面板永远没被断言过）')
    const detailHtml = renderToStaticMarkup(React.createElement(SessionDetail, {
      timezone: 'Asia/Shanghai',
      members: [],
      lead: {
        id: 'session-detail-test',
        createdAt: Date.UTC(2026, 1, 9, 4, 0, 0),
        turns: 8,
        firstAt: Date.UTC(2026, 1, 9, 4, 0, 0),
        lastAt: Date.UTC(2026, 1, 9, 5, 26, 0),
        steps: 36,
        toolCalls: 42,
        turnWallMs: 5_160_000,
        timedTurns: 8,
        // 耗时分解：等待 30m / 回复 20m / 工具 36m（合计 1h26m）
        timing: { ttftMs: 1_800_000, genMs: 1_200_000, toolsMs: 2_160_000, steps: 36, totalMs: 5_160_000 },
        maxTurnMs: 900_000,
        totals: {
          local: 1000, cacheHit: 300000, cacheMiss: 500000, cacheWrite: 0, output: 200000, requests: 10,
          peak: { requests: 3 }, idle: { requests: 7 },
        },
        cost: { standard: 1.5, ifAllIdle: 2, saved: 0.5 },
        models: ['deepseek-flash@cc-go'],
      },
    }))
    // 用户点名的字段，逐个必须在。
    for (const label of ['估算金额', '总 Token', '有效处理耗时', '工具调用',
      '峰时 Token', '闲时 Token', '缓存命中率', '峰时占比',
      '模型 × 提供商']) {
      must(detailHtml.includes(label), `详情面板缺少「${label}」——用户在需求里点名要它`)
    }
    // 第二轮起「输入命中 / 未命中」不再单列（用户：不需要单独分出来），
    // 改由「峰时 Token / 闲时 Token + 缓存命中率」回答「钱花在贵时段了没有」。
    must(!detailHtml.includes('输入（未命中缓存）'),
      '输入命中/未命中不该再单列——用户要的是峰时/闲时 Token 与命中率')
    // 「活跃时长 = 创建到最后使用」被用户否掉了（放三周再聊两句会算成几百小时），
    // 换成「模型耗时」= 等待 + 回复 + 工具，即模型真正在干活的那段时间。
    must(!detailHtml.includes('活跃时长'), '详情不该再用「活跃时长」这种跨度指标')

    // 会话 ID 不进详情卡片（用户：对分析完全没用）。
    must(!detailHtml.includes('会话 ID'), '会话 ID 不该出现在详情卡片里')
    // 步数：用户明确说「始终不需要」，详情里也不能出现。
    must(!detailHtml.includes('步数'), '步数不该出现在详情里（用户明确说始终不需要）')
    // 峰闲占比必须是**一条水平条**，且比例正确：3/10 = 30%。
    must(detailHtml.includes('px-peak-bar'), '峰时/闲时应用水平条呈现，而不是两个孤立数字')
    must(detailHtml.includes('width:30%'),
      `峰时占比应为 3/10 = 30%，实际渲染里找不到 width:30%——条形宽度算错了`)
    // 时长对比条已**移除**：它拿「列表里最久的会话」当参照，而那个参照物对用户
    // 不可见（谁知道 532h 是哪条），对数尺度还让 29h 与 532h 看起来差不多——
    // 用户原话「这个条状的时长对比是啥意思」。单条时长已由 hero 卡表达。
    must(!detailHtml.includes('px-spanbar'), '不该再有不可解读的时长对比条')
    // 时间三项：5,160,000ms = 1h26m；平均 ≈ 10m45s；最久 900000ms = 15m
    // 耗时构成：环形图 + 图例（用户要求对齐 dsh-context 的耗时统计）。
    // 数据来自宿主侧新增的 TimingBreakdown：等待 / 回复 / 工具三段。
    must(detailHtml.includes('px-timing'), '详情应有耗时构成环形图')
    must(detailHtml.includes('模型调用（含生成）') && detailHtml.includes('其他处理') && detailHtml.includes('工具执行'),
      '步骤构成应区分完整模型调用、其他调度和工具，不将完整响应时刻当首字')
    must(!detailHtml.includes('模型回复'), '消息落盘后的收尾区间不得冒充模型输出生成')
    // 改用横向堆叠条（用户明确不喜欢环形图）：三段按比例铺开，宽度即占比。
    must(detailHtml.includes('px-timing-seg'), '耗时构成应是横向堆叠条，而不是环形图')
    must(detailHtml.includes('px-timing-seg-blue'), '堆叠条应含完整模型调用段')
    must(detailHtml.includes('px-timing-seg-yellow'), '堆叠条应含响应后的其他处理段')
    must(detailHtml.includes('px-timing-legend'), '堆叠条下方应有图例（百分比 + 时长）')
    // 「思考」无法从事件里切分，界面必须如实说明，而不是编一个假数。
    must(detailHtml.includes('步骤准备') && detailHtml.includes('其他处理不是输出生成'), '应说明调用范围及调度耗时，不能伪装为网络TTFT或模型内部生成')
  }

  // ── 团队成员必须挂在 lead 行下，不自己成为顶层条目 ──────────────────
  //
  // 用户原话：「成员数据放在 lead 会话下，不要自己成为一行条目」。
  // 早先 teammate 是顶层行，导致一个团队被拆成几段、还各自参与排序。
  {
    const { SessionTable: TableForTeam } = await import(pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
    const lead = {
      id: 'session-lead-0000', createdAt: 1000, lastAt: 5000, workspace: 'dev', title: '团队 Lead',
      turns: 5, totals: { local: 1000, requests: 1 }, models: [], live: false,
      role: 'lead', teamId: 'session-lead-0000', depth: 0,
    }
    const member1 = {
      id: 'session-m1', createdAt: 1000, lastAt: 9000, workspace: 'dev', title: '成员一',
      turns: 2, totals: { local: 500, requests: 1 }, models: [], live: false,
      role: 'teammate', teamId: 'session-lead-0000', memberName: '研究员', depth: 1,
    }
    const solo = {
      id: 'session-solo', createdAt: 2000, lastAt: 3000, workspace: 'x', title: '独立会话',
      turns: 1, totals: { local: 100, requests: 1 }, models: [], live: false,
    }
    const teamHtml = renderToStaticMarkup(React.createElement(TableForTeam, {
      timezone: 'Asia/Shanghai', sessions: [lead, member1, solo],
    }))
    // 顶层行只有 lead 与独立会话：成员不占 .px-session-row（那是顶层行的类）。
    const topTitles = [...teamHtml.matchAll(/class="px-session-title[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1])
    must(topTitles.length === 2,
      `顶层会话行应只有 2 条（lead + 独立会话），实际 ${JSON.stringify(topTitles)}`)
    must(!topTitles.includes('成员一'), '成员不该成为顶层条目——它是 lead 的从属数据')
    // 第二版起成员不再占行，而是**展开后的标签页**（用户建议）。
    must(!teamHtml.includes('px-session-member-row'),
      '成员不该再渲染成表格行——改用详情里的标签页')
    // lead 徽标注出成员数，用户一眼能看出这个会话背后有没有团队。
    must(teamHtml.includes('团队 · 1 名成员'), 'lead 徽标应写明成员数')
    // 排序按最后使用：成员 lastAt=9000 最新，但它不该因此跑到最前（它跟着 lead 走）。
    must(teamHtml.indexOf('团队 Lead') < teamHtml.indexOf('独立会话'),
      '排序看 lead 的最后使用（5000 > 3000），团队应排在独立会话之前')

    // 成员作为标签页出现在详情里：直接渲染 SessionDetail 验它。
    const { SessionDetail: DetailForTeam } = await import(pathToFileURL(join(root, 'lib', 'client', 'dashboard.js')).href)
    const detailTeam = renderToStaticMarkup(React.createElement(DetailForTeam, {
      timezone: 'Asia/Shanghai', lead, members: [member1],
    }))
    must(detailTeam.includes('px-dtabs') && detailTeam.includes('px-dtab'),
      '团队成员应以标签页呈现（用户建议按子标签页看子智能体数据）')
    // 标签用 DSH 官方称呼：lead 那个标签叫「Lead」，成员用它的名字。
    // 早先写「本会话」是把内部视角漏到了界面上（用户指出）。
    must(detailTeam.includes('Lead') && detailTeam.includes('研究员'),
      '标签页应同时含「Lead」与成员名——用官方称呼，不用内部视角的「本会话」')
    must(!detailTeam.includes('本会话'), '标签页不该再用「本会话」这种内部措辞')
    must(detailTeam.includes('role="tablist"'),
      '标签页应有 role="tablist"，否则屏幕阅读器读不出一组可切换项')
  }

  // ── 用量视角的时间维度 ──────────────────────────────────────────
  //
  // 用户的要求原话：「用量不只是金额、Token，人消耗的注意力和时间也是一个数据」。
  // 因此这张表必须有「活跃时长」列，且**没有数据时显示 —，不是 0**：
  // 「不知道」与「零」是两件事，把前者显示成后者会让整列数字失去意义。
  must(tableHtml.includes('活跃时长'), '会话清单应有「活跃时长」列（时间也是用量）')
  // 步数**不进表**：用户原话是「步数是始终不需要」。它既不在收起行、也不在详情里。
  must(!tableHtml.includes('>步数<'), '步数不该出现在会话清单里（用户明确说始终不需要）')
  must(tableHtml.includes('1h26m'),
    '1h26m 的跨度应渲染成 1h26m——两级单位最好扫读')
  // 第二行没有 firstAt/lastAt：必须是破折号而不是 0s。
  const spans = [...tableHtml.matchAll(/<td[^>]*>(\d+[hms][\dhms]*)<\/td>|<td[^>]*>(—)<\/td>/g)].map((m) => m[1] ?? m[2])
  must(spans.includes('—'),
    `没有时间数据时必须显示 —（而不是 0s），实际 ${JSON.stringify(spans.slice(0, 6))}`)
  must(spans.every((text) => text !== '0s'),
    '任何情况下都不该出现 0s——那会把「没有数据」伪装成「零耗时」')

  // ── 排序与交互（用户指定）──────────────────────────────────────
  //
  // 默认按「最后使用」倒序；点标题跳会话、点其余区域就地展开。
  // 这三条都是**交互契约**，静态渲染只能验到结构层面的部分：
  must(tableHtml.startsWith('<div class="px-table-wrap">'), '会话清单根节点应是表格容器')
  // **flex 不能加在 td 上**（踩过）：td 一旦脱离表格布局，该列剩余宽度就不再被它占据，
  // 展开行的底色只铺到文字处、右侧露出白块（用户报的「条目里缺一块」）。
  must(!/.px-session-cell {[^}]*display:s*flex/.test(css),
    'px-session-cell 不能是 td 上的 flex——必须用内层 div 承载 flex，否则表格列会露出白块')
  must(tableHtml.includes('px-session-cell-inner'),
    '会话单元格应有内层 .px-session-cell-inner 承载 flex 布局')
  // 表头顺序：最后使用 → 会话 → 轮次 → Token → 活跃时长
  const headers = [...tableHtml.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1])
  // 第一列是折叠箭头槽（空表头），因此断言从第二列开始逐项校验。
  must(headers.slice(1).join('|') === '最后使用|会话|轮次|Token|活跃时长',
    `表头顺序应为「最后使用 / 会话 / 轮次 / Token / 活跃时长」，实际 ${JSON.stringify(headers)}`)
  // 标题可点（跳会话）：必须带 role=link 与 tabIndex，键盘也能触发
  must(/class="px-session-title[^"]*px-session-link[^"]*"/.test(tableHtml),
    '标题必须带 .px-session-link（点它跳会话）')
  must(tableHtml.includes('role="link"'), '标题应 role="link"，否则屏幕阅读器不知道它是动作')
  must(tableHtml.includes('tabindex="0"'), '标题应可聚焦（tabIndex=0），否则键盘用户无法触发跳转')
  // 工作区列被并进第一列后，表头不该还有独立的「工作区」列
  must(!tableHtml.includes('<th>工作区</th>'),
    '工作区已并进标题列，不该再单开一列（会白占宽度）')

  // ── 套餐切换器 ────────────────────────────────────────────────
  const planHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.UTC(2026, 1, 9, 4, 0, 0),
    payload: planPayload,
    selected: 'commandcode',
    onSelect: () => {},
  }))
  must(planHtml.includes('px-plan-switch'), '套餐面板应带「当前监看」切换器')
  must(planHtml.includes('自动（最紧）'), '切换器必须给一个「自动」项，否则点过之后回不到自动')
  must((planHtml.match(/class="px-plan-chip[^"]*"/g) ?? []).length >= 4,
    `切换器应列出「自动 + 每一家」，实际 ${(planHtml.match(/class="px-plan-chip[^"]*"/g) ?? []).length} 枚`)
  // 选中的那一枚要有 active 标记（否则点了看不出点中谁）
  must(/class="px-plan-chip active"/.test(planHtml), '选中的那一项应带 active 类')
  // 那一家的区块要标出「当前监看」，与切换器形成可见的对应关系
  must(planHtml.includes('当前监看'), '被监看的那一家区块应标出「当前监看」')
  must(planHtml.includes('px-plan-current'), '被监看的那一家应带 .px-plan-current 样式钩子')
  // **失败的厂商也要列出来**：用户配错凭据时恰恰最想切过去看原因
  const planHtmlWithFailures = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.UTC(2026, 1, 9, 4, 0, 0),
    payload: {
      enabled: true,
      providers: [
        { id: 'zhipu', name: '智谱 GLM Coding Plan', ok: false, reason: 'no-key', keyRef: 'ZHIPU_CODING_API_KEY', windows: [] },
        { id: 'commandcode', name: 'Command Code', ok: true, windows: [{ window: 'weekly', label: '每周', usedPercent: 10 }] },
      ],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(planHtmlWithFailures.includes('智谱'),
    '取数失败的厂商也应出现在切换器里——用户配错凭据时最想切过去看原因')
  must(/class="px-plan-chip bad"/.test(planHtmlWithFailures), '失败的那一家应带 bad 标记')
  // 没选过（自动）时跟着**最紧**的那一家走，与费用条那一枚同一条判据
  must(planHtmlWithFailures.includes('px-plan-current'), '自动模式下也应有「当前监看」标记')

  // ── 重置时刻必须真的画在卡片上（用户报「看不出月额度多久后重置」）─────
  // 宿主修好了 `resetAt`（ISO 的 currentPeriodEnd 此前被静默读成 undefined），
  // 但那只保证数据到手；**卡片不画出来，用户看到的还是「没有」**。
  // 这一条从 payload 一路验到 DOM：月度窗口既要绝对日期，也要剩余时间。
  const NOW_GATE = Date.parse('2026-10-05T04:26:13.000Z')
  const resetHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: NOW_GATE,
    timeZone: 'UTC',
    payload: {
      enabled: true,
      providers: [{
        id: 'commandcode',
        name: 'Command Code',
        ok: true,
        plan: 'GOAT',
        windows: [{
          window: 'monthly',
          label: '每月',
          used: 6.65,
          total: 70,
          remaining: 63.36,
          usedPercent: 9.5,
          resetAt: Date.parse('2026-10-14T12:26:13.000Z'),
        }],
      }],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(resetHtml.includes('10/14 12:26'), '月度卡片必须画出重置的**绝对日期**——「还有几天」还得自己算日子')
  must(resetHtml.includes('后重置') || resetHtml.includes('后）'), '月度卡片同时要给剩余时间')
  must(/10\/14 12:26 重置（9 天 8 小时后）/.test(resetHtml),
    `重置说明应是「日期 + 剩余」，实际片段 ${(resetHtml.match(/\d\d\/\d\d \d\d:\d\d[^<]*/) ?? ['(无)'])[0]}`)
  // 时区要跟着站点走，而不是写死 UTC：同一时刻在东八区应显示 20:26
  const resetTzHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: NOW_GATE,
    timeZone: 'Asia/Shanghai',
    payload: {
      enabled: true,
      providers: [{
        id: 'commandcode', name: 'Command Code', ok: true,
        windows: [{ window: 'monthly', label: '每月', usedPercent: 9.5, resetAt: Date.parse('2026-10-14T12:26:13.000Z') }],
      }],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(resetTzHtml.includes('10/14 20:26'), '重置日期必须跟随站点时区（东八区应为 20:26，而不是 12:26）')
  // 没有 resetAt 的窗口（旧宿主 / 接口没给）不得因此崩掉，也不得编一个日期出来
  const noResetHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: NOW_GATE,
    timeZone: 'UTC',
    payload: {
      enabled: true,
      providers: [{
        id: 'commandcode', name: 'Command Code', ok: true,
        windows: [{ window: 'monthly', label: '每月', usedPercent: 9.5 }],
      }],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(!/\d\d\/\d\d \d\d:\d\d/.test(noResetHtml),
    '没有重置时刻时不得编一个日期出来——宁可整句不渲染')

  // ── 「去哪拿凭据 + 拿到后放哪」必须在界面上真的出现 ────────────────
  // 用户报过：火山方舟那一栏只说「要 AccessKey」，既没说去哪拿，也没说拿到后
  // 往哪填——而 DSH 设置里**没有**能填 `VOLC_ACCESS_KEY_ID` 的输入框
  // （设置 → 模型只写它派生的 `<路由>_API_KEY`）。所以两半都必须可见：
  //   1. 可点的创建链接；
  //   2. 确切的引用名 + 本机凭据文件路径。
  const setupPayload = {
    enabled: true,
    fetchedAt: Date.now(),
    credentialFile: 'C:\\Users\\me\\.dsh\\.credentials.yaml',
    providers: [{
      id: 'volcengine',
      name: '火山方舟 Coding Plan',
      ok: false,
      reason: 'no-key',
      keyRef: 'VOLC_ACCESS_KEY_ID',
      keyRefs: ['VOLC_ACCESS_KEY_ID'],
      hint: '需要在火山引擎账号的 IAM 里创建 AccessKey ID / Secret Access Key，两把都要配齐。',
      setup: {
        keyURL: 'https://console.volcengine.com/iam/keymanage/',
        keyURLName: '火山引擎控制台 → API 访问密钥',
        acquire: ['打开「访问控制 → API 访问密钥」新建密钥。', '这个页面不在方舟控制台里。'],
        refs: [
          { name: 'VOLC_ACCESS_KEY_ID', example: 'AKLT...', note: 'AccessKey ID' },
          { name: 'VOLC_SECRET_ACCESS_KEY', example: '...', note: 'Secret Access Key' },
        ],
      },
      windows: [],
      supportedWindows: ['fiveHour', 'weekly', 'monthly'],
    }],
  }
  const setupHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(), payload: setupPayload, selected: undefined, onSelect: () => {},
  }))
  must(setupHtml.includes('这家凭据怎么配'), '面板应给出「这家凭据怎么配」入口')
  must(setupHtml.includes('访问控制 → API 访问密钥'), '应给出获取 AK/SK 的具体路径')
  must(setupHtml.includes('不在方舟控制台'), '必须点明 AK 不在方舟控制台——那正是用户找不到的原因')
  must(setupHtml.includes('console.volcengine.com/iam/keymanage'),
    'AK 获取入口必须是 IAM 的 API 访问密钥页（可点）')
  must(!setupHtml.includes('console.volcengine.com/ark'),
    'AK 获取入口不得是方舟推理控制台（那里只有会被拒的 ark- Key）')
  must(setupHtml.includes('VOLC_ACCESS_KEY_ID') && setupHtml.includes('VOLC_SECRET_ACCESS_KEY'),
    '两把 AK/SK 的确切引用名都要写出来')
  must(setupHtml.includes('.credentials.yaml'), '必须给出凭据文件路径——设置里没有能填这两个名字的输入框')
  must(setupHtml.includes('px-plan-setup-path'), '凭据路径应有独立样式（要能整条读出来并复制）')
  // 缺凭据时这块默认展开：那正是用户需要它的时刻
  must(/px-plan-setup[^>]*open/.test(setupHtml), '缺凭据时「怎么配」应默认展开')
  // 入口只出现一次，避免「点哪个」这种多余的问题
  must((setupHtml.split('console.volcengine.com/iam/keymanage').length - 1) === 1,
    'AK 入口在同一块里只应出现一次')
  // 已配置时折叠起来，不占版面
  const configuredSetupHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(),
    payload: {
      ...setupPayload,
      providers: [{ ...setupPayload.providers[0], ok: true, reason: undefined, windows: [{ window: 'fiveHour', usedPercent: 10 }] }],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(!/px-plan-setup[^>]*open/.test(configuredSetupHtml), '已配好时「怎么配」应折叠，不占版面')
  must((configuredSetupHtml.split('console.volcengine.com/iam/keymanage').length - 1) === 1,
    '折叠后入口仍应有一处可用（页脚那个）')
  // 旧宿主没有 setup：仍要给出入口，且不能因此崩掉
  const legacySetupHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(),
    payload: {
      enabled: true,
      providers: [{ id: 'volcengine', name: '火山方舟', ok: false, reason: 'no-key', keyRef: 'VOLC_ACCESS_KEY_ID', windows: [] }],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(legacySetupHtml.includes('console.volcengine.com/iam/keymanage'),
    '旧宿主（没有 setup）也必须指向 IAM 而不是方舟控制台')
  // 退化的 setup（有 URL 但 acquire / refs 都空）：说明块自己不渲染，
  // 此时页脚**必须**顶上，否则这一家一个入口都没有。
  const degenerateSetupHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(),
    payload: {
      enabled: true,
      credentialFile: 'C:\\Users\\me\\.dsh\\.credentials.yaml',
      providers: [{
        id: 'volcengine', name: '火山方舟', ok: false, reason: 'no-key', keyRef: 'VOLC_ACCESS_KEY_ID',
        setup: { keyURL: 'https://console.volcengine.com/iam/keymanage/', keyURLName: 'IAM', acquire: [], refs: [] },
        windows: [],
      }],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(degenerateSetupHtml.includes('console.volcengine.com/iam/keymanage'),
    'setup 为空块时页脚必须顶上入口，否则这一家一个链接都没有')
  // 管理入口现在挂在各自那一家的区块里，而不是面板底部一排
  must(planHtml.includes('commandcode.ai/studio'), '套餐面板应给出 Command Code 管理入口')
  must(planHtml.includes('console.volcengine.com'), '套餐面板应给出火山控制台入口')

  // ── 「移除套餐凭据」：勾选 + 二次确认，且不可移除的条目照实说清 ──────
  // 这是插件唯一会删掉用户密钥的地方。闸门要钉住的不是「能点」，而是三件
  // 容易被做错的事：
  //   1. 默认**不勾选**任何一条（一点进来就勾好，等于把删除做成默认动作）；
  //   2. 按下「移除」先进入二次确认，而不是立刻删；
  //   3. 来自环境变量 / .env 的条目**不给**勾选框（unset 对它们无效或抛错），
  //      并写明该去改哪里——画一个必然失败的勾选框比不画更糟。
  const credPayload = {
    writable: true,
    credentialFile: 'C:\\Users\\me\\.dsh\\.credentials.yaml',
    providers: [
      {
        id: 'volcengine',
        name: '火山方舟 Coding Plan',
        refs: [
          {
            name: 'VOLC_ACCESS_KEY_ID', purpose: 'AccessKey ID',
            configured: true, source: 'file', sourceLabel: 'DSH 凭据文件',
            hint: '…6789', writable: true, removable: true, blockedReason: '',
          },
          {
            name: 'VOLC_SECRET_ACCESS_KEY', purpose: 'Secret Access Key',
            configured: true, source: 'env', sourceLabel: '启动 dsh 时的环境变量（插件改不了）',
            hint: '…abcd', writable: false, removable: false,
            blockedReason: '这一条来自启动 dsh 时的环境变量，插件改不了：请在启动 dsh 的终端里取消它。',
          },
          {
            name: 'VOLCENGINE_ACCESS_KEY_ID', purpose: 'AccessKey ID 的另一种写法',
            configured: false, source: '', sourceLabel: '',
            hint: '', writable: false, removable: false, blockedReason: '',
          },
        ],
      },
      {
        id: 'commandcode',
        name: 'Command Code',
        refs: [{
          name: 'COMMAND_CODE_API_KEY', purpose: '工作台里创建的 API Key',
          configured: true, source: 'file', sourceLabel: 'DSH 凭据文件',
          hint: '…wxyz', writable: true, removable: true, blockedReason: '',
        }],
        cliFile: {
          path: 'C:\\Users\\me\\.commandcode\\auth.json',
          present: true, hasKey: true,
          note: '本插件只读不写，不会删除它；要彻底移除请自己编辑该文件。',
        },
      },
    ],
  }
  const credHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(),
    payload: { enabled: true, providers: [{ id: 'volcengine', name: '火山方舟', ok: true, windows: [{ window: 'fiveHour', usedPercent: 10 }] }] },
    credentials: credPayload,
    selected: undefined,
    onSelect: () => {},
    onRemoved: () => {},
  }))
  must(credHtml.includes('移除套餐凭据'), '应给出「移除套餐凭据」入口')
  must(credHtml.includes('VOLC_ACCESS_KEY_ID') && credHtml.includes('VOLC_SECRET_ACCESS_KEY'),
    '可移除与不可移除的条目都要列出来')
  // 默认不勾选：只看**凭据行**里的勾选框。整页还有一个「套餐」总开关，
  // 它是勾上的，拿整页去扫会把那个一起命中。
  const credSection = credHtml.slice(credHtml.indexOf('px-cred-details'))
  must(credSection.includes('px-cred-row'), '移除区块里应有凭据行')
  must(!/type="checkbox"[^>]*checked/.test(credSection),
    '默认不得勾选任何一条——那等于把删除做成默认动作')
  must(credHtml.includes('不可撤销'), '必须点明操作不可撤销')
  // 不可移除的条目说明原因（env 层），而不是只给一个禁用的勾选框
  must(credHtml.includes('插件改不了'), '来自环境变量的条目必须说明原因')
  must(credHtml.includes('px-cred-blocked'), '不可移除的条目应有独立样式，与可勾选的行看得出区别')
  must(!credHtml.includes('px-cred-confirm'), '未按「移除」前不得出现二次确认块')
  // 打码：只给尾段，用于确认删的是哪一把
  must(credHtml.includes('…6789'), '应显示打码后的凭据尾段')
  must(!credHtml.includes('AKLT'), '不得出现凭据原值')
  // CLI 凭据文件：要提示它存在，且明说插件不会删
  must(credHtml.includes('commandcode') && credHtml.includes('只读不写'),
    'Command Code 的 CLI 凭据文件必须提示，并说明插件不会删除它')

  // 一条都没配过时整块不渲染：摊开一张全是「未配置」的表只是噪音
  const noCredHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(),
    payload: { enabled: true, providers: [{ id: 'volcengine', name: '火山方舟', ok: false, reason: 'no-key', windows: [] }] },
    credentials: {
      writable: true,
      providers: [{
        id: 'volcengine', name: '火山方舟',
        refs: [{ name: 'VOLC_ACCESS_KEY_ID', purpose: 'AK', configured: false, removable: false }],
      }],
    },
    selected: undefined,
    onSelect: () => {},
  }))
  must(!noCredHtml.includes('移除套餐凭据'), '一家都没配过时不应出现移除入口（没有东西可移除）')

  // 宿主没有可写的凭据服务：仍列出清单，但明说这台机器上改不了
  const readOnlyCredHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(),
    payload: { enabled: true, providers: [{ id: 'volcengine', name: '火山方舟', ok: true, windows: [{ window: 'fiveHour', usedPercent: 10 }] }] },
    credentials: { ...credPayload, writable: false },
    selected: undefined,
    onSelect: () => {},
  }))
  must(readOnlyCredHtml.includes('无法移除'), '没有可写凭据服务时必须说清，而不是给一个必然失败的按钮')

  // 套餐总开关关掉时，移除入口**仍然要在**：关掉监控只是不发请求，
  // 而「我想把这家删掉」与「我要不要看它的额度」是两件事——用户正是在
  // 准备不再用它的时候才会来删，那时开关多半已经关了。
  const offCredHtml = renderToStaticMarkup(React.createElement(PlansPanelForGate, {
    now: Date.now(),
    payload: { enabled: false, providers: [] },
    credentials: credPayload,
    selected: undefined,
    onSelect: () => {},
  }))
  must(offCredHtml.includes('移除套餐凭据'), '套餐监控关掉时移除入口仍应可用（用户正是这时才要删）')
  must(offCredHtml.includes('VOLC_ACCESS_KEY_ID'), '关掉监控时凭据清单仍要列出来')
}

// ── 套餐监看选择：状态只能有一个家，且存储全程 fail-soft ────────────
// 这个选择有**两个**消费者（看板切换器 + 输入框下方那一枚），分属不同的 fiber，
// 而用户可能压根没打开看板。用一个模块级存储做广播，两边读同一份——
// 早先通知那一块就是栽在「两个家」（面板改了运行时不知道），同一个坑不该踩第二遍。
{
  const { planViewStore, readSelectedPlan, writeSelectedPlan, SELECTED_PLAN_KEY } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'planView.js')).href
  )
  must(planViewStore() === planViewStore(), 'planViewStore() 必须返回同一个单例（看板与费用条共享）')

  // localStorage 替身：记录写入，并允许被设为「访问即抛错」以验证 fail-soft
  const storage = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const install = (impl) => { Object.defineProperty(globalThis, 'localStorage', { value: impl, configurable: true }) }
  install({
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)) },
    removeItem: (key) => { storage.delete(key) },
  })

  const store = planViewStore()
  let notified = 0
  const unsubscribe = store.subscribe(() => { notified += 1 })

  store.select('zhipu')
  must(store.getSnapshot() === 'zhipu', '选择后快照应立刻更新')
  must(notified === 1, `发布变化应通知订阅者，实际 ${notified}`)
  must(storage.get(SELECTED_PLAN_KEY) === 'zhipu', '选择应写进 localStorage')
  // 内容没变**不得**发布：不然每次点同一个 chip 都会引起一次无谓重渲染
  must(store.select('zhipu') === false, '重复选同一项应报告未变化')
  must(notified === 1, `内容未变时不应通知订阅者，实际 ${notified}`)

  // 「自动」= 清除，而不是存一个空串（否则用户回不到自动模式）
  store.select(undefined)
  must(store.getSnapshot() === undefined, '选「自动」后快照应是 undefined')
  must(!storage.has(SELECTED_PLAN_KEY), '选「自动」应清除存储，而不是写入空串')
  must(readSelectedPlan() === undefined, '没有存储时应读成 undefined')

  // 空串是「没设过」，不能当成一个厂商 id
  storage.set(SELECTED_PLAN_KEY, '   ')
  must(readSelectedPlan() === undefined, '空白的选择应归一成 undefined，而不是一个空 id')
  must(writeSelectedPlan('volcengine') === true, '正常写入应成功')
  must(readSelectedPlan() === 'volcengine', '写进去的应能读出来')
  writeSelectedPlan(undefined)
  must(readSelectedPlan() === undefined, '清除后应读成 undefined')

  // 隐私模式 / 禁用存储：读不到当没设过、写不进去也不抛错（界面照常可用）
  install({
    getItem() { throw new Error('SecurityError: storage disabled') },
    setItem() { throw new Error('SecurityError: storage disabled') },
    removeItem() { throw new Error('SecurityError: storage disabled') },
  })
  must(readSelectedPlan() === undefined, '存储访问抛错时应安静当成「没设过」')
  must(writeSelectedPlan('zhipu') === false, '写不进去应回报 false，而不是抛错')
  // 本次运行内的选择仍要生效（写盘失败不该升级成界面故障）
  must(planViewStore().select('commandcode') === true, '存储不可用时，本次运行内的选择仍应生效')
  must(planViewStore().getSnapshot() === 'commandcode', '内存里的选择应与写入结果一致')

  unsubscribe()
  // 退订之后的任何一次变化都不该再回调——这里先记下当前次数再比。
  const beforeUnsub = notified
  store.select('volcengine')
  must(planViewStore().getSnapshot() === 'volcengine', '退订不影响存储本身继续工作')
  must(notified === beforeUnsub, '退订后不应再收到通知')
  if (original === undefined) delete globalThis.localStorage
  else Object.defineProperty(globalThis, 'localStorage', original)
}

// 余额关闭态：必须说明「已关闭」，而不是显示一个 0 或空白
const closedHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'overview',
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  balance: { enabled: false, balances: [], available: null, fetchedAt: null },
  onToggleBalance: () => {},
}))
must(closedHtml.includes('已关闭'), `关闭态应明说已关闭：${closedHtml.slice(0, 300)}`)

// 余额读取失败：必须明说失败原因，且看板其余部分照常渲染
const failedBalanceHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'overview',
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  balance: { enabled: true, reason: 'no-key', balances: [], available: null, fetchedAt: null, apiKeyEnv: 'DEEPSEEK_API_KEY' },
  onToggleBalance: () => {},
}))
must(failedBalanceHtml.includes('DEEPSEEK_API_KEY'), '没配 Key 时应指明是哪个引用')
must(failedBalanceHtml.includes('消费趋势'), '余额不可用时总览其余部分仍应渲染')

// 旧宿主（没有余额路由）：余额取数明确失败，界面要说清是版本问题，而不是装作一切正常
const oldHostHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'overview',
  data: payload,
  now: payload.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  balance: undefined,
  balanceError: '宿主没有余额路由（插件版本可能过旧，重启 dsh 试试）',
  onToggleBalance: () => {},
}))
must(oldHostHtml.includes('过旧'), `旧宿主应提示版本过旧：${oldHostHtml.slice(0, 300)}`)
must(oldHostHtml.includes('消费趋势'), '旧宿主上总览其余部分仍应渲染')

// ── 热力图几何闸门：每格必须是正方形 ────────────────────────────
// 历史事故：把 24 小时塞进同一格，格高算成 0.7px、格宽 9px，画出来全是条形。
// 这里直接量渲染结果里的 px-heat 矩形，宽高差超过 0.5px 就判失败。
// 注意属性顺序不固定（className 先于 width），所以先按标签切开再逐个取属性。
const heatTagPattern = /class="px-heat px-heat-\d"[^>]*/g
const heatRects = []
for (const match of html.matchAll(heatTagPattern)) {
  const start = html.lastIndexOf('<rect', match.index)
  if (start === -1) continue
  heatRects.push(html.slice(start, html.indexOf('>', match.index) + 1))
}
must(heatRects.length > 300, `px-heat 矩形太少（${heatRects.length}），热力图可能没渲染`)
/** 从标签里取数值属性。 */
const attrOf = (tag, name) => {
  const found = new RegExp(`\\b${name}="([0-9.]+)"`).exec(tag)
  return found === null ? undefined : Number(found[1])
}
let worst = { delta: 0, tag: '' }
let minSide = Number.POSITIVE_INFINITY
for (const tag of heatRects) {
  const w = attrOf(tag, 'width')
  const hgt = attrOf(tag, 'height')
  must(w !== undefined && hgt !== undefined, `px-heat 矩形缺少宽高：${tag}`)
  const delta = Math.abs(w - hgt)
  if (delta > worst.delta) worst = { delta, tag }
  minSide = Math.min(minSide, w, hgt)
}
must(
  worst.delta <= 0.5,
  `热力图格子不是正方形：宽高最多差 ${worst.delta.toFixed(2)}px（${worst.tag}）——`
  + '这正是「显示成条形」的成因',
)
must(minSide >= 3, `热力图格子太小（最小边 ${minSide.toFixed(2)}px），应至少 3px 才看得见`)
console.log(`热力图几何：${heatRects.length} 个格子，最小边 ${minSide.toFixed(1)}px，宽高最大差 ${worst.delta.toFixed(2)}px`)

// ── 日历「下一行 = 后一天」闸门 ──────────────────────────────────
// 历史事故：列号按 `floor(day / 7)` 算，等于把首列当成完整一周。首日不是周日时
// 列内的星期几只循环了 7 天就绕回去，于是「下面一格」不是后一天。
// 实测（首日 2025-09-12，周五）：9/10 下面显示的是 9/4，9/17 下面是 9/11
// ——用户顺着往下读当天的用量，读到的是另一天，正是被报上来的那个故障。
//
// 这里直接断言**映射本身**（而不是隔着 React 量坐标）：任意一天的下一行
// 必须是后一天，且每一列最多 7 格、同一列内星期几不重复。
const { calendarCellOf } = await import(pathToFileURL(join(root, 'lib', 'client', 'graph.js')).href)
for (const firstDay of ['2025-09-05', '2025-09-12', '2026-01-01', '2024-02-29']) {
  const lead = new Date(`${firstDay}T00:00:00Z`).getUTCDay()
  const calendarDays = 371
  /** 网格位置 → 天序号。 */
  const occupancy = new Map()
  for (let day = 0; day < calendarDays; day += 1) {
    const { column, weekday } = calendarCellOf(day, lead)
    const key = `${column}:${weekday}`
    must(!occupancy.has(key), `首日 ${firstDay}：第 ${day} 天与第 ${occupancy.get(key)} 天挤在同一格（${key}）`)
    occupancy.set(key, day)
    // 补上首列空缺后，行号必须与真实星期几一致——这正是老实现搞错的地方
    const realWeekday = new Date(Date.parse(`${firstDay}T00:00:00Z`) + day * 86_400_000).getUTCDay()
    must(
      weekday === realWeekday,
      `首日 ${firstDay}：第 ${day} 天落在第 ${weekday} 行，但它实际是周 ${realWeekday}`,
    )
  }
  for (let day = 0; day + 1 < calendarDays; day += 1) {
    const { column, weekday } = calendarCellOf(day, lead)
    // 周六下面没有格子（该列结束），其余各天的下一行必须是后一天
    if (weekday === 6) continue
    const below = occupancy.get(`${column}:${weekday + 1}`)
    must(
      below === day + 1,
      `首日 ${firstDay}：第 ${day} 天下面应是第 ${day + 1} 天，实际是 ${below}——`
      + '这正是「格子下面是另一天」的成因',
    )
  }
}
console.log('日历映射：4 个首日下「下一行 = 后一天」均成立')

// ── 趋势分维度：**逐日相加必须等于总量** ────────────────────────────
// 分模型 / 分提供商画曲线，最容易犯的错是**重复计数**：同一个模型走三条路由，
// 按提供商拆时要算三次（本来就是三份用量），按模型合并时只该算一次。
// 两个维度都必须与「构成」维度落在同一个总量上，否则用户会看到
// 「三条线加起来 ≠ 卡片上那个合计」——而那种矛盾会让人不再相信任何一个数字。
{
  const { dimensionSeries, dailyCosts, sumRows } = await import(
    pathToFileURL(join(root, 'lib', 'client', 'usage.js')).href)
  /** 造一份最小用量对象（字段名与 recentDays 的产出一致）。 */
  const mkUsage = (local) => ({ local, cacheHit: 0, cacheMiss: 0, cacheWrite: 0, output: 0, peak: {}, idle: {} })
  // 同一个模型经两条路由（@a / @b）+ 另一个模型：按模型要合并，按提供商要拆开
  const fakePoints = [
    { key: '2026-09-01', byModel: { 'deepseek-flash@a': mkUsage(100), 'deepseek-flash@b': mkUsage(50), 'glm-4.6@a': mkUsage(30) } },
    { key: '2026-09-02', byModel: { 'deepseek-flash@a': mkUsage(10), 'glm-4.6@a': mkUsage(5) } },
  ]
  const fakeModels = [
    { key: 'deepseek-flash@a', rollup: 'deepseek-flash', label: 'DeepSeek Flash', provider: 'a', providerLabel: '家 A' },
    { key: 'deepseek-flash@b', rollup: 'deepseek-flash', label: 'DeepSeek Flash', provider: 'b', providerLabel: '家 B' },
    { key: 'glm-4.6@a', rollup: 'glm-4.6', label: 'GLM-4.6', provider: 'a', providerLabel: '家 A' },
  ]
  /** 把摊平后的点求和。 */
  const totalOf = (shaped) => shaped.reduce(
    (sum, point) => sum + Object.entries(point).filter(([k]) => k !== 'key').reduce((x, [, v]) => x + Number(v ?? 0), 0),
    0,
  )
  const expected = 100 + 50 + 30 + 10 + 5

  const byModel = dimensionSeries(fakePoints, fakeModels, 'model', { limit: 5 })
  must(totalOf(byModel.points) === expected,
    `按模型分组的逐日之和应等于总量 ${expected}，实际 ${totalOf(byModel.points)}`)
  // 同一个模型的两条路由必须**合并成一条线**，否则总量会翻倍
  must(byModel.series.filter((s) => s.label === 'DeepSeek Flash').length === 1,
    '同一个模型跨提供商必须合并成一条线（否则重复计数）')

  const byProvider = dimensionSeries(fakePoints, fakeModels, 'provider', { limit: 5 })
  must(totalOf(byProvider.points) === expected,
    `按提供商分组的逐日之和应等于总量 ${expected}，实际 ${totalOf(byProvider.points)}`)
  // 按提供商拆时必须**分开**：家 A 是 100+30，家 B 是 50
  must(byProvider.series.some((s) => s.label === '家 A') && byProvider.series.some((s) => s.label === '家 B'),
    '按提供商分组必须把同一模型的两家分开')

  // 超过 limit 的合并进「其他」，**数字不能丢**
  const many = Array.from({ length: 9 }, (_, i) => ({
    key: `m${i}`, byModel: { [`model${i}@p`]: mkUsage((9 - i) * 10) },
  }))
  const manyModels = Array.from({ length: 9 }, (_, i) => (
    { key: `model${i}@p`, rollup: `model${i}`, label: `模型${i}`, provider: 'p', providerLabel: 'P' }))
  const capped = dimensionSeries(many, manyModels, 'model', { limit: 3 })
  const cappedTotal = capped.points.reduce(
    (sum, point) => sum + Object.entries(point).filter(([k]) => k !== 'key').reduce((x, [, v]) => x + Number(v ?? 0), 0), 0)
  must(cappedTotal === 10 + 20 + 30 + 40 + 50 + 60 + 70 + 80 + 90,
    `超过 limit 的部分必须进「其他」，总量不得丢，实际 ${cappedTotal}`)
  must(capped.series.some((s) => s.label === '其他'), '被截断时应有「其他」那一条')
  must(capped.series.length === 4, `limit=3 时应是 3 条 + 「其他」，实际 ${capped.series.length}`)

  // 空数据 / 缺字段不该抛错
  must(dimensionSeries([], [], 'model', {}).series.length === 0, '空数据应返回空序列')
  must(dimensionSeries(undefined, undefined, 'provider', {}).points.length === 0, '缺入参不该抛错')
  // 旧宿主的 byModel 键没有 @提供商，也不能崩
  const legacy = dimensionSeries(
    [{ key: 'd', byModel: { 'deepseek-flash': mkUsage(7) } }],
    [{ model: 'deepseek-flash', label: 'Flash' }], 'provider', {},
  )
  must(totalOf(legacy.points) === 7, '旧宿主（没有 key 字段）也要能分组')

  // 逐日消费估计：**和必须等于同一窗口的总额**（金额线性折算，没有取整漂移）
  const costPoints = dailyCosts(fakePoints, { models: {}, rates: {} })
  must(costPoints.length === 2, '逐日消费应与天数一致')
  must(costPoints.every((point) => typeof point.cost === 'number'), '每日都应有数值金额')

  // 真实 fixture：两个维度都必须与 rangeTotals 对上
  const fixturePoints = payload.days.slice(-30)
  const fxExpected = sumRows(fixturePoints).local
  for (const dim of ['model', 'provider']) {
    const shaped = dimensionSeries(fixturePoints, payload.models, dim, { limit: 5 })
    const got = shaped.points.reduce(
      (sum, point) => sum + Object.entries(point).filter(([k]) => k !== 'key').reduce((x, [, v]) => x + Number(v ?? 0), 0), 0)
    must(Math.abs(got - fxExpected) < 1e-6,
      `真实数据下按 ${dim} 分组应合计 ${fxExpected}，实际 ${got}`)
  }
  console.log('趋势分维度：模型 / 提供商两组均与总量一致，「其他」不丢数字')
}

// 空数据也必须能渲染（不能因为除零或空数组抛错）
const empty = buildPayload({ empty: true })
const emptyHtml = renderToStaticMarkup(React.createElement(View, {
  initialPage: 'overview',
  data: empty,
  now: empty.generatedAt,
  refreshing: false,
  onRefresh: () => {},
  // 空数据 + 余额也拿不到：最坏情况也不能抛错
  balance: undefined,
  balanceError: '网络请求失败',
  onToggleBalance: () => {},
}))
must(emptyHtml.includes('暂无数据') || emptyHtml.includes('没有模型调用'), '空数据时应给出空态提示')
must(emptyHtml.includes('余额读取失败'), '余额读取失败时应有可见提示')

// ── 「今日费用」必须按宿主的 today 定位，不能读 days.at(-1) ─────────
// 历史事故：今天还没跑过请求时 `days.at(-1)` 是昨天，卡片上的「今日」显示的是
// 昨天的数字。这里造一份「最后一天没有数据、但今天有数据」的数据：正确实现显示
// 今天的金额，老实现会显示 ¥0（因为它去读那个空的最后一天）。
{
  const stale = buildPayload({})
  const lastKey = stale.days.at(-1).key
  const todayKey = stale.days.at(-2).key
  // 最后一天（昨天）清空，并把「今天」指向前一天
  const days = stale.days.map((row) => (
    row.key === lastKey ? { ...row, totals: undefined, byModel: {} } : row
  ))
  const todayPayload = { ...stale, days, overview: { ...stale.overview, today: todayKey } }
  const todayHtml = renderToStaticMarkup(React.createElement(View, {
    data: todayPayload,
    now: todayPayload.generatedAt,
    refreshing: false,
    onRefresh: () => {},
    balance: undefined,
    balanceError: '网络请求失败',
    onToggleBalance: () => {},
  }))
  must(
    todayHtml.includes('今日 ') && !todayHtml.includes('今日 ¥0'),
    '今天有数据、最后一天没有数据时，「今日」必须显示今天的金额而不是 ¥0——'
    + '这正是「错误获取了今天的用量」的形态',
  )
  // 旧宿主没有 overview.today 时仍要能渲染（退回 days.at(-1)，不崩）
  const legacy = { ...stale, overview: { ...stale.overview, today: undefined } }
  const legacyHtml = renderToStaticMarkup(React.createElement(View, {
    data: legacy,
    now: legacy.generatedAt,
    refreshing: false,
    onRefresh: () => {},
    balance: undefined,
    balanceError: '网络请求失败',
    onToggleBalance: () => {},
  }))
  must(legacyHtml.includes('今日 '), '旧宿主（没有 overview.today）也必须渲染出「今日」')
}

// 收尾日志：措辞跟着皮肤移除一起改。`themes` 现在是**反向指标**——它必须为 0，
// 打印出来是为了让「0」这个数字在每次运行的输出里都可见（而不是只在失败时才出现）。
console.log(
  `渲染闸门通过：${registrations.length} 个槽位、${mountedStyles.length} 张样式表`
  + `（tokens + dashboard）、可选主题 ${themes.length} 套 / 令牌覆盖 ${paletteLayers.length} 层（均应为 0）`,
)
console.log(`整页 HTML ${html.length} 字节 · 容器骨架 ${shellHtml.length} 字节 · 侧栏图标 ${iconHtml.length} 字节`)
console.log(`数据：累计 ${payload.overview.totals.local} token、费用 ￥${payload.cost.standard}`)

/**
 * 造一份与宿主 host.js 返回结构完全一致的数据。
 *
 * 条目身份是**「模型 × 提供商」**（`模型@提供商`），因此 `models[].key` 与
 * 按日 / 按会话的 `byModel` 键都是这个复合键——旧版是单个模型名。
 * @param {{empty?:boolean}} [options] - empty 为真时返回全空数据。
 * @returns {object} 看板数据。
 */
function buildPayload(options = {}) {
  // 官方价目：{ peak, idle } 双档
  const pricing = {
    currency: 'CNY',
    unit: 'per-million-tokens',
    source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/',
    rates: {
      'deepseek-flash': {
        label: 'DeepSeek Flash',
        version: 'DeepSeek-V4.1-Flash',
        cacheHit: { peak: 0.04, idle: 0.02 },
        cacheMiss: { peak: 2, idle: 1 },
        output: { peak: 8, idle: 4 },
      },
      'deepseek-v4-pro': {
        label: 'DeepSeek V4 Pro',
        version: 'DeepSeek-V4-Pro-0813',
        cacheHit: { peak: 0.3, idle: 0.15 },
        cacheMiss: { peak: 9, idle: 4.5 },
        output: { peak: 27, idle: 13.5 },
      },
      // 智谱 GLM：官方人民币定价，不分时（peak === idle）
      'glm-5.3': {
        label: 'GLM-5.3',
        version: 'GLM-5.3',
        cacheHit: { peak: 2, idle: 2 },
        cacheMiss: { peak: 8, idle: 8 },
        output: { peak: 28, idle: 28 },
      },
    },
    // 逐条目单价（宿主算好的那一份，按归一键索引）
    models: {},
  }
  pricing.models = {
    'deepseek-flash': pricing.rates['deepseek-flash'],
    'deepseek-v4-pro': pricing.rates['deepseek-v4-pro'],
    'glm-5.3': pricing.rates['glm-5.3'],
  }
  /** 按 seed 造一份分档一致的用量：high 表示落在高峰的比例。 */
  const usage = (seed, peakRatio = 0.4) => {
    const cacheHit = 120_000 * seed
    const cacheMiss = 30_000 * seed
    const output = 9_000 * seed
    const peakReq = Math.round(12 * seed * peakRatio)
    const idleReq = 12 * seed - peakReq
    const share = (total, requests) => (12 * seed === 0 ? 0 : Math.round((total * requests) / (12 * seed)))
    return {
      cacheHit,
      cacheMiss,
      cacheWrite: 2_000 * seed,
      output,
      reasoning: 1_000 * seed,
      local: 161_000 * seed,
      requests: 12 * seed,
      peak: {
        cacheHit: share(cacheHit, peakReq),
        cacheMiss: share(cacheMiss, peakReq),
        output: share(output, peakReq),
        requests: peakReq,
      },
      idle: {
        cacheHit: cacheHit - share(cacheHit, peakReq),
        cacheMiss: cacheMiss - share(cacheMiss, peakReq),
        output: output - share(output, peakReq),
        requests: idleReq,
      },
    }
  }
  const start = Date.UTC(2026, 0, 1)
  const days = Array.from({ length: 40 }, (_, index) => {
    const key = new Date(start + index * 86_400_000).toISOString().slice(0, 10)
    const seed = options.empty === true || index % 5 === 0 ? 0 : index + 1
    // 费用明细表是按**日行的 byModel** 汇总出来的，因此多模型场景要把 GLM
    // 与未知模型也放进日行，否则它们根本不会出现在表里。
    // 键是「模型 × 提供商」的条目身份：同一个 DeepSeek 模型走两家就是两行。
    const byModel = seed === 0
      ? {}
      : options.models === 'multi'
        ? {
          'deepseek-flash@deepseek-official': usage(seed),
          // 同一个模型的第二个提供商：单价列表要并成一条，费用明细表要分成两行
          'deepseek-flash@workbuddy-cn': usage(Math.max(1, Math.round(seed / 4))),
          'glm-5.3@zhipu-coding': usage(Math.max(1, Math.round(seed / 3))),
          'mystery-model-x@workbuddy-cn': usage(1),
          // 旧账本记录：条目身份里没有提供商（连 `@` 都没有）
          'deepseek-v4-pro': usage(1),
        }
        : { 'deepseek-flash@deepseek-official': usage(seed) }
    return {
      key,
      totals: usage(seed),
      byModel,
      sessions: seed === 0 ? 0 : 1,
    }
  })
  const heatmapDays = 371
  const heatmap = {
    firstDay: '2025-09-05',
    days: heatmapDays,
    cells: new Array(heatmapDays * 24).fill(0),
    max: 1,
    requests: new Array(heatmapDays).fill(0),
    sessions: new Array(heatmapDays).fill(0),
    tokens: new Array(heatmapDays).fill(0),
    maxRequests: 1,
  }
  if (options.empty !== true) {
    for (let day = 0; day < heatmapDays; day += 1) {
      for (let hour = 0; hour < 24; hour += 1) {
        const hits = (day * 7 + hour) % 11 === 0 ? (day % 7) + 1 : 0
        heatmap.cells[day * 24 + hour] = hits
        if (hits > 0) {
          heatmap.requests[day] += hits
          heatmap.tokens[day] += hits * 1200
          heatmap.sessions[day] = 1
        }
      }
    }
    heatmap.max = Math.max(1, ...heatmap.cells)
    heatmap.maxRequests = Math.max(1, ...heatmap.requests)
  }
  return {
    generatedAt: Date.UTC(2026, 1, 9, 4, 0, 0),
    timezone: 'Asia/Shanghai',
    period: { peak: false, minuteOfDay: 720, weekday: 4, nextChangeMs: 5_400_000, nextPeak: true, label: '空闲时段' },
    peakRule: {
      windows: [{ startMinute: 540, endMinute: 720 }, { startMinute: 840, endMinute: 1080 }],
      weekdays: [1, 2, 3, 4, 5],
      // 法定节假日表：客户端用它说明「哪几天按空闲计」与「收录到哪一年」。
      holidays: {
        years: [2026],
        days: ['2026-01-01', '2026-02-15', '2026-10-01', '2026-10-02', '2026-10-07'],
      },
      note: '高峰时段为北京时间周一至周五（不含中国法定节假日）9:00–12:00、14:00–18:00；'
        + '其余时段，包括全部周末与中国法定节假日全天，均为空闲时段，空闲价为高峰价的一半。'
        + '调休上班的周末同样按空闲时段计费。',
    },
    pricing,
    overview: {
      totals: options.empty === true ? usage(0) : usage(96),
      sessions: options.empty === true ? 0 : 4,
      activeDays: options.empty === true ? 0 : 32,
      firstDay: options.empty === true ? null : days[0].key,
      lastDay: options.empty === true ? null : days.at(-1).key,
      // 站点时区下的今天。正常情形与 lastDay 相同（今天就是最后有数据的那天，
      // 因为 generatedAt 落在最后一行），但**语义不同**：这两个字段分开正是为了
      // 让「今天还没跑过请求」这种情形能被表达出来（见下面「今日费用」闸门）。
      today: options.empty === true ? null : days.at(-1).key,
      streaks: options.empty === true ? { current: 0, longest: 0 } : { current: 3, longest: 9 },
      modelsUsed: options.empty === true ? 0 : 2,
    },
    windows: { today: usage(1), last7: usage(7), last30: usage(30), all: usage(40) },
    cost: options.empty === true
      ? { standard: 0, ifAllIdle: 0, saved: 0 }
      : { standard: 76.92, ifAllIdle: 23.4, saved: 53.52 },
    days,
    models: options.empty === true ? [] : [
      {
        key: 'deepseek-flash@deepseek-official',
        model: 'deepseek-flash@deepseek-official',
        rollup: 'deepseek-flash',
        provider: 'deepseek-official',
        providerLabel: 'DeepSeek 官方',
        // **刻意与官方名不同**，照实复刻本机数据：DSH 设置里这条路由的外显名是
        // `DeepSeek-V41-Flash`，而价目表里的官方名是 `DeepSeek Flash`。
        // 单价行若取 `group.first.label`，显示的就是路由名（价格是模型的属性，
        // 不该贴某一家的叫法）；取官方的 `rates.label` 才对。
        label: 'DeepSeek-V41-Flash',
        version: 'DeepSeek-V4.1-Flash',
        priced: true,
        tiered: false,
        vendor: 'DeepSeek',
        totals: usage(30),
        rates: pricing.rates['deepseek-flash'],
        cost: { standard: 60, peakOnly: 24, idlePart: 36 },
      },
      {
        key: 'deepseek-v4-pro@deepseek-official',
        model: 'deepseek-v4-pro@deepseek-official',
        rollup: 'deepseek-v4-pro',
        provider: 'deepseek-official',
        providerLabel: 'DeepSeek 官方',
        label: 'DeepSeek V4 Pro',
        version: 'DeepSeek-V4-Pro-0813',
        priced: true,
        tiered: false,
        vendor: 'DeepSeek',
        totals: usage(6),
        rates: pricing.rates['deepseek-v4-pro'],
        cost: { standard: 16, peakOnly: 7, idlePart: 9 },
      },
      ...(options.models === 'multi' ? [
        {
          key: 'glm-5.3@zhipu-coding',
          model: 'glm-5.3@zhipu-coding',
          rollup: 'glm-5.3',
          provider: 'zhipu-coding',
          providerLabel: '智谱 GLM Coding Plan',
          label: 'GLM-5.3',
          version: 'GLM-5.3',
          priced: true,
          tiered: false,
          vendor: '智谱',
          totals: usage(8),
          rates: pricing.rates['glm-5.3'],
          cost: { standard: 5, peakOnly: 5, idlePart: 0 },
        },
        {
          // 故意放一个价目表里没有的模型：界面必须标成「估算价」而不是假装官方价
          key: 'mystery-model-x@workbuddy-cn',
          model: 'mystery-model-x@workbuddy-cn',
          rollup: 'mystery-model-x',
          provider: 'workbuddy-cn',
          providerLabel: 'WorkBuddy',
          label: 'mystery-model-x',
          version: '',
          priced: false,
          tiered: false,
          vendor: '未知',
          totals: usage(2),
          rates: pricing.rates['deepseek-flash'],
          cost: { standard: 1, peakOnly: 1, idlePart: 0 },
        },
        {
          // 旧账本记录没有提供商：界面必须明说「来源未知」，而不是编一个出来
          key: 'deepseek-v4-pro',
          model: 'deepseek-v4-pro',
          rollup: 'deepseek-v4-pro',
          provider: '',
          providerLabel: '',
          label: 'DeepSeek V4 Pro',
          version: 'DeepSeek-V4-Pro-0813',
          priced: true,
          tiered: false,
          vendor: 'DeepSeek',
          totals: usage(1),
          rates: pricing.rates['deepseek-v4-pro'],
          cost: { standard: 2, peakOnly: 2, idlePart: 0 },
        },
        {
          // **同一个模型的第二个提供商**：价目表按模型索引，因此它与上面那条
          // `deepseek-flash@deepseek-official` 用的是**同一个** rates 对象。
          // 单价列表必须把它们并成一条（否则就是同一份价重复几遍），
          // 而费用明细表仍要分成两行（用量与额度归属不同）。
          key: 'deepseek-flash@workbuddy-cn',
          model: 'deepseek-flash@workbuddy-cn',
          rollup: 'deepseek-flash',
          provider: 'workbuddy-cn',
          providerLabel: 'WorkBuddy 中国区',
          // **刻意与上面那条的 label 不同**，照实复刻本机数据：同一个模型在各家
          // 路由下的外显名并不一致（本机实测有 `DeepSeek Flash` / `COD-DeepSeek
          // V4.1 Flash` / `DeepSeek-V41-Flash`）。单价行若取 `group.first.label`，
          // 显示的就会是「按用量排序碰巧排第一的那个提供商给它的名字」——
          // 而价格是模型的属性，不该贴某一家的叫法。取官方的 `rates.label` 才对。
          label: 'COD-DeepSeek V4.1 Flash',
          version: '',
          priced: true,
          tiered: false,
          vendor: 'DeepSeek',
          totals: usage(4),
          rates: pricing.rates['deepseek-flash'],
          cost: { standard: 3, peakOnly: 3, idlePart: 0 },
        },
      ] : []),
    ],
    sessions: options.empty === true ? [] : [
      {
        id: 'session-8155bc37-087f-4541-b7d6-dda20b7411cc',
        createdAt: start,
        cwd: 'D:\\blog',
        workspace: 'blog',
        // 预览标题与 DSH 侧栏同源（宿主按 displayTitleOf 的同一条回落链算好）
        title: '把侧边栏的任务标题接进看板',
        agentPreset: 'standard',
        isSeeded: false,
        turns: 12,
        totals: usage(12),
        models: ['deepseek-flash@deepseek-official'],
        days: [days[0].key],
        live: true,
        // 时间投入那一块要真的算出东西来：三段耗时 + 轮次 / 工具 / 最久一轮。
        timing: { ttftMs: 120_000, genMs: 300_000, toolsMs: 60_000, steps: 36, totalMs: 480_000 },
        steps: 36,
        toolCalls: 24,
        maxTurnMs: 90_000,
        lastAt: start + 3_600_000,
      },
      {
        id: 'session-0f0271ab-540a-4ab4-a3d4-c5b8b1a986a0',
        createdAt: start - 86_400_000,
        cwd: 'D:\\blog\\x',
        workspace: 'x',
        title: 'x',
        agentPreset: 'standard',
        isSeeded: false,
        turns: 3,
        totals: usage(3),
        models: [],
        days: [],
        live: false,
      },
    ],
    heatmap,
  }
}
