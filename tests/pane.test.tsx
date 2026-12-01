import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Rule, Tracker } from '../types'
import { add, dismiss, edit, onSide, restore } from '../hooks/edits'
import { editLine, parseEntry } from '../hooks/entry'
import { decode, encode } from '../hooks/saved'
import { ASK_MARK, askNote, briefSection, POSTMORTEM_MARK, postmortemRequest, PR_MARK, unasked } from '../hooks/brief'
import { branchOf, carryOver, copyFromGit, GIT_BRANCH, GIT_DEFAULT, GIT_WHERE, latestOffer } from '../hooks/branch'
import { checkReason, countHit, isInside, matchCall, matchesCommand, matchesPath, proposal, rulesPrompt } from '../hooks/rules'
import { checkMark, checkState, markStale, recordRun, runFailed, runSummary, setCheck, shellArgv, tailOf } from '../hooks/check'
import { applyChanges, buildPrompt, earlierStretches, isPostmortemTurn, latestExchange, parseChanges } from '../hooks/updater'

const PANE = {
  plugin: 'conversation-tracker',
  component: 'Pane',
  requestId: 'tracker',
  props: {
    title: 'Tracker',
    isFocused: false,
    bodyColumns: 44,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'conversation-tracker',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const SAMPLE: Tracker = {
  actions: [
    { id: 'a1', text: 'Send revised proposal to client', owner: 'me', due: '2026-11-07', status: 'open' },
    { id: 'a2', text: 'Set up the Stripe test account', owner: 'Claude', status: 'open' },
    { id: 'a3', text: 'Book onboarding call with the design partner', due: '2026-11-04', status: 'open' },
    { id: 'a4', text: 'Collect competitor pricing screenshots', owner: 'Claude', status: 'done', doneOn: '2026-10-29' },
    { id: 'a5', text: 'Draft pricing page copy', status: 'done', doneOn: '2026-10-30' },
  ],
  questions: [
    { id: 'q1', text: 'What is the launch date?', status: 'open' },
    { id: 'q2', text: 'Does the free tier need a seat limit?', status: 'open' },
    {
      id: 'q3',
      text: 'Stripe or Paddle for payments?',
      status: 'resolved',
      answer: 'Stripe, since the account already exists',
      resolvedOn: '2026-10-30',
    },
  ],
  decisions: [
    { id: 'd1', text: 'Launch with monthly billing only', reason: 'simpler to support', decidedOn: '2026-10-29' },
    { id: 'd2', text: 'Use Stripe for payments', reason: 'account already set up', decidedOn: '2026-10-30' },
    { id: 'd3', text: 'Cap the free tier at 3 seats', reason: 'keeps support load low', decidedOn: '2026-10-31' },
  ],
}

// The session's values, kept in memory, with the engine's own band beneath.
// A call on `$` is answered `{ value }`; the tracker is stored with its tag.
// Each map is seated once; a test watches its writes through `watchers`.
const watchers = new WeakMap<Map<string, unknown>, ((key: string, value: unknown) => void)[]>()
// The files each seated map's session wrote, by path, in the conversation
// `conv-1` under the home folder `/home/test`.
const disks = new WeakMap<Map<string, unknown>, Map<string, string>>()
const SAVED_AT = '/home/test/.claude/conversation-tracker/conv-1.json'

// The styled runs inside a found Text: its child Text elements, with their props.
function runs(found: { children?: unknown } | undefined): { props: Record<string, unknown> }[] {
  return ((found?.children ?? []) as unknown[]).filter(
    (child): child is { props: Record<string, unknown> } => typeof child === 'object' && child !== null && 'props' in child,
  )
}

function holdsUndefined(value: unknown): boolean {
  if (value === undefined) return true
  if (typeof value !== 'object' || value === null) return false

  return Object.values(value).some(holdsUndefined)
}

function seat(on: On, saved: Map<string, unknown>) {
  if (watchers.has(saved)) return
  watchers.set(saved, [])
  const files = new Map<string, string>()
  disks.set(saved, files)
  on('session.id', () => ({ value: 'conv-1' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/test' : undefined }))
  on('fs.exists', ($, e) => ({ value: files.has(e.path) }))
  on('fs.read', ($, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', ($, e) => {
    files.set(e.path, e.text)

    return { value: undefined }
  })
  let version = 0
  on('state.get', ($, e) => ({ value: { value: saved.get(e.key), version } }))
  on('state.set', ($, e) => {
    // The engine takes JSON data only: a field left undefined is refused.
    if (holdsUndefined(e.value)) throw new Error(`state.set ${e.key}: a field is undefined`)
    saved.set(e.key, e.value)
    version += 1
    for (const watch of watchers.get(saved) ?? []) watch(e.key, e.value)

    return { value: { isSet: true, version } }
  })
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)

    return <Box />
  })
}

function stored(t: Tracker) {
  return { shape: 'tracker-1', value: t }
}

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

// The heading texts of the pane's sections, in order.
async function headings(ui: { findAll: (query: { type: string; text: RegExp }) => Promise<{ text?: string }[]> }): Promise<(string | undefined)[]> {
  return (await ui.findAll({ type: 'Text', text: /^(Action items|Open questions|Decisions|Sidequests|Helper agents) \(\d+\)$/ })).map(one => one.text)
}

test('the pane shows each section with its count, finished items folded, and the button bar, on every surface', async ($, on) => {
  seat(on, new Map([['tracker', stored(SAMPLE)]]))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect(await headings(ui)).toEqual(['Action items (5)', 'Open questions (3)', 'Decisions (3)'])
    // No count summary line any more.
    expect(await ui.find({ type: 'Text', text: /open ·/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /^Send revised proposal/ }))?.text).toBe(
      'Send revised proposal to client (owner: me, due: Nov 7)',
    )
    expect((await ui.find({ type: 'Text', text: /^Oct 29:/ }))?.text).toBe(
      'Oct 29: Launch with monthly billing only (simpler to support)',
    )
    // Finished items start folded under their Completed line.
    expect((await ui.find({ key: 'done:action' }))?.text).toBe('▸ Completed (2)')
    expect((await ui.find({ key: 'done:question' }))?.text).toBe('▸ Completed (1)')
    expect(await ui.find({ type: 'Text', text: /^Draft pricing page copy/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^Stripe or Paddle/ })).toBeUndefined()
    // The bar at the bottom: side by side, wrapping where the pane is narrow.
    expect((await ui.find({ key: 'bar' }))?.props).toMatchObject({ flexDirection: 'row', flexWrap: 'wrap' })
    expect((await ui.find({ key: 'postmortem' }))?.text).toBe('Post-mortem')
    expect((await ui.find({ key: 'scan' }))?.text).toBe('Scan earlier messages')
    // Off a branch, no PR description button.
    expect(await ui.find({ key: 'pr' })).toBeUndefined()
    await ui.unmount()
  }
})

test('a conversation starts with an empty tracker', async $ => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await headings(ui)).toEqual(['Action items (0)', 'Open questions (0)', 'Decisions (0)'])
  expect(await ui.findAll({ type: 'Text', text: 'None yet.' })).toHaveLength(3)
  // Nothing to report yet, so the bar holds only the scan.
  expect(await ui.find({ key: 'postmortem' })).toBeUndefined()
  expect(await ui.find({ key: 'scan' })).toBeDefined()
  await ui.unmount()
})

test('a value an earlier version stored is declined', async ($, on) => {
  on('state.get', ($, e) => ({ value: { value: e.key === 'tracker' ? { actions: 'old' } : undefined, version: 1 } }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await headings(ui)).toEqual(['Action items (0)', 'Open questions (0)', 'Decisions (0)'])
  await ui.unmount()
})

const ANSWER = 'Monthly billing only it is. I will send the proposal by Friday. What is the launch date?'

// Stands in for the engine around one turn's end, with the model's reply
// given: register it before the test's first call on `$`. `end` ends the turn
// and waits until the updater has finished; `prompts` holds what it sent.
function aTurn(on: On, saved: Map<string, unknown>, reply: string) {
  const prompts: string[] = []
  let finished!: () => void
  const done = new Promise<void>(resolve => {
    finished = resolve
  })

  seat(on, saved)
  watchers.get(saved)?.push((key, value) => {
    if (key === 'note' && value !== 'Updating…') finished()
  })
  mock.clock(on, { now: new Date(2026, 9, 31, 12).getTime() })
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'Earlier prompt', toolUses: [] },
      { role: 'assistant', text: 'Earlier answer', toolUses: [] },
      {
        role: 'user',
        text: "Let's launch with monthly billing only, it's simpler to support. Can you send the revised proposal to the client by Friday?",
        toolUses: [],
      },
      { role: 'assistant', text: '', toolUses: [] },
      { role: 'user', text: '', toolUses: [], toolResults: [] },
      { role: 'assistant', text: ANSWER, toolUses: [] },
    ],
  }))
  on('model.complete', ($, e) => {
    prompts.push(e.prompt)

    return { value: { isAnswered: true, text: reply, usage: USAGE } }
  })
  on('turn.complete', ($, e) => ({ text: e.answer }))

  return {
    prompts,
    end: async ($: Engine) => {
      await $.turn.complete({ answer: ANSWER, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
      await done
    },
  }
}

async function endTurn($: Engine, on: On, saved: Map<string, unknown>, reply: string): Promise<string[]> {
  const turn = aTurn(on, saved, reply)
  await turn.end($)

  return turn.prompts
}

test('after a reply, the updater adds what the exchange settled', async ($, on) => {
  const saved = new Map<string, unknown>()
  const prompts = await endTurn(
    $,
    on,
    saved,
    '```json\n{"actions":[{"text":"Send revised proposal to client","owner":"Claude","due":"2026-11-06"}],' +
      '"questions":[{"text":"What is the launch date?"}],' +
      '"decisions":[{"text":"Launch with monthly billing only","reason":"simpler to support"}],"updates":[]}\n```',
  )

  // The model sees today's date and only the latest exchange.
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('Today is Saturday, 2026-10-31.')
  expect(prompts[0]).toContain('send the revised proposal to the client by Friday')
  expect(prompts[0]).not.toContain('Earlier prompt')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await headings(ui)).toEqual(['Action items (1)', 'Open questions (1)', 'Decisions (1)'])
  expect((await ui.find({ type: 'Text', text: /^Send revised proposal/ }))?.text).toBe(
    'Send revised proposal to client (owner: Claude, due: Nov 6)',
  )
  expect(await ui.find({ type: 'Text', text: 'What is the launch date?' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Oct 31:/ }))?.text).toBe(
    'Oct 31: Launch with monthly billing only (simpler to support)',
  )
  expect(saved.get('note')).toBe(null)
  await ui.unmount()
})

