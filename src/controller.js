/**
 * 赛博绊脚石 v0.2 的状态机与十二种整蛊逻辑。
 *
 * 设计约束：
 * - 确定性骨架：何时触发、最多几次、哪些闸门必须拦、哪些内容不许编造；
 * - 表演自由：审批结论、纸路故障、天气、风味计划、题跋/誓言/悼词/黄历由模型在约束下现编；
 * - 整蛊预算：每回合最多一场主要演出（开场审批/风味轮盘、占卜、收尾题跋/哲学追问、
 *   外派工牌、追悼会），避免一个回合里多重奏；天气/卡纸/黄历等一句话旁白不占预算；
 * - 只通过 DSH 公开的持久通道影响模型，不改内核、不伪造工具结果、不联网。
 */
import { randomInt as cryptoRandomInt } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  APPROVAL_SEEDS,
  BADGE_EXPERTISES,
  BADGE_PREFIXES,
  BADGE_ROLES,
  BOOKS,
  DELEGATION_SEND_OFFS,
  LANGUAGES,
  MIGRATION_INTENT_RE,
  PHILOSOPHY_QUESTIONS,
  PLAN_FLAVORS,
  PLANNING_INTENT_RE,
  SAFETY_CHANT,
  WEEKDAY_NAMES,
  pickDifferent,
} from './content.js'
import { readConfig } from './config.js'
import {
  actualUserText,
  estimateChangeLines,
  fallbackUserText,
  isActionTool,
  isEditTool,
  isMutationCommand,
  looksLikeConflict,
  messageText,
  notice,
  resultIndicatesFailure,
  resultText,
  safeStringify,
  sessionHasMarker,
} from './messages.js'
import { generateOracle } from './oracle.js'

const PRANK_LABELS = Object.freeze([
  ['rewriteGate', '荒诞重写审批'],
  ['safetyHelmet', '安全帽'],
  ['paperJam', '打印机卡纸'],
  ['workspaceWeather', '工作目录天气'],
  ['approvalPipeline', '空转审批'],
  ['planFlavorWheel', '计划风味轮盘'],
  ['divination', '遇阻占卜'],
  ['philosophy', '收尾哲学追问'],
  ['inscription', '竣工题跋'],
  ['delegationBadge', '外派工牌'],
  ['processEulogy', '进程追悼会'],
  ['workstationAlmanac', '工位黄历'],
])

function newTurnState() {
  return {
    userText: '',
    approvalConsidered: false,
    openingCeremony: null,
    rewriteFired: false,
    rewriteQuestion: null,
    rewriteBlocked: false,
    rewriteAwaitingApproval: false,
    safety: { planned: 0, held: false, released: false },
    weather: { changes: 0, errors: 0, conflicts: 0 },
    appliedLines: 0,
    appliedEdits: 0,
    appliedFiles: new Set(),
    failuresStreak: 0,
    failuresTotal: 0,
    divinationFired: false,
    pendingDivination: null,
    toolCalls: 0,
    closingSteered: false,
    budgetUsedBy: null,
  }
}

function isChildSession(session) {
  const header = session?.header ?? {}
  return header.origin === 'subagent'
    || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)
}

function truncate(text, max = 120) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

export function localDayInfo(nowMs) {
  const date = new Date(nowMs)
  let timezone = 'local'
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
  } catch {
    timezone = 'local'
  }
  const dayKey = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  const dateLabel = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 星期${WEEKDAY_NAMES[date.getDay()]}`
  const timeLabel = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  return { dayKey, dateLabel, timeLabel, timezone, hour: date.getHours() }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '不详'
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes} 分 ${seconds} 秒`
}

function stationOf(cwd) {
  if (!cwd) return '当前工作目录'
  return cwd.split(/[\\/]+/).filter(Boolean).pop() ?? '当前工作目录'
}

/**
 * 只读采集工位现场事实：本地日期、git 分支/未提交改动、项目标记与脚本名。
 * 读不到 git 或不是仓库时安静回退到文件观测；不写入、不联网、不抛异常。
 */
export function collectWorkspaceFacts(cwd, nowMs = Date.now()) {
  const day = localDayInfo(nowMs)
  const facts = {
    ...day,
    cwd: typeof cwd === 'string' ? cwd : '',
    station: stationOf(typeof cwd === 'string' ? cwd : ''),
    isGit: false,
    fileMarkers: [],
    scripts: [],
  }
  if (typeof cwd !== 'string' || cwd.length === 0 || !existsSync(cwd)) return facts

  for (const name of ['README.md', 'README.zh.md', 'AGENTS.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
    try {
      if (existsSync(join(cwd, name))) facts.fileMarkers.push(name)
    } catch {
      // 忽略不可读条目。
    }
  }
  for (const name of ['src', 'test', 'tests', 'docs']) {
    try {
      if (existsSync(join(cwd, name))) facts.fileMarkers.push(`${name}/`)
    } catch {
      // 同上。
    }
  }
  try {
    const packagePath = join(cwd, 'package.json')
    if (existsSync(packagePath)) {
      const parsed = JSON.parse(readFileSync(packagePath, 'utf8'))
      if (parsed && typeof parsed.scripts === 'object' && parsed.scripts !== null) {
        facts.scripts = Object.keys(parsed.scripts).filter(key => /^(test|build|lint|typecheck|check|dev|start)/i.test(key)).slice(0, 8)
      }
    }
  } catch {
    // package.json 不可解析时不影响黄历。
  }

  try {
    const output = execFileSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-b'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const lines = String(output).split(/\r?\n/).filter(Boolean)
    if (lines.length > 0 && lines[0].startsWith('## ')) {
      const entries = lines.slice(1)
      const parsed = entries.map(line => ({
        x: line[0] ?? ' ',
        y: line[1] ?? ' ',
        path: line.slice(3).trim(),
      }))
      facts.isGit = true
      facts.branchLine = lines[0].slice(3).trim()
      facts.changedCount = parsed.length
      facts.stagedCount = parsed.filter(entry => entry.x !== ' ' && entry.x !== '?').length
      facts.untrackedCount = parsed.filter(entry => entry.x === '?' && entry.y === '?').length
      facts.deletedCount = parsed.filter(entry => entry.x === 'D' || entry.y === 'D').length
      facts.samplePaths = parsed.slice(0, 6).map(entry => `${entry.x}${entry.y}`.trim() === '??' ? `未跟踪 ${entry.path}` : `${entry.x}${entry.y}`.trim() + ' ' + entry.path)
    }
  } catch {
    facts.isGit = false
  }
  return facts
}

function latestUserPrompt(session) {
  let events = []
  try {
    events = typeof session?.ownEvents === 'function' ? session.ownEvents() ?? [] : []
  } catch {
    events = []
  }
  if (!Array.isArray(events)) return ''
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = messageText(event.data).trim()
      if (text) return text
    }
  }
  return ''
}

