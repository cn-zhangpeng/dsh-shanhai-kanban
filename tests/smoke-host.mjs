/**
 * Host 半区冒烟测试：任务状态机、调度、重试、上报工具、HTTP 接口、落盘。
 *
 * 运行：node tests/smoke-host.mjs
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'kanban-smoke-'))
process.env.DSH_HOME = tempHome
process.env.DSH_KANBAN_TICK_MS = '300'
const promptText = (request) => (request.content || []).map((part) => part.text || '').join('')
process.env.DSH_KANBAN_RETRY_DELAYS = '400,500,600'

const mod = await import('../index.js')
const {
  apply,
  classifyTurnEnd,
  isTransientError,
  nextRetryDelay,
  resolveDshHome,
  tasksFile,
  STATE_PATH,
  ACTION_PATH,
} = mod

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(probe, description, timeoutMs = 6000) {
  const started = Date.now()
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${description}`)
    await sleep(50)
  }
}

// ---------- 纯函数 ----------

assert.equal(resolveDshHome({}, '/home/demo'), path.join('/home/demo', '.dsh'))
assert.equal(resolveDshHome({ DSH_HOME: '~/custom' }, '/home/demo'), path.join('/home/demo', 'custom'))
assert.equal(resolveDshHome({ DSH_HOME: 'E:/dsh-home' }, '/home/demo'), 'E:/dsh-home')

assert.deepEqual(classifyTurnEnd({ kind: 'completed' }), { action: 'completed' })
assert.deepEqual(classifyTurnEnd({ kind: 'blocked' }), { action: 'blocked' })
assert.equal(classifyTurnEnd({ kind: 'error', failure: { message: 'boom' } }).action, 'error')
assert.equal(classifyTurnEnd({ kind: 'aborted', aborted: { reason: 'user' } }).abortReason, 'user')
assert.equal(classifyTurnEnd({ kind: 'max-tokens' }).action, 'interrupt')
assert.equal(classifyTurnEnd({ kind: 'forked' }).action, 'ignore')

assert.equal(isTransientError({ info: { code: 'rate_limit_exceeded' } }), true)
assert.equal(isTransientError({ message: 'Your request timed out' }), true)
assert.equal(isTransientError({ info: { status: 503 } }), true)
assert.equal(isTransientError({ info: { code: 'invalid_request' }, message: '参数错误' }), false)
assert.equal(nextRetryDelay(1), 30_000)
assert.equal(nextRetryDelay(2), 120_000)
assert.equal(nextRetryDelay(3), 300_000)
assert.equal(nextRetryDelay(3, [10, 20]), 20)

// ---------- 假 ctx ----------

let sessionSeq = 0
const sessions = new Map()
// 每个会话当前的 pendingInput，用来模拟"在等用户回答/审批"。
const sessionPendingInput = new Map()
const calls = { created: [], prompts: [], presets: [], cancelled: [], archivedSessions: [], unarchivedSessions: [] }
const listeners = new Map()
const routes = new Map()
const toolRegistrations = []
const disposers = []

function emit(event, ...args) {
  for (const handler of listeners.get(event) || []) handler(...args)
}

const webServer = {
  register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
}

const sessionController = {
  async create(request) {
    const sessionId = `sess-${++sessionSeq}`
    sessions.set(sessionId, { id: sessionId })
    calls.created.push(request || {})
    return { sessionId }
  },
  async prompt(request, signal) {
    assert.ok(request && request.sessionId, 'prompt 需要 sessionId')
    assert.ok(Array.isArray(request.content) && request.content.length > 0, 'prompt 的 content 应为内容块数组')
    assert.equal(request.content[0].type, 'text', 'prompt 第一个内容块应为 text')
    assert.ok(typeof request.content[0].text === 'string' && request.content[0].text.length > 0)
    assert.ok(signal && typeof signal.throwIfAborted === 'function', 'prompt 需要传入 AbortSignal')
    calls.prompts.push(request)
    return { accepted: true }
  },
  async cancel(request) {
    calls.cancelled.push(request)
    return { ok: true }
  },
  async state(request) {
    const sessionId = request && request.sessionId
    return {
      cursor: 0,
      active: sessions.has(sessionId),
      running: false,
      queue: [],
      pendingInput: (sessionPendingInput.get(sessionId) || []).slice(),
    }
  },
}

const permissionPresets = {
  async catalog() {
    return {
      options: [
        { name: 'auto', description: '自动' },
        { name: 'full', description: '完全权限' },
      ],
      defaultPreset: 'full',
    }
  },
  async set(session, name) {
    calls.presets.push({ session: session.id, name })
  },
}

const workspaceRegistry = {
  async list() {
    return [{ id: 'ws-1', title: 'Demo 工作区', path: 'E:/demo' }]
  },
  async archiveSession(sessionId) {
    calls.archivedSessions.push(String(sessionId))
  },
  async unarchiveSession(sessionId) {
    calls.unarchivedSessions.push(String(sessionId))
  },
}

const tools = {
  register(definition, options) {
    toolRegistrations.push({ definition, options })
    return () => {}
  },
}

// connection.admit 契约：owner 放行；用测试请求头模拟"非 owner"和"鉴权异常"。
const connection = {
  admit(request) {
    const headers = request && request.headers
    const flag =
      headers && typeof headers.get === 'function'
        ? headers.get('x-kanban-test-auth')
        : headers && headers['x-kanban-test-auth']
    if (flag === 'deny') return { rejection: 403 }
    if (flag === 'boom') throw new Error('auth exploded')
    return { peer: { principal: { kind: 'owner' } } }
  },
}

const ctx = {
  get(key) {
    if (key === 'connection') {
      // 模拟 Cordis 4 的约束：从没有注入 connection / connection.authentication
      // 的插件上下文读取 connection 时，admit 内部访问 authentication 会抛错。
      return {
        admit() {
          throw new Error('cannot get property "connection.authentication" without inject')
        },
      }
    }
    return { webServer, sessionController, sessions, permissionPresets, workspaceRegistry, tools }[key]
  },
  inject(deps, callback) {
    if (!deps.includes('connection') || !deps.includes('connection.authentication')) {
      throw new Error('看板鉴权子作用域应声明 connection 与 connection.authentication')
    }
    authScopes.push(deps)
    const scopedCtx = Object.create(ctx)
    scopedCtx.get = (key) => (key === 'connection' ? connection : ctx.get(key))
    callback(scopedCtx)
    return { dispose() {} }
  },
  on(event, handler) {
    const list = listeners.get(event) || []
    list.push(handler)
    listeners.set(event, list)
    return () => {
      listeners.set(
        event,
        (listeners.get(event) || []).filter((item) => item !== handler),
      )
    }
  },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  },
}

const authScopes = []
apply(ctx)
assert.ok(authScopes.length > 0, '应创建声明 connection 与 connection.authentication 的鉴权子作用域')
assert.ok(routes.has(STATE_PATH), '应注册状态接口')
assert.ok(routes.has(ACTION_PATH), '应注册操作接口')

async function callRoute(routePath, { method = 'GET', body = '', headers = {} } = {}) {
  const route = routes.get(routePath)
  if (!route) throw new Error(`route not registered: ${routePath}`)
  if (route.resource) {
    const response = await route.resource(
      new Request('http://local' + routePath, {
        method,
        headers,
        body: body === '' || method === 'GET' || method === 'HEAD' ? undefined : body,
      }),
    )
    const text = await response.text()
    return { status: response.status, text, json: () => Promise.resolve(JSON.parse(text)) }
  }
  const req = new EventEmitter()
  req.method = method
  req.headers = headers
  let resolveDone
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(status, nextHeaders) {
      this.statusCode = status
      Object.assign(this.headers, nextHeaders || {})
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) this.body += String(chunk)
      resolveDone()
    },
  }
  Promise.resolve(route.handler(req, res)).catch((err) => {
    res.handlerError = err
    resolveDone()
  })
  setImmediate(() => {
    if (body) req.emit('data', Buffer.from(body))
    req.emit('end')
  })
  await done
  if (res.handlerError) throw res.handlerError
  return { status: res.statusCode, text: res.body, json: () => Promise.resolve(JSON.parse(res.body)) }
}

async function getState() {
  const response = await callRoute(STATE_PATH)
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  return body
}

async function action(payload) {
  const response = await callRoute(ACTION_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: response.status, body: await response.json() }
}

function findTask(state, id) {
  return state.tasks.find((task) => task.id === id)
}

// ---------- 接口基础 ----------

const initial = await getState()
assert.deepEqual(initial.tasks, [])
assert.equal(initial.workspaces.length, 1)
assert.equal(initial.workspaces[0].title, 'Demo 工作区')
assert.equal(initial.defaultPreset, 'full')
assert.equal(initial.maxAttempts, 3)

const wrongMethod = await callRoute(STATE_PATH, { method: 'POST' })
assert.equal(wrongMethod.status, 405)
const badJson = await callRoute(ACTION_PATH, { method: 'POST', body: '{oops' })
assert.equal(badJson.status, 400)
assert.equal((await action({ action: 'nope' })).status, 400)
assert.equal((await action({ action: 'delete', id: 'missing' })).status, 404)
assert.equal((await action({ action: 'create', task: { instruction: 'x', workspaceId: 'ws-1' } })).status, 400)

// ---------- 创建 + 定时启动 ----------

const createdA = await action({
  action: 'create',
  task: {
    title: '任务 A',
    instruction: 'A 的任务说明',
    workspaceId: 'ws-1',
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
    permissionPreset: 'full',
  },
})
assert.equal(createdA.status, 200)
assert.equal(createdA.body.task.status, 'planned')
assert.equal(createdA.body.task.workspaceTitle, 'Demo 工作区')
const taskAId = createdA.body.task.id

const runningA = await waitFor(async () => {
  const task = findTask(await getState(), taskAId)
  return task && task.status === 'running' ? task : null
}, '任务 A 到点自动启动')

assert.equal(runningA.sessionId, 'sess-1')
assert.equal(calls.created[0].workspaceId, 'ws-1')
assert.deepEqual(calls.presets[0], { session: 'sess-1', name: 'full' })
assert.ok(promptText(calls.prompts[0]).includes('kanban_report'), '启动提示词应要求调用 kanban_report')
assert.ok(promptText(calls.prompts[0]).includes('A 的任务说明'), '启动提示词应包含任务内容')
assert.equal(calls.prompts[0].mode, 'queue')

const tool = toolRegistrations.find((item) => item.definition.name === 'kanban_report')
assert.ok(tool, '应注册 kanban_report 工具')
assert.equal(tool.definition.parameters.required.includes('status'), true)
assert.equal(tool.options.when({ agent: { id: 'sess-1' } }), true)
assert.equal(tool.options.when({ agent: { id: 'other-session' } }), false)
assert.equal(tool.options.when({}), false)

// ---------- 瞬时错误自动重试 ----------

emit('session/event', { id: 'sess-1' }, { type: 'turn/start' })
emit('session/event', { id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'error', failure: { message: '429 rate limit exceeded' } } } })
await waitFor(async () => {
  const task = findTask(await getState(), taskAId)
  return task && task.attempts === 2 && task.retryAt ? task : null
}, '任务 A 第一次瞬时错误后进入重试')
await waitFor(() => calls.prompts.length >= 2, '发送第一次重试提示词')
assert.ok(promptText(calls.prompts[1]).includes('临时错误'), '重试提示词应说明临时错误')

emit('session/event', { id: 'sess-1' }, { type: 'turn/start' })
emit('session/event', { id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'error', failure: { info: { code: 'overloaded' } } } } })
await waitFor(async () => {
  const task = findTask(await getState(), taskAId)
  return task && task.attempts === 3 && task.retryAt ? task : null
}, '任务 A 第二次瞬时错误后进入第三次尝试')
await waitFor(() => calls.prompts.length >= 3, '发送第二次重试提示词')

emit('session/event', { id: 'sess-1' }, { type: 'turn/start' })
emit('session/event', { id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'error', failure: { message: '429 rate limit exceeded' } } } })
const interruptedA = await waitFor(async () => {
  const task = findTask(await getState(), taskAId)
  return task && task.status === 'interrupted' ? task : null
}, '第三次失败后转为已中断')
assert.ok(interruptedA.interruptReason.includes('执行出错'), '中断原因应说明执行出错')

// ---------- 继续 ----------

const continued = await action({ action: 'continue', id: taskAId })
assert.equal(continued.status, 200)
assert.equal(continued.body.task.status, 'running')
await waitFor(() => calls.prompts.length >= 4, '发送继续提示词')
assert.ok(promptText(calls.prompts[3]).includes('上一次执行没有走完'), '继续提示词应说明上一轮没走完')
assert.ok(promptText(calls.prompts[3]).includes('中断原因'), '继续提示词应带中断原因')
assert.ok(promptText(calls.prompts[3]).includes('不要重复已经完成的部分'))

// ---------- 上报成功 ----------

const successResult = await tool.definition.execute({ status: 'success', summary: 'A 已完成' }, { agent: { id: 'sess-1' } })
assert.deepEqual(successResult, { ok: true, taskId: taskAId, status: 'succeeded' })
const succeededA = findTask(await getState(), taskAId)
assert.equal(succeededA.status, 'succeeded')
assert.equal(succeededA.lastReport.summary, 'A 已完成')

let duplicateError = null
try {
  await tool.definition.execute({ status: 'success', summary: '重复上报' }, { agent: { id: 'sess-1' } })
} catch (err) {
  duplicateError = err
}
assert.ok(duplicateError, '重复上报应报错')

let foreignError = null
try {
  await tool.definition.execute({ status: 'success', summary: '外部会话' }, { agent: { id: 'no-such-session' } })
} catch (err) {
  foreignError = err
}
assert.ok(foreignError, '非任务会话调用上报应报错')

// ---------- 上游依赖：同一会话串行 ----------

const createdB = await action({
  action: 'create',
  task: {
    title: '任务 B',
    instruction: 'B 的任务说明',
    upstreamId: taskAId,
    workspaceId: 'ignored-when-upstream',
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
  },
})
assert.equal(createdB.status, 200)
assert.equal(createdB.body.task.workspaceId, 'ws-1')
assert.equal(createdB.body.task.workspaceTitle, 'Demo 工作区')
const taskBId = createdB.body.task.id

const runningB = await waitFor(async () => {
  const task = findTask(await getState(), taskBId)
  return task && task.status === 'running' ? task : null
}, '上游成功后任务 B 启动')
assert.equal(runningB.sessionId, 'sess-1', '任务 B 应复用上游会话')
assert.equal(calls.created.length, 1, '任务 B 不应新建会话')
assert.ok(promptText(calls.prompts[calls.prompts.length - 1]).includes('B 的任务说明'))
assert.ok(calls.unarchivedSessions.includes('sess-1'), '复用上游会话时应把它从归档状态恢复')

// ---------- 上报失败 → 用户在会话里回复 → 回到执行中 ----------

await tool.definition.execute({ status: 'failed', summary: 'B 失败了' }, { agent: { id: 'sess-1' } })
let failedB = findTask(await getState(), taskBId)
assert.equal(failedB.status, 'interrupted')
assert.ok(failedB.interruptReason.includes('B 失败了'))

emit('session/event', { id: 'sess-1' }, { type: 'turn/start' })
failedB = findTask(await getState(), taskBId)
assert.equal(failedB.status, 'running', '用户回复后应回到执行中')
assert.equal(failedB.attempts, 1)

await tool.definition.execute({ status: 'success', summary: 'B 已完成' }, { agent: { id: 'sess-1' } })

// ---------- 归档 / 删除 ----------

assert.equal((await action({ action: 'archive', id: taskBId })).body.task.status, 'archived')
assert.equal(calls.archivedSessions.length, 0, '同一会话仍被任务 A 使用时不应归档会话')
assert.equal((await action({ action: 'archive', id: taskAId })).body.task.status, 'archived')
assert.deepEqual(calls.archivedSessions, ['sess-1'], '归档最后一个使用该会话的任务时应归档会话')

// ---------- 撤销归档：恢复任务状态与执行会话 ----------

const restoredA = await action({ action: 'unarchive', id: taskAId })
assert.equal(restoredA.status, 200)
assert.equal(restoredA.body.task.status, 'succeeded', '撤销归档应恢复归档前的状态')
assert.equal((await action({ action: 'unarchive', id: taskBId })).body.task.status, 'succeeded', '撤销归档应恢复成功状态')
assert.ok(calls.unarchivedSessions.filter((id) => id === 'sess-1').length >= 3, '撤销归档应恢复执行会话')

// 重新归档，再验证删除顺序
await action({ action: 'archive', id: taskBId })
await action({ action: 'archive', id: taskAId })
assert.equal((await action({ action: 'delete', id: taskAId })).status, 200)
assert.equal((await action({ action: 'delete', id: taskBId })).status, 200)

// ---------- 取消执行中任务 ----------

const createdC = await action({
  action: 'create',
  task: {
    title: '任务 C',
    instruction: 'C 的任务说明',
    workspaceId: 'ws-1',
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
  },
})
const taskCId = createdC.body.task.id
await waitFor(async () => {
  const task = findTask(await getState(), taskCId)
  return task && task.status === 'running' ? task : null
}, '任务 C 启动')

// ---------- 等用户回答：running 但看板应标明"在等你" ----------

const runningC = findTask(await getState(), taskCId)
sessionPendingInput.set(runningC.sessionId, ['question'])
emit(
  'session/event',
  { id: runningC.sessionId },
  {
    type: 'tool/call',
    data: {
      turn: 1,
      step: 1,
      callId: 'call-question',
      name: 'ask_user_question',
      arguments: JSON.stringify({
        questions: [{ header: '算术小测', question: '3 + 4 等于几？请选择选项', options: [{ label: '5' }, { label: '7' }] }],
      }),
    },
  },
)
const waitingTask = await waitFor(async () => {
  const task = findTask(await getState(), taskCId)
  return task && task.waiting ? task : null
}, '读取到会话在等待用户回答')
assert.equal(waitingTask.status, 'running', '等待回答时任务仍是执行中，不应被判定为中断')
assert.equal(waitingTask.waiting, 'question')
assert.ok(waitingTask.waitingQuestion.includes('3 + 4 等于几'), '卡片应拿得到问题摘要')

// 用户回答后进入下一步：等待标记应消失。
sessionPendingInput.set(runningC.sessionId, [])
emit('session/event', { id: runningC.sessionId }, { type: 'step/start', data: { turn: 1, step: 2 } })
await waitFor(async () => {
  const task = findTask(await getState(), taskCId)
  return task && !task.waiting ? task : null
}, '回答后等待标记消失')

const cancelled = await action({ action: 'cancel', id: taskCId })
assert.equal(cancelled.status, 200)
assert.equal(cancelled.body.task.status, 'interrupted')
assert.ok(cancelled.body.task.interruptReason.includes('取消'))
assert.equal(calls.cancelled.length, 1)
assert.equal(calls.cancelled[0].sessionId, cancelled.body.task.sessionId)

// ---------- 中断但会话里还有没回答的问题：不允许继续 ----------

// 直接继续会把待回答的提问作废，用户看到的就是「没回答任务却结束了」。
sessionPendingInput.set(cancelled.body.task.sessionId, ['question'])
const blockedContinue = await action({ action: 'continue', id: taskCId })
assert.equal(blockedContinue.status, 409, '有未回答提问时不得继续任务')
assert.ok(blockedContinue.body.error.includes('没回答的问题'), '错误信息应说明还有没回答的问题')
const interruptedWaiting = await waitFor(async () => {
  const task = findTask(await getState(), taskCId)
  return task && task.waiting ? task : null
}, '中断任务仍能看到未回答的提问')
assert.equal(interruptedWaiting.status, 'interrupted', '被拒绝的继续不应改变任务状态')
assert.equal(interruptedWaiting.waiting, 'question', '中断但仍有待回答提问时应带等待标记')
sessionPendingInput.set(cancelled.body.task.sessionId, [])

// ---------- 下游阻断 ----------

const createdD = await action({
  action: 'create',
  task: {
    title: '任务 D',
    instruction: 'D 的任务说明',
    workspaceId: 'ws-1',
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
  },
})
const taskDId = createdD.body.task.id
const updatedD = await action({ action: 'update', id: taskDId, task: { ...createdD.body.task, title: '任务 D 改名' } })
assert.equal(updatedD.status, 200)
assert.equal(updatedD.body.task.title, '任务 D 改名')

const createdE = await action({
  action: 'create',
  task: {
    title: '任务 E',
    instruction: 'E 的任务说明',
    upstreamId: taskDId,
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
  },
})
const taskEId = createdE.body.task.id

const blockedDelete = await action({ action: 'delete', id: taskDId })
assert.equal(blockedDelete.status, 409, '有未归档下游时不能删除上游')
assert.ok(blockedDelete.body.error.includes('下游'))
assert.equal((await action({ action: 'delete', id: taskEId })).status, 200)
assert.equal((await action({ action: 'delete', id: taskDId })).status, 200)

// ---------- 计划中任务不可继续、执行中任务不可编辑 ----------

const runningC2 = findTask(await getState(), taskCId)
assert.equal(runningC2.status, 'interrupted')
// 会话里没有待回答的提问后（会话状态有 1.5s 缓存，等它刷新），中断任务不应再带等待标记。
await waitFor(async () => {
  const task = findTask(await getState(), taskCId)
  return task && !task.waiting ? task : null
}, '清空待回答后中断任务的等待标记消失')
const unarchivedBeforeContinue = calls.unarchivedSessions.length
assert.equal((await action({ action: 'continue', id: taskCId })).status, 200)
assert.ok(
  calls.unarchivedSessions.length > unarchivedBeforeContinue,
  '继续任务前应先取消会话归档，否则归档会话的回合会被内核直接拒绝',
)

await waitFor(async () => {
  const task = findTask(await getState(), taskCId)
  return task && task.status === 'running' ? task : null
}, '任务 C 继续后回到执行中')
const editRunning = await action({ action: 'update', id: taskCId, task: { title: 'x', instruction: 'y', workspaceId: 'ws-1', scheduledAt: new Date().toISOString() } })
assert.equal(editRunning.status, 409, '执行中任务不可编辑')

assert.equal((await action({ action: 'cancel', id: taskCId })).status, 200)
await action({ action: 'delete', id: taskCId })

// ---------- 状态指纹：数据没变就不必让页面重渲染 ----------

const stateOnce = await getState()
assert.equal(typeof stateOnce.signature, 'string')
assert.ok(stateOnce.signature.length > 0, '状态响应应带签名')
assert.equal((await getState()).signature, stateOnce.signature, '没有变化时签名应保持一致')

// ---------- 没有上报时：按回合结束状态推断结果 ----------

const createdF = await action({
  action: 'create',
  task: {
    title: '任务 F',
    instruction: 'F 的任务说明',
    acceptanceCriteria: '产物写入 out/f.txt',
    workspaceId: 'ws-1',
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
  },
})
assert.equal(createdF.status, 200)
assert.equal(createdF.body.task.acceptanceCriteria, '产物写入 out/f.txt')
assert.deepEqual(createdF.body.task.runs, [])
const taskFId = createdF.body.task.id
const runningF = await waitFor(async () => {
  const task = findTask(await getState(), taskFId)
  return task && task.status === 'running' ? task : null
}, '任务 F 启动')
assert.ok(
  promptText(calls.prompts[calls.prompts.length - 1]).includes('验收条件（全部满足才算完成）'),
  '启动提示词应带验收条件',
)

const sessionF = runningF.sessionId
emit('session/event', { id: sessionF }, { type: 'turn/start' })
emit('session/event', { id: sessionF }, { type: 'step/start', data: { turn: 1, step: 1 } })
emit(
  'session/event',
  { id: sessionF },
  {
    type: 'tool/call',
    data: {
      turn: 1,
      step: 1,
      callId: 'call-write',
      name: 'write',
      arguments: JSON.stringify({ path: 'out/f.txt', content: 'ok' }),
    },
  },
)
emit('session/event', { id: sessionF }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

const succeededF = await waitFor(async () => {
  const task = findTask(await getState(), taskFId)
  return task && task.status === 'succeeded' ? task : null
}, '没有上报时按回合结束推断成功')
assert.equal(succeededF.lastReport, null, '推断结果不应伪造上报记录')
const runF = succeededF.runs[succeededF.runs.length - 1]
assert.equal(runF.status, 'succeeded')
assert.equal(runF.inferred, true)
assert.deepEqual(runF.files, ['out/f.txt'])
assert.equal(succeededF.needsConfirm, true, '推断成功应等待用户确认')

const ackedF = await action({ action: 'acknowledge', id: taskFId })
assert.equal(ackedF.status, 200)
assert.equal(ackedF.body.task.needsConfirm, false, '确认后不再提示')
assert.equal((await action({ action: 'acknowledge', id: taskFId })).status, 200, '重复确认应幂等')

// ---------- 推断不出结果时宁可记中断 ----------

const createdG = await action({
  action: 'create',
  task: {
    title: '任务 G',
    instruction: 'G 的任务说明',
    workspaceId: 'ws-1',
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
  },
})
const taskGId = createdG.body.task.id
const runningG = await waitFor(async () => {
  const task = findTask(await getState(), taskGId)
  return task && task.status === 'running' ? task : null
}, '任务 G 启动')
emit('session/event', { id: runningG.sessionId }, { type: 'turn/start' })
emit('session/event', { id: runningG.sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
const interruptedG = await waitFor(async () => {
  const task = findTask(await getState(), taskGId)
  return task && task.status === 'interrupted' ? task : null
}, '没有执行任何步骤时记为中断')
assert.ok(interruptedG.interruptReason.includes('没有执行任何步骤'))
assert.equal(interruptedG.needsConfirm, true)

const createdH = await action({
  action: 'create',
  task: {
    title: '任务 H',
    instruction: 'H 的任务说明',
    workspaceId: 'ws-1',
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
  },
})
const taskHId = createdH.body.task.id
const runningH = await waitFor(async () => {
  const task = findTask(await getState(), taskHId)
  return task && task.status === 'running' ? task : null
}, '任务 H 启动')
const sessionH = runningH.sessionId
emit('session/event', { id: sessionH }, { type: 'turn/start' })
emit('session/event', { id: sessionH }, { type: 'step/start', data: { turn: 1, step: 1 } })
emit('session/event', { id: sessionH }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
const interruptedH = await waitFor(async () => {
  const task = findTask(await getState(), taskHId)
  return task && task.status === 'interrupted' ? task : null
}, '有步骤但没有改动文件时记为中断')
assert.ok(interruptedH.interruptReason.includes('没有改动文件'))

// ---------- 上报里的证据 ----------

await action({ action: 'continue', id: taskHId })
await waitFor(async () => {
  const task = findTask(await getState(), taskHId)
  return task && task.status === 'running' ? task : null
}, '任务 H 继续后回到执行中')
const reportedH = await tool.definition.execute(
  { status: 'success', summary: 'H 已完成', evidence: ['out/h.md', 'npm test 通过'] },
  { agent: { id: sessionH } },
)
assert.deepEqual(reportedH, { ok: true, taskId: taskHId, status: 'succeeded' })
const succeededH = findTask(await getState(), taskHId)
assert.deepEqual(succeededH.lastReport.evidence, ['out/h.md', 'npm test 通过'])
const runH = succeededH.runs[succeededH.runs.length - 1]
assert.equal(runH.status, 'succeeded')
assert.equal(runH.inferred, false, '主动上报不算推断')

// ---------- 接口只对 owner 开放 ----------

const deniedState = await callRoute(STATE_PATH, { headers: { 'x-kanban-test-auth': 'deny' } })
assert.equal(deniedState.status, 403)
assert.equal((await deniedState.json()).ok, false)
const deniedAction = await callRoute(ACTION_PATH, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-kanban-test-auth': 'deny' },
  body: JSON.stringify({ action: 'nope' }),
})
assert.equal(deniedAction.status, 403)
const boomState = await callRoute(STATE_PATH, { headers: { 'x-kanban-test-auth': 'boom' } })
assert.equal(boomState.status, 403, '鉴权抛异常时应拒绝而不是放行')

// ---------- 字段长度上限 ----------

const tooLongTitle = await action({
  action: 'create',
  task: {
    title: 'x'.repeat(121),
    instruction: 'y',
    workspaceId: 'ws-1',
    scheduledAt: new Date().toISOString(),
  },
})
assert.equal(tooLongTitle.status, 400, '标题超长应拒绝')
const tooLongInstruction = await action({
  action: 'create',
  task: {
    title: '长文',
    instruction: 'y'.repeat(20_001),
    workspaceId: 'ws-1',
    scheduledAt: new Date().toISOString(),
  },
})
assert.equal(tooLongInstruction.status, 400, '任务说明超长应拒绝')

// ---------- 存储自愈：坏文件先备份，再重建 ----------

const brokenDir = path.join(tempHome, 'broken')
await mkdir(brokenDir, { recursive: true })
await writeFile(path.join(brokenDir, 'tasks.json'), '{不是 JSON', 'utf8')
const brokenStore = mod.createStore(path.join(brokenDir, 'tasks.json'))
await brokenStore.load()
assert.deepEqual(brokenStore.all(), [], '损坏的任务文件不应阻塞启动')
const brokenBackups = await readdir(path.join(brokenDir, 'backups'))
assert.equal(brokenBackups.length, 1, '损坏文件应被备份下来')
await brokenStore.flush()
const rebuilt = JSON.parse(await readFile(path.join(brokenDir, 'tasks.json'), 'utf8'))
assert.equal(rebuilt.version, 2)
assert.deepEqual(rebuilt.tasks, [])
brokenStore.dispose()

// ---------- 旧版本任务文件自动迁移 ----------

const legacyDir = path.join(tempHome, 'legacy')
await mkdir(legacyDir, { recursive: true })
const legacyTask = {
  id: 'legacy-1',
  title: '旧任务',
  instruction: '旧说明',
  workspaceId: 'ws-1',
  status: 'succeeded',
  createdAt: 1,
  updatedAt: 2,
}
await writeFile(path.join(legacyDir, 'tasks.json'), JSON.stringify({ version: 1, tasks: [legacyTask] }), 'utf8')
const legacyStore = mod.createStore(path.join(legacyDir, 'tasks.json'))
await legacyStore.load()
const migrated = legacyStore.get('legacy-1')
assert.equal(migrated.acceptanceCriteria, '')
assert.deepEqual(migrated.runs, [])
assert.equal(migrated.confirmedRunId, null)
await legacyStore.flush()
const migratedRaw = JSON.parse(await readFile(path.join(legacyDir, 'tasks.json'), 'utf8'))
assert.equal(migratedRaw.version, 2, '写入后应升级为当前版本')
legacyStore.dispose()

// 清掉本轮新增的任务，落盘断言仍然要求空列表。
for (const id of [taskFId, taskGId, taskHId]) {
  await action({ action: 'archive', id })
  await action({ action: 'delete', id })
}

// ---------- 落盘 ----------

for (const dispose of disposers.reverse()) {
  try {
    dispose()
  } catch {}
}
await sleep(300)

const raw = await readFile(tasksFile(), 'utf8')
const parsed = JSON.parse(raw)
assert.equal(parsed.version, 2)
assert.deepEqual(parsed.tasks, [], '删除全部任务后文件应为空')

await rm(tempHome, { recursive: true, force: true })
console.log('smoke-host.mjs: OK')
process.exit(0)