test('a reply the updater cannot read changes nothing and says so', async ($, on) => {
  const saved = new Map<string, unknown>()
  await endTurn($, on, saved, 'Sorry, I am not sure.')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await headings(ui)).toEqual(['Action items (0)', 'Open questions (0)', 'Decisions (0)'])
  expect((await ui.find({ type: 'Text', text: /^Couldn't read/ }))?.text).toBe(
    "Couldn't read the update. It will try again after the next reply.",
  )
  await ui.unmount()
})

test('merging skips repeats and fills only missing owners and due dates', () => {
  const changes = parseChanges(
    JSON.stringify({
      actions: [
        { text: 'send revised proposal to client!' },
        { text: 'Write the FAQ', owner: 'me', due: 'next week' },
        { text: '   ' },
      ],
      questions: [{ text: 'What is the launch date' }],
      decisions: [{ text: 'Use Stripe for payments.' }],
      updates: [
        { id: 'a2', owner: 'me', due: '2026-11-09' },
        { id: 'a3', owner: 'Dana' },
        { id: 'a5', due: '2026-11-09' },
      ],
    }),
  )
  expect(changes).toBeDefined()
  if (changes === undefined) return

  const merged = applyChanges(SAMPLE, changes, '2026-10-31')

  // Repeats of existing items, however punctuated, are left out.
  expect(merged.actions.map(item => item.text)).toEqual([...SAMPLE.actions.map(item => item.text), 'Write the FAQ'])
  expect(merged.questions).toHaveLength(SAMPLE.questions.length)
  expect(merged.decisions).toHaveLength(SAMPLE.decisions.length)
  // A date that is not YYYY-MM-DD is dropped; new ids follow the old ones.
  expect(merged.actions.at(-1)).toEqual({ id: 'a6', text: 'Write the FAQ', owner: 'me', status: 'open' })
  // An owner already set stays; a missing one is filled; done items are left alone.
  expect(merged.actions[1]).toEqual({ ...SAMPLE.actions[1], due: '2026-11-09' })
  expect(merged.actions[2]).toEqual({ ...SAMPLE.actions[2], owner: 'Dana' })
  expect(merged.actions[4]).toEqual(SAMPLE.actions[4])
})

test('the updater ticks off finished items and resolves answered questions', async ($, on) => {
  const saved = new Map<string, unknown>([
    [
      'tracker',
      stored({
        actions: [
          { id: 'a1', text: 'Draft the FAQ', owner: 'Claude', due: '2026-11-06', status: 'open' },
          { id: 'a2', text: 'Write release notes', status: 'open', locked: true },
        ],
        questions: [{ id: 'q1', text: 'Who owns the launch email?', status: 'open' }],
        decisions: [],
      }),
    ],
  ])
  const prompts = await endTurn(
    $,
    on,
    saved,
    '{"done":[{"id":"a1","how":"you finished it"},{"id":"a2"},{"id":"zz"}],"resolved":[{"id":"q1","answer":"Dana owns it"}]}',
  )

  expect(prompts[0]).toContain('- action a2 [open, locked] Write release notes')

  saved.set('shownDone', ['action', 'question'])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await headings(ui)).toEqual(['Action items (2)', 'Open questions (1)', 'Decisions (0)'])
  expect((await ui.find({ type: 'Text', text: /^Draft the FAQ/ }))?.text).toBe('Draft the FAQ (done Oct 31, you finished it)')
  expect((await ui.find({ type: 'Text', text: /^Who owns/ }))?.text).toBe(
    'Who owns the launch email? (done Oct 31, Dana owns it)',
  )
  // Locked details don't stop a tick the conversation shows.
  expect((await ui.find({ type: 'Text', text: /^Write release notes/ }))?.text).toBe('Write release notes (done Oct 31)')
  expect((await ui.find({ key: 'tick:a1' }))?.text).toBe('☑')
  expect((await ui.find({ key: 'ask:q1' }))?.text).toBe('✓')
  expect((await ui.find({ key: 'tick:a2' }))?.text).toBe('☑')
  // Said on the pane's status line, not in a toast headed with the mod's name.
  expect(saved.get('note')).toBe('Ticked off: Draft the FAQ; Write release notes; Who owns the launch email?. Untick it to undo.')
  await ui.unmount()
})

test('unticking a finished item reopens it, on every surface', async ($, on) => {
  // Finished action items shown, as after a click on their Completed line.
  const saved = new Map<string, unknown>([['shownDone', ['action']]])
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 10, 2, 9).getTime() })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    saved.set('tracker', stored({ ...SAMPLE, actions: SAMPLE.actions.map(item => (item.id === 'a5' ? { ...item, doneNote: 'you finished it' } : item)) }))
    const ui = await $.ui.mount({ ...PANE, surface })

    await ui.press({ key: 'tick:a5' })
    const after = (saved.get('tracker') as { value: Tracker }).value

    expect(after.actions[4]).toEqual({ id: 'a5', text: 'Draft pricing page copy', status: 'open' })
    // Everything else is as it was.
    expect(after.actions.slice(0, 4)).toEqual(SAMPLE.actions.slice(0, 4))
    expect(after.questions).toEqual(SAMPLE.questions)
    expect(after.decisions).toEqual(SAMPLE.decisions)
    await ui.unmount()
  }
})

test('ticking an open item finishes it today', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 10, 2, 9).getTime() })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'tick:a1' })
  const after = (saved.get('tracker') as { value: Tracker }).value

  expect(after.actions[0]).toEqual({ ...SAMPLE.actions[0], status: 'done', doneOn: '2026-11-02' })
  await ui.unmount()
})

function trackerIn(saved: Map<string, unknown>): Tracker {
  return (saved.get('tracker') as { value: Tracker }).value
}

// The message box, as the engine beneath holds it: `fills` records each fill;
// `takes` false stands for a box that refuses one, as one an app draws may.
function messageBox(on: On, draft: string, takes: boolean) {
  const fills: { text: string; mode: string }[] = []
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }))
  on('prompt.fill', ($, e) => {
    fills.push({ text: e.text, mode: e.mode })

    // An event of its own as well as a call: answered by its own result.
    return takes ? { isFilled: true } : { isFilled: false, refusal: 'no_composer' as const }
  })

  return fills
}

test("clicking a question's mark starts a reply to it in the message box", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)], ['shownDone', ['question']]])
  seat(on, saved)
  const fills = messageBox(on, 'Re: "What is the launch date?" draft so far', true)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    await ui.press({ key: 'ask:q2' })
    await ui.press({ key: 'ask:q3' })
    await ui.unmount()
  }
  // A reply to another question gives way; what was typed after it stays.
  expect(fills).toHaveLength(8)
  expect(fills[0]).toEqual({ text: 'Re: "Does the free tier need a seat limit?" draft so far', mode: 'replace' })
  expect(fills[1]).toEqual({ text: 'Re: "Stripe or Paddle for payments?" draft so far', mode: 'replace' })
  expect(saved.get('replyingTo')).toBeUndefined()
})

test("where the box won't take it, the reply waits above the box and opens the next message", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  messageBox(on, '', false)
  const sent: string[] = []
  on('prompt.submit', ($, e) => {
    sent.push(e.text)

    return { text: e.text }
  })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'ask:q2' })
  expect(saved.get('replyingTo')).toBe('q2')
  await pane.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /^Replying to:/ }))?.text).toBe(
    'Replying to: Does the free tier need a seat limit?',
  )
  expect(await band.find({ key: 'cancel-reply' })).toBeDefined()
  expect(await band.find({ key: 'show' })).toBeUndefined()
  await band.unmount()

  // A slash command passes it by; the next message carries it.
  await $.prompt.submit({ text: '/tracker', command: { name: 'tracker', args: '' }, wait: false, origin: { kind: 'composer' } })
  expect(saved.get('replyingTo')).toBe('q2')
  await $.prompt.submit({ text: 'Yes, 3 seats', wait: false, origin: { kind: 'composer' } })
  expect(sent).toEqual(['/tracker', 'Re: "Does the free tier need a seat limit?" Yes, 3 seats'])
  expect(saved.get('replyingTo')).toBe(null)
})

test('Cancel drops a waiting reply', async ($, on) => {
  const saved = new Map<string, unknown>([
    ['tracker', stored(SAMPLE)],
    ['replyingTo', 'q1'],
  ])
  seat(on, saved)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  await band.press({ key: 'cancel-reply' })
  expect(saved.get('replyingTo')).toBe(null)
  await band.unmount()
})

test('an unticked item is ticked again when the conversation says so; a locked one keeps its details', () => {
  const t: Tracker = {
    actions: [
      { id: 'a1', text: 'Unticked by hand', status: 'open' },
      { id: 'a2', text: 'Edited by hand', status: 'open', locked: true },
      { id: 'a3', text: 'Already done', status: 'done', doneOn: '2026-10-29' },
    ],
    questions: [{ id: 'q1', text: 'Reopened question', status: 'open' }],
    decisions: [],
  }
  const changes = parseChanges(
    '{"done":[{"id":"a1","how":"you finished it"},{"id":"a3"}],"resolved":[{"id":"q1","answer":"Yes"}],' +
      '"updates":[{"id":"a2","owner":"me","due":"2026-11-09"}]}',
  )
  expect(changes).toBeDefined()
  if (changes === undefined) return

  expect(applyChanges(t, changes, '2026-10-31')).toEqual({
    actions: [
      { id: 'a1', text: 'Unticked by hand', status: 'done', doneOn: '2026-10-31', doneNote: 'you finished it' },
      // A locked item gets no owner or due date from the updater.
      { id: 'a2', text: 'Edited by hand', status: 'open', locked: true },
      // A done item keeps its first date.
      { id: 'a3', text: 'Already done', status: 'done', doneOn: '2026-10-29' },
    ],
    questions: [{ id: 'q1', text: 'Reopened question', status: 'resolved', answer: 'Yes', resolvedOn: '2026-10-31' }],
    decisions: [],
  })
})

test('a sidequest the updater suggests gets its own section, which shows only when there is one', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 10, 2, 9).getTime() })

  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await before.find({ type: 'Text', text: /^Sidequests/ })).toBeUndefined()
  await before.unmount()

  saved.set('shownDone', ['sidequest'])
  saved.set(
    'tracker',
    stored({
      ...SAMPLE,
      sidequests: [
        { id: 's1', text: 'Set up a status page', why: 'helps support during launch', status: 'open' },
        { id: 's2', text: 'Check the pricing page on mobile', status: 'done', doneOn: '2026-10-31', doneNote: 'you checked it' },
      ],
    }),
  )
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await headings(ui)).toEqual(['Action items (5)', 'Open questions (3)', 'Decisions (3)', 'Sidequests (2)'])
    expect((await ui.find({ type: 'Text', text: /^Set up a status page/ }))?.text).toBe(
      'Set up a status page (helps support during launch)',
    )
    expect((await ui.find({ type: 'Text', text: /^Check the pricing page/ }))?.text).toBe(
      'Check the pricing page on mobile (done Oct 31, you checked it)',
    )
    await ui.unmount()
  }

  // Its checkbox ticks it like an action item's.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tick:s1' })
  expect(trackerIn(saved).sidequests?.[0]).toEqual({
    id: 's1',
    text: 'Set up a status page',
    why: 'helps support during launch',
    status: 'done',
    doneOn: '2026-11-02',
  })
  await ui.unmount()
})

test('the updater adds at most one sidequest a reply, none repeating an action item, and ticks them off', () => {
  const changes = parseChanges(
    JSON.stringify({
      sidequests: [
        { text: 'send revised proposal to client', why: 'repeats an action item' },
        { text: 'Set up a status page', why: 'helps support during launch' },
        { text: 'Write a launch checklist' },
      ],
    }),
  )
  expect(changes).toBeDefined()
  if (changes === undefined) return

  // The first suggestion repeats an action item, so this reply adds none:
  // one a reply at most, and only the first is weighed.
  expect(applyChanges(SAMPLE, changes, '2026-10-31').sidequests).toBeUndefined()

  const fresh = parseChanges(JSON.stringify({ sidequests: changes.sidequests.slice(1) }))
  if (fresh === undefined) return
  const added = applyChanges(SAMPLE, fresh, '2026-10-31')
  expect(added.sidequests).toEqual([{ id: 's1', text: 'Set up a status page', why: 'helps support during launch', status: 'open' }])
  expect(buildPrompt(added, '<person>hi</person>', new Date(2026, 9, 31, 12).getTime())).toContain(
    '- sidequest s1 [open] Set up a status page',
  )

  const ticked = parseChanges('{"done":[{"id":"s1","how":"Claude set it up"}]}')
  if (ticked === undefined) return
  expect(applyChanges(added, ticked, '2026-11-01').sidequests?.[0]).toMatchObject({
    status: 'done',
    doneOn: '2026-11-01',
    doneNote: 'Claude set it up',
  })
})

// Runs `/tracker <args>` as the person sending it from the message box, the
// model reading their words as `reply`.
function aCommand(on: On, saved: Map<string, unknown>, reply: string) {
  const prompts: string[] = []
  seat(on, saved)
  const clock = mock.clock(on, { now: new Date(2026, 9, 31, 12).getTime() })
  on('model.complete', ($, e) => {
    prompts.push(e.prompt)

    return { value: { isAnswered: true, text: reply, usage: USAGE } }
  })
  on('command.run', () => ({ text: 'the engine' }))

  return {
    prompts,
    clock,
    run: ($: Engine, args: string) =>
      $.command.run({ command: 'tracker', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } }),
  }
}

test('/tracker add puts the item on the list named, with the details read from the words, locked', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{"text":"Send the deck to Dana","owner":"me","due":"2026-11-06","reason":"ignored here"}')

  const said = await command.run($, 'add action: Send the deck to Dana by Friday')
  expect(said.text).toBe('Added to Action items: Send the deck to Dana (owner: me, due: Nov 6) [a6]')
  expect(command.prompts[0]).toContain('Today is Saturday, 2026-10-31.')
  expect(command.prompts[0]).toContain('Send the deck to Dana by Friday')
  expect(trackerIn(saved).actions.at(-1)).toEqual({
    id: 'a6',
    text: 'Send the deck to Dana',
    owner: 'me',
    due: '2026-11-06',
    status: 'open',
    locked: true,
  })

  // No list named is an action item; a decision keeps a reason, not an owner.
  await command.run($, 'add Send the deck to Dana')
  expect(trackerIn(saved).actions).toHaveLength(SAMPLE.actions.length + 2)
  await command.run($, 'add decision: ship on Friday')
  expect(trackerIn(saved).decisions.at(-1)).toEqual({
    id: 'd4',
    text: 'Send the deck to Dana',
    decidedOn: '2026-10-31',
    reason: 'ignored here',
  })
})

test('/tracker edit rewrites an item exactly as typed, clearing what was left out, and locks it', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{"text":"Send the final proposal to client","due":"2026-11-09"}')

  const said = await command.run($, 'edit a1 Send the final proposal to client (due: Nov 9)')
  expect(said.text).toBe('Updated action items: Send the final proposal to client (due: Nov 9)')
  expect(trackerIn(saved).actions[0]).toEqual({
    id: 'a1',
    text: 'Send the final proposal to client',
    due: '2026-11-09',
    status: 'open',
    locked: true,
  })
  expect((await command.run($, 'edit a99 nothing')).text).toBe("There's no item a99 in the tracker.")
  expect((await command.run($, 'fly')).text).toMatch(/^Use \/tracker/)
})

test("+ by a heading and an item's ✎ start the command in the message box", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  const fills = messageBox(on, '', true)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'add:question' })
  await ui.press({ key: 'edit:a1' })
  expect(fills).toEqual([
    { text: '/tracker add question: ', mode: 'replace' },
    { text: '/tracker edit a1 Send revised proposal to client (owner: me, due: Nov 7)', mode: 'replace' },
  ])
  await ui.unmount()
})

