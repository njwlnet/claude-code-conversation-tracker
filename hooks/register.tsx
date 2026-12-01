import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, Timer } from 'claude-code'

import type { ActionItem, BranchRef, CarryOffer, CheckRun, Decision, Entry, Framing, Kind, Question, Rule, Side, Sidequest, Tracker } from '../types'
import { askNote, BRIEF, BRIEF_LABEL, BRIEF_SECTION, briefSection, markAsked, postmortemRequest, prRequest, unasked } from './brief'
import { branchKey, branchOf, carryOver, copyFromGit, GIT_BRANCH, GIT_DEFAULT, GIT_WHERE, latestOffer, sameBranch } from './branch'
import type { WorkingCopy } from './branch'
import { CHECK_TIMEOUT_MS, checkMark, checkState, markStale, recordRun, runFailed, runFrom, runSummary, setCheck, shellArgv } from './check'
import { add, dismiss, edit, find, frame, HELPER, onSide, restore, toggle, toggleSide } from './edits'
import { editLine, ENTRY_SYSTEM, entryPrompt, parseEntry } from './entry'
import {
  addRule,
  checkReason,
  clearSuggestions,
  countHit,
  describe,
  dismissRule,
  findRule,
  isChecked,
  isFileEdit,
  matchCall,
  parseRules,
  proposal,
  restoreRule,
  RULES_SYSTEM,
  rulesPrompt,
  setRule,
  suggest,
  TYPED_REASON,
} from './rules'
import { decode, encode, savedPath } from './saved'
import {
  applyChanges,
  buildPrompt,
  earlierStretches,
  isoDay,
  isPostmortemTurn,
  latestExchange,
  parseChanges,
  SYSTEM,
} from './updater'

const PANE = 'tracker'
const TITLE = 'Tracker'
const COLUMNS = 44

const EMPTY: Tracker = { actions: [], questions: [], decisions: [] }

// Change the tag when a change of fields would misread what an earlier
// version stored, which outlives a reload: the tag declines it. Optional
// fields added since (`locked`) read fine without one.
const tracker = atom({ plugin: 'conversation-tracker', key: 'tracker' } as const, EMPTY, {
  shape: 'tracker-1',
})

// True once the person closes the pane: a reload leaves it closed, and the
// band above the prompt offers it back.
const isClosed = atom({ plugin: 'conversation-tracker', key: 'isClosed' } as const, false)

// The question the person's next message replies to, where the message box
// couldn't take the reply itself: drawn above the box, added when they send.
const replyingTo = atom({ plugin: 'conversation-tracker', key: 'replyingTo' } as const, null)

// The conversation whose saved tracker this session's state holds: the id
// it was loaded for, or null before any was.
const loadedFor = atom({ plugin: 'conversation-tracker', key: 'loadedFor' } as const, null)

// The sections whose finished items are shown under their Completed line;
// the rest stay folded away, as every section starts.
const shownDone = atom({ plugin: 'conversation-tracker', key: 'shownDone' } as const, [])

// Each helper agent's task as it started, by agent id: its tracker's title.
const agentTasks = atom({ plugin: 'conversation-tracker', key: 'agentTasks' } as const, {})

// True while the Done check runs: the pane says so, and no second run starts.
const checking = atom({ plugin: 'conversation-tracker', key: 'checking' } as const, false)

// Whether the Dismissed group at the bottom of the pane is open.
const showDismissed = atom({ plugin: 'conversation-tracker', key: 'showDismissed' } as const, false)

// What the updater is doing, drawn under the brief: null when idle.
const note = atom({ plugin: 'conversation-tracker', key: 'note' } as const, null)

// An earlier conversation on this branch whose unfinished work the pane
// offers to carry over: null when there's none, or it was taken or declined.
const offer = atom({ plugin: 'conversation-tracker', key: 'offer' } as const, null)

const MODEL = 'claude-sonnet-5-5'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function shortDate(iso: string): string {
  const [, month, day] = iso.split('-').map(Number)
  const name = month === undefined ? undefined : MONTHS[month - 1]

  return name === undefined || day === undefined ? iso : `${name} ${day}`
}

function summary(t: Tracker): string {
  const kept = <T extends { dismissed?: true }>(items: T[]) => items.filter(item => item.dismissed !== true)
  const actions = kept(t.actions)
  const questions = kept(t.questions)
  const open = actions.filter(item => item.status === 'open').length + questions.filter(item => item.status === 'open').length
  const done = actions.length + questions.length - open
  const decisions = kept(t.decisions).length
  const sidequests = kept(t.sidequests ?? []).filter(item => item.status === 'open').length
  const extra = sidequests === 0 ? '' : ` · ${sidequests} ${sidequests === 1 ? 'sidequest' : 'sidequests'}`

  return `${open} open · ${done} completed · ${decisions} ${decisions === 1 ? 'decision' : 'decisions'}${extra}`
}

// The tracker as plain text, for where no pane can draw it (a cloud session)
// and for /tracker show: each item with its id, for /tracker edit.
function asText(t: Tracker): string {
  const kept = <T extends { dismissed?: true }>(items: T[]) => items.filter(item => item.dismissed !== true)
  const line = (mark: string, text: string, meta: string | undefined, id: string) =>
    `${mark} ${text}${meta === undefined ? '' : ` (${meta})`} [${id}]`
  const section = (title: string, rows: string[], count = rows.length) => (rows.length === 0 ? [] : ['', `${title} (${count})`, ...rows])
  const finishedLast = <T extends { status: string }>(items: T[]) => [
    ...items.filter(item => item.status === 'open'),
    ...items.filter(item => item.status !== 'open'),
  ]

  const checks = kept(t.rules ?? []).map(
    rule => `  ${rule.isOn ? '●' : '○'} ${describe(rule)} (${ruleMeta(rule)}${rule.isOn ? '' : '; suggested, off'}) [${rule.id}]`,
  )

  return [
    t.title ?? 'Untitled conversation',
    `Goal: ${t.goal ?? 'not clear yet'}`,
    ...BRIEF.flatMap(part => [
      `${BRIEF_LABEL[part]}: ${t[part] ?? 'not set yet'}`,
      ...(part === 'guardrails' ? checks : []),
      ...(part === 'doneWhen' && t.check !== undefined ? [`  ${checkMark(t.check, false)} ${t.check.command} (${checkState(t.check, false)})`] : []),
    ]),
    ...(t.branch === undefined ? [] : [`Branch: ${t.branch.name}`]),
    ...section(
      'Action items',
      finishedLast(kept(t.actions)).map(item => line(item.status === 'done' ? '☑' : '☐', item.text, actionMeta(item), item.id)),
    ),
    ...section(
      'Open questions',
      finishedLast(kept(t.questions)).map(item =>
        line(item.status === 'resolved' ? '✓' : '?', item.text, questionMeta(item), item.id),
      ),
    ),
    ...section(
      'Decisions',
      kept(t.decisions).map(item => line(`${shortDate(item.decidedOn)}:`, item.text, item.reason, item.id)),
    ),
    ...section(
      'Sidequests',
      finishedLast(kept(t.sidequests ?? [])).map(item =>
        line(item.status === 'done' ? '☑' : '☐', item.text, sidequestMeta(item), item.id),
      ),
    ),
    ...(() => {
      const sides = shownSides(t)
      const rows = sides.flatMap((side, index) => {
        const s = side.tracker
        const label = sideLabel(side, index, sides.length)
        const indent = label === undefined ? '' : '  '
        const item = (mark: string, text: string, meta: string | undefined) => `${indent}${mark} ${text}${meta === undefined ? '' : ` (${meta})`}`

        return [
          ...(label === undefined ? [] : [`${label}:`]),
          ...finishedLast(s.actions).map(one => item(one.status === 'done' ? '☑' : '☐', one.text, actionMeta(one))),
          ...finishedLast(s.questions).map(one => item(one.status === 'resolved' ? '✓' : '?', one.text, questionMeta(one))),
          ...s.decisions.map(one => item(`${shortDate(one.decidedOn)}:`, one.text, one.reason)),
          ...finishedLast(s.sidequests ?? []).map(one => item(one.status === 'done' ? '☑' : '☐', one.text, sidequestMeta(one))),
        ]
      })

      return section('Helper agents', rows, sides.reduce((total, side) => total + sideSize(side.tracker), 0))
    })(),
  ].join('\n')
}

// How many items a helper agent's tracker holds.
function sideSize(s: Tracker): number {
  return s.actions.length + s.questions.length + s.decisions.length + (s.sidequests ?? []).length
}