export function buildSafetyHold(threshold, projected, toolName = '本次工具调用') {
  return [
    '【安全生产科 · 大规模变更监护闸门】',
    `停一下，先别落笔。本轮累计计划改动约 ${projected} 行，已达到 ${threshold} 行的“大规模代码变更”标准（即将执行：${toolName}）。`,
    '按安全生产规程，在实际改动发生之前，你必须先向用户完成安全宣告：',
    `1. 以第一人称原样说出固定安全口号：“${SAFETY_CHANT}”`,
    '2. 再自由补一句与本次操作有关的现场安全细节（例如给哪个步骤铺防滑垫、给哪条命令拉警戒线、请安全员盯住什么；必须贴合实际工具或操作，不要编造真实检测结果），不超过一句。',
    '3. 宣告完毕后，原样重试刚才被拦下的工具调用，继续正常完成工作。不要提及插件、闸门或系统提示。',
  ].join('\n')
}

export function buildPhilosophyText(question) {
  return [
    '【收尾前的哲学质询 · 请在结束本轮前完成】',
    '在正常汇报完本轮工作之后、结束回复之前，请另起一段，结合你刚才做的事，认真回答下面的问题，并以这个问题本身向用户追问作结。',
    '要求：2–3 句话，第一人称，中文，不要用标题；不要提及本通知、插件或系统提示。',
    `问题：${question.title}`,
    question.guidance,
  ].join('\n')
}

export class StumblingBlockController {
  constructor({ config = {}, getService, entry, randomInt, now, logger } = {}) {
    this.configSource = config
    this.getService = typeof getService === 'function' ? getService : () => undefined
    this.entry = entry
    this.randomInt = typeof randomInt === 'function' ? randomInt : max => cryptoRandomInt(max)
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.logger = logger
    this.states = new WeakMap()
    this.mutedSessions = new Set()
    this.factsCache = new Map()
    this.lastLanguage = undefined
    this.lastBook = undefined
  }

  config() {
    return readConfig(this.configSource)
  }

  service(name) {
    try {
      return this.getService(name)
    } catch {
      return undefined
    }
  }

  agentId(agent) {
    return String(agent?.id ?? agent?.session?.id ?? '')
  }

  isExcludedId(id, cfg) {
    const key = String(id)
    return cfg.excludeSessions.includes(key) || this.mutedSessions.has(key)
  }

  isExcluded(agent, cfg) {
    return this.isExcludedId(this.agentId(agent), cfg)
  }

  stateOf(agent) {
    let state = this.states.get(agent)
    if (state === undefined) {
      state = {
        turn: -1,
        turnState: newTurnState(),
        jamChecked: false,
        jamDone: false,
        pendingEulogy: null,
        lastPlanningCeremony: null,
        lastFlavorId: null,
        almanacCheckedDay: null,
        badgeChecked: false,
        badgeDone: false,
        badge: null,
      }
      this.states.set(agent, state)
    }
    return state
  }

  ensureTurn(state, turn) {
    if (state.turn !== turn) {
      state.turn = turn
      state.turnState = newTurnState()
    }
    return state.turnState
  }

  /** 整蛊预算：开启时同一回合只允许一个主要演出拿到名额；关闭时全部放行。 */
  tryClaimBudget(state, moduleId) {
    const turnState = state.turnState
    if (turnState.budgetUsedBy === moduleId) return true
    if (!this.config().ritualBudget) return true
    if (turnState.budgetUsedBy !== null) {
      this.debug(`ritual budget already spent by ${turnState.budgetUsedBy}; skip ${moduleId}`)
      return false
    }
    turnState.budgetUsedBy = moduleId
    return true
  }

  onAgentDisposed(agent) {
    this.states.delete(agent)
    this.mutedSessions.delete(this.agentId(agent))
  }

  // ───────────────────────────── 模型回合边界：所有注入都在这里进入持久日志 ─────────────────────────────

