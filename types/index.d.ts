// Dates are ISO calendar days (YYYY-MM-DD); the pane shows them as "Nov 7".

export type ActionItem = {
  id: string
  text: string
  // Set when the person dismisses it: kept, shown only under Dismissed.
  dismissed?: true
  owner?: string
  due?: string
  status: 'open' | 'done'
  doneOn?: string
  // How it got done, after the date: "(done Oct 31, you finished it)".
  doneNote?: string
  // Set once the person edits the item's details by hand: the updater fills in
  // no owner or due date on it. Ticking it still follows the conversation.
  locked?: true
}

export type Question = {
  id: string
  text: string
  dismissed?: true
  status: 'open' | 'resolved'
  answer?: string
  resolvedOn?: string
  locked?: true
}

export type Decision = {
  id: string
  text: string
  dismissed?: true
  reason?: string
  decidedOn: string
}

// A supporting or adjacent to-do the updater suggests unasked, and `why` it
// would help; ticked like an action item.
export type Sidequest = {
  id: string
  text: string
  why?: string
  dismissed?: true
  status: 'open' | 'done'
  doneOn?: string
  doneNote?: string
}

// The four lists an item can be on, and what the person typed for one, as
// read into fields: only those they gave.
export type Kind = 'action' | 'question' | 'decision' | 'sidequest'
export type Entry = { text: string; owner?: string; due?: string; reason?: string; why?: string }


// The brief's three parts after the goal: what the person wants done, the
// limits to work within, and how both sides will know it's finished (shown
// as "Done"). Filled in once, like the title and goal.
export type Brief = 'task' | 'guardrails' | 'doneWhen'

// The fields at the top of the pane, each set by `/tracker <word>`.
export type Framing = 'title' | 'goal' | Brief

// A guardrail check: a file pattern Claude's edits must not touch (`path`), a
// folder its edits must stay inside (`inside`), or a shell command it must not
// run (`command`). Suggested from the guardrails' words (off until the person
// turns it on) or typed by the person (on). While on, a matching tool call
// goes to the person for their OK first.
export type RuleKind = 'path' | 'inside' | 'command'
export type Rule = {
  id: string
  kind: RuleKind
  pattern: string
  // The guardrail's words it comes from, shown beside it and in the ask.
  reason: string
  isOn: boolean
  dismissed?: true
  // How many of Claude's calls it has stopped for the person's OK.
  hits?: number
}

// The git branch a conversation works on: its repository (the main copy, so
// worktrees of one repository count as one), the branch, and the branch work
// lands on. Absent off git and on the default branch.
export type BranchRef = { repo: string; name: string; base?: string }

// The latest earlier conversation on this branch with work left, offered for
// carrying over: what it holds, as the pane's offer says it.
export type CarryOffer = {
  from: string
  title: string
  savedAt: string
  branch: string
  open: number
  decisions: number
  hasBrief: boolean
}

// One run of the Done check: whether it passed (exit code 0), when, how long
// it took, and the last lines it wrote. `exitCode` is null when it timed out
// or couldn't start.
export type CheckRun = {
  passed: boolean
  exitCode: number | null
  timedOut?: true
  at: string
  ms: number
  tail: string
}

// Done as a command that must pass (`npm test`), set by the person with
// /tracker check, and its latest run. `stale` once files change after that
// run (or before any), so a run is due.
export type DoneCheck = { command: string; last?: CheckRun; stale?: true }

export type Tracker = {
  // What the conversation is about, and what the person wants from it: filled
  // in by the updater once clear, or set by the person; absent until then.
  title?: string
  branch?: BranchRef
  // The earlier conversation whose work was carried in, or whose offer was
  // declined: either way it isn't offered again.
  carry?: { from: string; status: 'carried' | 'declined' }
  goal?: string
  task?: string
  guardrails?: string
  doneWhen?: string
  // The command Done is measured by, and how it last went. Only the person
  // sets it; the updater never does.
  check?: DoneCheck
  // The brief's parts Claude has already been asked to find out: each is
  // asked for once in a conversation, never again.
  asked?: Brief[]
  // The guardrail checks, and the guardrails' words they were last suggested
  // from (suggested again only when those words change).
  rules?: Rule[]
  rulesFor?: string
  actions: ActionItem[]
  questions: Question[]
  decisions: Decision[]
  // Absent on a tracker stored before sidequests existed: read it as none.
  sidequests?: Sidequest[]
  // One small tracker per helper agent this conversation started, by its id,
  // titled with the agent's task. Absent until one has something.
  side?: Side[]
}

export type Side = { agent: string; title: string; tracker: Tracker }

declare module 'claude-code' {
  interface PluginState {
    'conversation-tracker': {
      tracker: Shaped<Tracker>
      isClosed: boolean
      note: string | null
      replyingTo: string | null
      showDismissed: boolean
      loadedFor: string | null
      // The sections whose finished items are shown: a Kind, or `side:<agent id>`
      // for a helper agent's.
      shownDone: string[]
      offer: CarryOffer | null
      // Each helper agent's task as it started (the Agent call's description),
      // by agent id: the engine stops listing an agent soon after it ends.
      agentTasks: Record<string, string>
      // True while the Done check runs.
      checking: boolean
    }
  }
}
