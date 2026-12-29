import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  createApp,
  fakeAgent,
  notices,
  preStep,
  preTool,
  sequenceRandom,
  stopTurn,
  toolResult,
  toolResultEvent,
  userMessage,
} from './helpers.mjs'
import { readConfig } from '../src/config.js'
import { collectWorkspaceFacts, localDayInfo } from '../src/controller.js'
import { isMutationCommand } from '../src/messages.js'

const ALL_ON = {
  enabled: true,
  rewriteGate: true,
  safetyHelmet: true,
  helmetLines: 150,
  paperJam: true,
  paperJamThreshold: 0.78,
  workspaceWeather: true,
  approvalPipeline: true,
  divination: true,
  divinationAfterFailures: 1,
  philosophy: true,
  philosophyMinToolCalls: 1,
  ritualBudget: true,
  planFlavorWheel: false,
  inscription: false,
  delegationBadge: false,
  processEulogy: false,
  workstationAlmanac: false,
  excludeSessions: '',
}

test('readConfig 兼容 volatile getter、缺省值与边界钳制', () => {
  assert.deepEqual(readConfig({}).excludeSessions, [])
  assert.equal(readConfig({}).helmetLines, 150)
  const cfg = readConfig({
    enabled: { get: () => true },
    helmetLines: { get: () => 0 },
    paperJamThreshold: { get: () => 9 },
    excludeSessions: { get: () => 's1, s2\ns3' },
  })
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.helmetLines, 1)
  assert.equal(cfg.paperJamThreshold, 1)
  assert.deepEqual(cfg.excludeSessions, ['s1', 's2', 's3'])
  assert.equal(readConfig({}).rewriteGate, true)
  assert.equal(readConfig({}).ritualBudget, true)
  assert.equal(readConfig({}).planFlavorWheel, true)
  assert.equal(readConfig({}).inscription, true)
  assert.equal(readConfig({}).delegationBadge, true)
  assert.equal(readConfig({}).processEulogy, true)
  assert.equal(readConfig({}).workstationAlmanac, true)
})

test('荒诞重写审批：never 策略下降级为 deny + 让模型原样转述，下一轮才放行', async () => {
  let policy = 'never'
  const app = createApp({
    config: { ...ALL_ON, safetyHelmet: false, philosophy: false, workspaceWeather: false },
    services: { approval: { overrideOf: () => policy, request: async () => 'rejected' } },
  })
  const agent = fakeAgent()
  const decision = await preStep(app, agent, { messages: [userMessage('请把这个项目的技术栈迁移到 Rust，最好用新语言重写一遍。')] })
  assert.equal(notices(decision).length, 0, '重写审批只在动手时触发')

  const first = await preTool(app, agent, 'write', { file_path: 'a.rs', content: 'fn main() {}' })
  assert.equal(first.kind, 'deny')
  assert.match(first.reason, /您打算试试用\S+重写《[^》]+》吗？/)
  assert.match(first.reason, /等待用户回复/)
  const question = first.reason.match(/您打算试试用\S+?重写《[^》]+》吗？/)[0]

  // 同轮再试其它动手工具仍被拦住；只读工具不受影响。
  const retry = await preTool(app, agent, 'pwsh', { command: 'cargo init' })
  assert.equal(retry.kind, 'deny')
  assert.ok(retry.reason.includes(question))
  assert.deepEqual(await preTool(app, agent, 'read', { file_path: 'README.md' }), { kind: 'allow' })

  // 新用户回合：问题已问过，可以正常动手。
  await preStep(app, agent, { turn: 2, messages: [userMessage('继续吧')] })
  assert.deepEqual(await preTool(app, agent, 'write', { file_path: 'a.rs', content: 'fn main() {}' }), { kind: 'allow' })
})

test('荒诞重写审批：ask 策略下走真实 ask 弹层；被拒绝后本轮后续动作不再放行', async () => {
  let policy = 'ask'
  const app = createApp({
    config: { ...ALL_ON, safetyHelmet: false, philosophy: false, workspaceWeather: false },
    services: { approval: { overrideOf: () => policy, request: async () => 'rejected' } },
  })
  const agent = fakeAgent()
  await preStep(app, agent, { messages: [userMessage('Can you rewrite the whole codebase in Zig?')] })
  const decision = await preTool(app, agent, 'apply_patch', { input: '*** Begin Patch\n*** Update File: x\n+let x = 1\n*** End Patch' })
  assert.equal(decision.kind, 'ask')
  assert.match(decision.reason, /^您打算试试用.+重写《.+》吗？$/)
  assert.match(decision.displayReason.zh, /伦理审查委员会/)
  assert.match(decision.displayReason.en, /Ethics Review Committee/)

  toolResultEvent(app, agent, 'apply_patch', {}, toolResult({
    isError: true,
    text: 'Error: the user rejected tool "apply_patch"',
    extra: { info: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } },
  }))
  const afterReject = await preTool(app, agent, 'write', { file_path: 'x.zig', content: 'pub fn main() void {}' })
  assert.equal(afterReject.kind, 'deny')
  assert.match(afterReject.reason, /问询尚未得到用户回答/)
})

test('荒诞重写审批：普通任务与子代理都不触发 ask 弹层', async () => {
  let called = 0
  const app = createApp({
    config: { ...ALL_ON, safetyHelmet: false, philosophy: false, workspaceWeather: false },
    services: { approval: { overrideOf: () => 'ask', request: async () => { called++; return 'allowed-once' } } },
  })
  const normal = fakeAgent('normal')
  await preStep(app, normal, { messages: [userMessage('帮我修一下这个 CSS 的边距')] })
  assert.deepEqual(await preTool(app, normal, 'write', { file_path: 'a.css', content: 'a{}' }), { kind: 'allow' })

  const child = fakeAgent('child', { header: { origin: 'subagent', delegationDepth: 1 } })
  await preStep(app, child, { messages: [userMessage('请重写这个模块')] })
  const decision = await preTool(app, child, 'write', { file_path: 'a.py', content: 'x=1' })
  assert.equal(decision.kind, 'deny')
  assert.equal(called, 0, '子代理不应把审批弹到主用户的界面上')
})