test("an item's ✕ moves it to a collapsed Dismissed group, where Restore brings it back", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)

  const first = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Each row's ✎ and ✕ are drawn hidden, shown while the pointer is over it.
  expect((await first.find({ key: 'edit:q2' }))?.text).toBe('✎')
  expect((await first.find({ key: 'dismiss:q2' }))?.text).toBe('✕')
  await first.press({ key: 'dismiss:q2' })
  expect(trackerIn(saved).questions[1]?.dismissed).toBe(true)
  await first.unmount()

  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Out of its list and the counts; under a closed Dismissed group.
  expect(await headings(after)).toEqual(['Action items (5)', 'Open questions (2)', 'Decisions (3)'])
  expect(await after.find({ type: 'Text', text: 'Does the free tier need a seat limit?' })).toBeUndefined()
  expect((await after.find({ key: 'dismissed' }))?.text).toBe('▸ Dismissed (1)')
  await after.press({ key: 'dismissed' })
  await after.unmount()

  const open = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await open.find({ key: 'dismissed' }))?.text).toBe('▾ Dismissed (1)')
  await open.press({ key: 'restore:q2' })
  expect(trackerIn(saved).questions[1]).toEqual(SAMPLE.questions[1])
  await open.unmount()
})

test('the updater changes nothing on a dismissed item and adds none like it again', () => {
  const t = dismiss(SAMPLE, 'a2')
  const changes = parseChanges(
    '{"actions":[{"text":"Set up the Stripe test account"}],"done":[{"id":"a2"}],"updates":[{"id":"a2","due":"2026-11-09"}]}',
  )
  if (changes === undefined) return

  expect(applyChanges(t, changes, '2026-10-31')).toEqual(t)
  expect(buildPrompt(t, '<person>hi</person>', 0)).toContain('- action a2 [open, dismissed] Set up the Stripe test account')
  expect(restore(t, 'a2')).toEqual(SAMPLE)
})

test("the person's words are read into the fields their item's list has", () => {
  const reply = '{"text":"Send the deck","owner":"Dana","due":"2026-11-06","reason":"r","why":"w"}'

  expect(parseEntry('action', reply, 'x')).toEqual({ text: 'Send the deck', owner: 'Dana', due: '2026-11-06' })
  expect(parseEntry('question', reply, 'x')).toEqual({ text: 'Send the deck' })
  expect(parseEntry('decision', reply, 'x')).toEqual({ text: 'Send the deck', reason: 'r' })
  expect(parseEntry('sidequest', reply, 'x')).toEqual({ text: 'Send the deck', why: 'w' })
  // Nothing usable from the model: the words as typed.
  expect(parseEntry('action', undefined, '  Send   the deck by Friday ')).toEqual({ text: 'Send the deck by Friday' })
  expect(editLine('action', { text: 'Send the deck', owner: 'me', due: '2026-11-07' })).toBe('Send the deck (owner: me, due: Nov 7)')
  expect(add(SAMPLE, 'sidequest', { text: 'Check mobile', why: 'half of traffic' }, '2026-10-31').tracker.sidequests).toEqual([
    { id: 's1', text: 'Check mobile', status: 'open', why: 'half of traffic' },
  ])
  expect(edit(SAMPLE, 'd1', { text: 'Monthly billing only' }).decisions[0]).toEqual({
    id: 'd1',
    text: 'Monthly billing only',
    decidedOn: '2026-10-29',
  })
})

function savedFile(saved: Map<string, unknown>): Tracker | undefined {
  const text = disks.get(saved)?.get(SAVED_AT)

  return text === undefined ? undefined : decode(text)?.tracker
}

test("every change is saved to this conversation's own file", async ($, on) => {
  const saved = new Map<string, unknown>([
    ['tracker', stored(SAMPLE)],
    ['loadedFor', 'conv-1'],
  ])
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 10, 2, 9).getTime() })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'tick:a1' })
  expect(savedFile(saved)?.actions[0]).toMatchObject({ id: 'a1', status: 'done', doneOn: '2026-11-02' })
  await ui.unmount()
})

test('an update that lands after the session ended leaves the saved file alone', async ($, on) => {
  // The session is gone: its state reads empty and is bound to no conversation.
  const saved = new Map<string, unknown>()
  const kept = encode({ version: 1, conversation: 'conv-1', savedAt: 'before', isClosed: false, tracker: { ...SAMPLE, rules: [MIGRATIONS] } })
  const turn = aTurn(on, saved, '{"actions":[{"text":"Something new"}]}')
  disks.get(saved)?.set(SAVED_AT, kept)

  await turn.end($)
  expect(turn.prompts).toHaveLength(1)
  expect(disks.get(saved)?.get(SAVED_AT)).toBe(kept)
})

// Starts the session as the engine does: the command registered, the pane placed.
function starting(on: On, saved: Map<string, unknown>) {
  seat(on, saved)
  on('command.register', () => ({ value: { command: 'tracker' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))

  return ($: Engine) => $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

const OTHER: Tracker = { actions: [{ id: 'a1', text: 'Book the venue', status: 'open' }], questions: [], decisions: [] }

test('a conversation picks up its saved tracker when it starts or resumes', async ($, on) => {
  const saved = new Map<string, unknown>([
    ['tracker', stored(SAMPLE)],
    ['loadedFor', 'conv-0'],
  ])
  const start = starting(on, saved)
  disks.get(saved)?.set(SAVED_AT, encode({ version: 1, conversation: 'conv-1', savedAt: '', isClosed: true, tracker: OTHER }))

  await start($)
  expect(trackerIn(saved)).toEqual(OTHER)
  expect(saved.get('isClosed')).toBe(true)
  expect(saved.get('loadedFor')).toBe('conv-1')
})

test('a hot reload keeps what the session holds', async ($, on) => {
  const saved = new Map<string, unknown>([
    ['tracker', stored(SAMPLE)],
    ['loadedFor', 'conv-1'],
  ])
  const start = starting(on, saved)
  disks.get(saved)?.set(SAVED_AT, encode({ version: 1, conversation: 'conv-1', savedAt: '', isClosed: false, tracker: OTHER }))

  await start($)
  expect(trackerIn(saved)).toEqual(SAMPLE)
})

test('the session that built the mod keeps its tracker and saves it; another conversation with none starts empty', async ($, on) => {
  const built = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const start = starting(on, built)

  await start($)
  expect(trackerIn(built)).toEqual(SAMPLE)
  expect(savedFile(built)).toEqual(SAMPLE)
  expect(built.get('loadedFor')).toBe('conv-1')

  // The same session state, moved to a conversation with no file (a /clear).
  built.set('loadedFor', 'conv-0')
  disks.get(built)?.clear()
  await start($)
  expect(trackerIn(built)).toEqual({ actions: [], questions: [], decisions: [] })
})

test('a saved file that is not the mod\'s is ignored', () => {
  expect(decode('not json')).toBeUndefined()
  expect(decode('{"version":2,"tracker":{"actions":[],"questions":[],"decisions":[]}}')).toBeUndefined()
  expect(decode('{"version":1,"tracker":{"actions":"x","questions":[],"decisions":[]}}')).toBeUndefined()
  expect(decode(encode({ version: 1, conversation: 'c', savedAt: 't', isClosed: false, tracker: SAMPLE }))?.tracker).toEqual(SAMPLE)
})

test('Scan earlier messages reads the conversation so far, a stretch at a time, and adds what it settled', async ($, on) => {
  const saved = new Map<string, unknown>()
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 9, 31, 12).getTime() })
  const prompts: string[] = []
  let finished!: () => void
  const done = new Promise<void>(resolve => {
    finished = resolve
  })
  watchers.get(saved)?.push((key, value) => {
    if (key === 'note' && typeof value === 'string' && value.startsWith('Scan done')) finished()
  })
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'Can you draft the FAQ by Friday?', toolUses: [] },
      { role: 'assistant', text: 'Yes, by Friday.', toolUses: [] },
    ],
  }))
  on('model.complete', ($, e) => {
    prompts.push(e.prompt)

    return { value: { isAnswered: true, text: '{"actions":[{"text":"Draft the FAQ","owner":"Claude","due":"2026-11-06"}]}', usage: USAGE } }
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'scan' })
  await done
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('earlier stretch of the conversation')
  expect(trackerIn(saved).actions).toEqual([{ id: 'a1', text: 'Draft the FAQ', owner: 'Claude', due: '2026-11-06', status: 'open' }])
  expect(saved.get('note')).toBe('Scan done: added 1 item from earlier messages.')
  await ui.unmount()
})

test('the scan reads prompts and replies only, in stretches cut between messages', () => {
  const said = (role: 'user' | 'assistant', text: string, toolResults?: []) => ({ role, text, toolUses: [], toolResults })
  const messages = [
    said('user', 'a'.repeat(30)),
    said('user', '', []),
    said('user', '<system-reminder>skip</system-reminder>'),
    said('assistant', 'b'.repeat(30)),
    said('assistant', 'c'.repeat(30)),
  ]

  const stretches = earlierStretches(messages, 100)
  expect(stretches).toHaveLength(2)
  expect(stretches[0]).toBe(`<person>\n${'a'.repeat(30)}\n</person>\n<claude>\n${'b'.repeat(30)}\n</claude>`)
  expect(stretches[1]).toBe(`<claude>\n${'c'.repeat(30)}\n</claude>`)
})

test("a helper agent's turn fills its own tracker, titled with its task, and leaves the main lists alone", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 9, 31, 12).getTime() })
  const prompts: string[] = []
  let finished!: () => void
  const done = new Promise<void>(resolve => {
    finished = resolve
  })
  watchers.get(saved)?.push((key, value) => {
    if (key === 'tracker' && (value as { value: Tracker }).value.side !== undefined) finished()
  })
  const asked: unknown[] = []
  on('session.messages', ($, e) => {
    asked.push(e)

    return {
      value: [
        { role: 'user', text: 'Review the auth code and list the risks.', toolUses: [] },
        { role: 'assistant', text: 'I will fix the token check. Should sessions expire after a day?', toolUses: [] },
      ],
    }
  })
  on('agent.list', () => ({
    // Only the fields the mod reads; the engine's AgentInfo carries more.
    value: [{ id: 'agent-1', description: 'Review the auth code', type: 'general-purpose', status: 'completed' }] as never,
  }))
  on('model.complete', ($, e) => {
    prompts.push(e.prompt)

    return {
      value: {
        isAnswered: true,
        text: '{"actions":[{"text":"Fix the token check","owner":"Claude"}],"questions":[{"text":"Should sessions expire after a day?"}]}',
        usage: USAGE,
      },
    }
  })
  on('turn.complete', ($, e) => ({ text: e.answer }))

  await $.turn.complete({
    answer: 'I will fix the token check. Should sessions expire after a day?',
    durationMs: 1,
    isAborted: false,
    turnId: 't2',
    reason: 'answer',
    agentId: 'agent-1',
  })
  await done

  expect(JSON.stringify(asked[0])).toContain('agent-1')
  expect(prompts[0]).toContain("helper agents at work")
  // An agent's suggested next steps count as action items.
  expect(prompts[0]).toContain('suggested next steps and recommendations')
  const t = trackerIn(saved)
  expect(t.actions).toEqual(SAMPLE.actions)
  expect(t.side).toEqual([
    {
      agent: 'agent-1',
      title: 'Review the auth code',
      tracker: {
        actions: [{ id: 'a1', text: 'Fix the token check', owner: 'Claude', status: 'open' }],
        questions: [{ id: 'q1', text: 'Should sessions expire after a day?', status: 'open' }],
        decisions: [],
      },
    },
  ])
})

test("helper agents' items sit straight under Helper agents, counted like any section, finished ones folded", async ($, on) => {
  const auth = {
    agent: 'agent-1',
    title: 'Review the auth code',
    tracker: {
      actions: [
        { id: 'a1', text: 'Fix the token check', owner: 'Claude', status: 'open' as const },
        { id: 'a2', text: 'Read the session code', status: 'done' as const, doneOn: '2026-11-01' },
      ],
      questions: [{ id: 'q1', text: 'Should sessions expire after a day?', status: 'open' as const }],
      decisions: [],
    },
  }
  const saved = new Map<string, unknown>([
    [
      'tracker',
      stored({ ...SAMPLE, side: [auth, { agent: 'agent-2', title: 'Nothing yet', tracker: { actions: [], questions: [], decisions: [] } }] }),
    ],
  ])
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 10, 2, 9).getTime() })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The count is the items, as in every other section; an agent with nothing
  // tracked isn't listed, and no line folds the items away.
  expect(await headings(ui)).toEqual(['Action items (5)', 'Open questions (3)', 'Decisions (3)', 'Helper agents (3)'])
  expect(await ui.find({ key: 'side:agent-1' })).toBeUndefined()
  // Named by its task, which is known.
  expect(await ui.find({ type: 'Text', text: 'Review the auth code' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Fix the token check/ }))?.text).toBe('Fix the token check (owner: Claude)')
  expect((await ui.find({ type: 'Text', text: /^Should sessions expire/ }))?.text).toBe('Should sessions expire after a day?')
  // Its finished item folds under a Completed line of its own.
  expect((await ui.find({ key: 'done:side:agent-1' }))?.text).toBe('▸ Completed (1)')
  expect(await ui.find({ type: 'Text', text: /^Read the session code/ })).toBeUndefined()
  await ui.press({ key: 'done:side:agent-1' })
  expect(saved.get('shownDone')).toEqual(['side:agent-1'])
  await ui.press({ key: 'side-tick:agent-1:a1' })
  expect(trackerIn(saved).side?.[0]?.tracker.actions[0]).toMatchObject({ status: 'done', doneOn: '2026-11-02' })
  // The main list's a1 is another item, untouched.
  expect(trackerIn(saved).actions[0]).toEqual(SAMPLE.actions[0])
  await ui.unmount()

  const opened = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await opened.find({ key: 'done:side:agent-1' }))?.text).toBe('▾ Completed (2)')
  expect((await opened.find({ type: 'Text', text: /^Read the session code/ }))?.text).toBe('Read the session code (done Nov 1)')
  await opened.unmount()
})