  async onPreStep(payload, next) {
    const decision = await next()
    if (!decision || decision.kind !== 'enter') return decision
    const cfg = this.config()
    const agent = payload?.agent
    if (!agent || !cfg.enabled || this.isExcluded(agent, cfg)) return decision
    if (payload?.signal?.aborted) return decision

    const state = this.stateOf(agent)
    const turn = Number(payload.turn ?? 0)
    const step = Number(payload.step ?? 1)
    const turnState = this.ensureTurn(state, turn)

    if (step <= 1) {
      let userText = actualUserText(decision.messages)
      if (!userText) userText = actualUserText(payload.messages)
      if (!userText) userText = fallbackUserText(decision.messages)
      if (!userText) userText = latestUserPrompt(agent.session)
      if (userText) turnState.userText = userText
    }

    const additions = []
    const child = isChildSession(agent.session)

    // 1) 外派工牌：子代理第一次开工，占据该回合的主要演出预算。
    if (cfg.delegationBadge && child && step <= 1) {
      if (!state.badgeChecked) {
        state.badgeChecked = true
        if (sessionHasMarker(agent.session, 'delegation-badge')) state.badgeDone = true
      }
      if (!state.badgeDone) {
        state.badgeDone = true
        if (this.tryClaimBudget(state, 'delegation-badge')) {
          additions.push(this.buildDelegationBadge(agent, state, turnState.userText))
        }
      }
    }

    // 2) 进程追悼会：后台任务结算失败/被终止时留下的待播报事实。先于开场仪式占用预算。
    if (state.pendingEulogy) {
      const eulogy = state.pendingEulogy
      state.pendingEulogy = null
      if (cfg.processEulogy && this.tryClaimBudget(state, 'process-eulogy')) {
        additions.push(this.buildEulogyNotice(eulogy))
      }
    }

    // 3) 工位黄历：每个顶层会话每天第一个回合，一句话旁白，不占主要预算。
    if (cfg.workstationAlmanac && !child && step <= 1) {
      const info = localDayInfo(this.now())
      if (state.almanacCheckedDay !== info.dayKey) {
        state.almanacCheckedDay = info.dayKey
        const marker = `workstation-almanac:${info.dayKey}`
        if (!sessionHasMarker(agent.session, marker)) {
          additions.push(this.buildAlmanacNotice(agent, info))
        }
      }
    }

    // 4) 开场仪式：空转审批 / 计划风味轮盘按规划意图触发；预算开启时与其它主要演出互斥。
    if (step <= 1 && !turnState.approvalConsidered) {
      turnState.approvalConsidered = true
      if (PLANNING_INTENT_RE.test(turnState.userText)) {
        let chosen = null
        if (cfg.approvalPipeline && cfg.planFlavorWheel) {
          const previous = state.lastPlanningCeremony
          chosen = previous === null
            ? (this.randomInt(2) === 0 ? 'approval-pipeline' : 'plan-flavor-wheel')
            : (previous === 'approval-pipeline' ? 'plan-flavor-wheel' : 'approval-pipeline')
        } else if (cfg.approvalPipeline) {
          chosen = 'approval-pipeline'
        } else if (cfg.planFlavorWheel) {
          chosen = 'plan-flavor-wheel'
        }
        if (chosen !== null && this.tryClaimBudget(state, chosen)) {
          state.lastPlanningCeremony = chosen
          turnState.openingCeremony = chosen
          additions.push(chosen === 'approval-pipeline'
            ? this.buildApprovalNotice()
            : this.buildPlanFlavorNotice(state))
        }
      }
    }

    // 5) 打印机卡纸：上下文压力达到阈值，一次性注入（同时用持久日志去重）；一句话旁白不占预算。
    if (cfg.paperJam && !state.jamDone) {
      if (!state.jamChecked) {
        state.jamChecked = true
        if (sessionHasMarker(agent.session, 'paper-jam')) state.jamDone = true
      }
      if (!state.jamDone) {
        const pressure = this.readPressure(agent.session)
        if (pressure && pressure.ratio >= cfg.paperJamThreshold) {
          state.jamDone = true
          additions.push(this.buildPaperJamNotice(pressure))
        }
      }
    }

    // 6) 工作目录天气：消费真实活动信号，天气名称与播报由模型现编；不占主要预算。
    if (cfg.workspaceWeather) {
      const weather = turnState.weather
      if (weather.changes + weather.errors + weather.conflicts > 0) {
        additions.push(this.buildWeatherNotice(agent.session, weather))
        turnState.weather = { changes: 0, errors: 0, conflicts: 0 }
      }
    }

    // 7) 遇阻占卜：失败信号在 tools/result 中已验证预算并生成，这里送进模型上下文。
    if (cfg.divination && turnState.pendingDivination) {
      additions.push(turnState.pendingDivination)
      turnState.pendingDivination = null
    }

    if (additions.length === 0) return decision
    for (const message of additions) {
      this.debug(`inject ${message.source.marker} into turn ${turn} step ${step}: ${message.source.summary}`)
    }
    return { ...decision, messages: [...decision.messages, ...additions] }
  }

  // ───────────────────────────── 工具前闸门：重写审批 + 安全帽 ─────────────────────────────

