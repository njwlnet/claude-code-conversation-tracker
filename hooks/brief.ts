import type { Brief, BranchRef, Tracker } from '../types'
import { describe } from './rules'

// The brief after the goal: Task, Guardrails, Done. When a part is missing,
// the person's next message carries a note Claude reads (they never see it)
// asking it to find out; each part is asked for once in a conversation.

export const BRIEF: readonly Brief[] = ['task', 'guardrails', 'doneWhen']

export const BRIEF_LABEL: Record<Brief, string> = { task: 'Task', guardrails: 'Guardrails', doneWhen: 'Done' }

// How long each part may be, as the person or the updater sets it.
export const BRIEF_MAX: Record<Brief, number> = { task: 160, guardrails: 200, doneWhen: 160 }

// Opens the note, so the updater can cut it out of the person's words.
export const ASK_MARK = 'From the conversation tracker:'

// The parts the tracker has no words for and Claude hasn't been asked about.
export function unasked(t: Tracker): Brief[] {
  const asked = t.asked ?? []

  return BRIEF.filter(part => (t[part] ?? '') === '' && !asked.includes(part))
}

function listed(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join('')

  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

const MEANING: Record<Brief, string> = {
  task: 'Task (what they want done)',
  guardrails: 'Guardrails (the limits to work within: what not to touch, change, spend or risk)',
  doneWhen:
    'Done (how you will both know the work is finished; for code, a command that must pass, such as the tests, which they can set with /tracker check <command>)',
}

export function askNote(parts: readonly Brief[]): string {
  return [
    `${ASK_MARK} this conversation has no ${listed(parts.map(part => BRIEF_LABEL[part]))} on record yet.`,
    `If this message and the conversation so far don't already make ${parts.length === 1 ? 'it' : 'them'} clear, ask the person in your reply, in one short line alongside your answer, not instead of it: ${listed(parts.map(part => MEANING[part]))}.`,
    "Don't ask for a quick question, a chat that isn't a piece of work, or a run with no one there to answer (a scheduled or automated task). This is the only reminder.",
  ].join(' ')
}

export function markAsked(t: Tracker, parts: readonly Brief[]): Tracker {
  const asked = [...(t.asked ?? [])]
  for (const part of parts) if (!asked.includes(part)) asked.push(part)

  return { ...t, asked }
}

// The brief as a section of Claude's system prompt, sent with every request,
// so it outlasts the conversation's early messages being summarized away.
// Only what's set; nothing when the brief is empty and no check is on. The
// goal rides along with the brief but never alone, as the updater fills one
// in for every conversation. It changes only when the brief or the checks do,
// so it costs the prompt cache little.
export const BRIEF_SECTION = 'conversation-tracker:brief'

export function briefSection(t: Tracker): string | undefined {
  const on = (t.rules ?? []).filter(rule => rule.isOn && rule.dismissed !== true)
  const parts = BRIEF.filter(part => (t[part] ?? '') !== '')
  if (parts.length === 0 && on.length === 0 && t.check === undefined) return undefined
  const line = (label: string, text: string | undefined) => (text === undefined || text === '' ? [] : [`${label}: ${text}`])

  return [
    "# This conversation's brief",
    'The person set this brief for the conversation, in the tracker beside the chat. Their latest message still decides what to do next.',
    ...line('Goal', t.goal),
    ...line('Task', t.task),
    ...line('Guardrails', t.guardrails === undefined ? undefined : `${t.guardrails} (work within these; if a step would cross one, ask the person first)`),
    ...line('Done', t.doneWhen),
    // The command only, not its latest result: that changes every run, and
    // this section is meant to stay put for the prompt cache.
    ...line(
      'Done check',
      t.check === undefined
        ? undefined
        : `\`${t.check.command}\` must pass (exit 0) before the work counts as done. The tracker runs it in the project folder after turns that change files and shows the result beside the chat; run it yourself before saying the work is done.`,
    ),
    ...(on.length === 0
      ? []
      : [
          "These guardrail checks are on: a tool call that matches one waits for the person's OK. Don't work around one, for example by making the same change through the shell.",
          ...on.map(rule => `- ${describe(rule)} (${rule.reason})`),
        ]),
  ].join('\n')
}

// The post-mortem: a message the Post-mortem button sends Claude, carrying
// the tracker, asking for a report page. Its first line marks it, so the
// updater leaves that exchange alone.
export const POSTMORTEM_MARK = 'Post-mortem request from the conversation tracker.'

// The tracker as the post-mortem reads it: dismissed items left out, and the
// mod's own bookkeeping too.
function forReport(t: Tracker): Tracker {
  const kept = <T extends { dismissed?: true }>(items: T[] | undefined) => (items ?? []).filter(item => item.dismissed !== true)
  const { asked: _, rulesFor: __, carry: ___, ...rest } = t

  return {
    ...rest,
    ...(t.rules === undefined ? {} : { rules: kept(t.rules) }),
    actions: kept(t.actions),
    questions: kept(t.questions),
    decisions: kept(t.decisions),
    ...(t.sidequests === undefined ? {} : { sidequests: kept(t.sidequests) }),
    ...(t.side === undefined ? {} : { side: t.side.map(side => ({ ...side, tracker: forReport(side.tracker) })) }),
  }
}

export function postmortemRequest(t: Tracker, fallbackPath: string): string {
  return [
    POSTMORTEM_MARK,
    '',
    'Write a post-mortem of this conversation as a web page, from the tracker below and the conversation itself. Cover, in this order:',
    '1. The brief: Goal, Task, Guardrails and Done (doneWhen). For Done, say whether it was met (yes, partly or no) and what shows it. Say where a part was never set. List the guardrail checks (rules) that were on, and how many calls each stopped for approval (hits).',
    "   If the tracker has a Done check (check), Done is met only if its command passes. Report the command and its latest run (check.last: passed or not, exit code, when). If it never ran, or files changed after that run (check.stale), run the command yourself first and report that result instead. On a failure, quote the lines that show why.",
    '2. What was completed: finished action items and sidequests, with when and how.',
    '3. Decisions made, with their reasons.',
    '4. Questions raised: the ones answered, with the answer, and the ones left unresolved.',
    '5. Still open: unfinished action items, with owners and due dates.',
    '6. Things to consider: open sidequests, plus future side quests the conversation points to, each with why it would help.',
    '7. Helper agents, if any: what each was asked to do and what it settled.',
    '',
    'Keep it plain and easy to scan. Make it interactive (filters, collapsible sections) only where that helps someone read it.',
    `Publish it as a private Artifact if you can. Otherwise write one self-contained HTML file at ${fallbackPath}. Reply with the link or path and a two-line summary.`,
    '',
    '<tracker>',
    JSON.stringify(forReport(t), null, 1),
    '</tracker>',
  ].join('\n')
}

// The pull request description: a message the Write PR description button
// sends Claude, carrying this tracker and the earlier ones on the branch.
// Claude drafts; it creates or edits the pull request only on the person's
// word. Marked like the post-mortem, so the updater leaves the exchange alone.
export const PR_MARK = 'Pull request description request from the conversation tracker.'

// Whether a message is one of the tracker's own requests to Claude.
export function isTrackerRequest(text: string): boolean {
  return text.includes(POSTMORTEM_MARK) || text.includes(PR_MARK)
}

export function prRequest(
  t: Tracker,
  branch: BranchRef,
  earlier: readonly { title: string; savedAt: string; tracker: Tracker }[],
): string {
  const base = branch.base ?? 'the default branch'

  return [
    PR_MARK,
    '',
    `Draft a pull request description for the branch ${branch.name} (into ${base}), from the trackers below, this conversation, and the branch's own changes: read them with git (the log and the diff against ${base}), changing nothing.`,
    'Write it as the pull request body, in this order:',
    '1. Summary: what changed and why, in two to four sentences.',
    '2. Changes: the main changes, as bullets.',
    '3. Decisions: each with its reason.',
    "4. How it was tested: what was actually run or checked, from Done (doneWhen), the Done check's command and latest run (check.last; run it first if it never ran or files changed since, check.stale) and the conversation. Say plainly what wasn't tested.",
    '5. Open questions and follow-ups: unfinished action items, unresolved questions, open sidequests.',
    "Keep it plain and short enough to read in a minute. Leave out anything private that doesn't belong in a pull request.",
    "Show the draft in your reply, with a suggested title. Don't push, create a pull request or edit one until the person says so. Then use gh: create it if the branch has none, else replace its description.",
    '',
    '<tracker>',
    JSON.stringify(forReport(t), null, 1),
    '</tracker>',
    ...(earlier.length === 0
      ? []
      : [
          '',
          'Earlier conversations on this branch, oldest first:',
          '<earlier>',
          JSON.stringify(
            earlier.map(one => ({ title: one.title, savedAt: one.savedAt, tracker: forReport(one.tracker) })),
            null,
            1,
          ),
          '</earlier>',
        ]),
  ].join('\n')
}

// The person's words without the note this mod attached to them, where a
// session hands the note back as part of the message.
export function withoutNote(text: string): string {
  const at = text.indexOf(ASK_MARK)

  return at === -1 ? text : text.slice(0, at).trimEnd()
}