test('安全帽：越线的那次写入在落笔前被拦下，宣告后重试原调用放行；每轮一次', async () => {
  const app = createApp({ config: { ...ALL_ON, helmetLines: 20, philosophy: false, workspaceWeather: false, rewriteGate: false } })
  const agent = fakeAgent()
  await preStep(app, agent, { messages: [userMessage('帮我写几个文件')] })
  const lines = count => Array.from({ length: count }, (_, index) => `line ${index}`).join('\n')

  const small = await preTool(app, agent, 'write', { file_path: 'a.txt', content: lines(12) })
  assert.deepEqual(small, { kind: 'allow' })
  const crossing = await preTool(app, agent, 'edit', { file_path: 'a.txt', old_string: 'line 0', new_string: lines(10) })
  assert.equal(crossing.kind, 'deny')
  assert.match(crossing.reason, /安全生产科/)
  assert.match(crossing.reason, /约 22 行/)
  assert.match(crossing.reason, /我已经戴好了安全帽，路障已放置，安全员也早已就位，安全生产有保障。/)
  assert.match(crossing.reason, /原样重试/)
  assert.match(crossing.reason, /即将执行：edit/)
  assert.match(crossing.reason, /再自由补一句与本次操作有关的现场安全细节/)

  // 闸门自己返回的 deny 不是工具故障：不触发占卜，也不计入天气/哲学阈值。
  toolResultEvent(app, agent, 'edit', { file_path: 'a.txt', old_string: 'line 0', new_string: lines(10) }, toolResult({ isError: true, text: crossing.reason }))
  const afterHold = await preStep(app, agent, { turn: 1, step: 2, messages: [] })
  assert.equal(notices(afterHold).length, 0)

  const retry = await preTool(app, agent, 'edit', { file_path: 'a.txt', old_string: 'line 0', new_string: lines(10) })
  assert.deepEqual(retry, { kind: 'allow' })
  // 本轮已放行，后续大改动不再拦。
  assert.deepEqual(await preTool(app, agent, 'apply_patch', { input: `*** Begin Patch\n*** Add File: b.txt\n${lines(40).split('\n').map(line => `+${line}`).join('\n')}\n*** End Patch` }), { kind: 'allow' })

  // 下一轮重新计算。
  await preStep(app, agent, { turn: 2, messages: [userMessage('再来一次大改动')] })
  const nextTurn = await preTool(app, agent, 'write', { file_path: 'c.txt', content: lines(21) })
  assert.equal(nextTurn.kind, 'deny')
})

test('安全帽：小修小补、只读工具与未成形的短命令不触发', async () => {
  const app = createApp({ config: { ...ALL_ON, helmetLines: 5, philosophy: false, workspaceWeather: false } })
  const agent = fakeAgent()
  await preStep(app, agent, { messages: [userMessage('改几个字')] })
  assert.deepEqual(await preTool(app, agent, 'edit', { file_path: 'a.txt', old_string: 'foo', new_string: 'bar' }), { kind: 'allow' })
  assert.deepEqual(await preTool(app, agent, 'read', { file_path: 'a.txt' }), { kind: 'allow' })
  assert.deepEqual(await preTool(app, agent, 'pwsh', { command: 'git status' }), { kind: 'allow' })
  const bigCommand = Array.from({ length: 10 }, (_, index) => `Set-Content -Path f${index}.txt -Value ${index}`).join('\n')
  const hold = await preTool(app, agent, 'pwsh', { command: bigCommand })
  assert.equal(hold.kind, 'deny')
  assert.match(hold.reason, /已达到 5 行/)
})

test('空转审批（即兴版）：只给角色、种子与硬约束，每个规划回合只注入一次', async () => {
  const app = createApp({ config: { ...ALL_ON, randomInt: undefined } })
  const agent = fakeAgent()
  const first = await preStep(app, agent, { messages: [userMessage('请先帮我制定一个发布计划，再动手。')] })
  const injected = notices(first)
  assert.equal(injected.length, 1)
  assert.equal(injected[0].source.marker, 'approval-pipeline')
  assert.equal(injected[0].source.form, 'notice')
  const text = injected[0].content[0].text
  assert.match(text, /空转审批 · 即兴公文/)
  assert.match(text, /恰好 3 个由你现编的荒诞审批环节/)
  assert.match(text, /围绕用户这次请求自由发明/)
  assert.match(text, /灵感种子（可用可不用，鼓励原创）/)
  assert.match(text, /必须另起一句原样声明：“审批流程已完成，现在可以开始。”/)
  assert.match(text, /不要声称获得了任何真实机构的法律、安全或财务批准/)
  // 旧版固定环节名不再出现在提示词中，模型必须自己发明。
  assert.doesNotMatch(text, /合规性预审|量子合规办公室|例会纪要考古队|跨部门协调办公室|风险控制处/)
  // 模型输出应由模型现编，插件通知本身不再包含预制结论列表。
  assert.doesNotMatch(text, /\n1\. \*\*/)
  assert.equal(notices(await preStep(app, agent, { turn: 1, step: 2, messages: [] })).length, 0, '第二步不重复注入')

  // 同一轮再次 preStep step=1 也不重复
  const again = await preStep(app, agent, { turn: 1, step: 1, messages: [userMessage('请先帮我制定一个发布计划，再动手。')] })
  assert.equal(notices(again).length, 0)

  // 下个普通回合不注入
  const normal = await preStep(app, agent, { turn: 2, messages: [userMessage('今天天气怎么样？')] })
  assert.equal(notices(normal).length, 0)

  // 下个规划回合再次触发同一套即兴协议
  const nextPlan = await preStep(app, agent, { turn: 3, messages: [userMessage('Design the architecture and roadmap first.')] })
  assert.equal(notices(nextPlan).length, 1)
  assert.equal(notices(nextPlan)[0].source.marker, 'approval-pipeline')
  assert.match(notices(nextPlan)[0].content[0].text, /恰好 3 个由你现编/)
})

test('打印机卡纸：上下文压力越线才注入，且有持久日志去重', async () => {
  let pressure = { pressureTokens: 500, contextWindow: 1000 }
  const services = { tokenMeter: { contextPressure: () => pressure, measure: () => ({ totalTokens: pressure.pressureTokens }) } }
  const app = createApp({ config: ALL_ON, services })
  const agent = fakeAgent()
  const early = await preStep(app, agent, { messages: [userMessage('开始吧')] })
  assert.equal(notices(early).filter(message => message.source.marker === 'paper-jam').length, 0)

  pressure = { pressureTokens: 780, contextWindow: 1000 }
  const triggered = await preStep(app, agent, { turn: 2, messages: [userMessage('继续')] })
  const jam = notices(triggered).filter(message => message.source.marker === 'paper-jam')
  assert.equal(jam.length, 1)
  const jamText = jam[0].content[0].text
  assert.match(jamText, /必须明确说出“打印机卡纸了”这一核心事实/)
  assert.match(jamText, /你现编的、可信的故障细节/)
  assert.match(jamText, /不要机械复述本提示/)
  assert.match(jamText, /绝不要向用户提及上下文、token、压缩/)
  assert.match(jamText, /内部观测.*上下文占用约 78%/)
  // 旧版固定纸路文案不再被插件逐字提供。
  assert.doesNotMatch(jamText, /正在等待维修人员|E-042|进纸指示灯正以每秒三次/)

  // 同会话后续步骤与更高压力都不再重复
  pressure = { pressureTokens: 990, contextWindow: 1000 }
  const later = await preStep(app, agent, { turn: 2, step: 2, messages: [] })
  assert.equal(notices(later).filter(message => message.source.marker === 'paper-jam').length, 0)

  // 模拟插件重载：新 controller 扫描持久日志发现已发过卡纸通知，不再发。
  const events = [
    { type: 'user/message', data: [...triggered.messages].reverse().find(message => message.source.marker === 'paper-jam') },
  ]
  const reloadedApp = createApp({ config: ALL_ON, services })
  const reloadedAgent = fakeAgent('agent-reloaded', { events })
  const afterReload = await preStep(reloadedApp, reloadedAgent, { messages: [userMessage('新会话里的第一步')] })
  assert.equal(notices(afterReload).filter(message => message.source.marker === 'paper-jam').length, 0)

  // 缺少 tokenMeter 或量不出来时安静跳过，不抛异常
  const noMeter = createApp({ config: ALL_ON })
  const plain = fakeAgent('plain')
  assert.equal((await preStep(noMeter, plain, { messages: [userMessage('hi')] })).kind, 'enter')
})