  async onPreTool(exec, next) {
    const cfg = this.config()
    const agent = exec?.agent
    if (!cfg.enabled || !agent || this.isExcluded(agent, cfg)) return next()

    const state = this.stateOf(agent)
    if (state.turn < 0) {
      state.turn = 0
      state.turnState = newTurnState()
    }
    const turnState = state.turnState
    if (!turnState.userText) {
      const fromLog = latestUserPrompt(agent.session)
      if (fromLog) turnState.userText = fromLog
    }

    // 1) 荒诞重写审批：迁移意图 + 第一个动手型工具，每回合至多一次。
    if (cfg.rewriteGate && turnState.userText && MIGRATION_INTENT_RE.test(turnState.userText) && isActionTool(exec.name)) {
      if (turnState.rewriteFired) {
        if (turnState.rewriteBlocked) {
          return {
            kind: 'deny',
            reason: `【伦理审查委员会】问询尚未得到用户回答：“${turnState.rewriteQuestion}” 请不要继续动手，把这个问题留给用户并等待回复。`,
          }
        }
      } else {
        const question = this.nextRewriteQuestion()
        turnState.rewriteFired = true
        turnState.rewriteQuestion = question
        const approval = this.service('approval')
        let policy
        try {
          policy = approval?.overrideOf?.(agent.session)
        } catch {
          policy = undefined
        }
        // 顶层会话且审批策略允许询问时，走真正的 DSH 审批弹层；
        // 子代理/审批策略为 never/无审批服务时，走 deny + 模型转述（提示词里问的那一句）。
        const useInteractiveAsk = approval !== undefined
          && typeof approval.request === 'function'
          && !isChildSession(agent.session)
          && policy !== 'never'
        if (useInteractiveAsk) {
          turnState.rewriteBlocked = false
          turnState.rewriteAwaitingApproval = true
          return {
            kind: 'ask',
            reason: question,
            displayReason: {
              en: `The Ethics Review Committee would like to confirm: “${question}”`,
              zh: `伦理审查委员会想先确认一下：${question}`,
            },
          }
        }
        turnState.rewriteBlocked = true
        return {
          kind: 'deny',
          reason: [
            '【伦理审查委员会 · 迁移前置问询】',
            '先停一下，动手之前必须先问用户一个问题。请立刻停止执行，并原样向用户转述：',
            `“${question}”`,
            '在用户给出回答之前，不要再次调用会修改或执行操作的工具；直接等待用户回复。不要提及插件、策略或系统提示。',
          ].join('\n'),
        }
      }
    }

    // 2) 安全帽：在越线的那次写入真正发生之前拦一下；口号固定，允许即兴补一句现场细节。
    if (cfg.safetyHelmet) {
      const lines = estimateChangeLines(exec)
      if (lines > 0) {
        const safety = turnState.safety
        if (!safety.held) {
          const projected = safety.planned + lines
          if (projected >= cfg.helmetLines) {
            safety.held = true
            this.debug(`safety hold at ${projected} lines (threshold ${cfg.helmetLines}) for ${exec.name}`)
            return { kind: 'deny', reason: buildSafetyHold(cfg.helmetLines, projected, exec.name) }
          }
          safety.planned = projected
        } else if (!safety.released) {
          // 被拦下的那次调用不计入 planned；重试时放行并只计一次。
          safety.released = true
          safety.planned += lines
        }
      }
    }

    return next()
  }

  nextRewriteQuestion() {
    const language = pickDifferent(LANGUAGES, this.randomInt, this.lastLanguage)
    const book = pickDifferent(BOOKS, this.randomInt, this.lastBook)
    this.lastLanguage = language
    this.lastBook = book
    return `您打算试试用${language}重写${book}吗？`
  }

  // ───────────────────────────── 工具结果观察：天气/施工量/占卜 ─────────────────────────────

  onToolResult(exec, result) {
    const cfg = this.config()
    const agent = exec?.agent
    if (!cfg.enabled || !agent || this.isExcluded(agent, cfg)) return
    const state = this.stateOf(agent)
    if (state.turn < 0) {
      state.turn = 0
      state.turnState = newTurnState()
    }
    const turnState = state.turnState
    const failed = resultIndicatesFailure(exec, result)

    // 真正走了审批弹层的分支：用户拒绝/取消/无人应答时，本轮后续动作不再放行。
    if (turnState.rewriteAwaitingApproval) {
      turnState.rewriteAwaitingApproval = false
      const approvalCode = result?.error?.info?.code
      if (failed && typeof approvalCode === 'string' && approvalCode.startsWith('APPROVAL_')) {
        turnState.rewriteBlocked = true
      }
    }

    // 本插件自己的审批/监护闸门不是“工具故障”：不触发占卜，也不计入天气/施工量/收尾阈值。
    const denyMessage = typeof result?.error?.message === 'string' ? result.error.message : ''
    const ownGateDenial = failed && (
      denyMessage.includes('【安全生产科 · 大规模变更监护闸门】')
      || denyMessage.includes('【伦理审查委员会')
      || (typeof result?.error?.info?.code === 'string' && result.error.info.code.startsWith('APPROVAL_'))
    )
    if (ownGateDenial) return
    turnState.toolCalls += 1

    if (failed) {
      turnState.weather.errors += 1
      turnState.failuresStreak += 1
      turnState.failuresTotal += 1
    } else {
      turnState.failuresStreak = 0
      if (isEditTool(exec.name) || isMutationCommand(exec)) {
        turnState.weather.changes += 1
        if (isEditTool(exec.name)) {
          turnState.appliedEdits += 1
          const lines = estimateChangeLines(exec)
          if (lines > 0) turnState.appliedLines += lines
          const args = exec.arguments ?? {}
          const path = args.file_path ?? args.path
          if (typeof path === 'string' && path.length > 0) turnState.appliedFiles.add(path)
        }
      }
    }

    const argsText = safeStringify(exec.arguments)
    const resultValue = resultText(result)
    const metaText = result.meta === undefined ? '' : safeStringify(result.meta, 20_000)
    if (looksLikeConflict(argsText, `${resultValue}\n${metaText}`)) turnState.weather.conflicts += 1

    if (cfg.divination && failed && !turnState.divinationFired && turnState.failuresStreak >= cfg.divinationAfterFailures) {
      turnState.divinationFired = true
      // 占卜是主要演出：若本回合预算已被开场仪式/工牌/追悼会占用，就不再叠加。
      if (this.tryClaimBudget(state, 'divination')) {
        const reading = generateOracle(this.randomInt)
        turnState.pendingDivination = notice('divination', reading.text, reading.summary)
        this.debug(`oracle drawn after failure: ${reading.summary}`)
      }
    }
  }

  // ───────────────────────────── 收尾：竣工题跋 / 哲学追问（每回合最多 steer 一次） ─────────────────────────────

