import type { Rule, RuleKind, Tracker } from '../types'

// Ids r1, r2, …; the updater's own helper lives in a module that imports the
// brief, which imports this one, so this one keeps its own.
function nextId(prefix: string, items: readonly { id: string }[]): () => string {
  let n = Math.max(0, ...items.map(item => Number(item.id.slice(prefix.length))).filter(Number.isFinite))

  return () => `${prefix}${(n += 1)}`
}

// Guardrail checks. Each is a file pattern Claude's edits must not touch, a
// folder its edits must stay inside, or words a shell command must not
// contain. Suggested from the guardrails' words, they stay off until the
// person turns them on; while on, a tool call that matches one goes to the
// person for their OK before it runs.

const MAX_PATTERN = 160
const MAX_REASON = 80
const MAX_SUGGESTED = 6

// The tools that write a file, and the argument naming the file.
const FILE_ARG: Record<string, string> = {
  Edit: 'file_path',
  MultiEdit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
}

function escape(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

// A glob as a regular expression over a path relative to the project root.
// `*` stays within a folder, `**` crosses folders, `?` is one character and
// `{a,b}` either. A pattern matches at any depth unless it starts with `/`,
// and one naming a folder covers everything in it.
export function globToRegExp(glob: string): RegExp {
  const isAnchored = glob.startsWith('/')
  const body = glob.replace(/^\.?\//, '').replace(/\/\*\*$/, '').replace(/\/+$/, '')
  let out = ''
  let inBraces = false

  for (let i = 0; i < body.length; i += 1) {
    const c = body[i] ?? ''
    if (c === '*' && body[i + 1] === '*') {
      if (body[i + 2] === '/') {
        out += '(?:.*/)?'
        i += 2
      } else {
        out += '.*'
        i += 1
      }
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else if (c === '{' && !inBraces) {
      inBraces = true
      out += '(?:'
    } else if (c === '}' && inBraces) {
      inBraces = false
      out += ')'
    } else if (c === ',' && inBraces) out += '|'
    else out += escape(c)
  }
  if (inBraces) out += ')'

  return new RegExp(`^${isAnchored ? '' : '(?:.*/)?'}${out}(?:/.*)?$`)
}

// The path as the patterns read it: relative to the project root when it's
// inside it; else the whole path, without its leading slash.
function relative(path: string, root: string): string {
  const clean = path.replace(/^\.\//, '')
  const base = root.replace(/\/+$/, '')

  if (base !== '' && clean.startsWith(`${base}/`)) return clean.slice(base.length + 1)

  return clean.replace(/^\/+/, '')
}

export function matchesPath(pattern: string, path: string, root: string): boolean {
  const base = root.replace(/\/+$/, '')
  // A pattern written as a full path inside the project reads from its root.
  const glob = base !== '' && pattern.startsWith(`${base}/`) ? `/${pattern.slice(base.length + 1)}` : pattern

  return globToRegExp(glob).test(relative(path, root))
}

// `/regex/` (or `/regex/i`), or words matched whole and in order, any spacing
// between them, at the start of the command or after a separator.
function commandRegExp(pattern: string): RegExp | undefined {
  const literal = pattern.match(/^\/(.+)\/([a-z]*)$/)
  try {
    if (literal !== null) return new RegExp(literal[1] ?? '', 'i')
  } catch {
    return undefined
  }
  const words = pattern.trim().split(/\s+/).filter(word => word !== '')
  if (words.length === 0) return undefined

  return new RegExp(`(?:^|[\\s;&|()\`'"])${words.map(escape).join('\\s+')}(?=$|[\\s;&|()\`'"])`, 'i')
}

export function matchesCommand(pattern: string, command: string): boolean {
  return commandRegExp(pattern)?.test(command) ?? false
}

// A path made whole: `~` is the home folder, a relative path is read from
// the project root, and `.` and `..` are resolved.
function resolve(path: string, root: string, home: string): string {
  let whole = path.trim()
  if (whole === '~' || whole.startsWith('~/')) whole = `${home.replace(/\/+$/, '')}${whole.slice(1)}`
  else if (!whole.startsWith('/')) whole = `${root.replace(/\/+$/, '')}/${whole}`
  const parts: string[] = []
  for (const part of whole.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }

  return `/${parts.join('/')}`
}

// Whether the file is the folder or anywhere beneath it.
export function isInside(path: string, folder: string, root: string, home: string): boolean {
  const target = resolve(path, root, home)
  const base = resolve(folder, root, home)

  return base === '/' || target === base || target.startsWith(`${base}/`)
}

export function describe(rule: Pick<Rule, 'kind' | 'pattern'>): string {
  if (rule.kind === 'path') return `Ask before editing ${rule.pattern}`
  if (rule.kind === 'inside') return `Ask before editing outside ${rule.pattern}`

  return `Ask before running ${rule.pattern}`
}

function field(input: unknown, name: string): string | undefined {
  const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>)[name] : undefined

  return typeof value === 'string' && value !== '' ? value : undefined
}

// Whether the tool writes a file: Claude's own file edits, not the shell.
export function isFileEdit(tool: string): boolean {
  return FILE_ARG[tool] !== undefined
}

// Whether the call is one a check reads at all: a file edit or a shell command.
export function isChecked(tool: string): boolean {
  return tool === 'Bash' || FILE_ARG[tool] !== undefined
}

// The first rule that's on and matches the call, with what it matched. A
// file edit is checked against the paths named first, then against the
// folders edits must stay inside: outside every one of those, it matches the
// first. `home` resolves `~` in those folders.
export function matchCall(
  rules: readonly Rule[],
  tool: string,
  input: unknown,
  root: string,
  home = '',
): { rule: Rule; target: string } | undefined {
  const active = rules.filter(rule => rule.isOn && rule.dismissed !== true)
  const arg = FILE_ARG[tool]

  if (arg !== undefined) {
    const path = field(input, arg)
    if (path === undefined) return undefined
    const named = active.find(one => one.kind === 'path' && matchesPath(one.pattern, path, root))
    if (named !== undefined) return { rule: named, target: path }
    const folders = active.filter(one => one.kind === 'inside')
    const isOutside = folders.length > 0 && !folders.some(one => isInside(path, one.pattern, root, home))
    const first = folders[0]

    return isOutside && first !== undefined ? { rule: first, target: path } : undefined
  }
  if (tool === 'Bash') {
    const command = field(input, 'command')
    if (command === undefined) return undefined
    const rule = active.find(one => one.kind === 'command' && matchesCommand(one.pattern, command))

    return rule === undefined ? undefined : { rule, target: command }
  }

  return undefined
}

// The reason a check the person typed carries, in place of guardrail words.
export const TYPED_REASON = 'you added it'

// What the person reads in the permission dialog, and what Claude reads when
// nobody can be asked (`claude -p`) and the call is refused instead.
export function checkReason(rule: Rule, canAsk: boolean): string {
  const isTyped = rule.reason === TYPED_REASON

  return canAsk
    ? `${describe(rule)}: ${isTyped ? 'a check you added' : `your guardrail "${rule.reason}"`} (${rule.id}). Turn it off in the tracker to stop asking.`
    : `Refused. ${describe(rule)}: ${isTyped ? 'a check the person added' : `the person's guardrail "${rule.reason}"`} (${rule.id}). Nobody is here to approve it: leave this step for them and don't work around it.`
}

// --- Suggesting checks from the guardrails' words ---

export const RULES_SYSTEM = `You turn the guardrails a person set for a coding session into checks a program runs before each of Claude's tool calls. A call that matches a check waits for the person's OK.

Three kinds:
- "path": files Claude must not create or edit. A glob: * within a folder, ** across folders, {a,b} for either. It matches at any depth (migrations/** also covers db/migrations/...); start it with / to tie it to the project root. Examples: migrations/**, *.lock, {package.json,requirements.txt}, .env*
- "inside": a folder Claude's file edits must stay within; an edit anywhere else waits. A full path, ~/ for the home folder, or a path relative to the project root (src, packages/web). Use it for "only touch ...", "keep changes in ...", "write files only to ..." and "stay in this repo" (the project root, given below, as a full path).
- "command": shell commands Claude must not run. Words a command must contain, matched whole and in order (git push, npm install, terraform apply), or a regular expression between slashes (/git push.*(-f|--force)/).

Write a check only for a limit the guardrails clearly state about files or commands, and keep it as narrow as their words. Use "inside" only when the guardrails name the folder or it's plainly the project root; don't guess at one. Leave out limits a program can't check (keep it simple, match the existing style, stay under budget). No checks is a fine answer.
"reason": the guardrail's own words the check comes from, at most 80 characters.

Reply with JSON only: {"rules":[{"kind":"path","pattern":"...","reason":"..."}]}, at most 6.`

export function rulesPrompt(guardrails: string, existing: readonly Rule[], root = ''): string {
  const known = existing.map(rule => `- ${rule.kind} ${rule.pattern}`)

  return [
    ...(root === '' ? [] : [`Project root: ${root}`]),
    `Guardrails: ${guardrails}`,
    ...(known.length === 0 ? [] : ['', "Checks the person already has or set aside (don't repeat them):", ...known]),
  ].join('\n')
}

export type Proposal = { kind: RuleKind; pattern: string; reason: string }

function clean(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim().replace(/\s+/g, ' ')

  return text === '' || text.length > max ? undefined : text
}

// A pattern a check can use: a path glob on one line, or command words or a
// regular expression that compiles.
export function proposal(kind: unknown, pattern: unknown, reason: unknown): Proposal | undefined {
  if (kind !== 'path' && kind !== 'command' && kind !== 'inside') return undefined
  let words = clean(pattern, MAX_PATTERN)
  if (words === undefined) return undefined
  if (kind === 'command' && commandRegExp(words) === undefined) return undefined
  // A folder, written plainly: `src/**` and `src/` read as `src`; a glob
  // inside one can't say where edits may go.
  if (kind === 'inside') {
    words = words.replace(/\/\*\*?$/, '').replace(/(.)\/+$/, '$1')
    if (words === '' || /[*?{}[\]]/.test(words)) return undefined
  }

  return { kind, pattern: words, reason: clean(reason, MAX_REASON) ?? 'your guardrails' }
}

// The model's suggestions, malformed ones dropped; undefined when the reply
// holds no JSON object.
export function parseRules(reply: string): Proposal[] | undefined {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start === -1 || end < start) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(reply.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  // An answer with no list of checks is an answer of none.
  const list = (raw as Record<string, unknown>).rules
  if (!Array.isArray(list)) return []

  return list
    .map(item => (typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}))
    .map(item => proposal(item.kind, item.pattern, item.reason))
    .filter((item): item is Proposal => item !== undefined)
    .slice(0, MAX_SUGGESTED)
}

const same = (a: Pick<Rule, 'kind' | 'pattern'>, b: Pick<Rule, 'kind' | 'pattern'>) =>
  a.kind === b.kind && a.pattern.toLowerCase() === b.pattern.toLowerCase()

// New suggestions for the guardrails' current words. Earlier suggestions the
// person never turned on give way; checks that are on, or set aside, stay,
// and nothing repeats one of them.
export function suggest(t: Tracker, proposals: readonly Proposal[], guardrails: string): { tracker: Tracker; added: number } {
  const kept = (t.rules ?? []).filter(rule => rule.isOn || rule.dismissed === true)
  const id = nextId('r', t.rules ?? [])
  const fresh: Rule[] = []
  for (const one of proposals) {
    if ([...kept, ...fresh].some(rule => same(rule, one))) continue
    fresh.push({ id: id(), ...one, isOn: false })
  }

  return { tracker: { ...t, rules: [...kept, ...fresh], rulesFor: guardrails }, added: fresh.length }
}

// The guardrails cleared: suggestions never turned on go with them.
export function clearSuggestions(t: Tracker): Tracker {
  const { rulesFor: _, ...rest } = t

  return t.rules === undefined ? rest : { ...rest, rules: t.rules.filter(rule => rule.isOn || rule.dismissed === true) }
}

// A check the person typed: on from the start (one already there is turned on).
export function addRule(t: Tracker, one: Proposal): { tracker: Tracker; rule: Rule } {
  const rules = t.rules ?? []
  const found = rules.find(rule => same(rule, one))
  if (found !== undefined) {
    const rule: Rule = { ...found, isOn: true }
    const { dismissed: _, ...shown } = rule

    return { tracker: { ...t, rules: rules.map(other => (other.id === found.id ? shown : other)) }, rule: shown }
  }
  const rule: Rule = { id: nextId('r', rules)(), ...one, isOn: true }

  return { tracker: { ...t, rules: [...rules, rule] }, rule }
}

function onRule(t: Tracker, id: string, change: (rule: Rule) => Rule): Tracker {
  return t.rules === undefined ? t : { ...t, rules: t.rules.map(rule => (rule.id === id ? change(rule) : rule)) }
}

export function findRule(t: Tracker, id: string): Rule | undefined {
  return (t.rules ?? []).find(rule => rule.id.toLowerCase() === id.toLowerCase())
}

export function setRule(t: Tracker, id: string, isOn: boolean): Tracker {
  return onRule(t, id, rule => ({ ...rule, isOn }))
}

export function dismissRule(t: Tracker, id: string): Tracker {
  return onRule(t, id, rule => ({ ...rule, isOn: false, dismissed: true }))
}

export function restoreRule(t: Tracker, id: string): Tracker {
  return onRule(t, id, rule => {
    const { dismissed: _, ...rest } = rule

    return rest
  })
}

export function countHit(t: Tracker, id: string): Tracker {
  return onRule(t, id, rule => ({ ...rule, hits: (rule.hits ?? 0) + 1 }))
}
