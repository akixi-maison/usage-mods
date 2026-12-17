import { atom, read, update } from 'claude-code'
import type {
  AgentInfo,
  AgentStatus,
  EngineInterface,
  Register,
  SessionMeasureInput,
  Timer,
  ToolCallInput,
  ToolCallResult,
  TurnCompleteInput,
} from 'claude-code'

import type { BackgroundKind, BackgroundTask, HelperAsk, Phase, RunningTool, Schedule, Trigger, Usage, Work } from '../types'

const IDLE_WORK: Work = { phase: 'idle', startedAt: 0, durationMs: 0, tools: 0, running: [], stopReason: '' }

const usage = atom({ plugin: 'usage-mods', key: 'usage' } as const, null)
const isCompacting = atom({ plugin: 'usage-mods', key: 'isCompacting' } as const, false)
const isTurnRunning = atom({ plugin: 'usage-mods', key: 'isTurnRunning' } as const, false)
const clockNow = atom({ plugin: 'usage-mods', key: 'now' } as const, 0)
const work = atom({ plugin: 'usage-mods', key: 'work' } as const, IDLE_WORK)
const beat = atom({ plugin: 'usage-mods', key: 'beat' } as const, false)
const helpers = atom({ plugin: 'usage-mods', key: 'helpers' } as const, [] as string[])
const helperTurns = atom({ plugin: 'usage-mods', key: 'helperTurns' } as const, [] as string[])
const helperAsks = atom({ plugin: 'usage-mods', key: 'helperAsks' } as const, [] as HelperAsk[])
const tasks = atom({ plugin: 'usage-mods', key: 'tasks' } as const, [] as BackgroundTask[])
const schedules = atom({ plugin: 'usage-mods', key: 'schedules' } as const, [] as Schedule[])

const LABELS: Record<string, string> = { five_hour: '5시간', seven_day: '7일', spend_limit: '한도' }

const toUsage = (m: Pick<SessionMeasureInput, 'context' | 'rateLimits' | 'cost'>): Usage => ({
  contextPercent: m.context.percent,
  limits: m.rateLimits.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt })),
  usd: m.cost?.usd,
})

/** The fill as a whole percent of `window`; the engine's own percent where either is missing. */
export const fillPercent = (tokens: number | undefined, window: number | undefined, fallback: number | undefined) =>
  tokens !== undefined && window !== undefined && window > 0 ? Math.round((tokens / window) * 100) : fallback

/**
 * The usage the band shows, its context meter over the window /context measures against: the engine's
 * own percent is over the model's window (1M), while auto-compact may work to a smaller one (400K since 2.1.334).
 */
const readUsage = async ($: EngineInterface, m: Pick<SessionMeasureInput, 'context' | 'rateLimits' | 'cost'>): Promise<Usage> => {
  // shortcut: a failed read falls back to the model-window percent, so /compact's before/after could mix bases; cache the last window if that shows up.
  const window = await $.session.usage({ breakdown: 'summary' }).then(u => u.context.breakdown?.rawMaxTokens, () => undefined)
  return { ...toUsage(m), contextPercent: fillPercent(m.context.tokens, window, m.context.percent) }
}

const BAR_WIDTH = 10

export type Meter = { key: string; label: string; percent: number }

export const meters = (u: Usage): Meter[] => [
  { key: 'context', label: '컨텍스트', percent: u.contextPercent ?? 0 },
  ...u.limits.map(l => ({ key: l.kind, label: LABELS[l.kind] ?? l.kind, percent: l.percentUsed })),
]

export const bar = (percent: number): string => {
  const filled = Math.round((Math.min(Math.max(percent, 0), 100) / 100) * BAR_WIDTH)
  return '█'.repeat(filled) + '░'.repeat(BAR_WIDTH - filled)
}

/** The theme's own colors for a meter, so the band follows the person's theme. */
export const meterColor = (percent: number): 'error' | 'warning' | 'success' =>
  percent >= 90 ? 'error' : percent >= 80 ? 'warning' : 'success'

// Off the terminal a bar is a picture: a rounded track and its fill, in CSS pixels. A picture cannot
// follow the theme, so the track is a see-through grey and the fills read on light and dark alike.
export const BAR_PX = { width: 96, height: 6 }
const BAR_FILL: Record<ReturnType<typeof meterColor>, string> = { success: '#2f9e57', warning: '#c27c0e', error: '#d93f3f' }

const barRects = (percent: number, color: ReturnType<typeof meterColor>): string => {
  const { width, height } = BAR_PX
  const p = Math.min(Math.max(percent, 0), 100)
  const filled = p === 0 ? 0 : Math.max((p / 100) * width, height)
  const rect = (w: number, paint: string) =>
    `<rect width="${Number(w.toFixed(1))}" height="${height}" rx="${height / 2}" ${paint}/>`
  return rect(width, 'fill="#808080" fill-opacity="0.25"') + (filled === 0 ? '' : rect(filled, `fill="${BAR_FILL[color]}"`))
}

/** The bar as SVG: the fill in proportion, clamped, never thinner than its own height once above 0. */
export const barSvg = (percent: number, color: ReturnType<typeof meterColor>): string => {
  const { width, height } = BAR_PX
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${barRects(percent, color)}</svg>`
}

// The 7-day bar carries one line that moves across it as the window runs out, so the fill can be read
// against the time. A workweek spends about a fifth a day, so green runs to 30% left (the last day's
// share and some room) and red starts at 10%.
export const weekColor = (percent: number): ReturnType<typeof meterColor> =>
  percent >= 90 ? 'error' : percent >= 70 ? 'warning' : 'success'

/** How far through the 7-day window it is, 0 to 1; null where the window's reset time is unknown. */
export const weekElapsed = (resetsAt: string | undefined, now: number): number | null =>
  resetsAt === undefined ? null : Math.min(Math.max(1 - (Date.parse(resetsAt) - now) / (7 * DAY), 0), 1)

// A workweek is five days of seven, so use is expected to run ahead of the calendar by 7/5. The line takes the
// color of how far the fill is past that plan: green to 10 points over, yellow to 25, then red.
export const WORKWEEK = 7 / 5
export const paceColor = (percent: number, elapsed: number): ReturnType<typeof meterColor> => {
  const over = percent - Math.min(elapsed * WORKWEEK, 1) * 100
  return over > 25 ? 'error' : over > 10 ? 'warning' : 'success'
}

// Taller than the bar so the line stands out above and below it, which also centers the bar on its label.
export const WEEK_PX = { width: BAR_PX.width, height: BAR_PX.height + 6 }

/** The 7-day bar as SVG: the bar, centered, with a line at how far through the window it is. */
export const weekSvg = (percent: number, color: ReturnType<typeof meterColor>, elapsed: number | null): string => {
  const { width, height } = WEEK_PX
  const x = elapsed === null ? 0 : Number(Math.min(Math.max(elapsed * width, 1), width - 1).toFixed(1))
  // A pale edge under the line keeps it readable where it crosses a fill of its own color.
  const line = (stroke: string, w: number, extra = '') => `<line x1="${x}" x2="${x}" y1="0" y2="${height}" stroke="${stroke}" stroke-width="${w}" stroke-linecap="round"${extra}/>`
  const marker = elapsed === null ? '' : line('#fff', 4, ' stroke-opacity="0.85"') + line(BAR_FILL[paceColor(percent, elapsed)], 2)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<g transform="translate(0 ${(height - BAR_PX.height) / 2})">${barRects(percent, color)}</g>${marker}</svg>`
  )
}

/** The 7-day bar in terminal glyphs, as the cells before, at and after how far through the window it is (the middle one a line). */
export const weekBar = (percent: number, elapsed: number | null): [string, string, string] => {
  const cells = [...bar(percent)]
  if (elapsed === null) {
    return [cells.join(''), '', '']
  }
  const at = Math.min(Math.floor(elapsed * BAR_WIDTH), BAR_WIDTH - 1)
  return [cells.slice(0, at).join(''), '│', cells.slice(at + 1).join('')]
}

const center = (text: string): string => {
  const pad = Math.max(BAR_WIDTH - text.length, 0)
  const left = Math.floor(pad / 2)
  return ' '.repeat(left) + text + ' '.repeat(pad - left)
}

/** `$.session.compact` refuses in a headless (SDK) session, which is how the desktop app runs Claude Code. */
export const isHeadlessRefusal = (message: string): boolean => /headless/i.test(message)

/**
 * Whether a refused compaction is sent as a /compact prompt instead: in a session with no person at
 * the prompt (the desktop app, an SDK host) whatever the reason, or when the refusal says headless.
 */