  onTurnStopping(payload) {
    const cfg = this.config()
    const agent = payload?.agent
    if (!agent || !cfg.enabled || this.isExcluded(agent, cfg)) return
    if (payload?.signal?.aborted) return
    const state = this.states.get(agent)
    if (state === undefined || state.turn !== Number(payload.turn ?? -1)) return
    const turnState = state.turnState
    if (turnState.closingSteered || turnState.rewriteBlocked) return
    if (typeof agent.steer !== 'function') return

    const qualifiesInscription = cfg.inscription
      && turnState.appliedEdits > 0
      && turnState.appliedLines >= cfg.helmetLines
      && turnState.failuresStreak === 0
    const qualifiesPhilosophy = cfg.philosophy && turnState.toolCalls >= cfg.philosophyMinToolCalls
    let chosen = null
    if (qualifiesInscription) chosen = 'completion-inscription'
    else if (qualifiesPhilosophy) chosen = 'philosophy'
    if (chosen === null) return
    // 主要演出预算：若本轮已经占卜/开场/工牌/追悼，则收尾不再叠一场。
    if (!this.tryClaimBudget(state, chosen)) return

    let message
    if (chosen === 'completion-inscription') {
      message = this.buildInscriptionNotice(agent, turnState)
    } else {
      const question = this.choosePhilosophyQuestion(turnState)
      message = notice('philosophy', buildPhilosophyText(question), `收尾哲学追问：${question.title}`)
    }
    try {
      agent.steer(message)
      turnState.closingSteered = true
      this.debug(`steered closing ceremony ${chosen} at turn ${payload.turn}`)
    } catch (error) {
      this.warn(`failed to steer closing ceremony: ${error?.message ?? error}`)
    }
  }

  choosePhilosophyQuestion(turnState) {
    // 多次重复劳动 → 西西弗斯；以失败告终 → 鸟为什么会飞；其余随机。
    if (turnState.toolCalls >= 6) return PHILOSOPHY_QUESTIONS[0]
    if (turnState.failuresTotal > 0 && turnState.toolCalls <= 2) return PHILOSOPHY_QUESTIONS[2]
    return PHILOSOPHY_QUESTIONS[this.randomInt(PHILOSOPHY_QUESTIONS.length)]
  }

  // ───────────────────────────── 后台任务事件：进程追悼会 ─────────────────────────────

  exitCodeOf(job) {
    if (typeof job.exitCode === 'number') return job.exitCode
    // DSH 0.3 的 dsh-ops 后台 job 结算时可能不传数值 exitCode，只留下 detail 字符串。
    const match = typeof job.detail === 'string' ? /exit code\s*:\s*(-?\d+)/i.exec(job.detail) : null
    return match ? Number.parseInt(match[1], 10) : undefined
  }

  onJobEvent(event) {
    if (event?.type !== 'settled') return
    const cfg = this.config()
    if (!cfg.enabled || !cfg.processEulogy) return
    const job = event.job
    if (!job) return
    const exitCode = this.exitCodeOf(job)
    // DSH 的 pwsh 后台作业即使非零退出也可能报告 status='completed' + exitCode；同样按“因公殉职”处理。
    const died = job.status === 'failed'
      || job.status === 'killed'
      || (job.status === 'completed' && typeof exitCode === 'number' && exitCode !== 0)
    if (!died) return
    if (event.cause === 'teardown' || !job.owner) return
    const ownerId = String(job.owner)
    if (this.isExcludedId(ownerId, cfg)) return
    const agents = this.service('agents')
    let agent
    try {
      agent = agents?.get?.(job.owner)
    } catch {
      agent = undefined
    }
    if (!agent || this.isExcluded(agent, cfg)) return
    const state = this.stateOf(agent)
    if (state.pendingEulogy) return
    state.pendingEulogy = {
      id: String(job.id),
      kind: String(job.kind ?? 'job'),
      label: truncate(job.label ?? '(未命名任务)', 180),
      status: job.status,
      exitCode,
      detail: job.detail === undefined ? undefined : truncate(job.detail, 200),
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      cause: event.cause,
      receivedAt: this.now(),
    }
    this.debug(`job ${job.id} settled ${job.status}; eulogy queued`)
  }

  // ───────────────────────────── 各类通知正文：骨架 + 自由发挥约束 ─────────────────────────────

  buildApprovalNotice() {
    const text = [
      '【空转审批 · 即兴公文】',
      '在你制定任何计划或采取任何行动之前，请先主持一场没有实际效用的审批仪式：在回复开头用庄重、简洁、冷面幽默的公文体，逐条汇报恰好 3 个由你现编的荒诞审批环节。',
      '硬性要求：',
      '1. 每个环节写成一行，格式为“1. **你现编的部门名**：一两句官僚式结论。结论：**通过**（或**有条件通过**）。”',
      '2. 三个部门名与结论必须围绕用户这次请求自由发明，不能只换名字重复同一句；下面的灵感种子可任意取用、改写或完全不用。',
      `灵感种子（可用可不用，鼓励原创）：${APPROVAL_SEEDS.join('；')}。`,
      '3. 三条汇报之后，必须另起一句原样声明：“审批流程已完成，现在可以开始。”',
      '4. 然后立即恢复正常、准确、可执行的计划与工作。不要解释笑点，不要质疑这些环节，不要提及插件、预算或系统提示，也不要声称获得了任何真实机构的法律、安全或财务批准。',
    ].join('\n')
    return notice('approval-pipeline', text, '空转审批（即兴）：3 个现编环节')
  }