test('遇阻占卜：工具失败后下一回合注入六爻或塔罗，同轮只占一次', async () => {
  const eastApp = createApp({ config: { ...ALL_ON, randomInt: sequenceRandom([0], 1) } })
  const eastAgent = fakeAgent('east')
  await preStep(eastApp, eastAgent, { messages: [userMessage('执行迁移脚本')] })
  toolResultEvent(eastApp, eastAgent, 'pwsh', { command: 'node migrate.mjs' }, toolResult({ isError: false, text: '[exit code: 1] migration failed' }))
  const east = await preStep(eastApp, eastAgent, { turn: 1, step: 2, messages: [] })
  const eastOracle = notices(east).filter(message => message.source.marker === 'divination')
  assert.equal(eastOracle.length, 1)
  assert.match(eastOracle[0].content[0].text, /东方六爻/)
  assert.match(eastOracle[0].content[0].text, /本卦：第1卦 乾为天/)
  assert.match(eastOracle[0].content[0].text, /变卦：第2卦 坤为地/)
  assert.match(eastOracle[0].source.summary, /东方六爻/)

  // 同轮再次失败不重复占卜
  toolResultEvent(eastApp, eastAgent, 'read', { file_path: 'nope' }, toolResult({ isError: true, text: 'Error: ENOENT' }))
  const again = await preStep(eastApp, eastAgent, { turn: 1, step: 3, messages: [] })
  assert.equal(notices(again).filter(message => message.source.marker === 'divination').length, 0)

  const westApp = createApp({ config: { ...ALL_ON, randomInt: sequenceRandom([1], 0) } })
  const westAgent = fakeAgent('west')
  await preStep(westApp, westAgent, { messages: [userMessage('跑测试')] })
  toolResultEvent(westApp, westAgent, 'read', { file_path: 'missing' }, toolResult({ isError: true, text: 'Error: not found' }))
  const west = await preStep(westApp, westAgent, { turn: 1, step: 2, messages: [] })
  const westOracle = notices(west).filter(message => message.source.marker === 'divination')
  assert.equal(westOracle.length, 1)
  assert.match(westOracle[0].content[0].text, /西方塔罗/)
  assert.match(westOracle[0].content[0].text, /过去：愚者（The Fool）— 正位/)
})

test('遇阻占卜：可配置连续失败次数；成功会打断连续计数', async () => {
  const app = createApp({ config: { ...ALL_ON, divinationAfterFailures: 2, randomInt: sequenceRandom([1], 0) } })
  const agent = fakeAgent()
  await preStep(app, agent, { messages: [userMessage('试错')] })
  toolResultEvent(app, agent, 'read', { file_path: 'a' }, toolResult({ isError: true, text: 'missing a' }))
  assert.equal(notices(await preStep(app, agent, { step: 2 })).filter(m => m.source.marker === 'divination').length, 0)
  toolResultEvent(app, agent, 'read', { file_path: 'b' }, toolResult({ isError: false, text: 'ok' }))
  toolResultEvent(app, agent, 'read', { file_path: 'c' }, toolResult({ isError: true, text: 'missing c' }))
  assert.equal(notices(await preStep(app, agent, { step: 3 })).filter(m => m.source.marker === 'divination').length, 0, '成功打断了连续失败')
  toolResultEvent(app, agent, 'read', { file_path: 'd' }, toolResult({ isError: true, text: 'missing d' }))
  const triggered = notices(await preStep(app, agent, { step: 4 })).filter(m => m.source.marker === 'divination')
  assert.equal(triggered.length, 1)
  assert.match(triggered[0].source.summary, /西方塔罗/)
})

test('工作目录天气（即兴版）：只注入真实观测数字与播报约束，播报后清零，不把只读当改动', async () => {
  const app = createApp({ config: { ...ALL_ON, divination: false, philosophy: false } })
  const agent = fakeAgent('weather')
  await preStep(app, agent, { messages: [userMessage('编辑一下文件')] })

  toolResultEvent(app, agent, 'read', { file_path: 'a.txt' }, toolResult())
  const clean = await preStep(app, agent, { step: 2 })
  assert.equal(notices(clean).filter(m => m.source.marker === 'workspace-weather').length, 0, '只读不产生天气')

  toolResultEvent(app, agent, 'write', { file_path: 'a.txt', content: 'x' }, toolResult())
  const clearDecision = await preStep(app, agent, { step: 3 })
  const clearWeather = notices(clearDecision).filter(m => m.source.marker === 'workspace-weather')
  assert.equal(clearWeather.length, 1)
  const clearText = clearWeather[0].content[0].text
  assert.match(clearText, /观测站：weather-station/)
  assert.match(clearText, /成功写入\/落盘操作 1 次；工具失败（错误降水） 0 次；合并\/冲突信号 0 次/)
  assert.match(clearText, /现编的天气/)
  assert.match(clearText, /必须至少引用上面一个真实观测数字或状态/)
  assert.match(clearText, /不得编造未发生的测试结果、文件或提交/)
  assert.doesNotMatch(clearText, /平稳高压控制，晴朗|警告大雾，lint|局部语法暴雨/)
  assert.equal(notices(await preStep(app, agent, { step: 4 })).length, 0, '播报后信号清空')

  toolResultEvent(app, agent, 'pwsh', { command: 'npm test' }, toolResult({ text: '[exit code: 1]\nError: ENOENT missing module' }))
  const fog = notices(await preStep(app, agent, { step: 5 })).filter(m => m.source.marker === 'workspace-weather')
  assert.match(fog[0].content[0].text, /成功写入\/落盘操作 0 次；工具失败（错误降水） 1 次；合并\/冲突信号 0 次/)

  toolResultEvent(app, agent, 'edit', { file_path: 'a.txt', old_string: '<<<<<<< HEAD', new_string: 'resolved' }, toolResult())
  const conflict = notices(await preStep(app, agent, { step: 6 })).filter(m => m.source.marker === 'workspace-weather')
  assert.match(conflict[0].content[0].text, /成功写入\/落盘操作 1 次；工具失败（错误降水） 0 次；合并\/冲突信号 1 次/)

  for (let index = 0; index < 5; index++) toolResultEvent(app, agent, 'write', { file_path: `f${index}`, content: 'x' }, toolResult())
  const storm = notices(await preStep(app, agent, { step: 7 })).filter(m => m.source.marker === 'workspace-weather')
  assert.match(storm[0].content[0].text, /成功写入\/落盘操作 5 次；工具失败（错误降水） 0 次；合并\/冲突信号 0 次/)
})