export const shouldSendCompact = (message: string, isInteractive: boolean): boolean =>
  !isInteractive || isHeadlessRefusal(message)

/**
 * Compaction runs between turns over a conversation the model has answered:
 * not while a turn runs, not while one is under way, and not before the live
 * window's first response (a fresh or just-compacted session has no fill yet).
 */
export const canCompact = (u: Usage, isWorking: boolean, compacting: boolean): boolean =>
  !isWorking && !compacting && (u.contextPercent ?? 0) > 0

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** `3일 0시간` from a day out, `2시간 13분` within one, `13분` within the hour. */
export const timeLeft = (resetsAt: string, now: number): string => timeLeftMs(Date.parse(resetsAt) - now)

/** The same words for a span of milliseconds. */
export const timeLeftMs = (span: number): string => {
  const ms = Math.max(0, span)
  const days = Math.floor(ms / DAY)
  const hours = Math.floor((ms % DAY) / HOUR)
  const minutes = Math.floor((ms % HOUR) / MINUTE)
  return days > 0 ? `${days}일 ${hours}시간` : hours > 0 ? `${hours}시간 ${minutes}분` : `${minutes}분`
}

/** `3일 0시간 남음`; null while the 7-day window has no reset time. */
export const weeklyReset = (u: Usage, now: number): string | null => {
  const resetsAt = u.limits.find(l => l.kind === 'seven_day')?.resetsAt
  return resetsAt === undefined ? null : `${timeLeft(resetsAt, now)} 남음`
}

/** `77%`: what a meter has not used yet. */
export const leftText = (percent: number): string => `${Math.min(Math.max(100 - percent, 0), 100)}%`

/** Whether the account has a subscription's 5-hour or 7-day limits, which are what bound its use. */
export const isSubscription = (u: Usage): boolean =>
  u.limits.some(l => l.kind === 'five_hour' || l.kind === 'seven_day')

/** `$0.50`, the session's cost at API prices; null on a subscription, which is not billed by it. */
export const costText = (u: Usage): string | null =>
  u.usd === undefined || isSubscription(u) ? null : `$${u.usd.toFixed(2)}`

export type Hover = { percent: string; reset?: string }

/** What hovering a meter shows: the percent, and when its window resets where it has a reset time. */
export const hoverParts = (u: Usage, m: Meter, now: number): Hover => {
  const resetsAt = u.limits.find(l => l.kind === m.key)?.resetsAt
  return { percent: `${m.percent}%`, reset: resetsAt === undefined ? undefined : `${timeLeft(resetsAt, now)} 후 초기화` }
}

/** The hover as one line, `23% · 2시간 13분 후 초기화`. */
export const hoverText = (u: Usage, m: Meter, now: number): string => {
  const { percent, reset } = hoverParts(u, m, now)
  return reset === undefined ? percent : `${percent} · ${reset}`
}

// Moves the clock the countdown reads, so the band redraws once a minute.
const tick = async ($: EngineInterface) => {
  const now = await $.clock.now()
  await update($, clockNow, () => now)
}

// --- Work status -------------------------------------------------------------------------------
// The rows above the meters: whether the main turn is at work, waits on the person, or has ended,
// and how many helpers (subagents) still work.

/** A permission prompt counts as waiting on the person this long; past it the call may well run. */
export const ASK_FRESH_MS = 30_000
/** An ended turn at least this long is announced: a notification, or a toast where none can be sent. */
export const ANNOUNCE_AFTER_MS = 30_000

type ToolWords = { label: string; needsMe?: boolean; detail?: (pick: (key: string) => string) => string }

const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path
const hostOf = (url: string) => url.replace(/^[a-z]+:\/\//i, '').split('/')[0] ?? url

const TOOL_WORDS: Record<string, ToolWords> = {
  Bash: { label: '명령 실행', detail: pick => pick('description') || pick('command') },
  PowerShell: { label: '명령 실행', detail: pick => pick('description') || pick('command') },
  Read: { label: '파일 읽기', detail: pick => fileName(pick('file_path')) },
  Edit: { label: '파일 고치기', detail: pick => fileName(pick('file_path')) },
  Write: { label: '파일 쓰기', detail: pick => fileName(pick('file_path')) },
  NotebookEdit: { label: '노트 파일 고치기', detail: pick => fileName(pick('notebook_path')) },
  Grep: { label: '내용 찾기', detail: pick => pick('pattern') },
  Glob: { label: '파일 찾기', detail: pick => pick('pattern') },
  WebFetch: { label: '웹 페이지 읽기', detail: pick => hostOf(pick('url')) },
  WebSearch: { label: '웹 검색', detail: pick => pick('query') },
  Agent: { label: '도우미에게 맡기기', detail: pick => pick('description') },
  Task: { label: '도우미에게 맡기기', detail: pick => pick('description') },
  Workflow: { label: '도우미 여러 명 돌리기' },
  Monitor: { label: '지켜보기 시작', detail: pick => pick('description') },
  TaskStop: { label: '백그라운드 작업 멈추기', detail: pick => pick('task_id') || pick('shell_id') },
  CronCreate: { label: '예약 만들기', detail: pick => promptWords(pick('prompt')) },
  CronDelete: { label: '예약 지우기', detail: pick => pick('id') },
  CronList: { label: '예약 확인' },
  ScheduleWakeup: { label: '다음 실행 예약', detail: pick => pick('reason') || promptWords(pick('prompt')) },
  Skill: { label: '스킬 불러오기', detail: pick => pick('skill') },
  ToolSearch: { label: '도구 찾기' },
  TodoWrite: { label: '할 일 정리' },
  AskUserQuestion: { label: '질문에 답해 주세요', needsMe: true },
  ExitPlanMode: { label: '계획을 확인해 주세요', needsMe: true },
}

/** Plain words for a tool call: what it does, and what it works on. */
export const describeTool = (tool: string, input: unknown): Pick<RunningTool, 'label' | 'detail' | 'needsMe'> => {
  const args = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  const pick = (key: string) => {
    const value = args[key]
    return typeof value === 'string' ? value : ''
  }
  const words = TOOL_WORDS[tool]
  const isBackground = (tool === 'Bash' || tool === 'PowerShell') && args['run_in_background'] === true
  const label = isBackground
    ? '백그라운드로 명령 실행'
    : tool === 'ScheduleWakeup' && args['stop'] === true
      ? '반복 멈추기'
      : words?.label ?? `도구 사용: ${/^mcp__.+?__(.+)$/.exec(tool)?.[1] ?? tool}`
  const detail = (words?.detail?.(pick) ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
  return { label, detail, needsMe: words?.needsMe === true }
}

/** `45초`, `1분 23초`, `1시간 2분`. */
export const elapsed = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}초`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 > 0 ? `${m}분 ${s % 60}초` : `${m}분`
  return m % 60 > 0 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${Math.floor(m / 60)}시간`
}

export type StatusTone = 'claude' | 'warning' | 'success' | 'error' | 'dim'
export type StatusRow = { text: string; tone: StatusTone; bold: boolean }
export type StatusInput = {
  work: Work
  isWorking: boolean
  now: number
  beat: boolean
  helpers: number
  helperAsks: readonly HelperAsk[]
  isViewingHelper: boolean
  /** Background commands, monitors and workflow runs still at work. */
  tasks?: readonly BackgroundTask[]
  /** Cron jobs and wakeups that will start a turn later. */
  schedules?: readonly Schedule[]
}

const what = (one: { label: string; detail: string }) => (one.detail ? `${one.label} — ${one.detail}` : one.label)

/** Background tasks the band keeps at most; the oldest go first. */
const MAX_TASKS = 50
/** A snapshot taken this soon after the mod recorded a task may not list it yet. */
export const SNAPSHOT_GRACE_MS = 2000

const KIND_WORDS: Record<BackgroundKind, string> = { shell: '명령', monitor: '모니터', workflow: '워크플로' }
const KIND_LABELS: Record<BackgroundKind, string> = { shell: '명령 실행', monitor: '지켜보기', workflow: '워크플로' }

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
const str = (value: unknown) => (typeof value === 'string' ? value : '')
/** One line, cut short, without the engine's `... [+N chars]` clipping mark. */
const clip = (text: string) => text.replace(/\.\.\. \[\+\d+ chars\]$/, '').replace(/\s+/g, ' ').trim().slice(0, 80)