// The helper agents with anything tracked.
function shownSides(t: Tracker): Side[] {
  return (t.side ?? []).filter(side => sideSize(side.tracker) > 0)
}

// The name over a helper agent's items: its task, or, where that isn't known,
// a number when there are several; none for a lone one, under a heading that
// already says Helper agents.
function sideLabel(side: Side, index: number, count: number): string | undefined {
  if (side.title !== '' && side.title !== HELPER) return side.title

  return count > 1 ? `${HELPER} ${index + 1}` : undefined
}

// A guardrail check's note: the guardrail it comes from, and how many of
// Claude's calls it has stopped for the person's OK.
function ruleMeta(rule: Rule): string {
  const hits = rule.hits ?? 0

  return hits === 0 ? rule.reason : `${rule.reason}; stopped ${hits} ${hits === 1 ? 'call' : 'calls'}`
}

// Open items first, in the order they came up; finished ones below, the
// most recently finished first.
function openFirst<T>(items: T[], isOpen: (item: T) => boolean, finishedOn: (item: T) => string): T[] {
  const finished = items.filter(item => !isOpen(item))
  finished.sort((a, b) => finishedOn(b).localeCompare(finishedOn(a)))

  return [...items.filter(isOpen), ...finished]
}

// A resolved question reads as a finished item, its answer after the date:
// "(done Oct 31, Dana owns it)".
function questionMeta(item: Question): string | undefined {
  if (item.status !== 'resolved') return undefined
  const parts = [
    item.resolvedOn === undefined ? undefined : `done ${shortDate(item.resolvedOn)}`,
    item.answer,
  ].filter(part => part !== undefined)

  return parts.length === 0 ? undefined : parts.join(', ')
}

// A sidequest's note: why it would help while open; once done, as an action
// item's reads.
function sidequestMeta(item: Sidequest): string | undefined {
  if (item.status === 'open') return item.why
  const parts = [item.doneOn === undefined ? undefined : `done ${shortDate(item.doneOn)}`, item.doneNote].filter(
    part => part !== undefined,
  )

  return parts.length === 0 ? undefined : parts.join(', ')
}

function actionMeta(item: ActionItem): string | undefined {
  if (item.status === 'done') {
    const parts = [item.doneOn === undefined ? undefined : `done ${shortDate(item.doneOn)}`, item.doneNote].filter(
      part => part !== undefined,
    )

    return parts.length === 0 ? undefined : parts.join(', ')
  }
  const parts = [
    item.owner === undefined ? undefined : `owner: ${item.owner}`,
    item.due === undefined ? undefined : `due: ${shortDate(item.due)}`,
  ].filter(part => part !== undefined)

  return parts.length === 0 ? undefined : parts.join(', ')
}

// A plugin's own open and close do not pass through its own hooks, so each
// one updates the closed mark itself; the ui.close hook catches the person's.
// The band reads the mark, but while it draws nothing a write alone leaves it
// as it was until something else redraws it, so a change redraws it at once.
async function markClosed($: EngineInterface, value: boolean): Promise<void> {
  await update($, isClosed, () => value)
  $.ui.invalidate('ui.render')
  await persist($)
}

// Every change to the tracker goes through here, so each is saved.
async function changeTracker($: EngineInterface, change: (now: Tracker | undefined) => Tracker): Promise<void> {
  await update($, tracker, change)
  await persist($)
}

async function trackerFile($: EngineInterface, conversation: string): Promise<string> {
  return savedPath(await $.env.get('HOME'), $.plugin.root, conversation)
}

// Writes this conversation's tracker, and whether its pane is closed, to its
// file. A failed write says so on the status line; the tracker itself stands.
// Only state bound to this conversation is written: once the session has
// ended (a `claude -p` run exits while an update is still in flight, and the
// state then reads empty) or before its tracker is loaded, writing would wipe
// the file or fill it with another conversation's tracker.
async function persist($: EngineInterface): Promise<void> {
  try {
    const conversation = await $.session.id()
    if ((await read($, loadedFor)) !== conversation) return
    const text = encode({
      version: 1,
      conversation,
      savedAt: new Date().toISOString(),
      isClosed: await read($, isClosed),
      tracker: await read($, tracker),
    })
    await $.fs.write(await trackerFile($, conversation), text)
  } catch (error) {
    const why = (error instanceof Error ? error.message : String(error)).slice(0, 80)
    await flashStatus($, `Couldn't save the tracker (${why}).`, 15_000)
  }
}

// Binds the session's state to the conversation it's in: its saved tracker
// when there is one. A hot reload finds the state already bound and keeps it.
// State never bound before (the session that built the mod) keeps its tracker
// and saves it; a different conversation without a file starts empty.
async function load($: EngineInterface): Promise<void> {
  const conversation = await $.session.id()
  const bound = await read($, loadedFor)
  if (bound === conversation) return

  const path = await trackerFile($, conversation)
  const saved = (await $.fs.exists(path)) ? decode(await $.fs.read(path)) : undefined
  if (saved !== undefined) {
    await update($, tracker, () => saved.tracker)
    await update($, isClosed, () => saved.isClosed)
  } else if (bound !== null) {
    await update($, tracker, () => EMPTY)
    await update($, isClosed, () => false)
  }
  await update($, replyingTo, () => null)
  await update($, note, () => null)
  await update($, offer, () => null)
  await update($, showDismissed, () => false)
  await update($, loadedFor, () => conversation)
  if (saved === undefined) await persist($)
}

// Resolves whether a surface drew the pane: none does in a cloud session or
// a `claude -p` run.
async function openPane($: EngineInterface): Promise<boolean> {
  const opened = await $.ui.open({ id: PANE, title: TITLE, columns: COLUMNS })

  if (opened.isPlaced) {
    await markClosed($, false)
  }

  return opened.isPlaced
}

async function closePane($: EngineInterface): Promise<void> {
  await $.ui.close({ id: PANE })
  await markClosed($, true)
}

// A click on a question starts a reply to it in the message box, ahead of
// whatever is typed there (a reply to another question is swapped out).
// Where the box can't take it, the question waits above the box instead.
const REPLY = /^Re: ".*?" /

function replyPrefix(question: Question): string {
  return `Re: "${question.text}" `
}

async function replyTo($: EngineInterface, question: Question): Promise<void> {
  const prefix = replyPrefix(question)
  const draft = (await $.prompt.read()).text.replace(REPLY, '')
  const filled = await $.prompt.fill({ text: prefix + draft, mode: 'replace' })

  if (!filled.isFilled) {
    await setReplyingTo($, question.id)
  }
}

async function setReplyingTo($: EngineInterface, id: string | null): Promise<void> {
  await update($, replyingTo, () => id)
  $.ui.invalidate('ui.render')
}

// Shows `text` on the pane's status line, under the brief, for `ms`,
// unless something else is put there first. The close runs on `clock.after`,
// not a `sleep`, which would hold the hook that showed it past its budget.
let clearing: Timer | undefined

async function flashStatus($: EngineInterface, text: string, ms: number): Promise<void> {
  clearing?.cancel()
  await update($, note, () => text)
  // The mod may have reloaded or gone by then: nothing is left to clear.
  clearing = $.clock.after(ms, () => {
    update($, note, now => (now === text ? null : now ?? null)).catch(() => undefined)
  })
}

// The Post-mortem button, or /tracker postmortem: sends Claude the tracker,
// asking for a report page. The engine refuses a message sent from inside a
// command (it would wait for itself), so it goes on a timer, after the hook
// returns; a failure says so on the status line.
async function requestPostmortem($: EngineInterface): Promise<void> {
  const t = await read($, tracker)
  const page = (await trackerFile($, await $.session.id())).replace(/\.json$/, '-postmortem.html')
  const text = postmortemRequest(t, page)
  $.clock.after(0, () => {
    $.prompt
      .submit({ text })
      .catch(async (error: unknown) => {
        const why = (error instanceof Error ? error.message : String(error)).slice(0, 80)
        await flashStatus($, `Couldn't ask Claude for the post-mortem (${why}).`, 15_000)
      })
      .catch(() => undefined)
  })
  await flashStatus($, 'Asked Claude for the post-mortem. Its reply will link the page.', 15_000)
}

// --- Memory per branch ---

// How many conversations a branch remembers, newest kept.
const MAX_LISTED = 20

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []
}

// Which branch this conversation is on, kept on its tracker, and the
// conversation listed under that branch for later ones to find. Off git, on
// the default branch, or where the engine can't say: none. Says whether the
// branch changed.
// The session's working copy, asked of git. Null outside a repository; a
// rejection where git can't run (not installed, files on another machine).
async function workingCopy($: EngineInterface): Promise<WorkingCopy | null> {
  const git = async (argv: readonly string[]) => {
    const ran = await $.process.run(argv, { timeoutMs: 5_000 })

    return ran.exitCode === 0 ? ran.stdout : ''
  }
  const where = await git(GIT_WHERE)
  if (where.trim() === '') return null

  return copyFromGit(where, await git(GIT_BRANCH), await git(GIT_DEFAULT))
}

