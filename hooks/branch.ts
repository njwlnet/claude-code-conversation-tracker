import type { BranchRef, CarryOffer, Rule, Tracker } from '../types'
import { nextId, sameText } from './updater'

// Memory per git branch. Each conversation keeps its own tracker; one that
// starts on a branch earlier conversations worked on is offered their
// unfinished work, carried over in one click. Never shared live: two
// sessions on one branch at once would overwrite each other's saved file.

// Branches every quick question happens on, where the repository names none.
const SHARED = /^(main|master|trunk)$/

// The working copy a session is in: its root, the repository's main copy
// (different in a worktree), the branch checked out, and origin's default.
export type WorkingCopy = { root: string; mainRoot: string | null; branch: string | null; defaultBranch: string | null }

// The questions put to git, by argument vector: where the copy and its shared
// git folder are, the branch checked out (none when detached), and origin's
// default branch (none without one). Asked of git itself rather than the
// engine's `$.vcs`, which older engines lack (the terminal's may be one).
export const GIT_WHERE = ['git', 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']
export const GIT_BRANCH = ['git', 'symbolic-ref', '--short', '-q', 'HEAD']
export const GIT_DEFAULT = ['git', 'symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']

// The working copy from git's answers: `where` is GIT_WHERE's output (empty
// outside a repository), `head` and `originHead` the others' (empty where git
// had none).
export function copyFromGit(where: string, head: string, originHead: string): WorkingCopy | null {
  const [root = '', common = ''] = where.trim().split('\n').map(line => line.trim())
  if (root === '') return null
  const branch = head.trim()
  const base = originHead.trim().replace(/^origin\//, '')

  return {
    root,
    mainRoot: common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : null,
    branch: branch === '' ? null : branch,
    defaultBranch: base === '' ? null : base,
  }
}

// The branch a folder's working copy is on, unless it's none or the one
// work lands on (main): that one holds every quick question, not a piece of work.
export function branchOf(copy: WorkingCopy | null): BranchRef | undefined {
  if (copy === null || copy.branch === null || copy.branch === '') return undefined
  if (copy.branch === copy.defaultBranch) return undefined
  if (copy.defaultBranch === null && SHARED.test(copy.branch)) return undefined

  return { repo: copy.mainRoot ?? copy.root, name: copy.branch, ...(copy.defaultBranch === null ? {} : { base: copy.defaultBranch }) }
}

// The store key listing the conversations that worked on a branch.
export function branchKey(ref: BranchRef): string {
  return `branch:${ref.repo}#${ref.name}`
}

export function sameBranch(a: BranchRef | undefined, b: BranchRef | undefined): boolean {
  return a !== undefined && b !== undefined && a.repo === b.repo && a.name === b.name
}

const kept = <T extends { dismissed?: true }>(items: readonly T[] | undefined): T[] => (items ?? []).filter(item => item.dismissed !== true)

// What an earlier tracker would hand on: items still open, decisions, and
// whether it has a brief.
export function carryable(t: Tracker): { open: number; decisions: number; hasBrief: boolean } {
  const open = [...kept(t.actions), ...kept(t.questions), ...kept(t.sidequests)].filter(item => item.status === 'open').length
  const hasBrief = [t.task, t.guardrails, t.doneWhen, t.check?.command].some(part => part !== undefined && part !== '')

  return { open, decisions: kept(t.decisions).length, hasBrief }
}

// The offer for one earlier conversation; undefined when it has nothing to hand on.
export function offerFrom(from: string, t: Tracker, savedAt: string, branch: string): CarryOffer | undefined {
  const what = carryable(t)
  if (what.open + what.decisions === 0 && !what.hasBrief) return undefined

  return { from, title: t.title ?? 'Untitled conversation', savedAt, branch, ...what }
}

// The earlier conversation to offer: the latest saved one on the same branch
// with anything to hand on, this conversation itself left out.
export function latestOffer(
  self: string,
  ref: BranchRef,
  earlier: readonly { conversation: string; savedAt: string; tracker: Tracker }[],
): CarryOffer | undefined {
  const candidates = earlier
    .filter(one => one.conversation !== self && sameBranch(one.tracker.branch, ref))
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
  for (const one of candidates) {
    const offer = offerFrom(one.conversation, one.tracker, one.savedAt, ref.name)
    if (offer !== undefined) return offer
  }

  return undefined
}

// Carries an earlier tracker's unfinished work into this one: the goal and
// brief where this one has none, its checks (each as it was, on or off), and
// its open action items, open questions, open sidequests and decisions, each
// under a new id and none repeating one already here. Finished items stay in
// the earlier tracker. Marked carried, so it isn't offered again.
export function carryOver(into: Tracker, from: Tracker, fromId: string): { tracker: Tracker; count: number } {
  const fill = <K extends 'goal' | 'task' | 'guardrails' | 'doneWhen'>(key: K) =>
    (into[key] ?? '') === '' && (from[key] ?? '') !== '' ? { [key]: from[key] } : {}
  const isNew = (text: string, items: readonly { text: string }[]) => !items.some(item => sameText(item.text, text))

  const actionId = nextId('a', into.actions)
  const actions = [
    ...into.actions,
    ...kept(from.actions)
      .filter(item => item.status === 'open' && isNew(item.text, into.actions))
      .map(item => ({ ...item, id: actionId() })),
  ]
  const questionId = nextId('q', into.questions)
  const questions = [
    ...into.questions,
    ...kept(from.questions)
      .filter(item => item.status === 'open' && isNew(item.text, into.questions))
      .map(item => ({ ...item, id: questionId() })),
  ]
  const decisionId = nextId('d', into.decisions)
  const decisions = [
    ...into.decisions,
    ...kept(from.decisions)
      .filter(item => isNew(item.text, into.decisions))
      .map(item => ({ ...item, id: decisionId() })),
  ]
  const sidequestId = nextId('s', into.sidequests ?? [])
  const sidequests = [
    ...(into.sidequests ?? []),
    ...kept(from.sidequests)
      .filter(item => item.status === 'open' && isNew(item.text, into.sidequests ?? []))
      .map(item => ({ ...item, id: sidequestId() })),
  ]
  const ruleId = nextId('r', into.rules ?? [])
  const has = (rule: Rule) => (into.rules ?? []).some(one => one.kind === rule.kind && one.pattern === rule.pattern)
  const rules = [
    ...(into.rules ?? []),
    ...kept(from.rules)
      .filter(rule => !has(rule))
      .map(rule => {
        const { hits: _, ...rest } = rule

        return { ...rest, id: ruleId() }
      }),
  ]
  // The checks came with the guardrails' words: they aren't suggested again.
  const takesGuardrails = (into.guardrails ?? '') === '' && (from.guardrails ?? '') !== ''

  const count =
    actions.length - into.actions.length +
    (questions.length - into.questions.length) +
    (decisions.length - into.decisions.length) +
    (sidequests.length - (into.sidequests ?? []).length)

  return {
    tracker: {
      ...into,
      ...fill('goal'),
      ...fill('task'),
      ...fill('guardrails'),
      ...fill('doneWhen'),
      // The Done check's command comes too; its result belongs to the earlier run.
      ...(into.check === undefined && from.check !== undefined ? { check: { command: from.check.command } } : {}),
      ...(takesGuardrails && from.rulesFor !== undefined ? { rulesFor: from.rulesFor } : {}),
      actions,
      questions,
      decisions,
      ...(sidequests.length === 0 ? {} : { sidequests }),
      ...(rules.length === 0 ? {} : { rules }),
      carry: { from: fromId, status: 'carried' },
    },
    count,
  }
}
