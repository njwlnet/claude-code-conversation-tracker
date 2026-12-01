import type { CheckRun, DoneCheck, Tracker } from '../types'

// Done as a command that passes or fails: the person names one (`npm test`),
// the tracker runs it in the project's folder after a turn that changed files
// or when asked, and the pane shows whether it passed and when it ran.

// Long enough for a real test suite; the engine allows ten minutes at most.
export const CHECK_TIMEOUT_MS = 5 * 60_000

// How much of a run's output is kept: its last lines, for the pane and the
// post-mortem.
const TAIL_LINES = 20
const TAIL_CHARS = 1500

// The check, set or cleared: a new command forgets the old one's result.
export function setCheck(t: Tracker, command: string): Tracker {
  const words = command.trim()
  if (words === '') {
    const { check: _, ...rest } = t

    return rest
  }
  if (t.check?.command === words) return t

  return { ...t, check: { command: words } }
}

// A run's result, kept only if the check is still the command that ran.
export function recordRun(t: Tracker, command: string, run: CheckRun): Tracker {
  if (t.check?.command !== command) return t

  return { ...t, check: { command, last: run } }
}

// Files changed since the check last ran (or it never has): a run is due.
export function markStale(t: Tracker): Tracker {
  if (t.check === undefined || t.check.stale === true) return t

  return { ...t, check: { ...t.check, stale: true } }
}

// The command run through the person's shell, so their PATH and aliases
// hold: as a login shell for zsh and bash, which read their profile then.
export function shellArgv(shell: string | undefined, command: string): string[] {
  const named = (shell ?? '').trim()
  if (/\/(zsh|bash)$/.test(named)) return [named, '-lc', command]

  return ['/bin/sh', '-c', command]
}

// The last lines of what the command wrote, both streams together.
export function tailOf(stdout: string, stderr: string): string {
  const text = [stdout.trimEnd(), stderr.trimEnd()].filter(part => part !== '').join('\n')
  const lines = text.split('\n').slice(-TAIL_LINES).join('\n')

  return lines.length > TAIL_CHARS ? lines.slice(-TAIL_CHARS) : lines
}

export function runFrom(exitCode: number, stdout: string, stderr: string, at: number, ms: number): CheckRun {
  return { passed: exitCode === 0, exitCode, at: new Date(at).toISOString(), ms, tail: tailOf(stdout, stderr) }
}

// A run that didn't finish: it timed out, or the command couldn't start.
export function runFailed(why: string, at: number, ms: number): CheckRun {
  const timedOut = ms >= CHECK_TIMEOUT_MS - 1_000

  return {
    passed: false,
    exitCode: null,
    at: new Date(at).toISOString(),
    ms,
    tail: timedOut ? '' : why.slice(0, TAIL_CHARS),
    ...(timedOut ? { timedOut: true as const } : {}),
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// "Nov 30, 14:05" in the machine's own time.
export function whenRan(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')

  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function took(ms: number): string {
  if (ms < 1_000) return 'under 1s'
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`

  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1_000)}s`
}

// The check's state in a few words, after its mark: what the pane and
// /tracker show print beside the command.
export function checkMark(check: DoneCheck, isRunning: boolean): string {
  if (isRunning) return '…'
  if (check.last === undefined) return '○'

  return check.last.passed ? '✓' : '✗'
}

export function checkState(check: DoneCheck, isRunning: boolean): string {
  if (isRunning) return 'running'
  const last = check.last
  if (last === undefined) return 'not run yet'
  const stale = check.stale === true ? '; files changed since' : ''
  if (last.passed) return `passed ${whenRan(last.at)}, ${took(last.ms)}${stale}`
  if (last.timedOut === true) return `timed out after ${took(last.ms)}, ${whenRan(last.at)}${stale}`
  if (last.exitCode === null) return `couldn't run, ${whenRan(last.at)}${stale}`

  return `failed (exit ${last.exitCode}) ${whenRan(last.at)}${stale}`
}

// What a run says back to /tracker run: the result, and on a failure the
// last lines of output.
export function runSummary(command: string, run: CheckRun): string {
  const head = run.passed
    ? `✓ ${command} passed in ${took(run.ms)}.`
    : run.timedOut === true
      ? `✗ ${command} timed out after ${took(run.ms)}.`
      : run.exitCode === null
        ? `✗ ${command} couldn't run.`
        : `✗ ${command} failed (exit ${run.exitCode}).`

  return run.passed || run.tail === '' ? head : `${head}\n${run.tail}`
}