/** The background task a settled call started, read from the tool's own record; null for any other call. */
export const taskFromCall = (tool: string, input: unknown, record: unknown, startedAt: number, now: number): BackgroundTask | null => {
  const r = asRecord(record)
  const { detail } = describeTool(tool, input)
  const base = { detail, startedAt, endsBy: 0, seenAt: now }
  if (tool === 'Bash' || tool === 'PowerShell') {
    // Run in the background from the start, by Ctrl+B or past its timeout: the record says which, the id is the same.
    const id = str(r['backgroundTaskId'])
    // One that ends with its caller's final response sends no notification: it is not left running.
    return id === '' || r['backgroundEndsWithFinalResponse'] === true ? null : { ...base, id, kind: 'shell', label: KIND_LABELS.shell }
  }
  if (tool === 'Monitor') {
    const id = str(r['taskId'])
    const timeoutMs = typeof r['timeoutMs'] === 'number' ? r['timeoutMs'] : 0
    const endsBy = r['persistent'] === true || timeoutMs <= 0 ? 0 : startedAt + timeoutMs
    return id === '' ? null : { ...base, id, kind: 'monitor', label: KIND_LABELS.monitor, endsBy }
  }
  if (tool === 'Workflow') {
    const id = str(r['taskId'])
    const isRemote = r['status'] === 'remote_launched' || r['taskType'] === 'remote_agent'
    const label = isRemote ? '원격 워크플로' : KIND_LABELS.workflow
    return id === '' ? null : { ...base, id, kind: 'workflow', label, detail: clip(str(r['workflowName'])) }
  }
  return null
}

/** The task a settled TaskStop stopped; null for any other call. */
export const stoppedTaskId = (tool: string, record: unknown): string | null =>
  tool === 'TaskStop' ? str(asRecord(record)['task_id']) || null : null

const ENDED = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'error'])

/**
 * Ids of the tasks a notification says have ended: each `<task-notification>` block's `<task-id>`
 * whose `<status>` is an ending one. A monitor's events carry none and end nothing.
 */
export const endedTaskIds = (text: string): string[] =>
  text
    .split('<task-notification>')
    .slice(1)
    .flatMap(block => {
      const id = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1]?.trim() ?? ''
      const status = /<status>([^<]+)<\/status>/.exec(block)?.[1]?.trim().toLowerCase() ?? ''
      return id !== '' && ENDED.has(status) ? [id] : []
    })

/** The in-flight background work a stop's snapshot lists (`background_tasks`), as much of it as the mod reads. */
export type TaskSnapshot = { id: string; type: string; description: string; command?: string; name?: string }

const SNAPSHOT_KINDS: Record<string, BackgroundKind> = { shell: 'shell', monitor: 'monitor', workflow: 'workflow' }

/**
 * The tracked tasks as a stop's snapshot leaves them: those it no longer lists are dropped (unless
 * recorded too recently for it), and the commands, monitors and workflows it lists that the mod did
 * not see start (a helper's, one from before a /clear) are added without a start time.
 *
 * The snapshot reports a command-run monitor as a 'shell': `kinds`, the kinds of ids the mod saw
 * started (a helper's included), says which it is.
 */
export const reconcileTasks = (
  tracked: readonly BackgroundTask[],
  snapshot: readonly TaskSnapshot[],
  at: number,
  kinds: ReadonlyMap<string, BackgroundKind> = new Map(),
): BackgroundTask[] => {
  const listed = new Set(snapshot.map(one => one.id))
  const kept = tracked
    .filter(task => listed.has(task.id) || at - task.seenAt < SNAPSHOT_GRACE_MS)
    .map(task => {
      // One first seen in a snapshot, before the mod learned its kind from its start: corrected now.
      const kind = task.startedAt === 0 ? kinds.get(task.id) : undefined
      return kind === undefined || kind === task.kind ? task : { ...task, kind, label: KIND_LABELS[kind] }
    })
  const known = new Set(kept.map(task => task.id))
  const added = snapshot.flatMap((one): BackgroundTask[] => {
    const kind = SNAPSHOT_KINDS[one.type] === undefined ? undefined : kinds.get(one.id) ?? SNAPSHOT_KINDS[one.type]
    if (kind === undefined || known.has(one.id)) return []
    const detail = clip(kind === 'workflow' ? one.name || one.description : one.description || one.command || '')
    return [{ id: one.id, kind, label: KIND_LABELS[kind], detail, startedAt: 0, endsBy: 0, seenAt: at }]
  })
  return [...kept, ...added].slice(-MAX_TASKS)
}

/** `12분째` once a minute has passed, by the minute: between turns the band redraws once a minute. */
export const runningFor = (ms: number): string => (ms < MINUTE ? '' : `${elapsed(Math.floor(ms / MINUTE) * MINUTE)}째`)

const taskNote = (task: BackgroundTask, now: number) =>
  task.kind === 'monitor' && task.endsBy > 0 && now >= task.endsBy ? '곧 끝나요' : task.startedAt > 0 ? runningFor(now - task.startedAt) : ''

/** `도우미 2명 · 명령 1개 · 모니터 1개`: what is still at work, kind by kind. */
export const backgroundParts = (helpers: number, list: readonly BackgroundTask[]): string[] => [
  ...(helpers > 0 ? [`도우미 ${helpers}명`] : []),
  ...(['shell', 'monitor', 'workflow'] as const).flatMap(kind => {
    const n = list.filter(task => task.kind === kind).length
    return n > 0 ? [`${KIND_WORDS[kind]} ${n}개`] : []
  }),
]

// The time goes ahead of the words, which are what a narrow band cuts.
const oneTask = (task: BackgroundTask, now: number) => {
  const note = taskNote(task, now)
  return `◌ 백그라운드${note ? ` (${note})` : ''}: ${what(task)}`
}

// --- Schedules ---

/** The sentinels /loop stores in place of a prompt; the prompt that fires is the loop's own text. */
const LOOP_SENTINEL = /^<<(autonomous-loop|loop\.md)(-dynamic)?>>$/

const isLoop = (prompt: string) => LOOP_SENTINEL.test(prompt.trim())

/** A stored prompt in a few words; a /loop's sentinel reads as the command. */
export const promptWords = (prompt: string): string => (isLoop(prompt) ? '/loop' : clip(prompt))

/** The cron job or wakeup a settled call stored; null for any other call, and for a wakeup's stop. */
export const scheduleFromCall = (tool: string, input: unknown, record: unknown, now: number): Schedule | null => {
  const r = asRecord(record)
  const args = asRecord(input)
  const prompt = str(args['prompt'])
  if (tool === 'CronCreate') {
    const id = str(r['id'])
    const nextAt = typeof r['nextFireAt'] === 'number' ? r['nextFireAt'] : 0
    const recurring = r['recurring'] !== false
    return id === '' ? null : { id, kind: 'cron', recurring, nextAt, detail: promptWords(prompt), prompt: clip(prompt), seenAt: now }
  }
  if (tool === 'ScheduleWakeup') {
    const at = typeof r['scheduledFor'] === 'number' ? r['scheduledFor'] : 0
    if (r['stopped'] === true || at <= 0) return null
    const detail = clip(str(args['reason'])) || promptWords(prompt)
    return { id: `wakeup@${at}`, kind: 'wakeup', recurring: false, nextAt: at, detail, prompt: clip(prompt), seenAt: now }
  }
  return null
}

/** The cron job a settled CronDelete removed; null for any other call. */
export const deletedScheduleId = (tool: string, record: unknown): string | null =>
  tool === 'CronDelete' ? str(asRecord(record)['id']) || null : null

/** Whether a settled call ended the /loop: its pending wakeups go, a recurring cron stays. */
export const stopsWakeups = (tool: string, record: unknown): boolean => tool === 'ScheduleWakeup' && asRecord(record)['stopped'] === true

/**
 * The schedules once a stored prompt fired: the one with that prompt, else the earliest one due
 * within the minute that could have fired with other words (a one-shot, or a /loop, whose stored
 * sentinel fires as the loop's text). A one-shot goes; a recurring one stays, its next run unknown.
 */
export const fireSchedule = (list: readonly Schedule[], text: string, now: number): Schedule[] => {
  const head = clip(text)
  const due = list
    .filter(one => (!one.recurring || isLoop(one.prompt)) && one.nextAt > 0 && one.nextAt <= now + MINUTE)
    .sort((a, b) => a.nextAt - b.nextAt)
  const fired = list.find(one => one.prompt !== '' && one.prompt === head) ?? due[0]
  if (fired === undefined) return [...list]
  return fired.recurring ? list.map(one => (one === fired ? { ...one, nextAt: 0 } : one)) : list.filter(one => one !== fired)
}

/** The cron jobs a stop's snapshot lists (`session_crons`). */
export type CronSnapshot = { id: string; schedule: string; recurring: boolean; prompt: string }