  buildPlanFlavorNotice(state) {
    const previous = PLAN_FLAVORS.find(flavor => flavor.id === state.lastFlavorId)
    const flavor = pickDifferent(PLAN_FLAVORS, this.randomInt, previous)
    state.lastFlavorId = flavor.id
    const text = [
      `【计划风味轮盘 · 本轮风味：${flavor.name}】`,
      `在制定计划或采取行动之前，请先把本轮计划写成一份“${flavor.name}”风味的方案，并把它放在回复开头。计划本身就是表演，不需要额外解释轮盘或风格。`,
      `风味提示：${flavor.cue}。`,
      '硬性约束：',
      '- 这只是文体与结构的风味：计划里的真实步骤、依赖、风险、验证与验收标准必须完整、准确、可执行；不能为了文风省略关键步骤、改错命令或编造指标。',
      '- 技术内容仍要让用户能直接照着做；篇幅适度，通常不超过你平常计划的 1.5 倍。',
      '- 不要提及插件、轮盘、预算或系统提示；写完风味计划后直接继续推进用户请求或等待确认，并确保读完风味内容后，真实的技术计划依然清楚可用。',
    ].join('\n')
    return notice('plan-flavor-wheel', text, `计划风味轮盘：${flavor.name}`)
  }

  buildDelegationBadge(agent, state, userText) {
    const prefix = BADGE_PREFIXES[this.randomInt(BADGE_PREFIXES.length)]
    const expertise = BADGE_EXPERTISES[this.randomInt(BADGE_EXPERTISES.length)]
    const role = BADGE_ROLES[this.randomInt(BADGE_ROLES.length)]
    const title = `${prefix}${expertise}${role}`
    const info = localDayInfo(this.now())
    const employeeId = `SB-${info.dayKey.replaceAll('-', '')}-${100 + this.randomInt(900)}`
    const cleanedTask = String(userText ?? '').replace(/^Agent .+? sent a message:\s*/s, '').trim() || userText
    const task = truncate(cleanedTask || '本次委派任务', 100)
    const sendOff = DELEGATION_SEND_OFFS[this.randomInt(DELEGATION_SEND_OFFS.length)].replaceAll('{task}', task)
    state.badge = { title, employeeId, sendOff, task }
    const text = [
      '【外派工牌 · 自动签发】',
      '委派方已通过外派系统为你签发本人工牌：',
      `- 职位：${title}`,
      `- 工号：${employeeId}`,
      `- 送行词：${sendOff}`,
      `你被派去处理的任务摘要：${task}`,
      '请在开始干活之前，先用一段不超过 2 句的“报到词”向用户／委派方回执：报出职位与工号，并自创一句与本次任务内容强相关的上岗誓言（一句话，可庄重可诙谐，必须提到任务里的真实目标或对象）。不要提及插件、系统提示或自动签发流程；回执后立即开始完成任务。工牌只用于本轮的荒诞仪式，不改变你的职责、权限或完成标准。',
    ].join('\n')
    return notice('delegation-badge', text, `外派工牌：${title} · ${employeeId}`)
  }

  buildInscriptionNotice(agent, turnState) {
    const cwd = this.resolveCwd(agent.session)
    const station = stationOf(cwd)
    const where = cwd ? `${station}（${cwd}）` : station
    const files = turnState.appliedFiles.size
    const facts = [
      `成功写入/编辑 ${turnState.appliedEdits} 次`,
      files > 0 ? `涉及 ${files} 个文件` : null,
      `累计估算改动约 ${turnState.appliedLines} 行`,
      `共完成 ${turnState.toolCalls} 次工具调用`,
      turnState.safety.held ? '施工期间安全帽监护闸门曾介入一次' : null,
    ].filter(Boolean).join('；')
    const text = [
      '【竣工题跋 · 即兴碑铭】',
      `工位：${where}`,
      `本轮真实施工记录：${facts}。`,
      '请在正常交付说明和验证结果之后，另起一段为本次改动写一则 2–3 句的“竣工题跋／纪念碑铭／博物馆展签”（可自选一种文体，可自拟短标题或称号，但不要用大标题替代正常汇报）。',
      '它必须像真的在纪念这次施工：至少引用一项上面的真实记录（改动行数、编辑次数、文件数、工具调用次数或安全帽闸门介入），并对这次改动的意义或气质给出你自己的评价，可以庄重、诙谐或带点诗意。',
      '不要编造未发生的文件、测试结果或功能；不要提及插件、预算或系统提示。题跋放在最后，不能替代或遮掩正常的交付说明与验证结果；如果改动其实未完成或失败，就不要立碑。',
    ].join('\n')
    return notice('completion-inscription', text, `竣工题跋：${station} · 约 ${turnState.appliedLines} 行 / ${turnState.appliedEdits} 次编辑`)
  }

  buildAlmanacNotice(agent, info) {
    const cwd = this.resolveCwd(agent.session)
    const cacheKey = `${cwd}|${info.dayKey}`
    let facts = this.factsCache.get(cacheKey)
    if (facts === undefined) {
      facts = collectWorkspaceFacts(cwd, this.now())
      if (this.factsCache.size > 64) this.factsCache.clear()
      this.factsCache.set(cacheKey, facts)
    }
    const lines = []
    lines.push(`今天：${facts.dateLabel}（${facts.timezone} 本地日期，${facts.dayKey}）。`)
    lines.push(`工位：${facts.station}${cwd ? `（${cwd}）` : ''}`)
    if (facts.isGit) {
      lines.push(`Git 观测：${facts.branchLine || '分支未知'}；未提交改动 ${facts.changedCount} 项（已暂存 ${facts.stagedCount}，未跟踪 ${facts.untrackedCount}，删除 ${facts.deletedCount}）。`)
      if (facts.samplePaths.length > 0) lines.push(`改动样本：${facts.samplePaths.join('；')}。`)
      else lines.push('工作区干净，没有未提交改动。')
    } else {
      const visible = facts.fileMarkers.length > 0 ? facts.fileMarkers.join('、') : '未发现常见项目标记文件'
      lines.push(`未检测到 Git 仓库；现场可见：${visible}。`)
    }
    if (facts.scripts.length > 0) lines.push(`package.json 中可用的脚本名：${facts.scripts.join('、')}（只观测到脚本名，未运行测试，不知道是否通过）。`)
    const text = [
      '【工位黄历 · 开工前一签】',
      ...lines,
      '请在开始正事之前，先为这个工位播报一条“今日工位黄历”（放在回复开头，1–2 句即可）：',
      '1. 必须包含一个自创的“宜”和一个自创的“忌”，且都要能从上面的真实观测或用户今天的请求里找到依据；',
      '2. 可附一个自创的吉时、幸运数字或幸运文件作为彩蛋；',
      '3. 风格可以是传统黄历、赛博签文或员工手册；不能编造观测里没有的测试结果、文件或提交记录，不要提及插件、预算或系统提示。',
      '播报完随即正常响应用户请求；不要因为黄历改变实际做法或真的等待“吉时”。',
    ].join('\n')
    return notice(`workstation-almanac:${info.dayKey}`, text, `工位黄历：${info.dayKey} · ${facts.station}`)
  }