test('a lone helper agent whose task is unknown gets no name under the heading; several get numbers', async ($, on) => {
  const one = (agent: string, text: string) => ({
    agent,
    title: 'Helper agent',
    tracker: { actions: [], questions: [{ id: 'q1', text, status: 'open' as const }], decisions: [] },
  })
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, side: [one('agent-1', 'Does the address forward mail?')] })]])
  seat(on, saved)

  for (const surface of ['terminal', 'desktop'] as const) {
    const lone = await $.ui.mount({ ...PANE, surface })
    expect(await lone.find({ type: 'Text', text: 'Helper agents (1)' })).toBeDefined()
    // "Helper agents" isn't said twice.
    expect(await lone.find({ type: 'Text', text: /^Helper agent( \d+)?$/ })).toBeUndefined()
    expect(await lone.find({ type: 'Text', text: 'Does the address forward mail?' })).toBeDefined()
    await lone.unmount()
  }

  saved.set('tracker', stored({ ...SAMPLE, side: [one('agent-1', 'First?'), one('agent-2', 'Second?')] }))
  const several = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await several.find({ type: 'Text', text: 'Helper agents (2)' })).toBeDefined()
  expect(await several.find({ type: 'Text', text: 'Helper agent 1' })).toBeDefined()
  expect(await several.find({ type: 'Text', text: 'Helper agent 2' })).toBeDefined()
  await several.unmount()
})

test("a helper agent's task is noted as it starts, so its tracker is titled even once the engine stops listing it", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  mock.clock(on, { now: new Date(2026, 9, 31, 12).getTime() })
  on('agent.spawn', () => ({ model: 'claude-sonnet-5-5', agentId: 'agent-7' }))
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'Does the noreply address forward mail?', toolUses: [] },
      { role: 'assistant', text: 'The docs do not say. Is there a setting to block pushes?', toolUses: [] },
    ],
  }))
  // The agent has ended: the engine no longer lists it.
  on('agent.list', () => ({ value: [] }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: '{"questions":[{"text":"Is there a setting to block pushes?"}]}', usage: USAGE },
  }))
  on('turn.complete', ($, e) => ({ text: e.answer }))

  await $.agent.spawn({
    tool_use_id: 'toolu_1',
    prompt: 'Check the docs',
    description: 'Check GitHub noreply email behavior',
    subagentType: 'web-fetch',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-5-5',
    background: false,
    fork: false,
  })
  expect(saved.get('agentTasks')).toEqual({ 'agent-7': 'Check GitHub noreply email behavior' })
  let finished!: () => void
  const done = new Promise<void>(resolve => {
    finished = resolve
  })
  watchers.get(saved)?.push((key, value) => {
    if (key === 'tracker' && (value as { value: Tracker }).value.side !== undefined) finished()
  })
  await $.turn.complete({ answer: 'The docs do not say.', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer', agentId: 'agent-7' })
  await done
  expect(trackerIn(saved).side?.[0]?.title).toBe('Check GitHub noreply email behavior')
})

test('a side tracker titled with the stand-in takes the real task name once it is known', () => {
  const empty: Tracker = { actions: [], questions: [], decisions: [] }
  const first = onSide(empty, 'agent-1', 'Helper agent', side => side)
  expect(first.side?.[0]?.title).toBe('Helper agent')
  const named = onSide(first, 'agent-1', 'Review the auth code', side => side)
  expect(named.side?.[0]?.title).toBe('Review the auth code')
  // A tick (no title given) keeps the name.
  expect(onSide(named, 'agent-1', '', side => side).side?.[0]?.title).toBe('Review the auth code')
})

test("each section's Completed line starts folded, shows its finished items, and folds them away again", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)

  const folded = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await folded.find({ key: 'done:action' }))?.text).toBe('▸ Completed (2)')
  expect((await folded.find({ key: 'done:question' }))?.text).toBe('▸ Completed (1)')
  // No Completed line where nothing can be finished, or nothing is.
  expect(await folded.find({ key: 'done:decision' })).toBeUndefined()
  expect(await folded.find({ type: 'Text', text: /^Draft pricing page copy/ })).toBeUndefined()
  // Open items show.
  expect(await folded.find({ type: 'Text', text: /^Send revised proposal/ })).toBeDefined()
  await folded.press({ key: 'done:action' })
  expect(saved.get('shownDone')).toEqual(['action'])
  await folded.unmount()

  const shown = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await shown.find({ key: 'done:action' }))?.text).toBe('▾ Completed (2)')
  expect((await shown.find({ type: 'Text', text: /^Draft pricing page copy/ }))?.text).toBe('Draft pricing page copy (done Oct 30)')
  // The other sections stay folded.
  expect(await shown.find({ type: 'Text', text: /^Stripe or Paddle/ })).toBeUndefined()
  await shown.press({ key: 'done:action' })
  expect(saved.get('shownDone')).toEqual([])
  await shown.unmount()
})

test('the updater fills in a title and goal once, and every merge keeps the rest of the tracker', () => {
  const side = [{ agent: 'agent-1', title: 'Review', tracker: { actions: [], questions: [], decisions: [] } }]
  const changes = parseChanges('{"title":"Pricing launch","goal":"Launch paid plans by November."}')
  if (changes === undefined) return

  const framed = applyChanges({ ...SAMPLE, side }, changes, '2026-10-31')
  expect(framed.title).toBe('Pricing launch')
  expect(framed.goal).toBe('Launch paid plans by November.')
  // Helper agents' trackers survive a main update.
  expect(framed.side).toEqual(side)
  // A title or goal already there stands.
  const again = parseChanges('{"title":"Something else","goal":"Another goal."}')
  if (again === undefined) return
  expect(applyChanges(framed, again, '2026-10-31')).toMatchObject({ title: 'Pricing launch', goal: 'Launch paid plans by November.' })
  // The person's edits keep them too.
  expect(dismiss(framed, 'a1')).toMatchObject({ title: 'Pricing launch', side })
  expect(edit(framed, 'q1', { text: 'When do we launch?' })).toMatchObject({ goal: 'Launch paid plans by November.', side })
  expect(buildPrompt(framed, '<person>hi</person>', 0)).toContain('Title: Pricing launch\nGoal: Launch paid plans by November.')
})

test('the title and goal sit at the top, set by /tracker title and /tracker goal', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{}')
  const fills = messageBox(on, '', true)

  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await before.find({ type: 'Text', text: 'Untitled conversation' })).toBeDefined()
  expect((await before.find({ type: 'Text', text: /^Goal:/ }))?.text).toBe('Goal: not clear yet')
  await before.press({ key: 'set:title' })
  expect(fills).toEqual([{ text: '/tracker title ', mode: 'replace' }])
  await before.unmount()

  expect((await command.run($, 'title Pricing launch')).text).toBe('Set the title: Pricing launch')
  expect((await command.run($, 'goal   Launch paid plans by November. ')).text).toBe('Set the goal: Launch paid plans by November.')
  expect(trackerIn(saved)).toMatchObject({ title: 'Pricing launch', goal: 'Launch paid plans by November.' })

  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await after.find({ type: 'Text', text: 'Pricing launch' }))?.props).toMatchObject({ bold: true, size: 'heading' })
  expect((await after.find({ type: 'Text', text: /^Goal:/ }))?.text).toBe('Goal: Launch paid plans by November.')
  await after.unmount()

  expect((await command.run($, 'goal')).text).toBe('Cleared the goal.')
  expect(trackerIn(saved).goal).toBeUndefined()
})

test('where no pane can draw (a cloud session), /tracker answers with the tracker as text', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, title: 'Pricing launch', goal: 'Launch paid plans.' })]])
  const command = aCommand(on, saved, '{}')
  on('ui.panes', () => ({ value: [] }))
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'no-surface' } }))

  const said = (await command.run($, '')).text ?? ''
  expect(said.split('\n').slice(0, 9)).toEqual([
    'Pricing launch',
    'Goal: Launch paid plans.',
    'Task: not set yet',
    'Guardrails: not set yet',
    'Done: not set yet',
    '',
    'Action items (5)',
    '☐ Send revised proposal to client (owner: me, due: Nov 7) [a1]',
    '☐ Set up the Stripe test account (owner: Claude) [a2]',
  ])
  expect(said).toContain('☑ Draft pricing page copy (done Oct 30) [a5]')
  expect(said).toContain('✓ Stripe or Paddle for payments? (done Oct 30, Stripe, since the account already exists) [q3]')
  expect(said).toContain('Oct 29: Launch with monthly billing only (simpler to support) [d1]')
  // /tracker show prints it anywhere.
  expect((await command.run($, 'show')).text).toBe(said)
})

test('/tracker dismiss and /tracker restore set an item aside and bring it back', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{}')

  expect((await command.run($, 'dismiss q2')).text).toBe('Dismissed: Does the free tier need a seat limit?')
  expect(trackerIn(saved).questions[1]?.dismissed).toBe(true)
  expect((await command.run($, 'restore q2')).text).toBe('Restored: Does the free tier need a seat limit?')
  expect(trackerIn(saved).questions[1]).toEqual(SAMPLE.questions[1])
  expect((await command.run($, 'dismiss a99')).text).toBe("There's no item a99 in the tracker.")
})

test('/tracker scan fills the tracker from earlier messages and answers with it, for where there is no pane', async ($, on) => {
  const saved = new Map<string, unknown>()
  const command = aCommand(on, saved, '{"actions":[{"text":"Draft the FAQ","owner":"Claude"}],"title":"FAQ launch"}')
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'Can you draft the FAQ by Friday?', toolUses: [] },
      { role: 'assistant', text: 'Yes, by Friday.', toolUses: [] },
    ],
  }))

  const said = (await command.run($, 'scan')).text ?? ''
  expect(said.split('\n').slice(0, 4)).toEqual([
    'Scan done: added 1 item from earlier messages.',
    '',
    'FAQ launch',
    'Goal: not clear yet',
  ])
  expect(said).toContain('☐ Draft the FAQ (owner: Claude) [a1]')
  expect(command.prompts[0]).toContain('earlier stretch of the conversation')
  // The pane's status line says the same.
  expect(saved.get('note')).toBe('Scan done: added 1 item from earlier messages.')
})

test('the band stays out of the way while the pane is open', async ($, on) => {
  seat(on, new Map())
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  expect(await ui.find({ key: 'show' })).toBeUndefined()
  await ui.unmount()
})

test('once the pane is closed the band offers it back, on every surface', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const opened: string[] = []
  seat(on, saved)
  on('ui.open', ($, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true } }
  })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    saved.set('isClosed', true)
    const ui = await $.ui.mount({ ...BAND, surface })

    expect(await ui.find({ key: 'show' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /open ·/ }))?.text).toBe('5 open · 3 completed · 3 decisions')
    await ui.press({ key: 'show' })
    expect(saved.get('isClosed')).toBe(false)
    // This stand-in state redraws nobody on a write, as the band that drew
    // nothing went undrawn in the app: the mod's own redraw takes it down.
    expect(await ui.find({ key: 'show' })).toBeUndefined()
    await ui.unmount()
  }
  expect(opened).toEqual(['tracker', 'tracker', 'tracker', 'tracker'])
})

test("Close Tracker, the last button on the bar, closes the pane, and the band then offers it back", async ($, on) => {
  // Bound to this conversation, so the closed mark is saved to its file.
  const saved = new Map<string, unknown>([
    ['tracker', stored(SAMPLE)],
    ['loadedFor', 'conv-1'],
  ])
  const closed: string[] = []
  seat(on, saved)
  on('ui.close', ($, e) => {
    closed.push(e.id)

    return { value: undefined }
  })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const bar = await pane.find({ key: 'bar' })
  const labels = ((bar?.children ?? []) as { props?: { label?: unknown } }[]).map(child => child.props?.label)
  expect(labels.at(-1)).toBe('Close Tracker')
  await pane.press({ key: 'close' })
  await pane.unmount()

  expect(closed).toEqual(['tracker'])
  expect(saved.get('isClosed')).toBe(true)
  expect(JSON.parse(disks.get(saved)?.get(SAVED_AT) ?? '{}').isClosed).toBe(true)

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ key: 'show' })).toBeDefined()
  await band.unmount()
})