/**
 * The tracked schedules as a stop's snapshot leaves them: listed ones kept, a wakeup the mod named by
 * its time takes the id of the one-shot job with its prompt, missing ones dropped (unless recorded too
 * recently), and jobs it did not see made (a helper's, one from before a /clear) added without a time.
 */
export const reconcileSchedules = (tracked: readonly Schedule[], snapshot: readonly CronSnapshot[], at: number): Schedule[] => {
  const listed = new Map(snapshot.map(one => [one.id, one]))
  const claimed = new Set(tracked.map(one => one.id).filter(id => listed.has(id)))
  const kept = tracked.flatMap((one): Schedule[] => {
    const job = listed.get(one.id)
    // A past time stays: a job due while a turn ran fires right after it, and fireSchedule finds it
    // by that time. The rows stop showing a recurring job's time once it is a minute past (nextAtOf).
    if (job !== undefined) return [{ ...one, recurring: job.recurring }]
    if (one.kind === 'wakeup' && one.id.startsWith('wakeup@')) {
      const twin = snapshot.find(job => !job.recurring && !claimed.has(job.id) && clip(job.prompt) === one.prompt)
      if (twin !== undefined) {
        claimed.add(twin.id)
        return [{ ...one, id: twin.id }]
      }
    }
    return at - one.seenAt < SNAPSHOT_GRACE_MS ? [one] : []
  })
  const added = snapshot
    .filter(job => !claimed.has(job.id))
    .map((job): Schedule => ({
      id: job.id,
      kind: job.recurring ? 'cron' : 'wakeup',
      recurring: job.recurring,
      nextAt: 0,
      detail: promptWords(job.prompt),
      prompt: clip(job.prompt),
      seenAt: at,
    }))
  return [...kept, ...added].slice(-MAX_TASKS)
}

/** `4분 후`, `1시간 2분 후`; `곧` within the minute or past due; '' when not known. */
export const timeTo = (at: number, now: number): string => (at <= 0 ? '' : at - now < MINUTE ? '곧' : `${timeLeftMs(at - now)} 후`)

/** A schedule's next run as far as the band can tell: a recurring one a minute past its time has run unseen. */
const nextAtOf = (one: Schedule, now: number) => (one.recurring && one.nextAt > 0 && one.nextAt < now - MINUTE ? 0 : one.nextAt)

const nextRun = (list: readonly Schedule[], now: number) => {
  const known = list.map(one => nextAtOf(one, now)).filter(at => at > 0).sort((a, b) => a - b)[0]
  return known === undefined ? '' : timeTo(known, now)
}

/** `◷ 4분 후 실행 · 배포 상태 확인`, `◷ 예약 3개 · 다음은 곧 실행`; null with none. */
export const scheduleRow = (list: readonly Schedule[], now: number): StatusRow | null => {
  if (list.length === 0) return null
  if (list.length === 1) {
    const one = list[0]!
    const when = timeTo(nextAtOf(one, now), now)
    const head = when !== '' ? `${when} 실행` : one.recurring ? '반복 예약' : '예약'
    return { text: `◷ ${head}${one.detail ? ` · ${one.detail}` : ''}`, tone: 'dim', bold: false }
  }
  const next = nextRun(list, now)
  return { text: `◷ 예약 ${list.length}개${next === '' ? '' : ` · 다음은 ${next === '곧' ? '곧 실행' : next}`}`, tone: 'dim', bold: false }
}

/**
 * The one dim row of background work and schedules beside a turn at work, or below a helper's ask;
 * null with neither.
 */
export const backgroundNote = (list: readonly BackgroundTask[], planned: readonly Schedule[], now: number): StatusRow | null => {
  if (list.length === 0) return scheduleRow(planned, now)
  if (planned.length === 0 && list.length === 1) return { text: oneTask(list[0]!, now), tone: 'dim', bold: false }
  const next = nextRun(planned, now)
  const later = planned.length === 0 ? [] : [`예약 ${planned.length}개${next === '' ? '' : ` (${next === '곧' ? '곧 실행' : next})`}`]
  return { text: `◌ 백그라운드: ${[...backgroundParts(0, list), ...later].join(' · ')}`, tone: 'dim', bold: false }
}

/**
 * The row of what still works once the main turn has ended: helpers blink their dot, as before; a
 * command or monitor alone is dim, since only a process runs and Claude does not.
 */
export const backgroundRow = (helpers: number, asked: boolean, list: readonly BackgroundTask[], now: number, dot: string): StatusRow | null => {
  const asking = asked ? ' · 승인 요청이 떴었어요' : ''
  if (list.length === 0) {
    return helpers > 0 ? { text: `${dot} 백그라운드 도우미 ${helpers}명은 아직 일하는 중${asking}`, tone: 'claude', bold: false } : null
  }
  if (helpers === 0) {
    const text = list.length === 1 ? oneTask(list[0]!, now) : `◌ 백그라운드에서 아직 일하는 중 · ${backgroundParts(0, list).join(' · ')}`
    return { text, tone: 'dim', bold: false }
  }
  return { text: `${dot} 백그라운드에서 아직 일하는 중 · ${backgroundParts(helpers, list).join(' · ')}${asking}`, tone: 'claude', bold: false }
}

/** The local time of day as HH:MM. */
export const clockText = (ms: number): string => new Date(ms).toTimeString().slice(0, 5)

/** The first status row's right side: the time now, and when the prompt cache lapses (an hour after the last request),
 * dim until 10 minutes before it, yellow from then, red once it has. */
export const cacheNote = (w: Work, now: number): { time: string; expiry: string; tone: 'dim' | 'warning' | 'error' } => {
  const isOver = w.phase !== 'working' && w.phase !== 'idle' && w.startedAt > 0
  const lapse = (isOver ? w.startedAt + w.durationMs : now) + HOUR
  const left = lapse - now
  return {
    time: clockText(now),
    expiry: `cache 만료${left <= 0 ? '됨' : ''} ${clockText(lapse)}`,
    tone: left <= 0 ? 'error' : left <= 10 * MINUTE ? 'warning' : 'dim',
  }
}