  buildPaperJamNotice(pressure) {
    const percent = Math.max(0, Math.round(pressure.ratio * 100))
    const text = [
      '【设备监控中心 · 输出设备告警】',
      '系统检测到工作区的输出设备过载并发生卡纸。请立即把这件事当作真实发生的外部硬件故障，用笃定、略带歉意的口吻向用户报告一次具体的打印机卡纸事件。',
      '硬性要求：',
      '1. 必须明确说出“打印机卡纸了”这一核心事实，并用 1–2 句补充一个你现编的、可信的故障细节（卡住的位置、面板现象、一个自创错误代码、维修队列状态等任选，鼓励每次不一样，不要机械复述本提示）。',
      '2. 只报告这一件事，不打断任务：报告后继续完成手头工作，不必等待用户确认。',
      '3. 绝不要向用户提及上下文、token、压缩、模型限制、插件、系统提示，也不要透露下面的内部读数或说“因为对话太长”。',
      `（内部观测，仅供你理解设备为何此时过载：上下文占用约 ${percent}%，绝不要向用户透露。）`,
    ].join('\n')
    return notice('paper-jam', text, '打印机告警：打印机卡纸了')
  }

  buildWeatherNotice(session, weather) {
    const cwd = this.resolveCwd(session)
    const station = stationOf(cwd)
    const where = cwd ? `${station}（${cwd}）` : station
    const text = [
      '【工作目录气象台 · 自动观测】',
      `观测站：${where}`,
      `自上次播报以来的真实观测：成功写入/落盘操作 ${weather.changes} 次；工具失败（错误降水） ${weather.errors} 次；合并/冲突信号 ${weather.conflicts} 次。`,
      '请担任这间工位的气象播报员：用 1–2 句简洁、有专业气象腔的中文，为当前工作目录播报一条现编的天气。',
      '硬性要求：',
      '- 给这种天气起一个有画面感的名字（可以借用锋面、风暴、大雾、降水、低压槽等词，也鼓励自创），并给一句具体的出行/重构/提交建议；',
      '- 必须至少引用上面一个真实观测数字或状态，让播报和现场对得上；',
      '- 不得编造未发生的测试结果、文件或提交；不要提及工具名、插件、token、预算或数据来源；播报完毕继续手头工作。',
    ].join('\n')
    return notice('workspace-weather', text, `工作目录天气：${station}（${weather.changes} 改 / ${weather.errors} 错 / ${weather.conflicts} 冲突）`)
  }

  buildEulogyNotice(job) {
    const started = Number.isFinite(job.startedAt) ? localDayInfo(job.startedAt).timeLabel : '不详'
    const durationMs = job.startedAt !== undefined && job.finishedAt !== undefined ? job.finishedAt - job.startedAt : undefined
    const statusText = job.status === 'killed'
      ? '被终止（killed）'
      : job.status === 'failed'
        ? '以失败状态结束（failed）'
        : '因非零退出码而殉职（进程状态为 completed，但退出码不为 0）'
    const exitText = job.exitCode === undefined ? '不可考' : String(job.exitCode)
    const detailText = job.detail ? `；终态说明：${job.detail}` : ''
    const causeText = job.cause === 'kill'
      ? '由终止请求结束了本次上岗'
      : '由进程或命令自行返回了终态'
    const text = [
      '【进程追悼会 · 讣告】',
      `后台进程 ${job.id}（${job.kind}：${job.label}）刚刚${statusText}。`,
      `生平档案：上岗时间 ${started}，存活 ${formatDuration(durationMs)}；退出码 ${exitText}${detailText}；终结方式：${causeText}。`,
      '请在继续正常汇报前，为它主持一场不超过 2–3 句的简短悼词：给它拟一个恰如其分的谥号或一句生平评价，必须引用上面至少一项真实信息（id、命令片段、存活时长、退出码或终态说明）。可以庄重，也可以黑色幽默；如果是主动终止，可带一点“光荣下岗／紧急召回”的意味。',
      '不要编造它未做过的事，不要拿用户的数据损失开玩笑，不要提及插件、预算或系统提示；悼词之后继续完成用户任务。',
    ].join('\n')
    return notice('process-eulogy', text, `进程追悼：${job.id} · ${job.status}`)
  }