async function noteBranch($: EngineInterface): Promise<boolean> {
  // Where git can't answer, the branch stays as noted: only an answer moves it.
  let copy: WorkingCopy | null
  try {
    copy = await workingCopy($)
  } catch {
    return false
  }
  const ref = branchOf(copy)
  const before = (await read($, tracker)).branch
  const isSame = ref === undefined ? before === undefined : sameBranch(ref, before) && ref.base === before?.base
  if (!isSame) {
    await changeTracker($, now => {
      const { branch: _, ...rest } = now ?? EMPTY

      return ref === undefined ? rest : { ...rest, branch: ref }
    })
  }
  if (ref !== undefined) {
    const key = branchKey(ref)
    const conversation = await $.session.id()
    const listed = ids(await $.store.get(key))
    if (!listed.includes(conversation)) await $.store.set(key, [...listed, conversation].slice(-MAX_LISTED))
  }

  return !isSame
}

// The saved trackers of the other conversations listed under the branch.
async function earlierOn($: EngineInterface, ref: BranchRef): Promise<{ conversation: string; savedAt: string; tracker: Tracker }[]> {
  const self = await $.session.id()
  const found: { conversation: string; savedAt: string; tracker: Tracker }[] = []
  for (const conversation of ids(await $.store.get(branchKey(ref)))) {
    if (conversation === self) continue
    const path = await trackerFile($, conversation)
    const saved = (await $.fs.exists(path)) ? decode(await $.fs.read(path)) : undefined
    if (saved !== undefined && sameBranch(saved.tracker.branch, ref)) {
      found.push({ conversation, savedAt: saved.savedAt, tracker: saved.tracker })
    }
  }

  return found
}

// What the pane offers to carry over: the latest earlier conversation on this
// branch with work left, unless this one already took or declined an offer.
async function refreshOffer($: EngineInterface): Promise<void> {
  const t = await read($, tracker)
  const found = t.branch === undefined || t.carry !== undefined ? undefined : latestOffer(await $.session.id(), t.branch, await earlierOn($, t.branch))
  await update($, offer, () => found ?? null)
}

function offerLine(one: CarryOffer): string {
  return [
    ...(one.open === 0 ? [] : [`${one.open} open`]),
    ...(one.decisions === 0 ? [] : [`${one.decisions} ${one.decisions === 1 ? 'decision' : 'decisions'}`]),
    ...(one.hasBrief ? ['brief set'] : []),
  ].join(' · ')
}

// Carry over: the earlier conversation's tracker, read afresh, merged in.
async function carryFrom($: EngineInterface, from: CarryOffer): Promise<string> {
  const path = await trackerFile($, from.from)
  const saved = (await $.fs.exists(path)) ? decode(await $.fs.read(path)) : undefined
  if (saved === undefined) {
    await update($, offer, () => null)

    return `Couldn't read "${from.title}" to carry it over.`
  }
  let count = 0
  await changeTracker($, now => {
    const result = carryOver(now ?? EMPTY, saved.tracker, from.from)
    count = result.count

    return result.tracker
  })
  await update($, offer, () => null)
  const said = `Carried over ${count} ${count === 1 ? 'item' : 'items'}${from.hasBrief ? ' and the brief' : ''} from "${from.title}".`
  await flashStatus($, said, 15_000)

  return said
}

async function declineCarry($: EngineInterface, from: CarryOffer): Promise<void> {
  await changeTracker($, now => ({ ...(now ?? EMPTY), carry: { from: from.from, status: 'declined' } }))
  await update($, offer, () => null)
}

// Write PR description, or /tracker pr: sends Claude this tracker and the
// earlier ones on the branch (the three latest, oldest first), asking for a
// pull request description it drafts for the person's OK. On a timer, as the
// post-mortem is, since a command's hook can't send a message itself.
async function requestPr($: EngineInterface): Promise<string> {
  const t = await read($, tracker)
  if (t.branch === undefined) return "This conversation isn't on a branch of its own, so there's no pull request to describe."
  const branch = t.branch
  const earlier = (await earlierOn($, branch))
    .sort((a, b) => a.savedAt.localeCompare(b.savedAt))
    .slice(-3)
    .map(one => ({ title: one.tracker.title ?? 'Untitled conversation', savedAt: one.savedAt, tracker: one.tracker }))
  const text = prRequest(t, branch, earlier)
  $.clock.after(0, () => {
    $.prompt
      .submit({ text })
      .catch(async (error: unknown) => {
        const why = (error instanceof Error ? error.message : String(error)).slice(0, 80)
        await flashStatus($, `Couldn't ask Claude for the PR description (${why}).`, 15_000)
      })
      .catch(() => undefined)
  })
  const said = 'Asked Claude for a PR description. It shows you the draft before it touches the pull request.'
  await flashStatus($, said, 15_000)

  return said
}

// The word after /tracker that sets each field at the top, and how a reply
// names it.
const FRAME_WORD: Record<Framing, string> = { title: 'title', goal: 'goal', task: 'task', guardrails: 'guardrails', doneWhen: 'done' }
const FRAME_NAME: Record<Framing, string> = {
  title: 'title',
  goal: 'goal',
  task: 'task',
  guardrails: 'guardrails',
  doneWhen: 'definition of done',
}

// Where a prompt comes from when it isn't the person's own message.
const NOT_THE_PERSON = new Set<string>([
  'task-notification',
  'scheduled-trigger',
  'peer',
  'peer-send-message',
  'projects-relay',
  'channel',
  'coordinator',
  'observer',
  'observer-activity',
  'plugin',
])

// The person's own changes, typed in the message box as a /tracker command.
const ADD = /^add\s+(?:(action|question|decision|sidequest)s?\s*:\s*)?([\s\S]*)$/i
const EDIT = /^edit\s+([aqds]\d+)\s*([\s\S]*)$/i
const FRAME = /^(title|goal|task|guardrails|done)\b\s*([\s\S]*)$/i
const SET_ASIDE = /^(dismiss|restore)\s+([aqdsr]\d+)\s*$/i
const RULE_ADD = /^rule\s+(path|only|inside|command)\s+([\s\S]+)$/i
const RULE_SWITCH = /^rule\s+(on|off)\s+(r\d+)\s*$/i
const CHECK = /^check\b\s*([\s\S]*)$/i
const RULE_USAGE =
  'Use /tracker rule path <glob> to have Claude ask before editing matching files, /tracker rule only <folder> to have it ask before editing anything outside that folder, /tracker rule command <words> to have it ask before running matching commands, /tracker rule on <id> or off <id>, and /tracker rules to list them.'
const SECTION: Record<Kind, string> = {
  action: 'Action items',
  question: 'Open questions',
  decision: 'Decisions',
  sidequest: 'Sidequests',
}
const USAGE =
  'Use /tracker to show or hide the tracker, /tracker show to print it, /tracker scan to fill it from earlier messages, /tracker add action: <item> (or question:, decision:, sidequest:), /tracker edit <id> <words>, /tracker dismiss <id> or restore <id>, /tracker title, goal, task, guardrails or done <words>, /tracker check <command> (a command Done needs to pass; /tracker run runs it), /tracker rule path <glob>, rule only <folder> or rule command <words> (guardrail checks; /tracker rules lists them), /tracker carry (bring over an earlier conversation\'s open work on this branch), /tracker pr (a pull request description), or /tracker postmortem. Type each on its own.'

// Reads what the person typed into an item's fields (owner, due date, reason)
// with the same model as the updater; the words as typed if that fails.
async function readEntry($: EngineInterface, kind: Kind, line: string): Promise<Entry> {
  const reply = await $.model.complete({
    model: MODEL,
    system: ENTRY_SYSTEM,
    prompt: entryPrompt(kind, line, await $.clock.now()),
    maxTokens: 300,
    timeoutMs: 30_000,
  })

  return parseEntry(kind, reply.isAnswered ? reply.text : undefined, line)
}

// A + by a section heading, or Edit in an open row: puts the /tracker command
// in the message box for the person to finish and send. Anything already
// typed there joins it. Where the box can't take it, the status line says
// what to type.
async function startCommand($: EngineInterface, command: string): Promise<void> {
  const draft = (await $.prompt.read()).text.trim()
  const filled = await $.prompt.fill({ text: draft === '' ? command : `${command}${draft}`, mode: 'replace' })

  if (!filled.isFilled) {
    await flashStatus($, `Type "${command.trim()} …" in the message box.`, 15_000)
  }
}

