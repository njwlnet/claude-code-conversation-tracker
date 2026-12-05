# Conversation Tracker for Claude Code

A pane beside the chat that keeps a running record of each conversation: its title, goal and brief (task, guardrails, what done looks like), the action items, open questions, decisions and sidequests it turns up, and what got done. The brief stays in front of Claude for the whole conversation, and guardrails can become checks: Claude must get your OK before it edits a file or runs a command they cover. Done can be a command that must pass, such as your tests, which the tracker runs and shows as passed or failed. When the work is over, one click has Claude write it up as a post-mortem page.

```
Pricing launch
Goal: Launch paid plans by November.
Task: Build the pricing page and checkout.
Guardrails: Monthly billing only; leave the database migrations alone
  ● Ask before editing migrations/** (leave the database migrations alone)
Done: Checkout works end to end in Stripe test mode
  ✓ npm test (passed Nov 30, 14:05, 12s) Run

Action items (4) +
☐ Send revised proposal to client (owner: me, due: Nov 7)
☐ Set up the Stripe test account (owner: Claude)
▸ Completed (2)

Open questions (2) +
? What is the launch date?
▸ Completed (1)

Decisions (1) +
Oct 29: Launch with monthly billing only (simpler to support)

[PR description] [Post-mortem] [Scan earlier messages] [Close Tracker]
```

## Install

At the prompt of a terminal session:

```
/plugin install conversation-tracker --marketplace njwlnet/claude-code-conversation-tracker
```

From a shell:

```
claude plugin install conversation-tracker --marketplace njwlnet/claude-code-conversation-tracker
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `njwlnet/claude-code-conversation-tracker`, then Add plugin.

Needs Claude Code 2.1.309 or later. Conversations already open pick it up after `/reload-plugins`; new ones load it on their own.

## What it does

- **Fills itself in.** After each of Claude's replies, the latest exchange and the current tracker go to Claude Sonnet, which reports what to add: action items (with owners and due dates when they're mentioned, relative dates turned into real ones), open questions, decisions with their reason, and, rarely, a sidequest (a helpful adjacent to-do nobody asked for). Nothing is ever deleted or rewritten by it.
- **Asks for the brief.** Task (what you want done), Guardrails (the limits to work within) and Done (how you'll both know it's finished) sit under the goal. When one is missing, your next message carries a note only Claude sees, and Claude asks you for it in its reply, once per conversation. Slash commands, scheduled runs and messages from other sessions or plugins never get the note. What you answer, or say unprompted, fills it in.
- **Keeps the brief in front of Claude.** Once any part of the brief is set, it's added to Claude's system prompt on every request, so it still applies after a long conversation's early messages are summarized away. It changes only when the brief does, so it barely touches the prompt cache.
- **Guardrail checks.** When the guardrails are set, Claude Sonnet picks out the limits a program can check, and they show under Guardrails as suggestions: file patterns to stay away from (`migrations/**`, `*.lock`), a folder to stay inside ("only touch `src`"), and shell commands (`npm install`, `git push`). When nothing in the guardrails can be checked ("keep the tone friendly"), the pane says so. Click **○** to turn one on. While it's on, a matching file edit or shell command waits for your OK in the permission dialog, with the guardrail as the reason, whatever the permission mode, auto mode included. Where nobody can be asked (`claude -p`, for one) the call is refused. Helper agents' calls are checked too. A check covers Claude's file tools and its shell commands as you write them: it doesn't see a file changed by a script, so Claude is told not to work around one. It's a seatbelt, not a sandbox.
- **Done check.** Done can carry a command that must pass: `/tracker check npm test` (or `pytest -q`, `tsc --noEmit`, anything that exits 0 on success). The tracker runs it in the project folder through your own shell, so your PATH holds, with a five-minute limit. It runs once when you set it, again at the end of any turn in which Claude or a helper agent edited a file, and whenever you click **Run** (or type `/tracker run`). Under Done the pane shows ✓ passed, ✗ failed or ○ not run, with when it ran, and a failure's last lines. Claude sees the command in its brief and is told the work isn't done until it passes. The post-mortem and the PR description report the latest result, and Claude reruns the command first if files changed since. A change made only through a shell command doesn't mark it due, so click **Run** after one.
- **Ticks things off.** When the conversation shows an item is done, it's crossed out with the date and a few words on who did it. A question that gets answered shows the answer. Finished items fold away under each section's **Completed (N)** line, which starts closed: click it to show them. Each heading counts its items, finished ones included: **Action items (4)**.
- **Your changes win.** Tick or untick any item. The **+** by a heading, or an item's **✎** (shown when you hover over it), puts a `/tracker` command in the message box for you to finish. What you edit stays as you set it. An item's **✕** moves it to a collapsed Dismissed group, where **Restore** brings it back.
- **Replies.** Click a question's **?** to start a reply to it in the message box.
- **Helper agents.** Each helper agent the conversation starts gets its own small tracker, listed under **Helper agents** and named by its task. Its open items show straight away, and its finished ones fold under a Completed line.
- **Close Tracker.** **Close Tracker**, the last button on the bar, closes the pane, and **Show tracker** waits above the message box until you open it again (`/tracker` does both). Hiding the desktop app's whole side panel instead leaves the pane open as far as the tracker can tell, since the app doesn't report it, so nothing shows above the message box then.
- **Button bar.** At the bottom, side by side: **PR description** (on a branch), **Post-mortem** (once there's something to report), **Scan earlier messages** and **Close Tracker**. Each is described below.
- **Post-mortem.** **Post-mortem** in the button bar (or `/tracker postmortem`) sends Claude the tracker and asks for a report page: the brief and whether Done was met, what was completed, decisions, questions answered and left open, what's still open, and side quests worth considering next. It's published as a private Artifact where the session can, or written as one HTML file beside the tracker's saved file.
- **Per conversation.** Each conversation's tracker is saved to its own file and comes back when you return to it. **Scan earlier messages** in the button bar (or `/tracker scan`) fills a tracker from a conversation that began before it was installed.
- **Picks up where the branch left off.** On a git branch of its own (not the default one), a conversation remembers the branch. A new conversation on a branch earlier ones worked on gets an offer, **Earlier on feature/x: 3 open · 2 decisions · brief set**. **Carry over** brings in the latest earlier conversation's open items, decisions, brief and guardrail checks, and **Not now** declines for good. Each conversation keeps its own tracker, so two sessions open on one branch never overwrite each other. Worktrees of one repository count as one.
- **Pull request description.** On a branch, **PR description** in the button bar (or `/tracker pr`) sends Claude this tracker and the earlier ones on the branch, and asks for a description: summary, changes, decisions, how it was tested, open questions. Claude reads the branch's log and diff, shows you the draft, and creates or edits the pull request only after you say so.

## Commands

```
/tracker                          show or hide the pane (prints the tracker where no pane can draw)
/tracker show                     print the tracker as text, with each item's id
/tracker scan                     fill it from earlier messages, then print it
/tracker add action: <words>      also question:, decision:, sidequest:
/tracker edit <id> <words>        ids show in /tracker show
/tracker dismiss <id>             also restore <id>
/tracker title <words>
/tracker goal <words>
/tracker task <words>
/tracker guardrails <words>
/tracker done <words>              what finished looks like
/tracker check <command>          a command Done needs to pass (/tracker check alone clears it)
/tracker run                      run the Done check now
/tracker rule path <glob>         a check that's on: ask before editing matching files
/tracker rule only <folder>       ask before editing any file outside that folder
/tracker rule command <words>     ask before running matching commands (or /regex/)
/tracker rule on <id>             also off <id>; dismiss <id> and restore <id> work too
/tracker rules                    list the checks
/tracker carry                    carry over an earlier conversation's open work on this branch
/tracker pr                       ask Claude for a pull request description
/tracker postmortem               ask Claude for the post-mortem page
```

A path pattern matches at any depth (`migrations/**` covers `db/migrations/001.sql`); start it with `/` to tie it to the project root. `*` stays within a folder, `**` crosses folders, `{a,b}` is either. An "only" folder is a full path, `~/…` for your home folder, or a path relative to the project root. With several, an edit inside any of them is fine. It reads Claude's file tools only, not where a shell command writes. Command words match whole and in order anywhere in the command (`git push` matches `npm test && git push origin`, not `git pushed`).

Send each command as its own message: pasting several at once sends them to Claude as text.

## Cloud sessions

Tested only in the Claude desktop app (Code tab) and the terminal (Claude Code 2.1.309+). It hasn't been tested in the VS Code extension. Panes don't draw in a cloud session (Claude Code on the web): see [Where mods run](https://code.claude.com/docs/en/plugins/mods/overview.md#where-mods-run). There, if the plugin reaches the session, the tracker still fills itself in, `/tracker` or `/tracker show` prints it as text, and `/tracker scan` fills it from the conversation so far.

Getting the plugin into a cloud session:

- A repository's `.claude/settings.json` doesn't install plugins in cloud sessions, and plugins installed on your own machine don't carry over ([cloud environments](https://code.claude.com/docs/en/cloud-environments.md)).
- One route, not yet confirmed to load: add these lines to your cloud environment's setup script.

  ```
  claude plugin marketplace add njwlnet/claude-code-conversation-tracker
  claude plugin install conversation-tracker@njwlnet --scope user
  ```

- On a Team or Enterprise plan, an owner can turn it on for everyone through server-managed settings.
- The setup script only runs when a new cloud session starts, and `/reload-plugins` doesn't run over a cloud session's remote connection, so a cloud session that's already running can't load the plugin. Start a new one.

A tracker saved in a cloud session lives on that cloud machine, so it can be lost when the machine is reclaimed. To keep the pane while working away from your desk, use [Remote Control](https://code.claude.com/docs/en/remote-control.md): the session runs on your own machine, where the pane draws.

### Troubleshooting in a cloud session

- **Claude answers that `/tracker` isn't installed, or isn't a command.** The plugin didn't reach that session, so the slash command never ran and Claude saw `/tracker` as plain text. Nothing is wrong with the tracker or with your repository. Get the plugin in with the setup script above, then start a new session, or use Remote Control.
- **A cloud session you reopen ends straight away with "The repository … could not be found … your credentials don't have access to it".** The tracker isn't involved and doesn't use GitHub. The cloud tries to clone the session's repository again when you return to it, and fails if the repository was renamed, deleted or made private, or if Claude's GitHub access no longer covers it. No turn runs, so nothing gets a chance to load. Check that the repository still exists and that the Claude GitHub app can reach it, or start a new session on a repository it can reach.

## What it costs, and where your data goes

Each of Claude's replies costs one extra Claude Sonnet call through your own Claude Code session (your plan or API key), a few thousand tokens. So does each `/tracker add` or `/tracker edit`, each stretch read by **Scan earlier messages**, and a small one each time the guardrails' words change (to suggest checks). The brief in the system prompt adds its own few lines to every request. The Done check costs no tokens: it's a command run on your own machine, as you would run it. Trackers are saved as JSON under `~/.claude/conversation-tracker/`, one file per conversation id. Nothing else is sent anywhere. A post-mortem is an ordinary turn of your conversation: Claude publishes the page as a private Artifact on your claude.ai account where the session can, or writes it as a local HTML file.

## Developing

```
claude plugin validate .
claude plugin test .
```