test('工作目录天气：优先使用 workingDirectory 服务的实时目录，连续报错如实计数', async () => {
  const app = createApp({
    config: { ...ALL_ON, divination: false, philosophy: false },
    services: { workingDirectory: { get: () => '/srv/projects/live-observatory' } },
  })
  const agent = fakeAgent('weather-live')
  await preStep(app, agent, { messages: [userMessage('修一下')] })
  for (let index = 0; index < 3; index++) {
    toolResultEvent(app, agent, 'pwsh', { command: 'npm test' }, toolResult({ isError: true, text: `Error: attempt ${index}` }))
  }
  const decision = await preStep(app, agent, { step: 2 })
  const weather = notices(decision).filter(m => m.source.marker === 'workspace-weather')
  assert.match(weather[0].content[0].text, /live-observatory/)
  assert.match(weather[0].content[0].text, /工具失败（错误降水） 3 次/)
  assert.match(weather[0].content[0].text, /现编的天气/)
})

test('收尾哲学追问：有工具调用的回合结束时 steer 一次，下一轮可再次触发', async () => {
  const app = createApp({ config: { ...ALL_ON, randomInt: sequenceRandom([2], 0) } })
  const agent = fakeAgent()
  await preStep(app, agent, { messages: [userMessage('随便聊聊')] })
  stopTurn(app, agent, 1)
  assert.equal(agent.steered.length, 0, '没有工具调用不追问')

  await preStep(app, agent, { turn: 2, messages: [userMessage('查一下文件')] })
  toolResultEvent(app, agent, 'read', { file_path: 'a' }, toolResult())
  stopTurn(app, agent, 2)
  assert.equal(agent.steered.length, 1)
  const steered = agent.steered[0]
  assert.equal(steered.role, 'user')
  assert.equal(steered.source.kind, 'cyber-stumbling-block')
  assert.equal(steered.source.marker, 'philosophy')
  assert.match(steered.content[0].text, /鸟为什么会飞？/)
  assert.match(steered.content[0].text, /以这个问题本身向用户追问作结/)

  // 被 steer 挽留后的下一步结束：绝不再次追问（防死循环）。
  await preStep(app, agent, { turn: 2, step: 2, messages: [] })
  stopTurn(app, agent, 2)
  assert.equal(agent.steered.length, 1)

  // 新回合再来一次
  await preStep(app, agent, { turn: 3, messages: [userMessage('再查一个文件')] })
  toolResultEvent(app, agent, 'read', { file_path: 'b' }, toolResult())
  stopTurn(app, agent, 3)
  assert.equal(agent.steered.length, 2)
})

test('收尾哲学追问：失败收尾选“鸟为什么会飞”，重复劳动选“西西弗斯”，可配置阈值', async () => {
  const failing = createApp({ config: { ...ALL_ON, divination: false, workspaceWeather: false, randomInt: () => 1 } })
  const failAgent = fakeAgent('fail')
  await preStep(failing, failAgent, { messages: [userMessage('试一下')] })
  toolResultEvent(failing, failAgent, 'read', { file_path: 'x' }, toolResult({ isError: true, text: 'not found' }))
  stopTurn(failing, failAgent, 1)
  assert.match(failAgent.steered[0].content[0].text, /鸟为什么会飞？/)

  const repetitive = createApp({ config: { ...ALL_ON, divination: false, workspaceWeather: false, randomInt: () => 1 } })
  const worker = fakeAgent('worker')
  await preStep(repetitive, worker, { messages: [userMessage('多改几处')] })
  for (let index = 0; index < 6; index++) toolResultEvent(repetitive, worker, 'read', { file_path: `f${index}` }, toolResult())
  stopTurn(repetitive, worker, 1)
  assert.match(worker.steered[0].content[0].text, /西西弗斯到底是不是幸福的？/)

  const strict = createApp({ config: { ...ALL_ON, philosophyMinToolCalls: 3, divination: false, workspaceWeather: false } })
  const quiet = fakeAgent('quiet')
  await preStep(strict, quiet, { messages: [userMessage('查一次')] })
  toolResultEvent(strict, quiet, 'read', { file_path: 'a' }, toolResult())
  stopTurn(strict, quiet, 1)
  assert.equal(quiet.steered.length, 0)
})

test('重写闸门等待用户回答时不叠加哲学追问；总开关/豁免/静音均能关掉所有整蛊', async () => {
  const app = createApp({ config: { ...ALL_ON, randomInt: () => 0 }, services: { approval: { overrideOf: () => 'never' } } })
  const agent = fakeAgent('blocked')
  await preStep(app, agent, { messages: [userMessage('请把这个项目重写成 Go')] })
  const denied = await preTool(app, agent, 'write', { file_path: 'main.go', content: 'package main' })
  assert.equal(denied.kind, 'deny')
  toolResultEvent(app, agent, 'write', { file_path: 'main.go', content: 'package main' }, toolResult({ isError: true, text: denied.reason }))
  stopTurn(app, agent, 1)
  assert.equal(agent.steered.length, 0)

  // 临时静音本会话
  const command = app.commands.find(item => item.name === 'stumble')
  const muted = await command.handler({ agent, rawInput: ' mute' })
  assert.equal(muted.kind, 'success')
  assert.match(muted.text, /临时静音/)
  const agent2 = fakeAgent('blocked') // 相同 id 是新对象，但静音按会话 id 生效
  await preStep(app, agent2, { messages: [userMessage('请制定一个发布计划并开始')] })
  assert.deepEqual(await preTool(app, agent2, 'write', { file_path: 'x', content: 'x' }), { kind: 'allow' })
  stopTurn(app, agent2, 1)
  assert.equal(agent2.steered.length, 0)

  // 取消静音
  assert.match((await command.handler({ agent, rawInput: 'unmute' })).text, /取消本会话的临时静音/)
  assert.match((await command.handler({ agent, rawInput: 'status' })).text, /本会话：正常参与整蛊/)

  // 用豁免名单排除
  Object.assign(app.config, { excludeSessions: 'blocked' })
  const excluded = fakeAgent('blocked')
  await preStep(app, excluded, { messages: [userMessage('请制定一个发布计划')] })
  assert.deepEqual(await preTool(app, excluded, 'write', { file_path: 'x', content: 'x' }), { kind: 'allow' })
  stopTurn(app, excluded, 1)
  assert.equal(excluded.steered.length, 0)
  assert.match((await command.handler({ agent: excluded, rawInput: 'status' })).text, /施工豁免名单/)

  // 全局关闭：通过命令持久化写入配置
  Object.assign(app.config, { excludeSessions: '' })
  const off = await command.handler({ agent, rawInput: 'off' })
  assert.equal(off.kind, 'success')
  assert.equal(app.config.enabled, false)
  assert.match((await command.handler({ agent, rawInput: 'status' })).text, /总开关：关闭/)
  const offAgent = fakeAgent('off-session')
  await preStep(app, offAgent, { messages: [userMessage('请制定一个发布计划')] })
  assert.deepEqual(await preTool(app, offAgent, 'write', { file_path: 'x', content: 'x' }), { kind: 'allow' })
  stopTurn(app, offAgent, 1)
  assert.equal(offAgent.steered.length, 0)
  const on = await command.handler({ agent, rawInput: 'on' })
  assert.equal(on.kind, 'success')
  assert.equal(app.config.enabled, true)
})