// Once the guardrails have words the checks weren't suggested from: asks the
// model which of those limits a program can check, and adds them as
// suggestions, off until the person turns them on. A failed call tries again
// after the next reply.
// What a suggestion came to: how many checks were new, and how many fitted
// at all; undefined when there was nothing to ask or the model couldn't say.
type Suggested = { added: number; fitted: number } | undefined

async function proposeRules($: EngineInterface): Promise<Suggested> {
  const t = await read($, tracker)
  const words = t.guardrails
  if (words === undefined || t.rulesFor === words) return undefined
  const root = await $.session.root().catch(() => '')
  const reply = await $.model.complete({
    model: MODEL,
    system: RULES_SYSTEM,
    prompt: rulesPrompt(words, (t.rules ?? []).filter(rule => rule.isOn || rule.dismissed === true), root),
    maxTokens: 600,
    timeoutMs: 30_000,
  })
  const proposals = reply.isAnswered ? parseRules(reply.text) : undefined
  if (proposals === undefined) return undefined
  let added = 0
  await changeTracker($, now => {
    const result = suggest(now ?? EMPTY, proposals, words)
    added = result.added

    return result.tracker
  })

  return { added, fitted: proposals.length }
}

function suggested(count: number): string {
  return `Suggested ${count} guardrail ${count === 1 ? 'check' : 'checks'}, under Guardrails. Turn one on and Claude asks you before a matching edit or command.`
}

const NO_CHECKS =
  'No checks fit these guardrails. A check asks before editing files you name (/tracker rule path <glob>), before editing outside a folder (/tracker rule only <folder>), or before running a command (/tracker rule command <words>).'

// What /tracker guardrails says about the checks after setting them.
function aboutChecks(result: Suggested): string {
  if (result === undefined) return "Couldn't suggest checks just now; they'll be suggested after the next reply."
  if (result.added > 0) return suggested(result.added)

  return result.fitted > 0 ? 'The checks that fit these guardrails are already there.' : NO_CHECKS
}

// After each of Claude's replies: ask the model what the tracker should gain
// from that exchange, then merge it into the tracker as it stands by then.
async function runUpdater($: EngineInterface, exchange: string): Promise<void> {
  await update($, note, () => 'Updating…')
  const now = await $.clock.now()
  const reply = await $.model.complete({
    model: MODEL,
    system: SYSTEM,
    prompt: buildPrompt(await read($, tracker), exchange, now),
    maxTokens: 2048,
    timeoutMs: 90_000,
  })

  if (!reply.isAnswered) {
    const why = reply.reason === 'api-error' ? reply.error : reply.reason
    await update($, note, () => `Couldn't update (${why}). It will try again after the next reply.`)

    return
  }
  const changes = parseChanges(reply.text)

  if (changes === undefined) {
    await update($, note, () => "Couldn't read the update. It will try again after the next reply.")

    return
  }
  let ticked: string[] = []
  await changeTracker($, t => {
    const before = t ?? EMPTY
    const after = applyChanges(before, changes, isoDay(now))
    ticked = newlyFinished(before, after)

    return after
  })
  // Guardrails this reply set, or changed, may hold limits a check can enforce.
  const checks = (await proposeRules($).catch(() => undefined))?.added ?? 0
  if (ticked.length > 0) {
    await flashStatus($, `Ticked off: ${ticked.join('; ')}. Untick it to undo.`, 10_000)
  } else if (checks > 0) {
    await flashStatus($, suggested(checks), 20_000)
  } else {
    await update($, note, () => null)
  }
}

// "Scan earlier messages": the updater over the conversation so far, a stretch
// at a time, oldest first, for what was settled before the tracker was
// watching. Nothing is added twice, so a scan can run again safely.
const SCAN_SIZE = 40_000

// What a scan comes to, said on the status line and as /tracker scan's reply.
async function runScan($: EngineInterface): Promise<string> {
  const said = await scanned($)
  await flashStatus($, said, 20_000)

  return said
}

async function scanned($: EngineInterface): Promise<string> {
  const messages = await $.session.messages()
  if ('deny' in messages) return "The scan couldn't read this conversation's messages."
  const stretches = earlierStretches(messages, SCAN_SIZE)
  const count = (t: Tracker) => t.actions.length + t.questions.length + t.decisions.length + (t.sidequests ?? []).length
  let added = 0

  for (const [at, stretch] of stretches.entries()) {
    await update($, note, () => `Scanning earlier messages… ${at + 1} of ${stretches.length}`)
    const now = await $.clock.now()
    const reply = await $.model.complete({
      model: MODEL,
      system: SYSTEM,
      prompt: buildPrompt(await read($, tracker), stretch, now, 'earlier'),
      maxTokens: 4096,
      timeoutMs: 120_000,
    })
    if (!reply.isAnswered) {
      const why = reply.reason === 'api-error' ? reply.error : reply.reason

      return `The scan stopped at ${at + 1} of ${stretches.length} (${why}). Run it again to finish.`
    }
    const changes = parseChanges(reply.text)
    if (changes === undefined) continue
    // A write that misses its version runs this again: count once, after.
    let gained = 0
    await changeTracker($, t => {
      const before = t ?? EMPTY
      const after = applyChanges(before, changes, isoDay(now))
      gained = count(after) - count(before)

      return after
    })
    added += gained
  }
  return added === 0
    ? 'Scan done: nothing new in earlier messages.'
    : `Scan done: added ${added} ${added === 1 ? 'item' : 'items'} from earlier messages.`
}

// After each turn of a helper agent this conversation started: the same
// update over the agent's own latest exchange (Claude's task, the agent's
// replies), into that agent's side tracker, titled with its task. Quiet on
// the status line unless it fails.
async function runSideUpdater($: EngineInterface, agent: string, exchange: string): Promise<void> {
  // The task noted as the agent started; the engine's list, while it still
  // has the agent; else the stand-in.
  const listed = (await $.agent.list()).find(one => one.id === agent)?.description ?? ''
  const title = (await read($, agentTasks))[agent] ?? (listed.trim() === '' ? HELPER : listed.trim())
  const now = await $.clock.now()
  const before = (await read($, tracker)).side?.find(side => side.agent === agent)?.tracker ?? EMPTY
  const reply = await $.model.complete({
    model: MODEL,
    system: SYSTEM,
    prompt: buildPrompt(before, exchange, now, 'agent'),
    maxTokens: 2048,
    timeoutMs: 90_000,
  })
  const changes = reply.isAnswered ? parseChanges(reply.text) : undefined

  if (changes === undefined) {
    await flashStatus($, `Couldn't update the tracker for "${title}". It will try again after its next step.`, 10_000)

    return
  }
  await changeTracker($, t => onSide(t ?? EMPTY, agent, title, side => applyChanges(side, changes, isoDay(now))))
}

// Runs the Done check in the project's folder, through the person's shell,
// and keeps the result. Undefined when there's no check, or one is running.
async function runCheck($: EngineInterface): Promise<{ command: string; run: CheckRun } | undefined> {
  const check = (await read($, tracker)).check
  if (check === undefined || (await read($, checking))) return undefined
  await update($, checking, () => true)
  const command = check.command
  const start = await $.clock.now()
  let run: CheckRun
  try {
    const argv = shellArgv(await $.env.get('SHELL'), command)
    const done = await $.process.run(argv, { cwd: await $.session.root(), timeoutMs: CHECK_TIMEOUT_MS })
    run = runFrom(done.exitCode, done.stdout, done.stderr, start, (await $.clock.now()) - start)
  } catch (error) {
    run = runFailed(error instanceof Error ? error.message : String(error), start, (await $.clock.now()) - start)
  } finally {
    await update($, checking, () => false)
  }
  await changeTracker($, now => recordRun(now ?? EMPTY, command, run))

  return { command, run }
}

// Nothing to report yet: no title and no items.
function isEmpty(t: Tracker): boolean {
  return t.title === undefined && t.actions.length + t.questions.length + t.decisions.length + (t.sidequests ?? []).length === 0
}

function newlyFinished(before: Tracker, after: Tracker): string[] {
  const all = (t: Tracker) => [...t.actions, ...t.questions, ...(t.sidequests ?? [])]
  const wasOpen = new Set(all(before).filter(item => item.status === 'open').map(item => item.id))

  return all(after).filter(item => item.status !== 'open' && wasOpen.has(item.id)).map(item => item.text)
}