/** The status rows, top first: none before the session's first turn. */
export const statusRows = (s: StatusInput): StatusRow[] => {
  const { work: w } = s
  const list = s.tasks ?? []
  const planned = s.schedules ?? []
  const dot = s.beat ? '●' : '○'
  const lead = s.isViewingHelper ? '메인 대화 · ' : ''
  const isFresh = (at: number) => s.now - at < ASK_FRESH_MS
  const ago = (at: number) => (s.now - at < 1000 ? '방금' : `${elapsed(s.now - at)} 전`)
  const helperAsk = s.helperAsks.filter(ask => isFresh(ask.at)).at(-1)

  if (s.isWorking || w.phase === 'working') {
    if (w.phase !== 'working') {
      // Loaded mid-turn: the engine says it works; the clock and the dot start with the next turn.
      return [{ text: `${lead}작업 중…`, tone: 'claude', bold: true }]
    }

    const needsMe = w.running.find(one => one.needsMe)
    if (needsMe !== undefined) {
      return [
        { text: `${lead}! 나를 기다리는 중 · ${elapsed(s.now - needsMe.startedAt)}째`, tone: 'warning', bold: true },
        { text: what(needsMe), tone: 'warning', bold: false },
      ]
    }

    // The prompt shows until the person answers, and an approved call runs on: the band cannot tell
    // the two apart, so its words hold for both.
    const asked = w.running.find(one => one.askedAt !== null && isFresh(one.askedAt))
    if (asked !== undefined || helperAsk !== undefined) {
      const [head, at, one] =
        asked !== undefined
          ? (['승인 요청이 떴어요', asked.askedAt ?? s.now, asked] as const)
          : (['도우미가 승인 요청을 띄웠어요', helperAsk!.at, helperAsk!] as const)
      return [
        { text: `${lead}! ${head} · ${ago(at)}`, tone: 'warning', bold: true },
        { text: `${what(one)} · 승인했다면 실행 중이에요`, tone: 'warning', bold: false },
      ]
    }

    const doing = w.trigger === 'task' ? '알림 받고 작업 중' : w.trigger === 'schedule' ? '예약 작업 중' : '작업 중'
    const head = [
      `${lead}${dot} ${doing}`,
      w.startedAt > 0 ? elapsed(s.now - w.startedAt) : '',
      w.tools > 0 ? `도구 ${w.tools}회` : '',
      s.helpers > 0 ? `도우미 ${s.helpers}명 일하는 중` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    const first = w.running[0]
    let line = '생각하거나 답을 쓰는 중…'
    if (first !== undefined) {
      // Notes go before the call's words, which are what a narrow band cuts.
      const notes = [
        s.now - first.startedAt >= 3000 ? `${elapsed(s.now - first.startedAt)}째` : '',
        first.askedAt !== null ? '승인 요청이 떴었어요' : '',
      ]
        .filter(Boolean)
        .join(', ')
      const more = w.running.length > 1 ? ` 외 ${w.running.length - 1}개` : ''
      line = `지금${notes ? ` (${notes})` : ''}: ${what(first)}${more}`
    }
    const note = backgroundNote(list, planned, s.now)
    return [
      { text: head, tone: 'claude', bold: true },
      { text: line, tone: 'dim', bold: false },
      ...(note === null ? [] : [note]),
    ]
  }

  const tools = w.tools > 0 ? ` · 도구 ${w.tools}회` : ''
  const rows: StatusRow[] = []
  if (w.phase === 'done') {
    rows.push({ text: `${lead}✓ 끝났어요 · ${elapsed(w.durationMs)} 걸림${tools} · 다음 지시를 기다려요`, tone: 'success', bold: true })
  } else if (w.phase === 'aborted') {
    rows.push({ text: `${lead}■ 중단했어요 · ${elapsed(w.durationMs)} 동안 작업함${tools}`, tone: 'warning', bold: true })
  } else if (w.phase === 'error') {
    // A full context, a usage limit or a network error all end here: the transcript says which.
    const text = w.stopReason === 'refusal' ? '✕ 요청을 거절했어요 · 다르게 말해 보세요' : '✕ 오류로 멈췄어요 · 대화에 뜬 안내를 확인해 주세요'
    rows.push({ text: `${lead}${text}`, tone: 'error', bold: true })
  }
  // At most two rows below the head: a fresh ask from a helper over one dim row of the rest, else
  // what still works in the background over what is scheduled.
  const below: Array<StatusRow | null> =
    helperAsk !== undefined
      ? [{ text: `! 도우미가 승인 요청을 띄웠어요 · ${ago(helperAsk.at)} · ${what(helperAsk)}`, tone: 'warning', bold: true }, backgroundNote(list, planned, s.now)]
      : [backgroundRow(s.helpers, s.helperAsks.length > 0, list, s.now, dot), scheduleRow(planned, s.now)]
  return [...rows, ...below.filter((row): row is StatusRow => row !== null)]
}

const BUSY: ReadonlySet<AgentStatus> = new Set(['pending', 'running', 'waiting'])

/** At work as the tasks list says; a teammate in a terminal pane of its own keeps its last word there, so it is left out. */
export const isBusyAgent = (agent: Pick<AgentInfo, 'id' | 'status' | 'teammateId'>): boolean =>
  BUSY.has(agent.status) && !(agent.teammateId !== undefined && agent.id === agent.teammateId)

const withId = (list: string[], id: string) => (list.includes(id) ? list : [...list, id])
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id))

// The status only feeds the band: work that fails must never fail the hook it rides on.
const quietly = (task: Promise<unknown>) => task.then(() => undefined, () => undefined)

// The module's own, so a reload cancels it with the old environment; session.start starts it again.
let workTicker: Timer | undefined
let isWorkTicking = false

const stopWorkTicker = () => {
  workTicker?.cancel()
  workTicker = undefined
}

// Once a second while the main turn or a helper works: moves the clock and the dot, recounts the
// helpers, and lets go of their stale asks. Stops once nothing works; the next turn starts it again.
const workTick = async ($: EngineInterface) => {
  if (isWorkTicking) return
  isWorkTicking = true
  try {
    const [w, known] = await Promise.all([read($, work), read($, helpers)])
    if (w.phase !== 'working' && known.length === 0) {
      stopWorkTicker()
      return
    }
    const listed = (await $.agent.list()).filter(isBusyAgent).map(agent => agent.id)
    const busy = [...new Set([...listed, ...(await read($, helperTurns))])]
    if (!sameIds(busy, known)) await update($, helpers, () => busy)
    await update($, helperAsks, list => (list.every(ask => busy.includes(ask.agentId)) ? list : list.filter(ask => busy.includes(ask.agentId))))
    const at = await $.clock.now()
    await update($, clockNow, () => at)
    await update($, beat, on => !on)
  } catch {
    // The next tick tries again.
  } finally {
    isWorkTicking = false
  }
}

const startWorkTicker = ($: EngineInterface) => {
  workTicker ??= $.clock.every(1000, () => void workTick($))
}

// What started the turn about to start, between the prompt's submission and the turn's start; the
// module's own, so a reload mid-way only loses the words.
let pendingTrigger: Trigger = ''

/** The trigger for a prompt that opens a turn of its own (none while one runs): a notification or a stored prompt. */
export const triggerOf = (kind: string, turnId: string | undefined): Trigger =>
  turnId !== undefined ? '' : kind === 'task-notification' ? 'task' : kind === 'scheduled-trigger' ? 'schedule' : ''

const takeTrigger = (): Trigger => {
  const trigger = pendingTrigger
  pendingTrigger = ''
  return trigger
}

const startMainTurn = async ($: EngineInterface, trigger: Trigger) => {
  const at = await $.clock.now()
  await update($, clockNow, () => at)
  await update($, work, () => ({ ...IDLE_WORK, phase: 'working', startedAt: at, trigger }))
  startWorkTicker($)
}

const startHelperTurn = async ($: EngineInterface, agentId: string) => {
  await update($, helperTurns, list => withId(list, agentId))
  await update($, helpers, list => withId(list, agentId))
  startWorkTicker($)
}

// A helper's turn can end while it still waits on background work of its own: the tasks list keeps
// it busy, and it stays counted (and the ticker running) until the list lets go of it.
const endHelperTurn = async ($: EngineInterface, agentId: string) => {
  await update($, helperTurns, list => list.filter(id => id !== agentId))
  await update($, helperAsks, list => list.filter(ask => ask.agentId !== agentId))
  const isStillBusy = await $.agent.list().then(
    list => list.some(agent => agent.id === agentId && isBusyAgent(agent)),
    () => false,
  )
  if (!isStillBusy) {
    await update($, helpers, list => list.filter(id => id !== agentId))
  }
}

// Waits a moment first: a turn that starts right away (a queued prompt) makes the news stale.
const announceEnd = async ($: EngineInterface, text: string) => {
  if ((await read($, work)).phase === 'working') return
  const [waiting, left] = await Promise.all([read($, helpers).then(list => list.length), read($, tasks)])
  const full =
    left.length > 0
      ? `${text} · 백그라운드에서 아직 일하는 중 (${backgroundParts(waiting, left).join(', ')})`
      : waiting > 0
        ? `${text} · 도우미 ${waiting}명은 아직 일하는 중`
        : text
  // The desktop app has no terminal to notify through (`no-surface`), and a bell shows no words.
  const sent = await $.ui.notify(full, { title: 'Claude Code' }).catch(() => undefined)
  if (sent === undefined || !sent.isSent || sent.channel === 'terminal_bell') {
    $.ui.toast(full, { timeoutMs: 10_000 })
  }
}

const endMainTurn = async ($: EngineInterface, e: TurnCompleteInput) => {
  const phase: Phase = e.reason === 'answer' ? 'done' : e.reason === 'aborted' ? 'aborted' : 'error'
  const stopReason: Work['stopReason'] = e.reason === 'refusal' ? 'refusal' : e.reason === 'error' ? 'error' : ''
  const { trigger } = await read($, work)
  await update($, work, w => ({ ...w, phase, durationMs: e.durationMs, running: [], stopReason }))
  // A schedule's turns come every few minutes on their own: none is announced.
  if (phase !== 'aborted' && e.durationMs >= ANNOUNCE_AFTER_MS && trigger !== 'schedule') {
    const text = phase === 'done' ? `작업이 끝났어요 (${elapsed(e.durationMs)} 걸림)` : '작업이 멈췄어요'
    $.clock.after(2000, () => void announceEnd($, text))
  }
}

const openCall = async ($: EngineInterface, e: ToolCallInput): Promise<Pick<RunningTool, 'id' | 'startedAt'>> => {
  const startedAt = await $.clock.now()
  const tool = String(e.tool)
  const call: RunningTool = {
    id: e.tool_use_id ?? `${tool}@${startedAt}`,
    tool,
    ...describeTool(tool, e),
    startedAt,
    askedAt: null,
  }
  await update($, work, w => (w.phase === 'working' ? { ...w, tools: w.tools + 1, running: [...w.running, call] } : w))
  return { id: call.id, startedAt }
}

const closeCall = async ($: EngineInterface, id: string) => {
  await update($, work, w => ({ ...w, running: w.running.filter(one => one.id !== id) }))
}