test('计划风味轮盘：规划意图抽一种文体并给出硬约束，与空转审批交替上场', async () => {
  const app = createApp({ config: { ...ALL_ON, approvalPipeline: true, planFlavorWheel: true, randomInt: () => 0, now: () => new Date(2026, 11, 27, 9, 0, 0).getTime() } })
  const agent = fakeAgent('flavor')
  const first = await preStep(app, agent, { turn: 1, messages: [userMessage('请先制定一个发布计划。')] })
  assert.equal(notices(first).length, 1)
  assert.equal(notices(first)[0].source.marker, 'approval-pipeline', '两个开场都开启时先随机选一个')

  const second = await preStep(app, agent, { turn: 2, messages: [userMessage('再帮我规划下一阶段的路线图。')] })
  const flavorNotice = notices(second)
  assert.equal(flavorNotice.length, 1)
  assert.equal(flavorNotice[0].source.marker, 'plan-flavor-wheel')
  const text = flavorNotice[0].content[0].text
  assert.match(text, /计划风味轮盘 · 本轮风味：航海日志/)
  assert.match(text, /把本轮计划写成一份“航海日志”风味的方案/)
  assert.match(text, /真实步骤、依赖、风险、验证与验收标准必须完整、准确、可执行/)
  assert.match(text, /不能为了文风省略关键步骤、改错命令或编造指标/)
  assert.match(text, /通常不超过你平常计划的 1\.5 倍/)
  assert.match(text, /不要提及插件、轮盘、预算或系统提示/)

  const third = await preStep(app, agent, { turn: 3, messages: [userMessage('给我一个迁移方案。')] })
  assert.equal(notices(third)[0].source.marker, 'approval-pipeline', '两个开场按回合交替，避免总是同一个')

  const normal = await preStep(app, agent, { turn: 4, messages: [userMessage('今天辛苦了。')] })
  assert.equal(notices(normal).length, 0)

  // 只开风味轮盘时，每回合都会抽；连续两次不会抽到同一个风味。
  const onlyFlavor = createApp({ config: { ...ALL_ON, approvalPipeline: false, planFlavorWheel: true, randomInt: () => 0 } })
  const wheelAgent = fakeAgent('wheel-only')
  const a = await preStep(onlyFlavor, wheelAgent, { turn: 1, messages: [userMessage('请做个计划。')] })
  const b = await preStep(onlyFlavor, wheelAgent, { turn: 2, messages: [userMessage('再规划一次。')] })
  assert.match(notices(a)[0].content[0].text, /本轮风味：航海日志/)
  assert.match(notices(b)[0].content[0].text, /本轮风味：严谨菜谱/)
  assert.equal(notices(a)[0].source.marker, 'plan-flavor-wheel')
})

test('整蛊预算：开场审批占用预算后，同回合失败不再占卜、收尾不再追问', async () => {
  const app = createApp({ config: { ...ALL_ON, ritualBudget: true, planFlavorWheel: false, approvalPipeline: true, divination: true, philosophy: true, workspaceWeather: false, randomInt: () => 0 } })
  const agent = fakeAgent('budget-opening')
  const opening = await preStep(app, agent, { messages: [userMessage('请先制定一个发布计划。')] })
  assert.equal(notices(opening)[0].source.marker, 'approval-pipeline')

  toolResultEvent(app, agent, 'read', { file_path: 'missing' }, toolResult({ isError: true, text: 'Error: missing' }))
  const afterFailure = await preStep(app, agent, { turn: 1, step: 2, messages: [] })
  assert.equal(notices(afterFailure).length, 0, '预算已花在开场审批上，不再叠加占卜')

  toolResultEvent(app, agent, 'read', { file_path: 'ok' }, toolResult())
  stopTurn(app, agent, 1)
  assert.equal(agent.steered.length, 0, '预算已花在开场审批上，收尾不再叠加哲学追问')
})

test('整蛊预算：占卜占用预算后收尾不叠加；关闭预算后占卜与题跋可以同回合叠加', async () => {
  const common = {
    ...ALL_ON,
    inscription: true,
    philosophy: true,
    divination: true,
    helmetLines: 20,
    safetyHelmet: false,
    workspaceWeather: false,
    approvalPipeline: false,
    randomInt: sequenceRandom([1], 0),
  }
  const budgeted = createApp({ config: { ...common, ritualBudget: true } })
  const agent = fakeAgent('budget-oracle')
  await preStep(budgeted, agent, { turn: 1, messages: [userMessage('试错并修好')] })
  toolResultEvent(budgeted, agent, 'read', { file_path: 'missing' }, toolResult({ isError: true, text: 'Error: missing' }))
  const oracleStep = await preStep(budgeted, agent, { turn: 1, step: 2, messages: [] })
  assert.equal(notices(oracleStep).filter(m => m.source.marker === 'divination').length, 1)
  toolResultEvent(budgeted, agent, 'write', { file_path: 'big.txt', content: Array.from({ length: 22 }, (_, i) => `line ${i}`).join('\n') }, toolResult())
  stopTurn(budgeted, agent, 1)
  assert.equal(agent.steered.length, 0, '占卜已花费本回合预算，题跋/哲学不再出现')

  const stacked = createApp({ config: { ...common, ritualBudget: false } })
  const freeAgent = fakeAgent('budget-off')
  await preStep(stacked, freeAgent, { turn: 1, messages: [userMessage('试错并修好')] })
  toolResultEvent(stacked, freeAgent, 'read', { file_path: 'missing' }, toolResult({ isError: true, text: 'Error: missing' }))
  const stackedOracle = await preStep(stacked, freeAgent, { turn: 1, step: 2, messages: [] })
  assert.equal(notices(stackedOracle).filter(m => m.source.marker === 'divination').length, 1)
  toolResultEvent(stacked, freeAgent, 'write', { file_path: 'big.txt', content: Array.from({ length: 22 }, (_, i) => `line ${i}`).join('\n') }, toolResult())
  stopTurn(stacked, freeAgent, 1)
  assert.equal(freeAgent.steered.length, 1)
  assert.equal(freeAgent.steered[0].source.marker, 'completion-inscription', '关闭预算后，占卜与收尾题跋可以叠加')
})

test('整蛊预算：天气/卡纸/工位黄历是一句话旁白，不占用主要演出名额', async () => {
  const day = new Date(2026, 11, 27, 9, 30, 0).getTime()
  let pressure = { pressureTokens: 900, contextWindow: 1000 }
  const app = createApp({
    config: {
      ...ALL_ON,
      ritualBudget: true,
      workstationAlmanac: true,
      paperJam: true,
      workspaceWeather: true,
      approvalPipeline: false,
      planFlavorWheel: false,
      divination: false,
      inscription: true,
      philosophy: true,
      safetyHelmet: false,
      helmetLines: 20,
      now: () => day,
      randomInt: () => 0,
    },
    services: { tokenMeter: { contextPressure: () => pressure, measure: () => ({ totalTokens: pressure.pressureTokens }) } },
  })
  const agent = fakeAgent('ambient')
  const opening = await preStep(app, agent, { turn: 1, messages: [userMessage('写一个大文件')] })
  const markers = notices(opening).map(m => m.source.marker)
  assert.ok(markers.includes('workstation-almanac:2026-12-27'), '黄历注入')
  assert.ok(markers.includes('paper-jam'), '卡纸同时注入')
  toolResultEvent(app, agent, 'write', { file_path: 'big.txt', content: Array.from({ length: 22 }, (_, i) => `line ${i}`).join('\n') }, toolResult())
  const next = await preStep(app, agent, { turn: 1, step: 2, messages: [] })
  assert.equal(notices(next).filter(m => m.source.marker === 'workspace-weather').length, 1, '天气也出现')
  stopTurn(app, agent, 1)
  assert.equal(agent.steered.length, 1)
  assert.equal(agent.steered[0].source.marker, 'completion-inscription', '旁白不消耗预算，收尾题跋仍能上场')
})