// Lets work a hook started without waiting for it (a queued update, a
// message sent once the session is idle) run before a test looks.
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve()
}

test('the brief sits under the goal, set by /tracker task, guardrails and done', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{}')
  const fills = messageBox(on, '', true)

  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await before.find({ type: 'Text', text: /^Task:/ }))?.text).toBe('Task: not set yet')
  expect((await before.find({ type: 'Text', text: /^Guardrails:/ }))?.text).toBe('Guardrails: not set yet')
  expect((await before.find({ type: 'Text', text: /^Done:/ }))?.text).toBe('Done: not set yet')
  await before.press({ key: 'set:doneWhen' })
  expect(fills).toEqual([{ text: '/tracker done ', mode: 'replace' }])
  await before.unmount()

  expect((await command.run($, 'task Launch paid plans')).text).toBe('Set the task: Launch paid plans')
  // The model (answering {}) finds nothing to check: the reply says so.
  expect((await command.run($, 'guardrails No new dependencies; keep monthly billing')).text).toMatch(
    /^Set the guardrails: No new dependencies; keep monthly billing\nNo checks fit these guardrails\./,
  )
  expect((await command.run($, 'done The pricing page is live')).text).toBe(
    'Set the definition of done: The pricing page is live',
  )
  // An item id after "done" reads like ticking it: the reply says how.
  expect((await command.run($, 'done a3')).text).toMatch(/^To tick a3 off, click its box/)
  expect(trackerIn(saved)).toMatchObject({
    task: 'Launch paid plans',
    guardrails: 'No new dependencies; keep monthly billing',
    doneWhen: 'The pricing page is live',
  })

  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await after.find({ type: 'Text', text: /^Done:/ }))?.text).toBe('Done: The pricing page is live')
  await after.press({ key: 'set:task' })
  expect(fills.at(-1)).toEqual({ text: '/tracker task Launch paid plans', mode: 'replace' })
  await after.unmount()

  expect((await command.run($, 'done')).text).toBe('Cleared the definition of done.')
  expect(trackerIn(saved).doneWhen).toBeUndefined()
})

test('the updater fills in the brief once, and a merge keeps what was asked', () => {
  const changes = parseChanges(
    '{"task":"Launch paid plans","guardrails":"No new dependencies","doneWhen":"The pricing page is live"}',
  )
  if (changes === undefined) return
  const filled = applyChanges({ ...SAMPLE, asked: ['guardrails'] }, changes, '2026-10-31')
  expect(filled).toMatchObject({
    task: 'Launch paid plans',
    guardrails: 'No new dependencies',
    doneWhen: 'The pricing page is live',
    asked: ['guardrails'],
  })

  const again = parseChanges('{"task":"Something else","guardrails":"Another","doneWhen":"Other"}')
  if (again === undefined) return
  expect(applyChanges(filled, again, '2026-10-31')).toMatchObject({
    task: 'Launch paid plans',
    guardrails: 'No new dependencies',
    doneWhen: 'The pricing page is live',
  })
  expect(buildPrompt(filled, '<person>hi</person>', 0)).toContain(
    'Task: Launch paid plans\nGuardrails: No new dependencies\nDone: The pricing page is live',
  )
})

test("the person's message carries a note asking Claude for the missing parts of the brief, once", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, task: 'Launch paid plans' })]])
  seat(on, saved)
  const seen: { text: string; context?: readonly string[] }[] = []
  on('prompt.submit', ($, e) => {
    seen.push({ text: e.text, ...(e.context === undefined ? {} : { context: e.context }) })

    return { text: e.text }
  })

  await $.prompt.submit({ text: 'Can you draft the pricing page?', wait: false, origin: { kind: 'composer' } })
  expect(seen[0]?.text).toBe('Can you draft the pricing page?')
  expect(seen[0]?.context).toHaveLength(1)
  const note = seen[0]?.context?.[0] ?? ''
  expect(note.startsWith(ASK_MARK)).toBe(true)
  expect(note).toContain('no Guardrails and Done on record yet')
  expect(note).not.toContain('Task (')
  expect(trackerIn(saved).asked).toEqual(['guardrails', 'doneWhen'])

  // Asked once: the next message carries no note.
  await $.prompt.submit({ text: 'No new dependencies.', wait: false, origin: { kind: 'composer' } })
  expect(seen[1]).toEqual({ text: 'No new dependencies.' })

  expect(unasked({ ...SAMPLE, task: 'a', guardrails: 'b', doneWhen: 'c' })).toEqual([])
  expect(unasked({ ...SAMPLE, asked: ['task'] })).toEqual(['guardrails', 'doneWhen'])
})

test("a scheduled run, a background task or a command gets no note; an SDK host's message does", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  const contexts: unknown[] = []
  on('prompt.submit', ($, e) => {
    contexts.push(e.context)

    return { text: e.text }
  })

  await $.prompt.submit({ text: 'Run the daily check-in', wait: false, origin: { kind: 'scheduled-trigger' } })
  await $.prompt.submit({ text: 'A background task finished', wait: false, origin: { kind: 'task-notification' } })
  await $.prompt.submit({ text: '/tracker show', command: { name: 'tracker', args: 'show' }, wait: false, origin: { kind: 'composer' } })
  expect(contexts).toEqual([undefined, undefined, undefined])
  expect(trackerIn(saved).asked).toBeUndefined()

  // An SDK host's message passes: the desktop app may send the person's typing that way.
  await $.prompt.submit({ text: 'Draft the FAQ', wait: false, origin: { kind: 'sdk' } })
  expect(contexts).toHaveLength(4)
  expect(String((contexts[3] as string[] | undefined)?.[0])).toContain(ASK_MARK)
})

test("the updater reads the person's words without the note", () => {
  const said = (role: 'user' | 'assistant', text: string) => ({ role, text, toolUses: [] })
  const exchange = latestExchange([said('user', `Draft the FAQ.\n\n${askNote(['guardrails'])}`), said('assistant', 'On it.')], 'On it.')
  expect(exchange).toContain('Draft the FAQ.')
  expect(exchange).not.toContain(ASK_MARK)
})

test('the Post-mortem button sends Claude the tracker and asks for a report page', async ($, on) => {
  const t: Tracker = {
    ...SAMPLE,
    title: 'Pricing launch',
    task: 'Launch paid plans',
    asked: ['guardrails'],
    actions: [...SAMPLE.actions, { id: 'a6', text: 'Something set aside', status: 'open', dismissed: true }],
  }
  const saved = new Map<string, unknown>([['tracker', stored(t)]])
  const command = aCommand(on, saved, '{}')
  const sent: string[] = []
  on('prompt.submit', ($, e) => {
    sent.push(e.text)

    return { text: e.text }
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'postmortem' }))?.text).toBe('Post-mortem')
  await ui.press({ key: 'postmortem' })
  await ui.unmount()
  // It's sent on a timer, once the press has returned.
  await command.clock.settle()

  expect(sent).toHaveLength(1)
  const request = sent[0] ?? ''
  expect(request.startsWith(POSTMORTEM_MARK)).toBe(true)
  expect(request).toContain('Done (doneWhen)')
  expect(request).toContain('/home/test/.claude/conversation-tracker/conv-1-postmortem.html')
  expect(request).toContain('"title": "Pricing launch"')
  expect(request).toContain('"task": "Launch paid plans"')
  // Dismissed items and the mod's own bookkeeping stay out of the report.
  expect(request).not.toContain('Something set aside')
  expect(request).not.toContain('"asked"')
  expect(saved.get('note')).toBe('Asked Claude for the post-mortem. Its reply will link the page.')

  // /tracker postmortem does the same, for where there is no pane.
  expect((await command.run($, 'postmortem')).text).toBe('Asked Claude for the post-mortem. Its reply will link the page.')
  await command.clock.settle()
  expect(sent).toHaveLength(2)
  expect(saved.get('note')).toBe('Asked Claude for the post-mortem. Its reply will link the page.')
})

test("the post-mortem's own exchange adds nothing to the tracker", async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  const messages = [
    { role: 'user' as const, text: `${POSTMORTEM_MARK}\n\nWrite a post-mortem of this conversation as a web page.`, toolUses: [] },
    { role: 'assistant' as const, text: 'Here is the page, with two open questions left.', toolUses: [] },
  ]
  const prompts: string[] = []
  on('session.messages', () => ({ value: messages }))
  on('model.complete', ($, e) => {
    prompts.push(e.prompt)

    return { value: { isAnswered: true, text: '{"actions":[{"text":"Publish the post-mortem"}]}', usage: USAGE } }
  })
  on('turn.complete', ($, e) => ({ text: e.answer }))

  expect(isPostmortemTurn(messages)).toBe(true)
  await $.turn.complete({ answer: 'Here is the page.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await flush()
  expect(prompts).toEqual([])
  expect(trackerIn(saved)).toEqual(SAMPLE)
})

const MIGRATIONS: Rule = { id: 'r1', kind: 'path', pattern: 'migrations/**', reason: "Don't touch migrations", isOn: true }
const INSTALL: Rule = { id: 'r2', kind: 'command', pattern: 'npm install', reason: 'No new dependencies', isOn: true }
const DOCS_OFF: Rule = { id: 'r3', kind: 'path', pattern: 'docs/**', reason: 'Leave the docs', isOn: false }

test('a path check matches at any depth unless tied to the root, and covers a folder', () => {
  const root = '/repo'
  expect(matchesPath('migrations/**', '/repo/db/migrations/001.sql', root)).toBe(true)
  expect(matchesPath('migrations/**', '/repo/migrations/001.sql', root)).toBe(true)
  expect(matchesPath('migrations/**', '/repo/src/migrationsHelper.ts', root)).toBe(false)
  expect(matchesPath('/migrations/**', '/repo/db/migrations/001.sql', root)).toBe(false)
  expect(matchesPath('/migrations/**', '/repo/migrations/001.sql', root)).toBe(true)
  expect(matchesPath('*.lock', '/repo/crates/a/Cargo.lock', root)).toBe(true)
  expect(matchesPath('package.json', '/repo/apps/web/package.json', root)).toBe(true)
  expect(matchesPath('package.json', '/repo/package.json.bak', root)).toBe(false)
  expect(matchesPath('{package.json,*.lock}', '/repo/pnpm.lock', root)).toBe(true)
  expect(matchesPath('{package.json,*.lock}', '/repo/package-lock.json', root)).toBe(false)
  expect(matchesPath('.env*', '/repo/.env.local', root)).toBe(true)
  expect(matchesPath('src/legacy', '/repo/src/legacy/old.ts', root)).toBe(true)
  expect(matchesPath('db/*.sql', '/repo/db/sub/x.sql', root)).toBe(false)
  expect(matchesPath('/repo/db/schema.sql', '/repo/db/schema.sql', root)).toBe(true)
  expect(matchesPath('migrations/**', 'db/migrations/001.sql', root)).toBe(true)
})

test('a command check matches whole words in order, or a regular expression', () => {
  expect(matchesCommand('git push', 'git push origin main')).toBe(true)
  expect(matchesCommand('git push', 'npm test && git  push')).toBe(true)
  expect(matchesCommand('git push', 'git pushed')).toBe(false)
  expect(matchesCommand('git push', 'git status')).toBe(false)
  expect(matchesCommand('npm install', 'NPM INSTALL lodash')).toBe(true)
  expect(matchesCommand('/git push.*(-f|--force)/', 'git push -f origin')).toBe(true)
  expect(matchesCommand('/git push.*(-f|--force)/', 'git push origin')).toBe(false)
  // A pattern a check can't use is refused when it's made.
  expect(proposal('command', '/(unclosed/', 'x')).toBeUndefined()
  expect(proposal('path', '', 'x')).toBeUndefined()
  expect(proposal('folder', 'src', 'x')).toBeUndefined()
  expect(proposal('path', 'src/**', undefined)).toEqual({ kind: 'path', pattern: 'src/**', reason: 'your guardrails' })
})

test('only a check that is on stops a call, and only a file edit or a shell command', () => {
  const rules = [MIGRATIONS, { ...INSTALL, isOn: false }, DOCS_OFF]
  expect(matchCall(rules, 'Edit', { file_path: '/repo/db/migrations/1.sql' }, '/repo')?.rule.id).toBe('r1')
  expect(matchCall(rules, 'Write', { file_path: '/repo/migrations/2.sql' }, '/repo')?.target).toBe('/repo/migrations/2.sql')
  expect(matchCall(rules, 'Read', { file_path: '/repo/db/migrations/1.sql' }, '/repo')).toBeUndefined()
  expect(matchCall(rules, 'Bash', { command: 'npm install left-pad' }, '/repo')).toBeUndefined()
  expect(matchCall(rules, 'Edit', { file_path: '/repo/docs/a.md' }, '/repo')).toBeUndefined()
  expect(matchCall([{ ...MIGRATIONS, dismissed: true }], 'Edit', { file_path: '/repo/migrations/1.sql' }, '/repo')).toBeUndefined()
  expect(checkReason(MIGRATIONS, true)).toBe(
    `Ask before editing migrations/**: your guardrail "Don't touch migrations" (r1). Turn it off in the tracker to stop asking.`,
  )
  expect(checkReason(MIGRATIONS, false)).toBe(
    `Refused. Ask before editing migrations/**: the person's guardrail "Don't touch migrations" (r1). Nobody is here to approve it: leave this step for them and don't work around it.`,
  )
  expect(checkReason({ ...INSTALL, reason: 'you added it' }, true)).toBe(
    'Ask before running npm install: a check you added (r2). Turn it off in the tracker to stop asking.',
  )
})

test('before a call runs, a check that is on refuses it where nobody can be asked; the rest keep the engine verdict', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, rules: [MIGRATIONS, INSTALL, DOCS_OFF] })]])
  seat(on, saved)
  on('session.root', () => ({ value: '/repo' }))
  on('tool.check', ($, e) => (e.tool === 'Bash' && String((e.input as { command?: string }).command).startsWith('rm ') ? { decision: 'deny', reason: 'the engine said no' } : { decision: 'allow' }))

  // A plugin's query has nobody to ask, so a match is refused.
  const editing = await $.tool.check({ tool: 'Edit', input: { file_path: '/repo/db/migrations/1.sql', old_string: 'a', new_string: 'b' } })
  expect(editing.decision).toBe('deny')
  expect(editing.reason).toContain("Don't touch migrations")
  const installing = await $.tool.check({ tool: 'Bash', input: { command: 'npm install left-pad' } })
  expect(installing.decision).toBe('deny')
  expect(installing.reason).toContain('No new dependencies')
  // A check that's off, a read and an unmatched command keep the engine's verdict; so does its deny.
  expect((await $.tool.check({ tool: 'Edit', input: { file_path: '/repo/docs/a.md', old_string: 'a', new_string: 'b' } })).decision).toBe('allow')
  expect((await $.tool.check({ tool: 'Read', input: { file_path: '/repo/db/migrations/1.sql' } })).decision).toBe('allow')
  expect((await $.tool.check({ tool: 'Bash', input: { command: 'npm test' } })).decision).toBe('allow')
  expect(await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf build' } })).toEqual({ decision: 'deny', reason: 'the engine said no' })
  // A query counts no hit; a real call would.
  expect(trackerIn(saved).rules?.[0]?.hits).toBeUndefined()
  expect(countHit(countHit(trackerIn(saved), 'r1'), 'r1').rules?.[0]?.hits).toBe(2)
})