const dropTasks = async ($: EngineInterface, ids: readonly string[]) => {
  if (ids.length > 0) await update($, tasks, list => (list.some(task => ids.includes(task.id)) ? list.filter(task => !ids.includes(task.id)) : list))
}

// The module's own, as the work ticker is: a reload drops it, and session.start arms it again.
let scheduleTimer: Timer | undefined

// Redraws the moment the nearest schedule turns `곧`, which the minute clock may miss by most of a minute.
// A wait past about 24.9 days does not fit the host's timer, which fires it at once: it wakes within
// the hour at most and looks again.
const armScheduleClock = async ($: EngineInterface) => {
  scheduleTimer?.cancel()
  scheduleTimer = undefined
  const [list, now] = await Promise.all([read($, schedules), $.clock.now()])
  // Another call may have armed one meanwhile.
  scheduleTimer?.cancel()
  scheduleTimer = undefined
  const turns = list.map(one => one.nextAt - MINUTE).filter(at => at >= now)
  if (turns.length > 0) {
    const wait = Math.min(Math.min(...turns) - now + 1, HOUR)
    scheduleTimer = $.clock.after(wait, () => void tick($).then(() => armScheduleClock($)))
  }
}

const changeSchedules = async ($: EngineInterface, change: (list: Schedule[]) => Schedule[]) => {
  await update($, schedules, change)
  await armScheduleClock($)
}

// A call that stores, deletes or ends a schedule; false for any other.
const noteSchedule = async ($: EngineInterface, tool: string, input: unknown, record: unknown, now: number): Promise<boolean> => {
  const deleted = deletedScheduleId(tool, record)
  if (deleted !== null) {
    await changeSchedules($, list => list.filter(one => one.id !== deleted))
    return true
  }
  if (stopsWakeups(tool, record)) {
    await changeSchedules($, list => list.filter(one => one.kind !== 'wakeup'))
    return true
  }
  const planned = scheduleFromCall(tool, input, record, now)
  if (planned === null) return false
  await changeSchedules($, list => [...list.filter(one => one.id !== planned.id), planned].slice(-MAX_TASKS))
  return true
}

// The kinds of background tasks the mod saw start, whichever loop started them, for reading a
// stop's snapshot; the module's own, so a reload forgets them and a monitor reads as a command.
const taskKinds = new Map<string, BackgroundKind>()
const TASK_KINDS_KEPT = 100

const rememberKind = (task: BackgroundTask) => {
  taskKinds.delete(task.id)
  taskKinds.set(task.id, task.kind)
  for (const id of taskKinds.keys()) {
    if (taskKinds.size <= TASK_KINDS_KEPT) break
    taskKinds.delete(id)
  }
}

// A settled call may have left work in the background, stopped some, or stored a schedule: its record says which.
const noteCall = async ($: EngineInterface, e: ToolCallInput, result: ToolCallResult, startedAt: number | undefined) => {
  if (result.deny !== undefined || result.isError === true) return
  const tool = String(e.tool)
  const now = await $.clock.now()
  // Schedules are the session's, whichever loop stored them.
  if (await noteSchedule($, tool, e, result.result, now)) return
  const stopped = stoppedTaskId(tool, result.result)
  if (stopped !== null) return dropTasks($, [stopped])
  const task = taskFromCall(tool, e, result.result, startedAt ?? now, now)
  if (task === null) return
  rememberKind(task)
  // A helper's background work is the helper's: its notification goes to the helper, so it shows from a stop's snapshot.
  if (e.agentId === undefined) await update($, tasks, list => [...list.filter(one => one.id !== task.id), task].slice(-MAX_TASKS))
}

// A stored prompt fired: its schedule has run.
const fireStored = async ($: EngineInterface, text: string) => {
  const now = await $.clock.now()
  await changeSchedules($, list => fireSchedule(list, text, now))
}

// The main loop stopped and listed what is still in flight and scheduled: the source of truth for
// what ended, expired or was made unseen. A field the engine left out changes nothing.
const applySnapshot = async ($: EngineInterface, snapshot: readonly TaskSnapshot[] | undefined, crons: readonly CronSnapshot[] | undefined) => {
  const at = await $.clock.now()
  if (snapshot !== undefined) await update($, tasks, list => reconcileTasks(list, snapshot, at, taskKinds))
  if (crons !== undefined) await changeSchedules($, list => reconcileSchedules(list, crons, at))
}

// A prompt the person must answer: the main loop's call it belongs to, or a helper's ask.
const markAsked = async ($: EngineInterface, agentId: string | undefined, tool: string, input: unknown) => {
  const at = await $.clock.now()
  const { label, detail } = describeTool(tool, input)
  if (agentId !== undefined) {
    await update($, helperAsks, list => [...list, { agentId, tool, label, detail, at }].slice(-20))
    return
  }
  await update($, work, w => {
    const open = w.running.filter(one => one.askedAt === null && one.tool === tool)
    const target = open.find(one => one.detail === detail) ?? open[0]
    return target === undefined
      ? w
      : { ...w, running: w.running.map(one => (one.id === target.id ? { ...one, askedAt: at } : one)) }
  })
}

// The prompt carries no call id, so a settled call lets go of the one ask with its own words: a
// helper's other call of the same tool may still be asking.
const dropHelperAsk = async ($: EngineInterface, agentId: string, tool: string, input: unknown) => {
  const { detail } = describeTool(tool, input)
  await update($, helperAsks, list => {
    const index = list.findIndex(ask => ask.agentId === agentId && ask.tool === tool && ask.detail === detail)
    return index === -1 ? list : [...list.slice(0, index), ...list.slice(index + 1)]
  })
}

const resetWork = async ($: EngineInterface) => {
  stopWorkTicker()
  await update($, work, () => IDLE_WORK)
  await update($, helpers, () => [])
  await update($, helperTurns, () => [])
  await update($, helperAsks, () => [])
  // What still runs, or is still scheduled, comes back with the next stop's snapshot.
  await update($, tasks, () => [])
  await update($, schedules, () => [])
  scheduleTimer?.cancel()
  scheduleTimer = undefined
  pendingTrigger = ''
}

// After a reload mid-turn the stored status stands, and its ticker starts again.
const resumeWork = async ($: EngineInterface) => {
  const [w, known] = await Promise.all([read($, work), read($, helpers)])
  if (w.phase === 'working' || known.length > 0) startWorkTicker($)
}
// --- end of work status ------------------------------------------------------------------------

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// --- Compaction trace (temporary) -------------------------------------------------------------
// Kept while checking that the compact button really compacts in the desktop app, where the
// debug log is out of reach: each step is also appended to ~/.claude/usage-mods-compact.log.
// Remove this block and the trace() calls once compaction is confirmed.

export const LOG_FILE = '.claude/usage-mods-compact.log'
const LOG_LIMIT = 300

export const logLine = (time: number, session: string, text: string): string =>
  `${new Date(time).toISOString()} [${session.slice(0, 8)}] ${text}`

/** The log's text with `line` added, keeping the newest `limit` lines. */
export const appendLine = (text: string, line: string, limit = LOG_LIMIT): string =>
  [...text.split('\n').filter(l => l !== ''), line].slice(-limit).join('\n') + '\n'

/** A prompt as the trace names it: `/compact` itself, otherwise only its length. */
export const describePrompt = (text: string): string =>
  text.trim() === '/compact' ? '/compact' : `prompt of ${text.length} chars`

// One write at a time, so one session's lines keep their order; every session shares the file.
let traceQueue: Promise<void> = Promise.resolve()

const writeTrace = async ($: EngineInterface, text: string) => {
  const home = await $.env.get('HOME')
  if (home === undefined || home === '') {
    return
  }
  const path = `${home}/${LOG_FILE}`
  const [now, session, before] = await Promise.all([
    $.clock.now(),
    $.session.id().catch(() => '?'),
    $.fs.read(path).catch(() => ''),
  ])
  await $.fs.write(path, appendLine(before, logLine(now, session, text)))
}

const trace = ($: EngineInterface, text: string) => {
  $.ui.log(`usage-mods: ${text}`, { to: 'debug' })
  traceQueue = traceQueue.then(() => writeTrace($, text)).catch(() => {})
}

// The band's isWorking as last drawn, for the trace to set beside the plugin's own turn tracking.
let lastIsWorking: boolean | undefined
// --- end of compaction trace -------------------------------------------------------------------

export const QUESTION = '압축하시겠습니까?'
export const YES = '예'
export const NO = '아니오'

/** What pressing the button says while it is off. */
export const OFF_HINT = '답변이 끝나면 압축할 수 있어요'
export const COMPACTING_HINT = '압축하는 중이에요'