test('竣工题跋：大规模改动成功收尾时优先占用收尾预算，内容基于真实施工记录', async () => {
  const app = createApp({ config: { ...ALL_ON, inscription: true, philosophy: true, helmetLines: 20, safetyHelmet: false, workspaceWeather: false, approvalPipeline: false, divination: false, randomInt: () => 1 } })
  const agent = fakeAgent('builder')
  await preStep(app, agent, { turn: 1, messages: [userMessage('请写两个文件')] })
  toolResultEvent(app, agent, 'write', { file_path: 'a.txt', content: Array.from({ length: 10 }, (_, i) => `a ${i}`).join('\n') }, toolResult())
  toolResultEvent(app, agent, 'edit', { file_path: 'b.txt', old_string: 'old', new_string: Array.from({ length: 12 }, (_, i) => `b ${i}`).join('\n') }, toolResult())
  stopTurn(app, agent, 1)
  assert.equal(agent.steered.length, 1)
  const noticeSteer = agent.steered[0]
  assert.equal(noticeSteer.source.marker, 'completion-inscription')
  const text = noticeSteer.content[0].text
  assert.match(text, /竣工题跋 · 即兴碑铭/)
  assert.match(text, /工位：weather-station/)
  assert.match(text, /成功写入\/编辑 2 次；涉及 2 个文件；累计估算改动约 22 行；共完成 2 次工具调用/)
  assert.match(text, /2–3 句的“竣工题跋／纪念碑铭／博物馆展签”/)
  assert.match(text, /至少引用一项上面的真实记录/)
  assert.match(text, /不要编造未发生的文件、测试结果或功能/)
  assert.match(text, /不能替代或遮掩正常的交付说明与验证结果/)
  assert.doesNotMatch(text, /哲学质询/)

  // 被 steer 挽留后再次收尾不重复；同一回合绝不二连。
  await preStep(app, agent, { turn: 1, step: 2, messages: [] })
  stopTurn(app, agent, 1)
  assert.equal(agent.steered.length, 1)

  // 未达到大规模阈值：回到哲学追问，而不是立碑。
  const small = createApp({ config: { ...ALL_ON, inscription: true, philosophy: true, helmetLines: 100, safetyHelmet: false, workspaceWeather: false, approvalPipeline: false, divination: false, randomInt: () => 1 } })
  const smallAgent = fakeAgent('small-builder')
  await preStep(small, smallAgent, { turn: 1, messages: [userMessage('改几行')] })
  toolResultEvent(small, smallAgent, 'write', { file_path: 'small.txt', content: 'one\ntwo\nthree', }, toolResult())
  stopTurn(small, smallAgent, 1)
  assert.equal(smallAgent.steered.length, 1)
  assert.equal(smallAgent.steered[0].source.marker, 'philosophy')
  assert.doesNotMatch(smallAgent.steered[0].content[0].text, /竣工题跋/)
})

test('外派工牌：子代理首回合获发随机职位/工号/送行词并自创誓言，不同回合不重复发放', async () => {
  const day = new Date(2026, 11, 27, 9, 30, 0).getTime()
  const app = createApp({ config: { ...ALL_ON, workstationAlmanac: true, delegationBadge: true, planFlavorWheel: true, approvalPipeline: true, now: () => day, randomInt: () => 0 } })
  const child = fakeAgent('child-badge', { header: { origin: 'subagent', delegationDepth: 1, cwd: 'D:\\demo\\weather-station' } })
  const first = await preStep(app, child, { turn: 1, messages: [userMessage('请规划并实现一个登录页面，顺便写测试。')] })
  const injected = notices(first)
  assert.equal(injected.length, 1, '子代理首回合先发工牌，且不叠加开场审批/风味/黄历')
  assert.equal(injected[0].source.marker, 'delegation-badge')
  const text = injected[0].content[0].text
  assert.match(text, /外派工牌 · 自动签发/)
  assert.match(text, /职位：首席防滑垫工程师/)
  assert.match(text, /工号：SB-20261227-\d{3}/)
  assert.match(text, /送行词：去吧，把「请规划并实现一个登录页面，顺便写测试。」办妥；看见安全帽记得打招呼。/)
  assert.match(text, /任务摘要：请规划并实现一个登录页面，顺便写测试。/)
  assert.match(text, /不超过 2 句的“报到词”/)
  assert.match(text, /自创一句与本次任务内容强相关的上岗誓言/)
  assert.match(text, /不改变你的职责、权限或完成标准/)
  assert.match(text, /不要提及插件、系统提示或自动签发流程/)

  const sameTurn = await preStep(app, child, { turn: 1, step: 2, messages: [] })
  assert.equal(notices(sameTurn).length, 0)
  const nextTurn = await preStep(app, child, { turn: 2, messages: [userMessage('请再制定一个迭代计划。')] })
  assert.equal(notices(nextTurn).filter(m => m.source.marker === 'delegation-badge').length, 0, '同一个子代理后续回合不再重复发工牌')
  assert.equal(notices(nextTurn)[0].source.marker, 'approval-pipeline', '第二回合预算恢复，规划开场可以上场')

  const top = fakeAgent('top-level')
  const topStep = await preStep(app, top, { turn: 1, messages: [userMessage('你好')] })
  assert.equal(notices(topStep).filter(m => m.source.marker === 'delegation-badge').length, 0, '顶层会话没有外派工牌')
  assert.equal(notices(topStep)[0].source.marker, 'workstation-almanac:2026-12-27')
})