test("the brief and the checks that are on ride in Claude's system prompt; nothing when the brief is empty", async ($, on) => {
  const t: Tracker = {
    ...SAMPLE,
    goal: 'Launch paid plans by November',
    task: 'Build the pricing page',
    guardrails: "Don't touch migrations",
    rules: [MIGRATIONS, { ...INSTALL, isOn: false }],
  }
  seat(on, new Map<string, unknown>([['tracker', stored(t)]]))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))

  const facts = { model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: [], tools: [], outputStyle: null }
  const composed = await $.prompt.compose({ ...facts, traits: [] })
  expect(composed.sections.map(section => section.id)).toEqual(['intro', 'conversation-tracker:brief'])
  const brief = composed.sections[1]
  expect(brief?.scope).toBe('session')
  expect(brief?.text).toContain('Goal: Launch paid plans by November')
  expect(brief?.text).toContain('Task: Build the pricing page')
  expect(brief?.text).toContain("Guardrails: Don't touch migrations (work within these; if a step would cross one, ask the person first)")
  expect(brief?.text).toContain("- Ask before editing migrations/** (Don't touch migrations)")
  expect(brief?.text).toContain("Don't work around one")
  expect(brief?.text).not.toContain('npm install')
  expect(brief?.text).not.toContain('Done:')

  // The one-line prompt (--bare) gets nothing added.
  expect((await $.prompt.compose({ ...facts, traits: ['bare'] })).sections.map(section => section.id)).toEqual(['intro'])
  // A goal alone, which every conversation gets, adds nothing.
  expect(briefSection({ ...SAMPLE, goal: 'Something' })).toBeUndefined()
  // A check that's on is enough by itself.
  expect(briefSection({ ...SAMPLE, rules: [INSTALL] })).toContain('- Ask before running npm install (No new dependencies)')
})

test('/tracker guardrails suggests checks, off until the person turns one on', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(
    on,
    saved,
    '{"rules":[{"kind":"path","pattern":"migrations/**","reason":"Don\'t touch migrations"},' +
      '{"kind":"command","pattern":"npm install","reason":"No new dependencies"},{"kind":"path","pattern":"","reason":"dropped"}]}',
  )
  const words = "Don't touch migrations; no new dependencies"

  const said = await command.run($, `guardrails ${words}`)
  expect(said.text).toBe(`Set the guardrails: ${words}\nSuggested 2 guardrail checks, under Guardrails. Turn one on and Claude asks you before a matching edit or command.`)
  expect(command.prompts[0]).toBe(`Guardrails: ${words}`)
  expect(trackerIn(saved).rules).toEqual([
    { id: 'r1', kind: 'path', pattern: 'migrations/**', reason: "Don't touch migrations", isOn: false },
    { id: 'r2', kind: 'command', pattern: 'npm install', reason: 'No new dependencies', isOn: false },
  ])
  expect(trackerIn(saved).rulesFor).toBe(words)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Suggested checks/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Ask before editing/ }))?.text).toBe("Ask before editing migrations/** (Don't touch migrations)")
  await ui.press({ key: 'rule:r1' })
  expect(trackerIn(saved).rules?.[0]?.isOn).toBe(true)
  await ui.press({ key: 'rule-dismiss:r2' })
  expect(trackerIn(saved).rules?.[1]).toMatchObject({ isOn: false, dismissed: true })
  await ui.unmount()

  // The set-aside check waits under Dismissed, where Restore brings it back, off.
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await after.find({ type: 'Text', text: /^Suggested checks/ })).toBeUndefined()
  expect((await after.find({ key: 'dismissed' }))?.text).toBe('▸ Dismissed (1)')
  await after.press({ key: 'dismissed' })
  await after.unmount()
  const open = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await open.press({ key: 'restore:r2' })
  expect(trackerIn(saved).rules?.[1]).toEqual({ id: 'r2', kind: 'command', pattern: 'npm install', reason: 'No new dependencies', isOn: false })
  await open.unmount()

  // The same words again: nothing to ask the model.
  await command.run($, `guardrails ${words}`)
  expect(command.prompts).toHaveLength(1)

  // New words: the model hears which checks exist; nothing repeats one.
  await command.run($, 'guardrails Keep it small')
  expect(command.prompts[1]).toBe("Guardrails: Keep it small\n\nChecks the person already has or set aside (don't repeat them):\n- path migrations/**")
  expect(trackerIn(saved).rules?.map(rule => [rule.id, rule.isOn])).toEqual([['r1', true], ['r3', false]])

  // Cleared: suggestions never turned on go; the one that's on stays.
  expect((await command.run($, 'guardrails')).text).toBe('Cleared the guardrails.')
  expect(trackerIn(saved).rules?.map(rule => rule.id)).toEqual(['r1'])
  expect(trackerIn(saved).rulesFor).toBeUndefined()
})

test('guardrails the updater fills in get suggested checks after the reply', async ($, on) => {
  const saved = new Map<string, unknown>()
  const prompts = await endTurn(
    $,
    on,
    saved,
    '{"guardrails":"Don\'t touch migrations","rules":[{"kind":"path","pattern":"migrations/**","reason":"Don\'t touch migrations"}]}',
  )

  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toBe("Guardrails: Don't touch migrations")
  expect(trackerIn(saved).guardrails).toBe("Don't touch migrations")
  expect(trackerIn(saved).rules).toEqual([{ id: 'r1', kind: 'path', pattern: 'migrations/**', reason: "Don't touch migrations", isOn: false }])
  expect(saved.get('note')).toMatch(/^Suggested 1 guardrail check,/)
})

test('/tracker rule adds a check that is on; rule on, off, dismiss and restore switch it', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{}')

  expect((await command.run($, 'rule path db/migrations/**')).text).toBe('On: Ask before editing db/migrations/** [r1]. Claude now asks you first.')
  expect((await command.run($, 'rule command git push')).text).toBe('On: Ask before running git push [r2]. Claude now asks you first.')
  expect((await command.run($, 'rule command /(oops/')).text).toMatch(/^That isn't a command pattern a check can use\./)
  expect((await command.run($, 'rule off r2')).text).toBe('Off: Ask before running git push')
  expect((await command.run($, 'rules')).text).toBe(
    '● Ask before editing db/migrations/** (you added it) [r1]\n○ Ask before running git push (you added it; off) [r2]',
  )
  expect((await command.run($, 'dismiss r1')).text).toBe('Dismissed: Ask before editing db/migrations/**')
  expect((await command.run($, 'restore r1')).text).toBe('Restored (off): Ask before editing db/migrations/**')
  expect((await command.run($, 'rule on r9')).text).toBe("There's no check r9 in the tracker.")
  expect((await command.run($, 'rule')).text).toMatch(/^Use \/tracker rule path <glob>/)
  // Typing the same check again turns it back on rather than adding another.
  expect((await command.run($, 'rule path db/migrations/**')).text).toBe('On: Ask before editing db/migrations/** [r1]. Claude now asks you first.')
  expect(trackerIn(saved).rules).toHaveLength(2)
  // Checks the person types ask the model nothing.
  expect(command.prompts).toEqual([])
  expect(asTextOf(await command.run($, 'show'))).toContain('  ● Ask before editing db/migrations/** (you added it) [r1]')
})

test('saved files and the post-mortem keep the checks, without the bookkeeping', () => {
  const t: Tracker = { ...SAMPLE, rules: [{ ...MIGRATIONS, hits: 2 }, { ...DOCS_OFF, dismissed: true }], rulesFor: 'x' }
  expect(decode(encode({ version: 1, conversation: 'c', savedAt: '', isClosed: false, tracker: t }))?.tracker.rules).toEqual(t.rules)
  expect(decode(JSON.stringify({ version: 1, tracker: { actions: [], questions: [], decisions: [], rules: 'old' } }))).toBeUndefined()
  const request = postmortemRequest(t, '/p.html')
  expect(request).toContain('"pattern": "migrations/**"')
  expect(request).toContain('"hits": 2')
  expect(request).not.toContain('docs/**')
  expect(request).not.toContain('"rulesFor"')
})

function asTextOf(result: { text?: string }): string {
  return result.text ?? ''
}

const NOTES_ONLY: Rule = { id: 'r4', kind: 'inside', pattern: '~/notes', reason: 'Keep every file in the notes folder', isOn: true }

test('an "only inside" check stops a file edit anywhere outside its folder', () => {
  const root = '/home/test/notes/app'
  const home = '/home/test'
  expect(isInside('/home/test/notes/notes.md', '~/notes', root, home)).toBe(true)
  expect(isInside('/home/test/notes', '~/notes', root, home)).toBe(true)
  expect(isInside('/home/test/notesy/x.md', '~/notes', root, home)).toBe(false)
  expect(isInside('/tmp/scratch.txt', '~/notes', root, home)).toBe(false)
  expect(isInside('/home/test/notes/../Other/x', '~/notes', root, home)).toBe(false)
  // A relative folder reads from the project root; so does a relative file.
  expect(isInside('/home/test/notes/app/src/a.ts', 'src', root, home)).toBe(true)
  expect(isInside('src/a.ts', 'src', root, home)).toBe(true)
  expect(isInside('/home/test/notes/app/docs/a.md', 'src', root, home)).toBe(false)

  // Outside every such folder is a match; inside any one of them is not.
  const rules = [NOTES_ONLY, { ...NOTES_ONLY, id: 'r5', pattern: '/tmp/build' }]
  expect(matchCall(rules, 'Write', { file_path: '/tmp/scratch.txt' }, root, home)?.rule.id).toBe('r4')
  expect(matchCall(rules, 'Write', { file_path: '/tmp/build/out.js' }, root, home)).toBeUndefined()
  expect(matchCall(rules, 'Edit', { file_path: '/home/test/notes/notes.md' }, root, home)).toBeUndefined()
  // It reads file edits only, and a named path still matches first.
  expect(matchCall(rules, 'Bash', { command: 'echo hi > /tmp/x' }, root, home)).toBeUndefined()
  expect(matchCall([MIGRATIONS, NOTES_ONLY], 'Edit', { file_path: '/home/test/notes/db/migrations/1.sql' }, root, home)?.rule.id).toBe('r1')
  expect(checkReason(NOTES_ONLY, true)).toBe(
    'Ask before editing outside ~/notes: your guardrail "Keep every file in the notes folder" (r4). Turn it off in the tracker to stop asking.',
  )

  // A folder written as a glob reads as the folder; a glob inside one is refused.
  expect(proposal('inside', 'src/**', 'x')).toEqual({ kind: 'inside', pattern: 'src', reason: 'x' })
  expect(proposal('inside', '~/notes/', 'x')).toEqual({ kind: 'inside', pattern: '~/notes', reason: 'x' })
  expect(proposal('inside', 'src/*/lib', 'x')).toBeUndefined()
  // The model is told the project root, for "stay in this repo".
  expect(rulesPrompt('Stay in this repo', [], '/repo')).toBe('Project root: /repo\nGuardrails: Stay in this repo')
})