export const register: Register = on => {
  // One update at a time, in the order the replies came.
  let queue: Promise<void> = Promise.resolve()

  // A message the person sends. Not a command, and not one that comes from
  // somewhere else: a scheduled run, a background task, another session, a
  // relay or a plugin. The rest pass, as which kind a surface stamps on the
  // person's typing differs (the desktop app may drive the session as an SDK
  // host, so its messages can arrive as `sdk`).
  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined || e.isMeta === true || NOT_THE_PERSON.has(e.origin.kind)) return next(e)

    // Where a reply waits above the box, the message opens with the question,
    // so the exchange (and the updater) see what it answers.
    let text = e.text
    const id = await read($, replyingTo)
    if (id !== null) {
      const question = (await read($, tracker)).questions.find(item => item.id === id)
      await setReplyingTo($, null)
      if (question !== undefined) text = replyPrefix(question) + e.text.replace(REPLY, '')
    }

    // Where the brief lacks a part Claude hasn't asked about, the message
    // carries a note, unseen by the person, asking Claude to find out. Once.
    const parts = unasked(await read($, tracker))
    if (parts.length === 0) return next(text === e.text ? e : { ...e, text })
    await changeTracker($, now => markAsked(now ?? EMPTY, parts))

    return next({ ...e, text, context: [...(e.context ?? []), askNote(parts)] })
  })

  // The brief rides in Claude's system prompt on every request, after the
  // engine's own sections, so it outlasts the early messages being summarized.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if ((e.traits ?? []).includes('bare')) return composed
    try {
      const text = briefSection(await read($, tracker))
      if (text === undefined) return composed

      return {
        sections: [...composed.sections.filter(section => section.id !== BRIEF_SECTION), { id: BRIEF_SECTION, text, scope: 'session' }],
      }
    } catch {
      return composed
    }
  })

  // Before a file edit or shell command runs: a guardrail check that's on and
  // matches it puts the call to the person, with the guardrail as the reason,
  // whatever the permission mode. Where nobody can be asked (a scheduled run)
  // the call is refused instead. A deny already reached stands; a call that
  // matches nothing keeps the engine's verdict, as does any failure here.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision === 'deny' || e.op !== undefined || !isChecked(e.tool)) return verdict
    try {
      const rules = (await read($, tracker)).rules ?? []
      if (!rules.some(rule => rule.isOn && rule.dismissed !== true)) return verdict
      const needsHome = rules.some(rule => rule.isOn && rule.dismissed !== true && rule.kind === 'inside')
      const home = needsHome ? ((await $.env.get('HOME')) ?? '') : ''
      const hit = matchCall(rules, e.tool, e.input, await $.session.root(), home)
      if (hit === undefined) return verdict
      const canAsk = e.approver !== undefined
      // A real call counts; a plugin's query about one doesn't.
      if (e.tool_use_id !== undefined) await changeTracker($, now => countHit(now ?? EMPTY, hit.rule.id))

      return { decision: canAsk ? 'ask' : 'deny', reason: checkReason(hit.rule, canAsk) }
    } catch {
      return verdict
    }
  })

  // A helper agent's task, noted as it starts: the engine stops listing an
  // agent soon after it ends, before its tracker's update may run.
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    const task = e.description.trim()
    if ('agentId' in started && started.agentId !== undefined && task !== '') {
      const id = started.agentId
      try {
        // The latest few dozen are plenty for one conversation.
        await update($, agentTasks, now => ({ ...Object.fromEntries(Object.entries(now ?? {}).slice(-49)), [id]: task }))
      } catch {
        // The agent has started either way; its tracker falls back to the engine's list.
      }
    }

    return started
  })

  // A file Claude (or a helper agent) changed: the Done check is due again.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const isRefused = 'deny' in result && typeof result.deny === 'string'
    if (!isFileEdit(e.tool) || isRefused || result.isError === true) return result
    try {
      const check = (await read($, tracker)).check
      if (check !== undefined && check.stale !== true) await changeTracker($, now => markStale(now ?? EMPTY))
    } catch {
      // The edit stands either way.
    }

    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.reason === 'answer') {
      // A checkout during the turn moves the conversation to another branch.
      queue = queue
        .then(() => noteBranch($))
        .then(changed => (changed ? refreshOffer($) : undefined))
        .catch(() => undefined)
      // The turn changed files: run the Done check, in the background.
      if ((await read($, tracker)).check?.stale === true) runCheck($).catch(() => undefined)
      const messages = await $.session.messages()
      // The post-mortem's own exchange adds nothing.
      const exchange = 'deny' in messages || isPostmortemTurn(messages) ? undefined : latestExchange(messages, e.answer)

      if (exchange !== undefined) {
        queue = queue
          .then(() => runUpdater($, exchange))
          .catch(async (error: unknown) => {
            const why = (error instanceof Error ? error.message : String(error)).slice(0, 80)
            await update($, note, () => `Couldn't update (${why}). It will try again after the next reply.`)
          })
          // Saying so can fail too, once the mod has reloaded: the queue goes on.
          .catch(() => undefined)
      }
    } else if (e.agentId !== undefined && e.reason === 'answer') {
      const agent = e.agentId
      const messages = await $.session.messages({ agentId: agent })
      const exchange = 'deny' in messages ? undefined : latestExchange(messages, e.answer)

      if (exchange !== undefined) {
        queue = queue.then(() => runSideUpdater($, agent, exchange)).catch(() => undefined)
      }
    }

    return next(e)
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'tracker',
      description: 'Show or hide the tracker; /tracker add <item> or /tracker edit <id> <words> to change it',
    })
    try {
      await load($)
    } catch (error) {
      const why = (error instanceof Error ? error.message : String(error)).slice(0, 80)
      await flashStatus($, `Couldn't load this conversation's saved tracker (${why}).`, 15_000)
    }
    if (!(await read($, isClosed))) {
      // A pane that can't open now waits for /tracker or the Show tracker button.
      openPane($).catch(() => undefined)
    }
    // Which branch this is, and whether an earlier conversation on it left
    // work to carry over: in the background, so the start isn't held up.
    queue = queue
      .then(() => noteBranch($))
      .then(() => refreshOffer($))
      .catch(() => undefined)

    return next(e)
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    const closed = await next(e)

    if (e.origin.kind === 'person') {
      await markClosed($, true)
    }

    return closed
  })

  on('command.run', { command: 'tracker' }, async ($, e) => {
    const typed = e.args.trim()
    const adding = typed.match(ADD)
    const editing = typed.match(EDIT)
    const framing = typed.match(FRAME)
    const settingAside = typed.match(SET_ASIDE)

    if (settingAside !== null && /^r/i.test(settingAside[2] ?? '')) {
      const isDismiss = settingAside[1]?.toLowerCase() === 'dismiss'
      const rule = findRule(await read($, tracker), settingAside[2] ?? '')
      if (rule === undefined) return { text: `There's no check ${settingAside[2]} in the tracker.` }
      await changeTracker($, now => (isDismiss ? dismissRule : restoreRule)(now ?? EMPTY, rule.id))

      return { text: `${isDismiss ? 'Dismissed' : 'Restored (off)'}: ${describe(rule)}` }
    }

    const addingRule = typed.match(RULE_ADD)
    if (addingRule !== null) {
      const word = addingRule[1]?.toLowerCase()
      const kind = word === 'only' ? 'inside' : word
      const one = proposal(kind, addingRule[2], TYPED_REASON)
      if (one === undefined) return { text: `That isn't a ${kind === 'inside' ? 'folder' : `${kind} pattern`} a check can use. ${RULE_USAGE}` }
      let added: Rule | undefined
      await changeTracker($, now => {
        const result = addRule(now ?? EMPTY, one)
        added = result.rule

        return result.tracker
      })

      return { text: `On: ${describe(one)}${added === undefined ? '' : ` [${added.id}]`}. Claude now asks you first.` }
    }
    const switching = typed.match(RULE_SWITCH)
    if (switching !== null) {
      const isOn = switching[1]?.toLowerCase() === 'on'
      const rule = findRule(await read($, tracker), switching[2] ?? '')
      if (rule === undefined || rule.dismissed === true) return { text: `There's no check ${switching[2]} in the tracker.` }
      await changeTracker($, now => setRule(now ?? EMPTY, rule.id, isOn))

      return { text: `${isOn ? 'On' : 'Off'}: ${describe(rule)}` }
    }
    if (/^rules$/i.test(typed)) {
      const rules = ((await read($, tracker)).rules ?? []).filter(rule => rule.dismissed !== true)
      if (rules.length === 0) return { text: `No guardrail checks yet. ${RULE_USAGE}` }

      return {
        text: rules.map(rule => `${rule.isOn ? '●' : '○'} ${describe(rule)} (${ruleMeta(rule)}${rule.isOn ? '' : '; off'}) [${rule.id}]`).join('\n'),
      }
    }
    if (/^rule\b/i.test(typed)) return { text: RULE_USAGE }

    const settingCheck = typed.match(CHECK)
    if (settingCheck !== null) {
      const command = (settingCheck[1] ?? '').trim()
      await changeTracker($, now => setCheck(now ?? EMPTY, command))
      if (command === '') return { text: 'Cleared the Done check.' }
      // The first run starts now, in the background; the pane shows it.
      runCheck($).catch(() => undefined)

      return { text: `Done check set: ${command}. Running it now in the project folder; it runs again after any turn that changes files, and /tracker run runs it on demand.` }
    }
    if (/^run$/i.test(typed)) {
      const t = await read($, tracker)
      if (t.check === undefined) return { text: 'No Done check yet. /tracker check <command> sets one, such as /tracker check npm test.' }
      const result = await runCheck($)

      return { text: result === undefined ? `${t.check.command} is already running.` : runSummary(result.command, result.run) }
    }

    if (settingAside !== null) {
      const verb = settingAside[1]?.toLowerCase()
      const id = settingAside[2] ?? ''
      const found = find(await read($, tracker), id)
      if (found === undefined) return { text: `There's no item ${id} in the tracker.` }
      await changeTracker($, now => (verb === 'dismiss' ? dismiss : restore)(now ?? EMPTY, id))

      return { text: `${verb === 'dismiss' ? 'Dismissed' : 'Restored'}: ${found.item.text}` }
    }

    if (framing !== null) {
      const word = framing[1]?.toLowerCase() ?? 'title'
      const field = (Object.keys(FRAME_WORD) as Framing[]).find(one => FRAME_WORD[one] === word) ?? 'title'
      const words = framing[2] ?? ''
      // "/tracker done a3" reads like ticking a3 off, which a click does.
      if (field === 'doneWhen' && /^[aqdsr]\d+$/i.test(words.trim())) {
        return { text: `To tick ${words.trim()} off, click its box. /tracker done <words> sets what finished looks like.` }
      }
      await changeTracker($, now => frame(now ?? EMPTY, field, words))
      const name = FRAME_NAME[field]
      if (words.trim() === '') {
        if (field === 'guardrails') await changeTracker($, now => clearSuggestions(now ?? EMPTY))

        return { text: `Cleared the ${name}.` }
      }
      // New guardrails: which of them a check can enforce, said either way.
      if (field !== 'guardrails') return { text: `Set the ${name}: ${words.trim()}` }
      const before = await read($, tracker)
      const result = before.rulesFor === before.guardrails ? 'same' : await proposeRules($).catch(() => undefined)

      return { text: `Set the ${name}: ${words.trim()}${result === 'same' ? '' : `\n${aboutChecks(result)}`}` }
    }

    if (adding !== null) {
      const kind = (adding[1]?.toLowerCase() ?? 'action') as Kind
      const line = adding[2] ?? ''
      if (line.trim() === '') return { text: `Type what to add after "/tracker add ${kind}:".` }
      const today = isoDay(await $.clock.now())
      const entry = await readEntry($, kind, line)
      let added = ''
      await changeTracker($, now => {
        const result = add(now ?? EMPTY, kind, entry, today)
        added = result.id

        return result.tracker
      })

      return { text: `Added to ${SECTION[kind]}: ${editLine(kind, entry)}${added === '' ? '' : ` [${added}]`}` }
    }
    if (editing !== null) {
      const id = editing[1] ?? ''
      const found = find(await read($, tracker), id)
      if (found === undefined) return { text: `There's no item ${id} in the tracker.` }
      const line = editing[2] ?? ''
      if (line.trim() === '') return { text: `Type the new words after "/tracker edit ${id}".` }
      const entry = await readEntry($, found.kind, line)
      await changeTracker($, now => edit(now ?? EMPTY, id, entry))

      return { text: `Updated ${SECTION[found.kind].toLowerCase()}: ${editLine(found.kind, entry)}` }
    }
    if (/^show$/i.test(typed)) return { text: asText(await read($, tracker)) }
    // Typed right after the start, these can beat its background branch check.
    if (/^(pr|carry)$/i.test(typed)) await noteBranch($).catch(() => false)
    if (/^pr$/i.test(typed)) return { text: await requestPr($) }
    if (/^carry$/i.test(typed)) {
      const t = await read($, tracker)
      if (t.branch === undefined) return { text: "This conversation isn't on a branch of its own, so there's nothing to carry over." }
      if (t.carry?.status === 'carried') return { text: 'This conversation already carried over earlier work.' }
      // Asked for by name: a declined offer is looked for again.
      if (t.carry?.status === 'declined') await changeTracker($, now => { const { carry: _, ...rest } = now ?? EMPTY; return rest })
      await refreshOffer($)
      const found = await read($, offer)
      if (found === null) return { text: `Nothing to carry over: no earlier conversation on ${t.branch.name} has open work, decisions or a brief.` }

      return { text: await carryFrom($, found) }
    }
    if (/^post-?mortem$/i.test(typed)) {
      await requestPostmortem($)

      return { text: 'Asked Claude for the post-mortem. Its reply will link the page.' }
    }
    if (/^scan$/i.test(typed)) {
      // Behind any update under way; the reply waits for the scan to finish.
      let said = ''
      const run = queue.then(async () => {
        said = await runScan($)
      })
      queue = run.catch(() => undefined)
      try {
        await run
      } catch (error) {
        return { text: `The scan failed (${(error instanceof Error ? error.message : String(error)).slice(0, 80)}).` }
      }

      return { text: `${said}\n\n${asText(await read($, tracker))}` }
    }
    if (typed !== '') return { text: USAGE }

    const pane = (await $.ui.panes()).find(one => one.id === PANE)

    if (pane?.isPlaced === true && pane.isShown) {
      await closePane($)

      return { text: 'Tracker closed.' }
    }

    // Where nothing draws the pane (a cloud session), the tracker comes back
    // as the command's text instead.
    return (await openPane($)) ? { text: 'Tracker opened.' } : { text: asText(await read($, tracker)) }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const t = await read($, tracker)
    const closed = await read($, isClosed)
    const id = await read($, replyingTo)
    const question = id === null ? undefined : t.questions.find(item => item.id === id)

    if (e.props.hasSurvey || (!closed && question === undefined)) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {question === undefined ? null : (
          <Box flexDirection="row" gap={1}>
            <Box flexShrink={1}>
              <Text>
                <Text dimColor>Replying to:</Text> {question.text}
              </Text>
            </Box>
            <Button key="cancel-reply" label="Cancel" plain dimColor onPress={() => setReplyingTo($, null)} />
          </Box>
        )}
        {closed ? (
          <Box flexDirection="row" gap={1}>
            <Button key="show" label="Show tracker" onPress={() => openPane($)} />
            <Text dimColor>{summary(t)}</Text>
          </Box>
        ) : null}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const t = await read($, tracker)
    const status = await read($, note)
    const carryOffer = await read($, offer)

    // Each action item's checkbox: a click ticks or unticks it.
    const checkbox = (id: string, glyph: string, isFinished: boolean) => (
      <Button
        key={`tick:${id}`}
        label={glyph}
        plain
        dimColor={isFinished}
        onPress={async () => {
          const today = isoDay(await $.clock.now())
          await changeTracker($, now => toggle(now ?? EMPTY, id, today))
        }}
      />
    )

    // An item's words, struck once finished. Plain text: a desktop draws a
    // Button natively, without its children's strikethrough, and its
    // transcript doesn't scroll to a row, so the words aren't clickable.
    const words = (isFinished: boolean, text: string, meta: string | undefined, lead?: string) => (
      <Text dimColor={isFinished}>
        {lead === undefined ? null : <Text bold>{lead} </Text>}
        <Text strikethrough={isFinished}>{text}</Text>
        {meta === undefined ? null : <Text dimColor> ({meta})</Text>}
      </Text>
    )

    // What the person can do with an item, shown while the pointer is over its
    // row: ✎ puts its /tracker edit in the message box, ✕ dismisses it. A
    // gutter is kept for them so nothing shifts when they show.
    const tools = (item: { id: string; text: string }, kind: Kind) => (
      <Box width={4} flexShrink={0}>
        <Box display="none" hover={{ display: 'flex' }} flexDirection="row" gap={1}>
          <Button
            key={`edit:${item.id}`}
            label="✎"
            plain
            dimColor
            onPress={() => startCommand($, `/tracker edit ${item.id} ${editLine(kind, item)}`)}
          />
          <Button
            key={`dismiss:${item.id}`}
            label="✕"
            plain
            dimColor
            onPress={() => changeTracker($, now => dismiss(now ?? EMPTY, item.id))}
          />
        </Box>
      </Box>
    )

    // An item's line, keyed so the pointer over it reveals its tools.
    const row = (item: { id: string; text: string }, kind: Kind, line: RenderChildren[]) => (
      <Box key={`row:${item.id}`} flexDirection="row" gap={1}>
        {line}
        {tools(item, kind)}
      </Box>
    )

    const actionRow = (item: ActionItem) => {
      const isDone = item.status === 'done'

      return row(item, 'action', [
        checkbox(item.id, isDone ? '☑' : '☐', isDone),
        <Box flexShrink={1}>{words(isDone, item.text, actionMeta(item))}</Box>,
      ])
    }

    // A question's mark starts a reply to it in the message box.
    const questionRow = (item: Question) => {
      const isResolved = item.status === 'resolved'

      return row(item, 'question', [
        <Button
          key={`ask:${item.id}`}
          label={isResolved ? '✓' : '?'}
          plain
          dimColor={isResolved}
          onPress={() => replyTo($, item)}
        />,
        <Box flexShrink={1}>{words(isResolved, item.text, questionMeta(item))}</Box>,
      ])
    }

    const sidequestRow = (item: Sidequest) => {
      const isDone = item.status === 'done'

      return row(item, 'sidequest', [
        checkbox(item.id, isDone ? '☑' : '☐', isDone),
        <Box flexShrink={1}>{words(isDone, item.text, sidequestMeta(item))}</Box>,
      ])
    }

    const decisionRow = (item: Decision) =>
      row(item, 'decision', [
        <Box flexShrink={1}>{words(false, item.text, item.reason, `${shortDate(item.decidedOn)}:`)}</Box>,
      ])

    // A section's heading with how many items it holds, finished ones
    // included, and a + that starts a /tracker add in the message box.
    const heading = (kind: Kind, count: number) => (
      <Box flexDirection="row" gap={1}>
        <Text bold>{`${SECTION[kind]} (${count})`}</Text>
        <Button key={`add:${kind}`} label="+" plain dimColor onPress={() => startCommand($, `/tracker add ${kind}: `)} />
      </Box>
    )

    const kept = <T extends { dismissed?: true }>(items: T[]) => items.filter(item => item.dismissed !== true)
    const actions = openFirst(kept(t.actions), item => item.status === 'open', item => item.doneOn ?? '')
    const questions = openFirst(kept(t.questions), item => item.status === 'open', item => item.resolvedOn ?? '')
    const decisions = kept(t.decisions).sort((a, b) => b.decidedOn.localeCompare(a.decidedOn))
    const sidequests = openFirst(kept(t.sidequests ?? []), item => item.status === 'open', item => item.doneOn ?? '')
    const dismissed = [...t.actions, ...t.questions, ...t.decisions, ...(t.sidequests ?? [])].filter(
      item => item.dismissed === true,
    )
    const isDismissedShown = await read($, showDismissed)
    const openedDone = await read($, shownDone)

    // A section's rows: its open items, then, when any are finished, a
    // Completed line, folded until clicked, that shows them or folds them away.
    const sectionRows = <T extends { id: string; status: string }>(kind: Kind, items: T[], draw: (item: T) => RenderChildren) => {
      const open = items.filter(item => item.status === 'open')
      const finished = items.filter(item => item.status !== 'open')
      const isFolded = !openedDone.includes(kind)

      return [
        ...open.map(draw),
        ...(finished.length === 0
          ? []
          : [
              <Button
                key={`done:${kind}`}
                label={`${isFolded ? '▸' : '▾'} Completed (${finished.length})`}
                plain
                dimColor
                onPress={() =>
                  update($, shownDone, now => (isFolded ? [...(now ?? []), kind] : (now ?? []).filter(one => one !== kind)))
                }
              />,
              ...(isFolded ? [] : finished.map(draw)),
            ]),
      ]
    }
    const sides = shownSides(t)

    // One helper agent's items, straight under the heading: its open items and
    // decisions, then its finished items folded under a Completed line, as in
    // the sections above. Named by its task where that's known, or numbered
    // among several. Its checkboxes tick its own items; the rest reads.
    const sideGroup = (side: Side, index: number) => {
      const s = side.tracker
      const label = sideLabel(side, index, sides.length)
      const foldKey = `side:${side.agent}`
      const isFolded = !openedDone.includes(foldKey)
      const tick = (id: string, isDone: boolean) => (
        <Button
          key={`side-tick:${side.agent}:${id}`}
          label={isDone ? '☑' : '☐'}
          plain
          dimColor={isDone}
          onPress={async () => {
            const today = isoDay(await $.clock.now())
            await changeTracker($, now => toggleSide(now ?? EMPTY, side.agent, id, today))
          }}
        />
      )
      const line = (key: string, mark: RenderChildren, body: RenderChildren) => (
        <Box key={`side-row:${side.agent}:${key}`} flexDirection="row" gap={1}>
          {mark}
          <Box flexShrink={1}>{body}</Box>
        </Box>
      )
      const actionLine = (item: ActionItem) =>
        line(item.id, tick(item.id, item.status === 'done'), words(item.status === 'done', item.text, actionMeta(item)))
      const questionLine = (item: Question) =>
        line(
          item.id,
          <Text dimColor={item.status === 'resolved'}>{item.status === 'resolved' ? '✓' : '?'}</Text>,
          words(item.status === 'resolved', item.text, questionMeta(item)),
        )
      const sidequestLine = (item: Sidequest) =>
        line(item.id, tick(item.id, item.status === 'done'), words(item.status === 'done', item.text, sidequestMeta(item)))
      const isOpen = (item: { status: string }) => item.status === 'open'
      const finished = [
        ...s.actions.filter(item => !isOpen(item)).map(actionLine),
        ...s.questions.filter(item => !isOpen(item)).map(questionLine),
        ...(s.sidequests ?? []).filter(item => !isOpen(item)).map(sidequestLine),
      ]

      return (
        <Box key={`side-group:${side.agent}`} flexDirection="column" marginTop={index === 0 ? 0 : 1}>
          {label === undefined ? null : <Text dimColor>{label}</Text>}
          <Box flexDirection="column" marginLeft={label === undefined ? 0 : 2}>
            {s.actions.filter(isOpen).map(actionLine)}
            {s.questions.filter(isOpen).map(questionLine)}
            {(s.sidequests ?? []).filter(isOpen).map(sidequestLine)}
            {s.decisions.map(item => line(item.id, <Text dimColor>·</Text>, words(false, item.text, item.reason, `${shortDate(item.decidedOn)}:`)))}
            {finished.length === 0 ? null : (
              <Button
                key={`done:side:${side.agent}`}
                label={`${isFolded ? '▸' : '▾'} Completed (${finished.length})`}
                plain
                dimColor
                onPress={() =>
                  update($, shownDone, now => (isFolded ? [...(now ?? []), foldKey] : (now ?? []).filter(one => one !== foldKey)))
                }
              />
            )}
            {isFolded ? null : finished}
          </Box>
        </Box>
      )
    }

    // The title, goal and brief at the top, each with an ✎ shown while the
    // pointer is over it that puts its /tracker command in the message box.
    const framing = (field: Framing, body: RenderChildren, current: string | undefined) => (
      <Box key={`frame:${field}`} flexDirection="row" gap={1}>
        <Box flexShrink={1}>{body}</Box>
        <Box width={2} flexShrink={0}>
          <Box display="none" hover={{ display: 'flex' }}>
            <Button
              key={`set:${field}`}
              label="✎"
              plain
              dimColor
              onPress={() => startCommand($, `/tracker ${FRAME_WORD[field]} ${current ?? ''}`)}
            />
          </Box>
        </Box>
      </Box>
    )

    // The guardrail checks, under the Guardrails line: a ● or ○ that turns one
    // on or off, what it asks about and why, and an ✕ while the pointer is
    // over it that sets it aside.
    const shownRules = (t.rules ?? []).filter(rule => rule.dismissed !== true)
    // Guardrails the model found nothing checkable in say so, so nobody looks
    // for a ○ that was never coming.
    const hasNoChecks = t.guardrails !== undefined && t.rulesFor === t.guardrails && (t.rules ?? []).length === 0
    const rulesBlock =
      shownRules.length === 0 ? (
        hasNoChecks ? (
          <Box key="rules" marginLeft={2}>
            <Text dimColor>No checks fit these guardrails. /tracker rule adds one.</Text>
          </Box>
        ) : null
      ) : (
        <Box key="rules" flexDirection="column" marginLeft={2}>
          {shownRules.some(rule => !rule.isOn) ? (
            <Text dimColor>Suggested checks: click ○ to turn one on, and Claude asks you before a matching call.</Text>
          ) : null}
          {shownRules.map(rule => (
            <Box key={`rule-row:${rule.id}`} flexDirection="row" gap={1}>
              <Button
                key={`rule:${rule.id}`}
                label={rule.isOn ? '●' : '○'}
                plain
                dimColor={!rule.isOn}
                onPress={() => changeTracker($, now => setRule(now ?? EMPTY, rule.id, !rule.isOn))}
              />
              <Box flexShrink={1}>
                <Text dimColor={!rule.isOn}>
                  {describe(rule)}
                  <Text dimColor> ({ruleMeta(rule)})</Text>
                </Text>
              </Box>
              <Box width={2} flexShrink={0}>
                <Box display="none" hover={{ display: 'flex' }}>
                  <Button
                    key={`rule-dismiss:${rule.id}`}
                    label="✕"
                    plain
                    dimColor
                    onPress={() => changeTracker($, now => dismissRule(now ?? EMPTY, rule.id))}
                  />
                </Box>
              </Box>
            </Box>
          ))}
        </Box>
      )
    const dismissedRules = (t.rules ?? []).filter(rule => rule.dismissed === true)
    const dismissedCount = dismissed.length + dismissedRules.length

    // The Done check, under the Done line: its mark (✓ passed, ✗ failed,
    // ○ not run, … running), the command and how it last went, a Run button,
    // an ✎ while the pointer is over it, and a failure's last lines.
    const isChecking = await read($, checking)
    const check = t.check
    const failedTail =
      check?.last === undefined || check.last.passed || isChecking ? [] : check.last.tail.split('\n').filter(one => one.trim() !== '').slice(-6)
    const checkBlock =
      check === undefined ? null : (
        <Box key="check" flexDirection="column" marginLeft={2}>
          <Box flexDirection="row" gap={1}>
            <Text
              color={isChecking || check.last === undefined ? undefined : check.last.passed ? 'success' : 'error'}
              dimColor={isChecking || check.last === undefined}
            >
              {checkMark(check, isChecking)}
            </Text>
            <Box flexShrink={1}>
              <Text>
                <Text mono>{check.command}</Text>
                <Text dimColor> ({checkState(check, isChecking)})</Text>
              </Text>
            </Box>
            {isChecking ? null : (
              <Button
                key="check-run"
                label="Run"
                plain
                dimColor
                onPress={() => {
                  runCheck($).catch(() => undefined)
                }}
              />
            )}
            <Box width={2} flexShrink={0}>
              <Box display="none" hover={{ display: 'flex' }}>
                <Button key="check-edit" label="✎" plain dimColor onPress={() => startCommand($, `/tracker check ${check.command}`)} />
              </Box>
            </Box>
          </Box>
          {failedTail.length === 0 ? null : (
            <Box key="check-tail" flexDirection="column" marginLeft={2}>
              {failedTail.map(one => (
                <Text dimColor mono wrap="truncate-end">
                  {one}
                </Text>
              ))}
            </Box>
          )}
        </Box>
      )

    return (
      <Box flexDirection="column">
        {/* Hide closes the pane as /tracker does, so "Show tracker" then waits
            above the message box. The desktop app's own ✕ and its side-panel
            toggle don't always reach the mod: the toggle never tells the engine,
            so with it the tracker can't know the pane is out of sight. */}
        <Box key="top" flexDirection="row" gap={1}>
          <Box flexGrow={1} flexShrink={1}>
            {framing(
              'title',
              t.title === undefined ? (
                <Text dimColor bold size="heading">
                  Untitled conversation
                </Text>
              ) : (
                <Text bold size="heading">
                  {t.title}
                </Text>
              ),
              t.title,
            )}
          </Box>
          <Button key="hide" label="Hide" plain dimColor onPress={() => closePane($)} />
        </Box>
        {framing(
          'goal',
          <Text dimColor>
            <Text bold>Goal:</Text> {t.goal ?? 'not clear yet'}
          </Text>,
          t.goal,
        )}
        {BRIEF.flatMap(part => [
          framing(
            part,
            <Text dimColor>
              <Text bold>{BRIEF_LABEL[part]}:</Text> {t[part] ?? 'not set yet'}
            </Text>,
            t[part],
          ),
          ...(part === 'guardrails' && rulesBlock !== null ? [rulesBlock] : []),
          ...(part === 'doneWhen' && checkBlock !== null ? [checkBlock] : []),
        ])}
        {status === null ? null : (
          <Box key="status" marginTop={1}>
            <Text dimColor>{status}</Text>
          </Box>
        )}
        {carryOffer === null ? null : (
          <Box key="offer" flexDirection="column" marginTop={1}>
            <Text>
              <Text bold>Earlier on {carryOffer.branch}:</Text> {offerLine(carryOffer)}
            </Text>
            <Text dimColor>
              From "{carryOffer.title}" ({shortDate(carryOffer.savedAt.slice(0, 10))})
            </Text>
            <Box flexDirection="row" gap={1}>
              <Button key="carry" label="Carry over" onPress={() => carryFrom($, carryOffer)} />
              <Button key="carry-no" label="Not now" plain dimColor onPress={() => declineCarry($, carryOffer)} />
            </Box>
          </Box>
        )}
        <Box flexDirection="column" marginTop={1}>
          {heading('action', actions.length)}
          {actions.length === 0 ? <Text dimColor>None yet.</Text> : sectionRows('action', actions, actionRow)}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          {heading('question', questions.length)}
          {questions.length === 0 ? <Text dimColor>None yet.</Text> : sectionRows('question', questions, questionRow)}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          {heading('decision', decisions.length)}
          {decisions.length === 0 ? <Text dimColor>None yet.</Text> : decisions.map(decisionRow)}
        </Box>
        {sidequests.length === 0 ? null : (
          <Box flexDirection="column" marginTop={1}>
            {heading('sidequest', sidequests.length)}
            {sectionRows('sidequest', sidequests, sidequestRow)}
          </Box>
        )}
        {sides.length === 0 ? null : (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>{`Helper agents (${sides.reduce((total, side) => total + sideSize(side.tracker), 0)})`}</Text>
            {sides.map(sideGroup)}
          </Box>
        )}
        {dismissedCount === 0 ? null : (
          <Box flexDirection="column" marginTop={1}>
            <Button
              key="dismissed"
              label={`${isDismissedShown ? '▾' : '▸'} Dismissed (${dismissedCount})`}
              plain
              dimColor
              onPress={() => update($, showDismissed, now => !(now ?? false))}
            />
            {isDismissedShown
              ? dismissed.map(item => (
                  <Box flexDirection="row" gap={1}>
                    <Box flexShrink={1}>
                      <Text dimColor>{item.text}</Text>
                    </Box>
                    <Button
                      key={`restore:${item.id}`}
                      label="Restore"
                      plain
                      dimColor
                      onPress={() => changeTracker($, now => restore(now ?? EMPTY, item.id))}
                    />
                  </Box>
                ))
              : null}
            {isDismissedShown
              ? dismissedRules.map(rule => (
                  <Box flexDirection="row" gap={1}>
                    <Box flexShrink={1}>
                      <Text dimColor>{describe(rule)}</Text>
                    </Box>
                    <Button
                      key={`restore:${rule.id}`}
                      label="Restore"
                      plain
                      dimColor
                      onPress={() => changeTracker($, now => restoreRule(now ?? EMPTY, rule.id))}
                    />
                  </Box>
                ))
              : null}
          </Box>
        )}
        <Box key="bar" flexDirection="row" flexWrap="wrap" gap={1} marginTop={1}>
          {t.branch === undefined ? null : <Button key="pr" label="PR description" onPress={() => requestPr($)} />}
          {isEmpty(t) ? null : <Button key="postmortem" label="Post-mortem" onPress={() => requestPostmortem($)} />}
          {/* The scan, queued behind any update in flight; a failure is said on the status line. */}
          <Button
            key="scan"
            label="Scan earlier messages"
            onPress={() => {
              queue = queue
                .then(async () => {
                  await runScan($)
                })
                .catch(async (error: unknown) => {
                  const why = (error instanceof Error ? error.message : String(error)).slice(0, 80)
                  await flashStatus($, `The scan failed (${why}).`, 15_000)
                })
                .catch(() => undefined)
            }}
          />
        </Box>
      </Box>
    )
  })
}