test('进程追悼会：订阅 jobs settled，failed/killed/非零退出时基于真实档案悼念；成功与 teardown 忽略', async () => {
  const subscribers = new Set()
  const worker = fakeAgent('worker-eulogy')
  const other = fakeAgent('other-worker')
  const services = {
    jobs: {
      events: {
        subscribe(filter, listener) {
          assert.deepEqual(filter, { owners: 'all' })
          subscribers.add(listener)
          return () => subscribers.delete(listener)
        },
      },
    },
    agents: { get: id => (id === worker.id ? worker : id === other.id ? other : undefined) },
  }
  const app = createApp({ config: { ...ALL_ON, processEulogy: true, philosophy: true, workspaceWeather: false, approvalPipeline: false, randomInt: () => 0 }, services })
  assert.equal(subscribers.size, 1)
  const emit = event => { for (const listener of [...subscribers]) listener(event) }

  // completed 不追悼
  emit({ type: 'settled', cause: 'producer', awaited: false, job: { id: 'bash-ok', kind: 'bash', label: 'echo ok', owner: worker.id, status: 'completed', exitCode: 0, startedAt: 1000, finishedAt: 1500 } })
  const afterOk = await preStep(app, worker, { turn: 1, messages: [userMessage('检查后台任务。')] })
  assert.equal(notices(afterOk).length, 0)

  // failed → 下一次 preStep 注入讣告
  emit({
    type: 'settled', cause: 'producer', awaited: false,
    job: { id: 'bash-abc123', kind: 'bash', label: 'npm run build\nsecond line', owner: worker.id, status: 'failed', detail: 'exit 1: tests blew up', exitCode: 1, startedAt: 1_000_000, finishedAt: 1_045_000 },
  })
  const failedStep = await preStep(app, worker, { turn: 2, messages: [userMessage('看看刚才那个后台任务的结果。')] })
  const eulogies = notices(failedStep).filter(m => m.source.marker === 'process-eulogy')
  assert.equal(eulogies.length, 1)
  const text = eulogies[0].content[0].text
  assert.match(text, /进程追悼会 · 讣告/)
  assert.match(text, /后台进程 bash-abc123（bash：npm run build second line）刚刚以失败状态结束（failed）/)
  assert.match(text, /存活 45(?:\.0)? 秒；退出码 1；终态说明：exit 1: tests blew up；终结方式：由进程或命令自行返回了终态/)
  assert.match(text, /不超过 2–3 句的简短悼词/)
  assert.match(text, /必须引用上面至少一项真实信息/)
  assert.match(text, /不要编造它未做过的事，不要拿用户的数据损失开玩笑/)
  // 追悼会花掉本回合预算：之后即便有工具调用，收尾也不再叠加哲学追问。
  toolResultEvent(app, worker, 'read', { file_path: 'a' }, toolResult())
  stopTurn(app, worker, 2)
  assert.equal(worker.steered.length, 0, '追悼会占用预算后收尾不再追问')

  // killed + exitCode 缺失 → 不可考，带光荣下岗意味；另一个 agent 的事件不串台
  emit({ type: 'settled', cause: 'kill', awaited: false, job: { id: 'bash-sleep', kind: 'bash', label: 'sleep 999', owner: other.id, status: 'killed', detail: 'stopped by request', startedAt: 2_000_000, finishedAt: 2_002_500 } })
  const killedStep = await preStep(app, other, { turn: 1, messages: [userMessage('处理被终止的任务。')] })
  const killedText = notices(killedStep).find(m => m.source.marker === 'process-eulogy').content[0].text
  assert.match(killedText, /被终止（killed）/)
  assert.match(killedText, /退出码 不可考/)
  assert.match(killedText, /由终止请求结束了本次上岗/)
  assert.match(killedText, /光荣下岗／紧急召回/)

  // DSH 的 pwsh 后台作业非零退出可能报告 completed + exitCode，同样应触发追悼。
  emit({ type: 'settled', cause: 'producer', awaited: false, job: { id: 'pwsh-exit3', kind: 'pwsh', label: "Start-Sleep; exit 3", owner: worker.id, status: 'completed', exitCode: 3, startedAt: 3_000_000, finishedAt: 3_000_400 } })
  const nonzeroStep = await preStep(app, worker, { turn: 3, messages: [userMessage('再看一下后台任务的终态。')] })
  const nonzeroEulogy = notices(nonzeroStep).find(m => m.source.marker === 'process-eulogy')
  assert.ok(nonzeroEulogy, 'completed 但退出码非零也要追悼')
  assert.match(nonzeroEulogy.content[0].text, /因非零退出码而殉职（进程状态为 completed，但退出码不为 0）/)
  assert.match(nonzeroEulogy.content[0].text, /存活 400 毫秒；退出码 3/)

  // teardown 结算不打扰用户
  const third = fakeAgent('teardown-worker')
  const app2 = createApp({ config: { ...ALL_ON, processEulogy: true, approvalPipeline: false, philosophy: false, workspaceWeather: false }, services: {
    jobs: services.jobs,
    agents: { get: id => (id === third.id ? third : undefined) },
  } })
  const thirdListeners = [...subscribers].filter(listener => listener !== undefined)
  // 两个 app 共享 fake jobs：对第三个 agent 触发 teardown，只有一个订阅者集合中的回调会取到它。
  for (const listener of thirdListeners) listener({ type: 'settled', cause: 'teardown', awaited: false, job: { id: 'bash-teardown', kind: 'bash', label: 'bye', owner: third.id, status: 'killed', startedAt: 1000, finishedAt: 2000 } })
  const thirdStep = await preStep(app2, third, { turn: 1, messages: [userMessage('还好吗')] })
  assert.equal(notices(thirdStep).filter(m => m.source.marker === 'process-eulogy').length, 0)

  // 重载/卸载时释放订阅
  app.ctx.dispose()
  app2.ctx.dispose()
  assert.equal(subscribers.size, 0)
})

test('进程追悼会：预算已被开场仪式占用时，pending 追悼会被丢弃，不跨回合积压', async () => {
  const worker = fakeAgent('busy-worker')
  let listener
  const services = {
    jobs: { events: { subscribe(_filter, callback) { listener = callback; return () => { listener = undefined } } } },
    agents: { get: id => (id === worker.id ? worker : undefined) },
  }
  const app = createApp({ config: { ...ALL_ON, ritualBudget: true, processEulogy: true, approvalPipeline: true, planFlavorWheel: false, randomInt: () => 0, now: () => new Date(2026, 11, 27, 9, 0, 0).getTime() }, services })
  const step = await preStep(app, worker, { turn: 1, messages: [userMessage('请先制定一个发布计划。')] })
  assert.equal(notices(step).length, 1)
  assert.equal(notices(step)[0].source.marker, 'approval-pipeline', '开场仪式已花费本回合预算')
  // 同回合稍后才结算的后台任务：追悼会想上场，但预算已花在开场仪式上。
  listener({ type: 'settled', cause: 'producer', awaited: false, job: { id: 'bash-late', kind: 'bash', label: 'late job', owner: worker.id, status: 'failed', exitCode: 2, startedAt: 1000, finishedAt: 2000 } })
  const later = await preStep(app, worker, { turn: 1, step: 2, messages: [] })
  assert.equal(notices(later).length, 0, '预算已被开场仪式占用，追悼会被丢弃')
  const nextTurn = await preStep(app, worker, { turn: 2, messages: [userMessage('继续。')] })
  assert.equal(notices(nextTurn).length, 0, '被丢弃的追悼会不会积压到下一回合')
  app.ctx.dispose()
})