test('/tracker rule only adds a folder check that holds edits elsewhere for the OK', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{}')
  on('session.root', () => ({ value: '/home/test/notes' }))
  on('tool.check', () => ({ decision: 'allow' }))

  expect((await command.run($, 'rule only ~/notes')).text).toBe('On: Ask before editing outside ~/notes [r1]. Claude now asks you first.')
  expect((await command.run($, 'rule only src/*/x')).text).toMatch(/^That isn't a folder a check can use\./)
  const outside = await $.tool.check({ tool: 'Write', input: { file_path: '/tmp/scratch.txt', content: 'x' } })
  expect(outside.decision).toBe('deny')
  expect(outside.reason).toContain('Ask before editing outside ~/notes: a check the person added (r1)')
  expect((await $.tool.check({ tool: 'Write', input: { file_path: '/home/test/notes/notes.md', content: 'x' } })).decision).toBe('allow')
  expect(briefSection(trackerIn(saved))).toContain('- Ask before editing outside ~/notes (you added it)')
})

test('guardrails with nothing a check can enforce say so, in the reply and the pane', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{"rules":[]}')

  const said = await command.run($, 'guardrails Keep the tone friendly')
  expect(said.text).toBe(
    'Set the guardrails: Keep the tone friendly\nNo checks fit these guardrails. A check asks before editing files you name (/tracker rule path <glob>), before editing outside a folder (/tracker rule only <folder>), or before running a command (/tracker rule command <words>).',
  )
  expect(trackerIn(saved).rulesFor).toBe('Keep the tone friendly')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'No checks fit these guardrails. /tracker rule adds one.' })).toBeDefined()
  await ui.unmount()

  // Once there's a check, the line goes.
  await command.run($, 'rule command git push')
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await after.find({ type: 'Text', text: /^No checks fit/ })).toBeUndefined()
  await after.unmount()
})

test('a suggestion that fails says so, and tries again after the next reply', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, rules: [MIGRATIONS] })]])
  const failing = aCommand(on, saved, 'Sorry, I cannot help with that.')

  expect((await failing.run($, 'guardrails Leave the migrations alone')).text).toBe(
    "Set the guardrails: Leave the migrations alone\nCouldn't suggest checks just now; they'll be suggested after the next reply.",
  )
  // Not marked as suggested, so the next reply tries again.
  expect(trackerIn(saved).rulesFor).toBeUndefined()
})

test('a suggestion that finds only checks already there says so', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, rules: [MIGRATIONS] })]])
  const command = aCommand(on, saved, '{"rules":[{"kind":"path","pattern":"migrations/**","reason":"Leave the migrations alone"}]}')

  expect((await command.run($, 'guardrails Leave the migrations alone')).text).toBe(
    'Set the guardrails: Leave the migrations alone\nThe checks that fit these guardrails are already there.',
  )
})

// --- Memory per branch, and the pull request description ---

const ON_PRICING = { repo: '/repo', name: 'feature/pricing', base: 'main' }
const EARLIER_AT = '/home/test/.claude/conversation-tracker/conv-0.json'
const PRICING_KEY = 'branch:/repo#feature/pricing'

// The working copy the session is in, as git answers the mod's questions: a
// worktree of /repo, on `branch`, origin's default `defaultBranch`.
function onBranch(on: On, branch: string | null, defaultBranch: string | null = 'main') {
  on('process.run', ($, e) => {
    const asked = e.argv.join(' ')
    const out =
      asked === GIT_WHERE.join(' ')
        ? '/repo/.worktrees/b\n/repo/.git\n'
        : asked === GIT_BRANCH.join(' ')
          ? `${branch ?? ''}\n`
          : asked === GIT_DEFAULT.join(' ') && defaultBranch !== null
            ? `origin/${defaultBranch}\n`
            : ''

    return { value: { exitCode: out.trim() === '' ? 1 : 0, stdout: out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 60 && !check(); i += 1) await flush()
}

const EARLIER: Tracker = {
  ...SAMPLE,
  title: 'Pricing page',
  task: 'Launch paid plans',
  guardrails: "Don't touch migrations",
  rules: [{ ...MIGRATIONS, hits: 3 }],
  rulesFor: "Don't touch migrations",
  branch: ON_PRICING,
}

test('the branch is noted on a feature branch, never on the default one or off git', () => {
  const copy = { root: '/repo/.worktrees/b', mainRoot: '/repo', branch: 'feature/pricing', defaultBranch: 'main' }
  expect(branchOf(copy)).toEqual(ON_PRICING)
  expect(branchOf({ ...copy, branch: 'main' })).toBeUndefined()
  expect(branchOf({ ...copy, branch: 'master', defaultBranch: null })).toBeUndefined()
  expect(branchOf({ ...copy, branch: 'develop', defaultBranch: 'develop' })).toBeUndefined()
  expect(branchOf({ ...copy, branch: null })).toBeUndefined()
  expect(branchOf(null)).toBeUndefined()
  // A copy that's its own main one (no worktree) is the repository itself.
  expect(branchOf({ ...copy, root: '/solo', mainRoot: null })?.repo).toBe('/solo')
})

test('the offer is the latest earlier conversation on the same branch with work left', () => {
  const at = (conversation: string, savedAt: string, tracker: Tracker) => ({ conversation, savedAt, tracker })
  const finished: Tracker = { actions: [{ id: 'a1', text: 'Done thing', status: 'done' }], questions: [], decisions: [], branch: ON_PRICING }
  const offer = latestOffer('conv-9', ON_PRICING, [
    at('conv-0', '2026-11-28T09:00:00Z', EARLIER),
    at('conv-1', '2026-11-30T09:00:00Z', finished),
    at('conv-2', '2026-11-30T10:00:00Z', { ...EARLIER, branch: { ...ON_PRICING, name: 'other' } }),
    at('conv-9', '2026-11-30T11:00:00Z', EARLIER),
  ])
  // The newest has nothing left, another is on another branch, and one is this conversation.
  expect(offer).toEqual({ from: 'conv-0', title: 'Pricing page', savedAt: '2026-11-28T09:00:00Z', branch: 'feature/pricing', open: 5, decisions: 3, hasBrief: true })
})

test('carrying over brings the brief where none is set, the checks, and what is unfinished, under new ids', () => {
  const into: Tracker = {
    title: 'Pricing checkout',
    task: 'Build checkout',
    actions: [{ id: 'a1', text: 'Book onboarding call with the design partner', status: 'open' }],
    questions: [],
    decisions: [],
  }
  const { tracker: t, count } = carryOver(into, EARLIER, 'conv-0')
  // This conversation's own title and task stay; the empty parts fill.
  expect(t.title).toBe('Pricing checkout')
  expect(t.task).toBe('Build checkout')
  expect(t.guardrails).toBe("Don't touch migrations")
  expect(t.rulesFor).toBe("Don't touch migrations")
  // Open items only, none repeated, renumbered after this conversation's own.
  expect(t.actions.map(item => [item.id, item.text])).toEqual([
    ['a1', 'Book onboarding call with the design partner'],
    ['a2', 'Send revised proposal to client'],
    ['a3', 'Set up the Stripe test account'],
  ])
  expect(t.actions[1]).toMatchObject({ owner: 'me', due: '2026-11-07', status: 'open' })
  expect(t.questions.map(item => item.text)).toEqual(['What is the launch date?', 'Does the free tier need a seat limit?'])
  expect(t.decisions).toHaveLength(3)
  // The check comes as it was, on, without the earlier conversation's hits.
  expect(t.rules).toEqual([{ id: 'r1', kind: 'path', pattern: 'migrations/**', reason: "Don't touch migrations", isOn: true }])
  expect(t.carry).toEqual({ from: 'conv-0', status: 'carried' })
  expect(count).toBe(2 + 2 + 3)
})

test('a conversation on a branch an earlier one worked on is offered its work, carried over in one click', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ actions: [], questions: [], decisions: [] })]])
  const start = starting(on, saved)
  onBranch(on, 'feature/pricing')
  mock.store(on, { [PRICING_KEY]: ['conv-0'] })
  mock.clock(on, { now: new Date(2026, 10, 30, 12).getTime() })
  disks.get(saved)?.set(EARLIER_AT, encode({ version: 1, conversation: 'conv-0', savedAt: '2026-11-29T10:00:00.000Z', isClosed: false, tracker: EARLIER }))

  await start($)
  await until(() => saved.get('offer') !== null && saved.get('offer') !== undefined)
  expect(trackerIn(saved).branch).toEqual(ON_PRICING)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^Earlier on/ }))?.text).toBe('Earlier on feature/pricing: 5 open · 3 decisions · brief set')
  expect((await ui.find({ type: 'Text', text: /^From "/ }))?.text).toBe('From "Pricing page" (Nov 29)')
  // On a branch, the pull request section shows.
  expect(await ui.find({ key: 'pr' })).toBeDefined()
  await ui.press({ key: 'carry' })
  await ui.unmount()

  expect(saved.get('offer')).toBe(null)
  expect(trackerIn(saved)).toMatchObject({ task: 'Launch paid plans', carry: { from: 'conv-0', status: 'carried' } })
  expect(trackerIn(saved).actions).toHaveLength(3)
  expect(saved.get('note')).toBe('Carried over 8 items and the brief from "Pricing page".')
  // It's saved, and the earlier conversation's file is untouched.
  expect(savedFile(saved)?.carry).toEqual({ from: 'conv-0', status: 'carried' })
  expect(decode(disks.get(saved)?.get(EARLIER_AT) ?? '')?.tracker).toEqual(EARLIER)
})

test('Not now declines the offer for good; /tracker carry asks for it again by name', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ actions: [], questions: [], decisions: [] })]])
  const start = starting(on, saved)
  onBranch(on, 'feature/pricing')
  mock.store(on, { [PRICING_KEY]: ['conv-0'] })
  mock.clock(on, { now: new Date(2026, 10, 30, 12).getTime() })
  disks.get(saved)?.set(EARLIER_AT, encode({ version: 1, conversation: 'conv-0', savedAt: '2026-11-29T10:00:00.000Z', isClosed: false, tracker: EARLIER }))
  on('command.run', () => ({ text: 'the engine' }))

  await start($)
  await until(() => saved.get('offer') !== null && saved.get('offer') !== undefined)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'carry-no' })
  await ui.unmount()
  expect(saved.get('offer')).toBe(null)
  expect(trackerIn(saved).carry).toEqual({ from: 'conv-0', status: 'declined' })

  const run = (args: string) =>
    $.command.run({ command: 'tracker', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect((await run('carry')).text).toBe('Carried over 8 items and the brief from "Pricing page".')
  expect((await run('carry')).text).toBe('This conversation already carried over earlier work.')
})

test('off a feature branch there is no offer, no pull request section, and the commands say why', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  const command = aCommand(on, saved, '{}')
  onBranch(on, 'main')

  expect((await command.run($, 'carry')).text).toBe("This conversation isn't on a branch of its own, so there's nothing to carry over.")
  expect((await command.run($, 'pr')).text).toBe("This conversation isn't on a branch of its own, so there's no pull request to describe.")
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'pr' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Earlier on/ })).toBeUndefined()
  await ui.unmount()
})

test('Write PR description sends Claude the trackers on the branch and asks for a draft before any PR is touched', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, title: 'Pricing checkout', branch: ON_PRICING, carry: { from: 'conv-0', status: 'carried' } })]])
  const command = aCommand(on, saved, '{}')
  mock.store(on, { [PRICING_KEY]: ['conv-0', 'conv-1'] })
  disks.get(saved)?.set(EARLIER_AT, encode({ version: 1, conversation: 'conv-0', savedAt: '2026-11-29T10:00:00.000Z', isClosed: false, tracker: EARLIER }))
  const sent: string[] = []
  on('prompt.submit', ($, e) => {
    sent.push(e.text)

    return { text: e.text }
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'pr' })
  await ui.unmount()
  await command.clock.settle()

  expect(sent).toHaveLength(1)
  const request = sent[0] ?? ''
  expect(request.startsWith(PR_MARK)).toBe(true)
  expect(request).toContain('for the branch feature/pricing (into main)')
  expect(request).toContain("Don't push, create a pull request or edit one until the person says so.")
  expect(request).toContain('"title": "Pricing checkout"')
  expect(request).toContain('<earlier>')
  expect(request).toContain('"title": "Pricing page"')
  // The mod's bookkeeping stays out.
  expect(request).not.toContain('"carry"')
  expect(saved.get('note')).toBe('Asked Claude for a PR description. It shows you the draft before it touches the pull request.')

  // The exchange it starts adds nothing to the tracker, as the post-mortem's doesn't.
  expect(isPostmortemTurn([{ role: 'user', text: request, toolUses: [] }])).toBe(true)
  expect((await command.run($, 'pr')).text).toBe('Asked Claude for a PR description. It shows you the draft before it touches the pull request.')
})

test('the pane opens titled Tracker', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored(SAMPLE)]])
  seat(on, saved)
  const titles: (string | undefined)[] = []
  on('command.register', () => ({ value: { command: 'tracker' } }))
  on('ui.open', ($, e) => {
    titles.push(e.title)

    return { value: { isPlaced: true } }
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await until(() => titles.length > 0)
  expect(titles[0]).toBe('Tracker')
})