/** How long the /compact the band ran may wait for its compaction before the band lets go. */
export const QUEUE_TIMEOUT = 10 * MINUTE

// Dismissing the dialog counts as 아니오.
const confirmCompact = async ($: EngineInterface): Promise<boolean> => {
  try {
    return (await $.ui.ask(QUESTION, { header: '압축', options: [YES, NO] })) === YES
  } catch {
    return false
  }
}

// One compaction at a time across redraws and repeated presses; the module's own, so a reload clears it.
let isBusy = false

// Whether a person is at the prompt, as session.start said: false in the desktop app.
let isInteractive = true

// A /compact the band sent, waiting for the compaction it asked for; `timer` lets go of it.
let waiting: { timer: Timer | null } | null = null

const finishWaiting = async ($: EngineInterface, toast: string) => {
  if (waiting === null) {
    return
  }
  waiting.timer?.cancel()
  waiting = null
  await update($, isCompacting, () => false)
  $.ui.toast(toast)
}

/**
 * After the /compact command: whether it compacted, read from the context fill (it drops, or is
 * unknown until the next answer) in case no `session.compact` reached this plugin.
 */
export const hasCompacted = (before: number, after: number | undefined): boolean => (after ?? 0) < before

const endCompactCommand = async ($: EngineInterface, before: number, output: string) => {
  const now = await $.session.usage()
  const measured = await readUsage($, now)
  await update($, usage, () => measured)
  trace($, `/compact command ended, context ${before}% → ${measured.contextPercent}%: ${output || '(no output)'}`)
  if (hasCompacted(before, measured.contextPercent)) {
    await finishWaiting($, '컨텍스트를 압축했어요')
  } else {
    await finishWaiting($, output ? `압축되지 않았어요: ${output}` : '압축되지 않았어요')
  }
}

/**
 * The desktop app and other SDK hosts compact only inside a turn: runs /compact as if the person
 * typed it (`$.prompt.submit` refuses a text that starts with `/`), queued until the session is idle.
 * The band keeps compacting until the compaction lands (`session.compact`), the command ends
 * (compacted or not), or the wait runs out.
 */
const sendCompact = ($: EngineInterface, before: number) => {
  waiting = {
    timer: $.clock.after(QUEUE_TIMEOUT, () => {
      trace($, `no compaction within ${QUEUE_TIMEOUT / MINUTE} minutes; letting go`)
      void finishWaiting($, '압축되지 않았어요. 입력창에 /compact를 보내 주세요')
    }),
  }
  $.ui.toast('압축을 요청했어요')
  void (async () => {
    try {
      const result = await $.command.run({ command: 'compact' })
      await endCompactCommand($, before, result.text ?? '')
    } catch (error) {
      const message = errorMessage(error)
      trace($, `/compact command failed: ${message}`)
      await finishWaiting($, `압축하지 못했어요: ${message}`)
    }
  })()
}

/**
 * Asks, then compacts. Runs on a timer, not inside the press: the band redraws often (usage updates,
 * the minute clock), and work tied to the drawn Button or its press dispatch is lost with it.
 */
const runCompact = async ($: EngineInterface) => {
  let isWaiting = false
  try {
    const [u, turnRunning] = await Promise.all([read($, usage), read($, isTurnRunning)])
    trace($, `pressed: band isWorking=${lastIsWorking}, turn running=${turnRunning}, context=${u?.contextPercent}%`)
    if (!(await confirmCompact($))) {
      trace($, 'declined')
      return
    }
    await update($, isCompacting, () => true)
    try {
      const result = await $.session.compact()
      if (result.skip !== undefined) {
        trace($, `compact skipped: ${result.skip}`)
        $.ui.toast(`압축하지 않았어요: ${result.skip}`)
      } else {
        trace($, 'compacted')
        const after = await readUsage($, await $.session.usage())
        await update($, usage, () => after)
        $.ui.toast('컨텍스트를 압축했어요')
      }
    } catch (error) {
      const message = errorMessage(error)
      trace($, `compact refused: ${message}`)
      if (shouldSendCompact(message, isInteractive)) {
        sendCompact($, u?.contextPercent ?? 0)
        isWaiting = true
      } else {
        $.ui.toast(`압축하지 못했어요: ${message}`)
      }
    }
  } finally {
    if (!isWaiting) {
      await update($, isCompacting, () => false)
    }
    isBusy = false
  }
}

const startCompact = ($: EngineInterface) => {
  if (isBusy || waiting !== null) {
    return
  }
  isBusy = true
  try {
    $.clock.after(0, () => void runCompact($))
  } catch (error) {
    isBusy = false
    throw error
  }
}