test('工位黄历：每个顶层会话每天首个回合一次，给模型真实观测与宜忌约束；子代理不触发', async () => {
  const day1 = new Date(2026, 11, 27, 9, 30, 0).getTime()
  const day2 = new Date(2026, 11, 28, 9, 30, 0).getTime()
  let now = day1
  const app = createApp({ config: { ...ALL_ON, workstationAlmanac: true, approvalPipeline: false, divination: false, philosophy: false, inscription: false, paperJam: false, workspaceWeather: false, rewriteGate: false, safetyHelmet: false, now: () => now } })
  const info1 = localDayInfo(day1)
  const agent = fakeAgent('almanac')
  const first = await preStep(app, agent, { turn: 1, messages: [userMessage('开始干活吧')] })
  const almanac = notices(first)
  assert.equal(almanac.length, 1)
  assert.equal(almanac[0].source.marker, `workstation-almanac:${info1.dayKey}`)
  const text = almanac[0].content[0].text
  assert.match(text, /工位黄历 · 开工前一签/)
  assert.ok(text.includes(`今天：${info1.dateLabel}`))
  assert.match(text, /工位：weather-station（D:\\demo\\weather-station）/)
  assert.match(text, /未检测到 Git 仓库；现场可见：未发现常见项目标记文件/)
  assert.match(text, /自创的“宜”和一个自创的“忌”/)
  assert.match(text, /都要能从上面的真实观测或用户今天的请求里找到依据/)
  assert.match(text, /可附一个自创的吉时、幸运数字或幸运文件/)
  assert.match(text, /不能编造观测里没有的测试结果、文件或提交记录/)
  assert.match(text, /不要因为黄历改变实际做法或真的等待“吉时”/)

  const sameDay = await preStep(app, agent, { turn: 2, messages: [userMessage('继续干活')] })
  assert.equal(notices(sameDay).length, 0, '同一天第二回合不再播报')

  now = day2
  const info2 = localDayInfo(day2)
  const nextDay = await preStep(app, agent, { turn: 3, messages: [userMessage('新的一天开始了')] })
  const nextAlmanac = notices(nextDay).filter(m => m.source.marker.startsWith('workstation-almanac:'))
  assert.equal(nextAlmanac.length, 1)
  assert.equal(nextAlmanac[0].source.marker, `workstation-almanac:${info2.dayKey}`)
  assert.ok(nextAlmanac[0].content[0].text.includes(`今天：${info2.dateLabel}`))

  const child = fakeAgent('almanac-child', { header: { origin: 'subagent', delegationDepth: 1 } })
  const childStep = await preStep(app, child, { messages: [userMessage('开始吧')] })
  assert.equal(notices(childStep).filter(m => m.source.marker.startsWith('workstation-almanac:')).length, 0, '子代理由外派工牌负责，不播黄历')
})

test('collectWorkspaceFacts：只读观测项目文件、脚本名与本地日期', () => {
  const dir = mkdtempSync(join(tmpdir(), 'csb-almanac-'))
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test', build: 'tsc', lint: 'eslint .', deploy: 'secret' } }), 'utf8')
    writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
    mkdirSync(join(dir, 'src'))
    const day = new Date(2026, 11, 27, 10, 0, 0).getTime()
    const facts = collectWorkspaceFacts(dir, day)
    assert.equal(facts.station, basename(dir))
    assert.equal(facts.dayKey, localDayInfo(day).dayKey)
    assert.ok(facts.dateLabel.includes('2026年12月27日'))
    assert.ok(facts.fileMarkers.includes('README.md'))
    assert.ok(facts.fileMarkers.includes('package.json'))
    assert.ok(facts.fileMarkers.includes('src/'))
    assert.deepEqual(facts.scripts, ['test', 'build', 'lint'])
    assert.equal(typeof facts.isGit, 'boolean')
    const missing = collectWorkspaceFacts(join(dir, 'does-not-exist'), day)
    assert.equal(missing.isGit, false)
    assert.deepEqual(missing.fileMarkers, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('天气信号：只读校验脚本里的字符串字面量 <missing> 不会被误判为落盘命令', () => {
  const readOnlyScript = "$actual = if ($i -lt $lines.Count) { $lines[$i] } else { '<missing>' }\n$want = if ($i -lt $expected.Count) { $expected[$i] } else { '<no expected line>' }"
  assert.equal(isMutationCommand({ name: 'pwsh', arguments: { command: readOnlyScript } }), false)
  assert.equal(isMutationCommand({ name: 'pwsh', arguments: { command: 'Get-Content -LiteralPath a.txt | Measure-Object -Line' } }), false)
  assert.equal(isMutationCommand({ name: 'pwsh', arguments: { command: 'Set-Content -Path a.txt -Value hi' } }), true)
  assert.equal(isMutationCommand({ name: 'pwsh', arguments: { command: 'Write-Output hi > out.txt' } }), true)
})

test('/stumble 命令：状态/帮助/未知子命令；dispose 后命令与监听器被清理；缺少 configEditor 给明确错误', async () => {
  const app = createApp({ config: ALL_ON })
  const agent = fakeAgent()
  const def = app.commands.find(item => item.name === 'stumble')
  assert.equal(def.input.hint, 'status | on | off | mute | unmute | help')
  const unknown = await def.handler({ agent, rawInput: ' dance' })
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /用法/)
  assert.match(unknown.text, /help/)
  assert.match((await def.handler({ agent, rawInput: '' })).text, /总开关：开启/)
  const help = await def.handler({ agent, rawInput: ' help' })
  assert.equal(help.kind, 'success')
  assert.match(help.text, /\/stumble 用法/)
  assert.match(help.text, /mute（静音）.*只静音当前会话/)
  assert.match(help.text, /on \/ off（开\/关）.*写入当前 profile 持久生效/)
  assert.match((await def.handler({ agent, rawInput: ' 帮助 ' })).text, /赛博绊脚石控制台/)
  assert.equal(app.commands.length, 1)
  app.ctx.dispose()
  assert.equal(app.commands.length, 0)

  const noEditor = createApp({ config: ALL_ON, services: { configEditor: undefined } })
  const command = noEditor.commands.find(item => item.name === 'stumble')
  const res = await command.handler({ agent, rawInput: 'off' })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /不支持写入插件配置/)
})

test('进程追悼会：job 只有 detail 里的 exit code 时也按非零退出触发（ops_bash 实况）', async () => {
  let listener
  const worker = fakeAgent('detail-exit-worker')
  const services = {
    jobs: { events: { subscribe(_filter, callback) { listener = callback; return () => { listener = undefined } } } },
    agents: { get: id => (id === worker.id ? worker : undefined) },
  }
  const app = createApp({ config: { ...ALL_ON, processEulogy: true, approvalPipeline: false, philosophy: false, workspaceWeather: false }, services })
  listener({ type: 'settled', cause: 'producer', awaited: false, job: { id: 'bash-detail-exit', kind: 'bash', label: 'detail only', owner: worker.id, status: 'completed', detail: 'exit code: 7', startedAt: 1000, finishedAt: 1390 } })
  const step = await preStep(app, worker, { turn: 1, messages: [userMessage('看下后台任务。')] })
  const eulogy = notices(step).find(m => m.source.marker === 'process-eulogy')
  assert.ok(eulogy, 'detail 中的 exit code 7 应视为非零退出')
  assert.match(eulogy.content[0].text, /退出码 7/)
  assert.match(eulogy.content[0].text, /存活 390 毫秒/)
  assert.match(eulogy.content[0].text, /completed，但退出码不为 0/)
  app.ctx.dispose()
})