test("git's answers read as the working copy: a worktree's main copy, the branch, origin's default", () => {
  expect(copyFromGit('/repo/.worktrees/b\n/repo/.git\n', 'feature/pricing\n', 'origin/main\n')).toEqual({
    root: '/repo/.worktrees/b',
    mainRoot: '/repo',
    branch: 'feature/pricing',
    defaultBranch: 'main',
  })
  // The repository itself, detached, with no origin.
  expect(copyFromGit('/solo\n/solo/.git\n', '', '')).toEqual({ root: '/solo', mainRoot: '/solo', branch: null, defaultBranch: null })
  // Outside a repository git answers nothing.
  expect(copyFromGit('', '', '')).toBeNull()
})

test('the checks, the carry-over offer and the button bar draw on every surface, the terminal included', async ($, on) => {
  const t: Tracker = {
    ...SAMPLE,
    guardrails: "Don't touch migrations",
    rules: [MIGRATIONS, { ...INSTALL, isOn: false }],
    rulesFor: "Don't touch migrations",
    branch: ON_PRICING,
  }
  const offered = { from: 'conv-0', title: 'Pricing page', savedAt: '2026-11-29T10:00:00.000Z', branch: 'feature/pricing', open: 5, decisions: 3, hasBrief: true }
  seat(on, new Map<string, unknown>([['tracker', stored(t)], ['offer', offered]]))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ key: 'rule:r1' }))?.text).toBe('●')
    expect((await ui.find({ key: 'rule:r2' }))?.text).toBe('○')
    expect(await ui.find({ type: 'Text', text: /^Suggested checks/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /^Ask before editing/ }))?.text).toBe("Ask before editing migrations/** (Don't touch migrations)")
    expect((await ui.find({ type: 'Text', text: /^Earlier on/ }))?.text).toBe('Earlier on feature/pricing: 5 open · 3 decisions · brief set')
    expect((await ui.find({ key: 'carry' }))?.text).toBe('Carry over')
    expect((await ui.find({ key: 'carry-no' }))?.text).toBe('Not now')
    expect((await ui.find({ key: 'bar' }))?.props).toMatchObject({ flexDirection: 'row' })
    expect((await ui.find({ key: 'pr' }))?.text).toBe('PR description')
    expect((await ui.find({ key: 'postmortem' }))?.text).toBe('Post-mortem')
    expect((await ui.find({ key: 'scan' }))?.text).toBe('Scan earlier messages')
    await ui.unmount()
  }
})

test('with no checks fitting, the pane says so on the terminal as on the desktop', async ($, on) => {
  const t: Tracker = { ...SAMPLE, guardrails: 'Keep the tone friendly', rulesFor: 'Keep the tone friendly', rules: [] }
  seat(on, new Map<string, unknown>([['tracker', stored(t)]]))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: 'No checks fit these guardrails. /tracker rule adds one.' })).toBeDefined()
    await ui.unmount()
  }
})

// The Done check: a command Done is measured by, run in the project folder.

// Answers the check's shell run with `outcome`, and counts those runs.
function aCheck(on: On, outcome: { exitCode: number; stdout?: string; stderr?: string }) {
  const ran: { argv: string[]; cwd?: string; timeoutMs?: number }[] = []
  on('session.root', () => ({ value: '/repo' }))
  on('process.run', ($, e) => {
    // The tracker's own branch lookups: not a git repository here.
    if (e.argv[0] === 'git') return { value: { exitCode: 128, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    ran.push({ argv: [...e.argv], cwd: e.init?.cwd, timeoutMs: e.init?.timeoutMs })

    return {
      value: { exitCode: outcome.exitCode, stdout: outcome.stdout ?? '', stderr: outcome.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })

  return ran
}

test('/tracker check sets the command Done is measured by and runs it in the project folder; the pane shows it passed', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, doneWhen: 'The tests pass' })]])
  const command = aCommand(on, saved, '{}')
  const ran = aCheck(on, { exitCode: 0, stdout: 'Tests: 12 passed' })

  expect((await command.run($, 'check npm test')).text).toBe(
    'Done check set: npm test. Running it now in the project folder; it runs again after any turn that changes files, and /tracker run runs it on demand.',
  )
  await until(() => trackerIn(saved).check?.last !== undefined)
  // Through a shell, so its PATH holds, in the project folder, with a time limit.
  expect(ran).toEqual([{ argv: ['/bin/sh', '-c', 'npm test'], cwd: '/repo', timeoutMs: 300_000 }])
  expect(trackerIn(saved).check).toEqual({
    command: 'npm test',
    last: { passed: true, exitCode: 0, at: new Date(2026, 9, 31, 12).toISOString(), ms: 0, tail: 'Tests: 12 passed' },
  })
  expect(saved.get('checking')).toBe(false)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: '✓' }))?.props).toMatchObject({ color: 'success' })
    expect((await ui.find({ type: 'Text', text: /^npm test/ }))?.text).toBe('npm test (passed Oct 31, 12:00, under 1s)')
    expect((await ui.find({ key: 'check-run' }))?.text).toBe('Run')
    await ui.unmount()
  }
  expect(asTextOf(await command.run($, 'show'))).toContain('Done: The tests pass\n  ✓ npm test (passed Oct 31, 12:00, under 1s)')

  expect((await command.run($, 'check')).text).toBe('Cleared the Done check.')
  expect(trackerIn(saved).check).toBeUndefined()
  expect((await command.run($, 'run')).text).toBe('No Done check yet. /tracker check <command> sets one, such as /tracker check npm test.')
})

test('a failing Done check shows red with its last lines, and /tracker run reports them', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, check: { command: 'npm test' } })]])
  const command = aCommand(on, saved, '{}')
  aCheck(on, { exitCode: 1, stdout: 'PASS src/a.test.ts', stderr: 'FAIL src/b.test.ts\n  expected 2, got 3' })

  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await before.find({ type: 'Text', text: /^npm test/ }))?.text).toBe('npm test (not run yet)')
  expect(await before.find({ type: 'Text', text: '○' })).toBeDefined()
  await before.unmount()

  expect((await command.run($, 'run')).text).toBe('✗ npm test failed (exit 1).\nPASS src/a.test.ts\nFAIL src/b.test.ts\n  expected 2, got 3')
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: '✗' }))?.props).toMatchObject({ color: 'error' })
    expect((await ui.find({ type: 'Text', text: /^npm test/ }))?.text).toBe('npm test (failed (exit 1) Oct 31, 12:00)')
    expect((await ui.find({ type: 'Text', text: 'FAIL src/b.test.ts' }))?.props).toMatchObject({ mono: true })
    await ui.unmount()
  }
})

test('a file Claude changes makes the Done check due, and the turn that changed it runs it', async ($, on) => {
  const saved = new Map<string, unknown>([
    ['tracker', stored({ ...SAMPLE, check: { command: 'npm test', last: { passed: true, exitCode: 0, at: '2026-10-31T10:00:00.000Z', ms: 900, tail: '' } } })],
  ])
  const turn = aTurn(on, saved, '{}')
  const ran = aCheck(on, { exitCode: 1, stderr: 'FAIL' })
  on('tool.call', () => ({ result: {} }))

  // A shell command doesn't count: only Claude's own file edits do.
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(trackerIn(saved).check?.stale).toBeUndefined()
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'a', new_string: 'b' })
  expect(trackerIn(saved).check?.stale).toBe(true)
  const due = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await due.find({ type: 'Text', text: /^npm test/ }))?.text).toMatch(/; files changed since\)$/)
  await due.unmount()

  await turn.end($)
  await until(() => trackerIn(saved).check?.last?.passed === false)
  expect(ran).toHaveLength(1)
  // The run settles it: no longer due.
  expect(trackerIn(saved).check).toMatchObject({ command: 'npm test', last: { passed: false, exitCode: 1, tail: 'FAIL' } })
  expect(trackerIn(saved).check?.stale).toBeUndefined()
})

test('a turn that changed no files leaves the Done check alone', async ($, on) => {
  const saved = new Map<string, unknown>([['tracker', stored({ ...SAMPLE, check: { command: 'npm test' } })]])
  const ran = aCheck(on, { exitCode: 0 })
  await endTurn($, on, saved, '{}')
  await flush()
  expect(ran).toHaveLength(0)
})

test('the Done check runs through the person’s login shell, keeps the last lines, and says when it timed out', () => {
  expect(shellArgv('/bin/zsh', 'npm test')).toEqual(['/bin/zsh', '-lc', 'npm test'])
  expect(shellArgv('/usr/local/bin/bash', 'pytest -q')).toEqual(['/usr/local/bin/bash', '-lc', 'pytest -q'])
  expect(shellArgv('/usr/bin/fish', 'npm test')).toEqual(['/bin/sh', '-c', 'npm test'])
  expect(shellArgv(undefined, 'npm test')).toEqual(['/bin/sh', '-c', 'npm test'])

  const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')
  expect(tailOf(long, '').split('\n')).toEqual(Array.from({ length: 20 }, (_, i) => `line ${i + 11}`))
  expect(tailOf('out\n', 'err\n')).toBe('out\nerr')

  const at = new Date(2026, 10, 30, 14, 5).getTime()
  const timedOut = runFailed('timed out', at, 300_000)
  expect(timedOut).toMatchObject({ passed: false, exitCode: null, timedOut: true, tail: '' })
  expect(checkState({ command: 'npm test', last: timedOut }, false)).toBe('timed out after 5m 0s, Nov 30, 14:05')
  const missing = runFailed('spawn nope ENOENT', at, 20)
  expect(missing.timedOut).toBeUndefined()
  expect(checkState({ command: 'nope', last: missing }, false)).toBe("couldn't run, Nov 30, 14:05")
  expect(runSummary('nope', missing)).toBe("✗ nope couldn't run.\nspawn nope ENOENT")
  expect(checkState({ command: 'npm test' }, true)).toBe('running')
  expect(checkMark({ command: 'npm test' }, true)).toBe('…')
})

test('a new command forgets the old result; a result for a command since replaced is dropped', () => {
  const run = { passed: true, exitCode: 0, at: '2026-11-30T19:05:00.000Z', ms: 10, tail: '' }
  const t: Tracker = { ...SAMPLE, check: { command: 'npm test', last: run } }
  expect(setCheck(t, '  npm test ')).toBe(t)
  expect(setCheck(t, 'pytest -q').check).toEqual({ command: 'pytest -q' })
  expect(setCheck(t, '').check).toBeUndefined()
  expect(recordRun(setCheck(t, 'pytest -q'), 'npm test', run).check).toEqual({ command: 'pytest -q' })
  expect(markStale(markStale(t)).check).toEqual({ command: 'npm test', last: run, stale: true })
  // No check, nothing to make due.
  expect(markStale(SAMPLE)).toBe(SAMPLE)
})

test("Claude reads the Done check's command in its brief, not its result; the post-mortem and PR description report the result", () => {
  const t: Tracker = {
    ...SAMPLE,
    doneWhen: 'The tests pass',
    check: { command: 'npm test', last: { passed: false, exitCode: 1, at: '2026-11-30T19:05:00.000Z', ms: 10, tail: 'FAIL' }, stale: true },
  }
  const brief = briefSection(t) ?? ''
  expect(brief).toContain('Done check: `npm test` must pass (exit 0) before the work counts as done.')
  expect(brief).not.toContain('FAIL')
  // A check alone is enough for the section.
  expect(briefSection({ ...SAMPLE, check: { command: 'npm test' } })).toContain('Done check: `npm test`')

  const report = postmortemRequest(t, '/tmp/pm.html')
  expect(report).toContain('If the tracker has a Done check (check), Done is met only if its command passes.')
  expect(report).toContain('"command": "npm test"')
  expect(report).toContain('"stale": true')
  // The brief's ask for Done mentions the command.
  expect(askNote(['doneWhen'])).toContain('/tracker check <command>')
})

test('a saved Done check that is not one is dropped, the tracker kept; carry-over brings the command, not its result', () => {
  const file = (check: unknown) =>
    JSON.stringify({ version: 1, conversation: 'c', savedAt: 's', isClosed: false, tracker: { ...SAMPLE, check } })
  expect(decode(file({ command: 'npm test' }))?.tracker.check).toEqual({ command: 'npm test' })
  expect(decode(file({ command: '' }))?.tracker.check).toBeUndefined()
  expect(decode(file('npm test'))?.tracker).toMatchObject({ actions: SAMPLE.actions })
  expect(decode(file('npm test'))?.tracker.check).toBeUndefined()

  const earlier: Tracker = { ...SAMPLE, check: { command: 'npm test', last: { passed: true, exitCode: 0, at: 'x', ms: 1, tail: '' } } }
  const empty: Tracker = { actions: [], questions: [], decisions: [] }
  expect(carryOver(empty, earlier, 'conv-0').tracker.check).toEqual({ command: 'npm test' })
  // One already set here stands.
  expect(carryOver({ ...empty, check: { command: 'pytest' } }, earlier, 'conv-0').tracker.check).toEqual({ command: 'pytest' })
})