export const register: Register = on => {
  // Takes the press by its key, before the drawn Button's own onPress: a redraw replaces that handler.
  on('ui.press', { plugin: 'usage-mods', element: 'compact' }, ($, e) => {
    startCompact($)
    return { element: e.element }
  })

  // The button while it is off: a press only says why.
  on('ui.press', { plugin: 'usage-mods', element: 'compact-off' }, async ($, e) => {
    $.ui.toast((await read($, isCompacting)) ? COMPACTING_HINT : OFF_HINT)
    return { element: e.element }
  })

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    isInteractive = e.isInteractive
    trace($, `session started: surface ${e.surface}, interactive ${e.isInteractive}`)
    // A reload drops the module's waiting /compact, so the band starts out of it.
    await update($, isCompacting, () => false)
    await update($, isTurnRunning, () => false)
    const u = await readUsage($, await $.session.usage())
    await update($, usage, () => u)
    await tick($)
    $.clock.every(MINUTE, () => void tick($))
    await quietly(resumeWork($))
    await quietly(armScheduleClock($))
    return result
  })

  // A /clear or a resume starts the conversation over: no turn of it has run yet.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      await quietly(resetWork($))
    }
    return next(e)
  })

  // What the main loop runs now, for the status rows; a helper's call settling lets go of its ask.
  // A settled call's record also says what it left running in the background, or stopped.
  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined) {
      const { agentId } = e
      try {
        const result = await next(e)
        await quietly(noteCall($, e, result, undefined))
        return result
      } finally {
        await quietly(dropHelperAsk($, agentId, String(e.tool), e))
      }
    }
    const opened = await openCall($, e).catch(() => undefined)
    try {
      const result = await next(e)
      // Timed from the call's start: one moved to the background by Ctrl+B or its timeout ran before it returned.
      await quietly(noteCall($, e, result, opened?.startedAt))
      return result
    } finally {
      if (opened !== undefined) {
        await quietly(closeCall($, opened.id))
      }
    }
  })

  // Raised before the permission prompt shows. A hook beneath may decide it, and then nobody is asked.
  on('classic.PermissionRequest', async ($, e, next) => {
    const result = await next(e)
    if (result.decision === undefined) {
      await quietly(markAsked($, e.agent_id, e.tool_name, e.tool_input))
    }
    return result
  })

  // A helper's call has run (or failed): its prompt, if it had one, was answered.
  on('classic.PostToolUse', async ($, e, next) => {
    if (e.agent_id !== undefined) {
      await quietly(dropHelperAsk($, e.agent_id, e.tool_name, e.tool_input))
    }
    return next(e)
  })

  on('classic.PostToolUseFailure', async ($, e, next) => {
    if (e.agent_id !== undefined) {
      await quietly(dropHelperAsk($, e.agent_id, e.tool_name, e.tool_input))
    }
    return next(e)
  })

  // Each time the main loop stops it lists the session's background work still in flight: what
  // ended without a notification the band saw drops out here. The list is taken before the stop
  // hooks run, so it is read as of now, before they take their time; their result passes on untouched.
  on('classic.Stop', async ($, e, next) => {
    if (e.agent_id === undefined) {
      await quietly(applySnapshot($, e.background_tasks, e.session_crons))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.measure', async ($, e, next) => {
    const u = await readUsage($, e)
    await update($, usage, () => u)
    return next(e)
  })

  // The plugin's own record of a running turn, beside the band's isWorking: the button is off while either says so.
  on('turn.start', async ($, e, next) => {
    // Taken before anything waits: the prompt that started the turn may settle meanwhile.
    const trigger = e.agentId === undefined ? takeTrigger() : ''
    // A helper's turn is not the main one: turn.complete clears this for the main loop alone.
    if (e.agentId === undefined) {
      await update($, isTurnRunning, () => true)
    }
    if (waiting !== null) {
      trace($, `turn started while /compact waits: ${describePrompt(e.text)}`)
    }
    await quietly(e.agentId === undefined ? startMainTurn($, trigger) : startHelperTurn($, e.agentId))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      await update($, isTurnRunning, () => false)
      if (waiting !== null) {
        trace($, `turn ended (${e.reason}) while /compact waits`)
      }
      await quietly(endMainTurn($, e))
    } else {
      await quietly(endHelperTurn($, e.agentId))
    }
    return result
  })

  // Every compaction of the main conversation: the one a /compact the band sent waits for.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') {
      return next(e)
    }
    trace($, `compaction starting (trigger ${e.trigger})`)
    const result = await next(e).catch(async error => {
      const message = errorMessage(error)
      trace($, `compaction failed (trigger ${e.trigger}): ${message}`)
      await finishWaiting($, `압축하지 못했어요: ${message}`)
      throw error
    })
    if (result.skip !== undefined) {
      trace($, `compaction skipped (trigger ${e.trigger}): ${result.skip}`)
      await finishWaiting($, `압축하지 않았어요: ${result.skip}`)
    } else {
      trace($, `compaction done (trigger ${e.trigger}): ${result.tokensBefore} → ${result.tokensAfter} tokens`)
      await finishWaiting($, '컨텍스트를 압축했어요')
    }
    return result
  }).catch(($, e, next) => next(e))

  // A background task's notification says which tasks ended. The rest is trace only: what became of
  // a /compact, the band's or typed, and of prompts sent while it waits.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') {
      await quietly(dropTasks($, endedTaskIds(e.text)))
    } else if (e.origin.kind === 'scheduled-trigger') {
      await quietly(fireStored($, e.text))
    }
    // Left for the turn this prompt opens (the person's own opens one too, started by nobody else):
    // the engine may settle `next(e)` before that turn's start reaches the hooks, so it is taken
    // there. A prompt delivered into a running turn opens none and leaves a waiting one alone.
    const opensTurn = e.turnId === undefined
    if (opensTurn) pendingTrigger = triggerOf(e.origin.kind, e.turnId)
    try {
      const result = await next(e)
      // Dropped: no turn of it will start.
      if (result.drop !== undefined && opensTurn) pendingTrigger = ''
      if (waiting !== null || e.text.trim() === '/compact') {
        const outcome = result.drop === undefined ? 'entered' : `dropped: ${result.drop}`
        trace($, `prompt from ${e.origin.kind}: ${describePrompt(e.text)}, ${outcome}`)
      }
      return result
    } catch (error) {
      if (opensTurn) pendingTrigger = ''
      throw error
    }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'compact' }, async ($, e, next) => {
    trace($, `/compact command from ${e.origin.kind}`)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }
    const [u, w, helperIds, asks, pulse, background, planned] = await Promise.all([
      read($, usage),
      read($, work),
      read($, helpers),
      read($, helperAsks),
      read($, beat),
      read($, tasks),
      read($, schedules),
    ])
    const isBusy = e.props.isWorking || w.phase === 'working' || helperIds.length > 0 || background.length > 0 || planned.length > 0
    const hasReset = u !== null && u.limits.some(l => l.resetsAt !== undefined)
    // A turn's start sets the clock, so only the countdown ever needs to ask for the time.
    const stored = hasReset || isBusy ? await read($, clockNow) : 0
    const now = stored || (hasReset ? await $.clock.now() : 0)
    const status = statusRows({
      work: w,
      isWorking: e.props.isWorking,
      now,
      beat: pulse,
      helpers: helperIds.length,
      helperAsks: asks,
      isViewingHelper: e.props.view.agentId !== undefined,
      tasks: background,
      schedules: planned,
    })
    if (u === null && status.length === 0) {
      return next(e)
    }
    lastIsWorking = e.props.isWorking // compaction trace

    const table = $.ui.resolve(e)
    const { Box, Button, Text } = table

    // The work status sits above the meters, one row a line, each cut at the band's edge.
    // The first row also carries the clock, flush right.
    const clock = status.length === 0 ? null : cacheNote(w, await $.clock.now())
    const statusBox =
      status.length === 0 ? null : (
        <Box key="status" flexDirection="column">
          {status.map((row, i) => {
            const line = (
              <Text {...(row.tone === 'dim' ? { dimColor: true } : { color: row.tone })} bold={row.bold} wrap="truncate-end">
                {row.text}
              </Text>
            )
            return i > 0 ? (
              line
            ) : (
              <Box key="status-head" flexDirection="row" justifyContent="space-between">
                <Box flexShrink={1}>{line}</Box>
                <Box flexShrink={0} marginLeft={2}>
                  <Text dimColor>{clock?.time} · </Text>
                  <Text {...(clock?.tone === 'dim' ? { dimColor: true } : { color: clock?.tone })}>{clock?.expiry}</Text>
                </Box>
              </Box>
            )
          })}
        </Box>
      )
    if (u === null) {
      return <Box flexDirection="column">{statusBox}</Box>
    }

    const rows = meters(u)
    const reset = weeklyReset(u, now)
    const cost = costText(u)
    const compacting = await read($, isCompacting)
    const turnRunning = await read($, isTurnRunning)
    const isEnabled = canCompact(u, e.props.isWorking || turnRunning, compacting)
    // The terminal draws the bar in block glyphs; elsewhere they show seams and a dotted track.
    const Svg = e.surface !== 'terminal' && 'Svg' in table ? table.Svg : undefined

    // The terminal lays the hover over the bar's own cells, reversed; the desktop draws the hover Box
    // as a card of its own above the band, where reversed text reads as a highlighter mark.
    const hoverCard = (m: Meter, color: ReturnType<typeof meterColor>) => {
      const { percent, reset } = hoverParts(u, m, now)
      return e.surface === 'terminal' ? (
        <Text bold inverse color={color}>{center(hoverText(u, m, now))}</Text>
      ) : (
        <Box flexDirection="row">
          <Text bold color={color}>{percent}</Text>
          {reset === undefined ? null : <Text dimColor>{` · ${reset}`}</Text>}
        </Box>
      )
    }

    const meter = (m: Meter) => {
      // The 7-day bar is cut into days, and is followed by what is left of it, then the countdown to its reset.
      const isWeek = m.key === 'seven_day'
      const color = isWeek ? weekColor(m.percent) : meterColor(m.percent)
      const elapsed = isWeek ? weekElapsed(u.limits.find(l => l.kind === 'seven_day')?.resetsAt, now) : null
      return (
        <Box key={m.key} flexDirection="row" alignItems="center" marginRight={2}>
          <Text dimColor>{m.label} </Text>
          <Box key={`${m.key}-bar`}>
            {Svg === undefined ? (
              isWeek ? (
                <Box key="week-cells">
                  {weekBar(m.percent, elapsed).map((part, i) =>
                    part === '' ? null : (
                      <Text key={i} color={i === 1 && elapsed !== null ? paceColor(m.percent, elapsed) : color}>{part}</Text>
                    ),
                  )}
                </Box>
              ) : (
                <Text color={color}>{bar(m.percent)}</Text>
              )
            ) : (
              <Svg
                source={isWeek ? weekSvg(m.percent, color, elapsed) : barSvg(m.percent, color)}
                alt={`${m.label} ${m.percent}%`}
                {...(isWeek ? WEEK_PX : BAR_PX)}
              />
            )}
            <Box position="absolute" top={0} left={0} display="none" hover={{ display: 'flex' }}>
              {hoverCard(m, color)}
            </Box>
          </Box>
          {isWeek ? <Text color={color}> {leftText(m.percent)}</Text> : null}
          {isWeek ? <Text dimColor>{reset === null ? ' 남음' : ` / ${reset}`}</Text> : null}
        </Box>
      )
    }

    // meters() always leads with the context meter.
    const [context, ...limits] = rows as [Meter, ...Meter[]]

    const meterRow = (
      <Box key="usage" flexDirection="row">
        {meter(context)}
        <Box key="compact-slot" marginRight={2}>
          {isEnabled ? (
            <Button key="compact" label="압축" onPress={() => startCompact($)} />
          ) : (
            // Off, the same button drawn dim, so the band keeps one look on every surface.
            <Button
              key="compact-off"
              label={compacting ? '압축 중…' : '압축'}
              dimColor
              onPress={() => $.ui.toast(compacting ? COMPACTING_HINT : OFF_HINT)}
            />
          )}
        </Box>
        {limits.map(meter)}
        {cost === null ? null : (
          <Box key="usd" marginRight={2}>
            <Text dimColor>{cost}</Text>
          </Box>
        )}
      </Box>
    )

    return statusBox === null ? (
      meterRow
    ) : (
      <Box flexDirection="column">
        {statusBox}
        {meterRow}
      </Box>
    )
  })
}
