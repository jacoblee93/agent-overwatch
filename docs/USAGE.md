# Using AgentOverwatch

## Home screen

The agent ring and a summary ("3 agents · 1 needs you"), then:

- **Needs you:** approvals and questions first, then threads waiting for your reply, then errors. Swipe left on a thread to mark it done.
- **New thread.**
- **Working:** agents running right now.
- **All threads**, **Pull requests**, **Linear** (when set up) and **Hosts**.

The app stays live while it's open (the bridge answers the moment something changes). The button in the corner, or pulling down, refreshes every host.

## Approvals

Tap **Allow** or **Deny**. For a shell command, **Always allow** approves it and adds that exact command to the bridge's rules, so no agent asks about it again. Commands with shell metacharacters can't be remembered. Any other choices the agent offers appear underneath. From a notification: **Allow once**, **Reject**, or **Open**.

Routine calls are approved for you and noted in the transcript ("Auto-approved: Read app.ts"). By default that's reads, searches and thinking. Change it in `~/.agent-overwatch/config.json`:

```json
"approvals": { "autoAllow": { "kinds": ["read", "search", "think"], "commands": ["git status", "git diff*", "pnpm test"] } }
```

A command matches exactly, or by prefix when the pattern ends in `*` (`git diff*` matches `git diff --stat`, not `git difftool`). A command with shell metacharacters (`;`, `|`, `&`, `$`, backticks, redirects, parentheses) never matches, so `git status; rm -rf ~` can't ride on `git status`. `"autoAllow": {}` sends everything to you.

## Questions

When an agent asks you something with options (Claude Code's AskUserQuestion, or any ACP agent's form), it shows as **Has a question**. With a single question, tapping an answer sends it. Otherwise tap your picks and **Send**. **Other…** takes a typed or dictated answer, and **Skip** tells the agent you passed.

## Replying and finishing

Open the thread and dictate a reply, or tap a quick reply. From a notification: **Reply**, **Open**, or **Mark done**.

**Mark done** takes the thread off the inbox and the ring. It stays under **All threads → Done**, and replying picks it back up. Agents that can resume sessions (Claude Code can) are stopped meanwhile to free resources. **Delete thread** stops the agent and removes the thread.

Each turn ends with a summary like "Edited 2 files (+12 −3) · ran 3 commands", also shown in the inbox and the notification. Agents that accept extra system-prompt text are told their replies are read on a watch; reword that with `"watchPrompt"` in the config, or set it to `false`.

**Interrupted threads.** Threads survive the bridge restarting and the watch losing its connection. A thread waiting on you stays **Your turn**: replying restarts its agent and resumes the session. One cut off mid-turn shows as **Interrupted**, with a **Resume** button. While a host is unreachable, the watch shows its last known state and how old it is.

**Threads from elsewhere.** At the bottom of **All threads**, under **From elsewhere**, turn on an agent to also list threads you started in an agent's own app, a terminal or an editor, for agents that can list and resume them (Claude Code and Robin can). Only ones in directories you've added show up, plus those of agents that work remotely; the latest 25 per agent. Opening one shows its history without changing anything; it joins your threads, with notifications, once you reply. If you carry on with one of your threads elsewhere, opening it on the watch catches it up within a few seconds. The watch can't tell whether it's still running somewhere else, so wait for it to finish there before replying.

## New threads

Dictate or type the prompt and tap **Start**. Under **Options**: the agent, directory, model, effort, mode and, in a git repo, **Use Worktree**. Model, effort and mode come from the agent itself, and every pick is remembered for the next thread (and for "Ask Overwatch"). You can change them mid-thread too.

**Use Worktree** gives the thread its own branch (`overwatch/<words-from-the-prompt>-<id>`) in its own git worktree under `~/.agent-overwatch/worktrees/`, starting from the repo's current HEAD, so several agents can work in one repo at once. **Auto** (the default) uses one for threads from a Linear issue or a PR, and when another agent is already working in that directory's checkout; **Yes** and **No** override that. Your choice is remembered per directory. A worktree starts from the last commit and has no installed dependencies or `.env`, so the agent may need to install them first. Deleting the thread removes the worktree only if nothing would be lost (no uncommitted changes, no unpushed or unmerged commits); otherwise it's kept with its branch, `overwatch worktrees` lists it, and `overwatch worktrees clean` removes it once you've merged or pushed the work.

## Pull requests and Linear

**Pull requests** lists your open PRs in the current project's repo, with CI status, the review decision, merge conflicts and unresolved comments. Open one for its checks, description, comments (including inline ones) and linked threads. **Start a thread** attaches the PR (the agent looks up the diff, comments and CI itself with `gh`): **Resolve comments**, **Review** (no code changes), **Babysit** (watch CI and reviews, fix and push until it's ready), or **Chat about it…**.

**Linear** lists issues assigned to you that aren't done. **Start thread** offers **Work on it**, **Plan** (no code yet) or **Chat about it…**; the agent uses Linear's suggested branch name, and when it gets a worktree, the worktree is created on it.

The **project** is the directory New thread starts in and Pull requests shows. Pick it at the top of Pull requests; starting a thread elsewhere switches it too.

Threads link to the PRs and issues in their prompt, any that come up in their transcript (like the PR an agent opened), and the PR for their own branch. Both sides show the link, with live CI and review status.

## Notifications

- **Instant push** when something needs you, through the AgentOverwatch relay (or your own APNs key). Each thread's notifications stack together.
- While the app is open, it updates live and taps your wrist.
- Otherwise the watch checks in when watchOS lets it refresh in the background (roughly every 15 minutes).
- **ntfy** works without an Apple developer account: set `notify.ntfyUrl` in the config to an [ntfy](https://ntfy.sh) topic and install the ntfy iPhone app; its notifications show on the watch. Only the agent name, thread title and a short summary are sent. Use a self-hosted server or a long random topic, since anyone who knows a public topic can read it.

## Complication and Siri

- **Complication:** long-press your watch face → **Edit** → **Complications** → **AgentOverwatch → Agents**. The rectangular one also appears in the Smart Stack, rising to the top when an agent needs you. It updates while the app is open, on each push, and on background refresh.
- **Siri:** say "Ask Overwatch" and dictate. It starts a thread with your last New thread choices. It's in the Shortcuts app too, so on Apple Watch Ultra it can go on the Action button.

## Housekeeping

Done and errored threads are removed after 7 days without activity: `"housekeeping": { "doneRetentionDays": 30 }` to change it, `0` to keep them.