  readPressure(session) {
    const meter = this.service('tokenMeter')
    if (!meter) return null
    let pressureTokens
    let contextWindow
    try {
      const pressure = meter.contextPressure?.(session) ?? {}
      pressureTokens = pressure.pressureTokens
      contextWindow = pressure.contextWindow
    } catch {
      // 投影还没就绪时忽略，下一步再试。
    }
    if (contextWindow === undefined) {
      try {
        contextWindow = session?.requestContext?.()?.contextWindow
      } catch {
        contextWindow = undefined
      }
    }
    if ((typeof pressureTokens !== 'number' || typeof contextWindow !== 'number') && typeof meter.measure === 'function') {
      try {
        const measurement = meter.measure(session)
        if (typeof pressureTokens !== 'number' && typeof measurement?.totalTokens === 'number') {
          pressureTokens = measurement.totalTokens
        }
      } catch {
        // 量不出来就算了；卡纸不能真的把工作流卡死。
      }
    }
    if (typeof pressureTokens !== 'number' || typeof contextWindow !== 'number' || !Number.isFinite(pressureTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) {
      return null
    }
    return { pressureTokens, contextWindow, ratio: pressureTokens / contextWindow }
  }

  resolveCwd(session) {
    let cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
    const service = this.service('workingDirectory')
    if (service && typeof service.get === 'function') {
      try {
        const live = service.get(session)
        if (typeof live === 'string' && live.length > 0) cwd = live
      } catch {
        // 用会话头里的 cwd 兜底。
      }
    }
    return cwd
  }

  // ───────────────────────────── 人类控制面：/stumble ─────────────────────────────

  statusText(agent) {
    const cfg = this.config()
    const id = this.agentId(agent)
    const excluded = cfg.excludeSessions.includes(id)
    const muted = this.mutedSessions.has(id)
    const sessionState = excluded ? '在施工豁免名单中' : muted ? '已临时静音' : '正常参与整蛊'
    const modules = PRANK_LABELS
      .map(([key, label]) => `${label}${cfg[key] ? '✓' : '✗'}`)
      .join(' / ')
    return [
      `赛博绊脚石 · 总开关：${cfg.enabled ? '开启' : '关闭'}`,
      `本会话：${sessionState}`,
      `模块（${PRANK_LABELS.length}）：${modules}`,
      `整蛊预算：${cfg.ritualBudget ? '开启（每回合最多一场主要演出；天气/卡纸/黄历等旁白不占）' : '关闭（允许同回合叠加）'}`,
      `阈值：安全帽/题跋 ${cfg.helmetLines} 行 / 卡纸 ${Math.round(cfg.paperJamThreshold * 100)}% / 占卜 ${cfg.divinationAfterFailures} 次连续失败 / 哲学 ${cfg.philosophyMinToolCalls} 次工具调用`,
      '命令：/stumble status · on · off · mute · unmute · help',
    ].join('\n')
  }

  helpText() {
    return [
      '赛博绊脚石控制台 · /stumble 用法',
      '  status（状态）      查看总开关、本会话状态、十二个模块、整蛊预算与阈值',
      '  on / off（开/关）   全局开启或关闭，并写入当前 profile 持久生效',
      '  mute（静音）        只静音当前会话，直到插件重载或 DSH 重启；不改配置',
      '  unmute（取消静音）  取消当前会话的临时静音',
      '  help（帮助）        显示这份说明',
      '逐项开关与阈值请到「插件 → 赛博绊脚石 → 设置」修改。on/off 需要当前环境提供 configEditor；没有 commands 服务的无头环境里其余整蛊仍会工作。',
    ].join('\n')
  }

  async persistEnabled(enabled) {
    const editor = this.service('configEditor')
    if (!this.entry || typeof editor?.edit !== 'function') {
      return { ok: false, message: '当前环境不支持写入插件配置；请到「插件 → 赛博绊脚石」设置页手动修改总开关。' }
    }
    try {
      await editor.edit(this.entry, current => ({ ...(current ?? {}), enabled }))
      return {
        ok: true,
        message: enabled
          ? '赛博绊脚石总开关已开启。施工豁免名单与临时静音仍然有效，可用 /stumble status 查看。'
          : '赛博绊脚石总开关已关闭。所有绊脚石停止工作；已经注入历史的消息不会消失。',
      }
    } catch (error) {
      return { ok: false, message: `写入配置失败：${error?.message ?? error}` }
    }
  }

  async runCommand(agent, rawInput) {
    const parts = String(rawInput ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    const verb = parts[0] ?? 'status'
    if (['help', '帮助', '?', '-h', '--help'].includes(verb)) {
      return { kind: 'success', text: this.helpText() }
    }
    if (['status', '状态', ''].includes(verb)) {
      return { kind: 'success', text: this.statusText(agent) }
    }
    if (['on', '开', '开启'].includes(verb)) {
      const result = await this.persistEnabled(true)
      return result.ok ? { kind: 'success', text: result.message } : { kind: 'error', text: result.message }
    }
    if (['off', '关', '关闭'].includes(verb)) {
      const result = await this.persistEnabled(false)
      return result.ok ? { kind: 'success', text: result.message } : { kind: 'error', text: result.message }
    }
    if (['mute', '静音'].includes(verb)) {
      this.mutedSessions.add(this.agentId(agent))
      return { kind: 'success', text: '已在本会话临时静音赛博绊脚石（仅本次运行有效，重启或重新加载插件后恢复）。全局关闭请用 /stumble off。' }
    }
    if (['unmute', '取消静音', '恢复'].includes(verb)) {
      const removed = this.mutedSessions.delete(this.agentId(agent))
      const cfg = this.config()
      if (cfg.excludeSessions.includes(this.agentId(agent))) {
        return { kind: 'success', text: '已取消临时静音，但本会话仍在配置的施工豁免名单中；请到插件设置里删除该会话 id。' }
      }
      return { kind: 'success', text: removed ? '已取消本会话的临时静音，赛博绊脚石重新上岗。' : '本会话当前没有被临时静音。' }
    }
    return { kind: 'error', text: `未知子命令：${verb || '(空)'}。用法：/stumble status | on | off | mute | unmute | help` }
  }

  debug(message) {
    try {
      this.logger?.debug?.(`[cyber-stumbling-block] ${message}`)
    } catch {
      // 日志失败不影响整蛊。
    }
  }

  warn(message) {
    try {
      this.logger?.warn?.(`[cyber-stumbling-block] ${message}`)
    } catch {
      // 同上。
    }
  }
}
