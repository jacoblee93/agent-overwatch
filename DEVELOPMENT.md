# Development

## Repo layout

| Path | What |
| --- | --- |
| `bridge/` | The bridge and `overwatch` CLI: Node.js + TypeScript, no runtime dependencies (Node runs the `.ts` files directly; `dist/` is the compiled CLI) |
| `bridge/src/sessions.ts` | Threads: start, reply, settings, done, delete, housekeeping. Ties the pieces below together |
| `bridge/src/acp-session.ts`, `acp/` | One agent process and its ACP session: the only code that speaks ACP |
| `bridge/src/pending.ts`, `questions.ts` | What agents wait on you for (approvals, questions), and form questions ↔ answers |
| `bridge/src/transcript.ts`, `summaries.ts`, `thread-store.ts` | The transcript, edit stats and turn summaries, threads on disk |
| `bridge/src/approvals.ts` | Auto-approval rules and "Always allow" |
| `bridge/src/server.ts`, `servers.ts` | The API and its three listeners (mTLS checks, revocation, token ↔ certificate binding) |
| `bridge/src/pki.ts`, `x509.ts`, `pairing.ts`, `devices.ts` | The bridge's CA, the pairing protocol, paired devices |
| `bridge/src/push.ts`, `relay.ts`, `notify.ts` | APNs, the relay client (signed requests), ntfy |
| `bridge/src/github.ts`, `linear.ts`, `worktrees.ts` | GitHub (through `gh`), Linear, worktree per thread |
| `bridge/src/cli.ts`, `daemon.ts`, `dirs.ts`, `agents.ts`, `qr.ts` | The CLI, the launchd daemon, the QR encoder |
| `relay/` | The push relay: a Cloudflare Worker with Durable Objects ([relay/README.md](relay/README.md)) |
| `AgentOverwatch/` | The watch app (SwiftUI): `AppModel` (+ `AppModel+Pairing`), `BridgeConnections`, `PushRegistrar`, `Inbox`, `Views/`; `Security/` holds the key, pairing and TLS pinning |
| `OverwatchWidget/` | Watch-face complications (WidgetKit) |
| `Container/` | The iPhone app |
| `Shared/`, `Pairing/` | Compiled into several targets: the agent ring and palette; the pairing link and paired-Mac status |
| `AgentOverwatchTests/` | The watch app's tests |
| `contract/` | Real bridge output that the bridge, app and relay tests all check |
| `Config/` | Info.plists, entitlements, `Base.xcconfig` (publisher settings; your overrides go in `Local.xcconfig`) |
| `design/` | Source art. Re-render the icon with `rsvg-convert -w 1024 -h 1024 design/app-icon.svg -o AgentOverwatch/Assets.xcassets/AppIcon.appiconset/AppIcon.png`. `frame-screenshot.py` puts a watch simulator screenshot in a watch frame for the README (raw screenshots in `docs/images/raw/`) |

The Xcode project uses synchronized folders, so new Swift files are picked up automatically.

## Bridge and relay

```bash
cd bridge
pnpm install
pnpm test             # node:test; drives a mock ACP agent (src/mock-agent.ts)
pnpm typecheck
pnpm lint             # oxlint
pnpm format           # oxfmt (format:check only checks)
pnpm build            # the CLI in dist/ (also runs on pnpm install)
```

The repo uses [pnpm](https://pnpm.io) (the version is pinned in each `package.json`). `relay/` has the same scripts. To use bridge changes, `pnpm build` and `overwatch daemon restart` (or run `node src/cli.ts start` in a terminal).

Trying the API by hand with the mock agent (`directoryId` is one of yours, from `overwatch dirs`):

```bash
TOKEN=$(overwatch token)
curl -s -X POST localhost:7878/api/threads -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"agentId":"mock","directoryId":"my-project","prompt":"hi"}'
curl -s localhost:7878/api/overview -H "Authorization: Bearer $TOKEN"     # see the pending approval
curl -s -X POST localhost:7878/api/inputs/<pending-id> -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"optionId":"approve"}'
```

The mock agent asks for approval to run `pnpm test`. Prompt it with `ask` for a question instead, `no-permission` to skip the approval, or `edit-file` for an auto-approved read and an edit.

## Apps

Tests: ⌘U in Xcode, or

```bash
xcodebuild test -project AgentOverwatch.xcodeproj -scheme AgentOverwatch \
  -destination "platform=watchOS Simulator,name=<a watch simulator>"
```

In the simulator, pair with `localhost` as the address, or add `http://localhost:7878` with **Use token instead** and the admin token. Debug simulator builds also read these launch environment variables (compiled out of Release and device builds):

- `OVERWATCH_DEV_URL` + `OVERWATCH_DEV_TOKEN`: add a token host.
- `OVERWATCH_DEV_PAIR_URL` + `OVERWATCH_DEV_PAIR_CODE`: pair through the real flow with a fixed code (then `overwatch pair <code>` on the Mac).
- `OVERWATCH_DEV_PAIR_LINK`: what the iPhone app would hand over (an `agentoverwatch://pair` link).
- `OVERWATCH_DEV_SKIP_NOTIFICATION_PROMPT=1`: skip the notification prompt.

```bash
UDID=<a watch simulator from `xcrun simctl list devices`>
xcodebuild -project AgentOverwatch.xcodeproj -scheme AgentOverwatch \
  -destination "platform=watchOS Simulator,id=$UDID" -derivedDataPath build build
xcrun simctl boot $UDID
xcrun simctl install $UDID "build/Build/Products/Debug-watchsimulator/Agent Overwatch.app"
SIMCTL_CHILD_OVERWATCH_DEV_URL=http://localhost:7878 SIMCTL_CHILD_OVERWATCH_DEV_TOKEN="$(overwatch token)" \
  xcrun simctl launch $UDID com.example.agentoverwatch.watchkitapp   # or <your OVERWATCH_BUNDLE_ID>.watchkitapp
```

The dev host is only added when the app has no hosts yet. If the app exits right away and the simulator log mentions `endpoint-security`, a binary-authorization tool such as Santa blocked the new build: approve it and relaunch (after two quick exits, watchOS waits 2 minutes before relaunching).

## The bridge ↔ app contract

`contract/` holds real bridge output: an overview and a thread (with an approval, a question and a finished turn), push payloads, pairing MAC vectors and question answers.

- `bridge/test/contract.test.ts` checks the bridge still produces exactly that.
- The watch app's `ContractTests` check the app reads it the same way and computes the same pairing MACs.
- The relay's tests check every push payload survives its allowlist.

After a deliberate change to the API, push payloads or pairing, run `pnpm contract:update` in `bridge/`, commit the diff, and update the app until its tests pass.

## CI

`.github/workflows/ci.yml` runs on every push and pull request: the bridge's and relay's typecheck, lint, format check and tests (plus a `pnpm pack` dry run), a build of the iPhone app with the watch app inside, and the watch app's tests in a simulator.

## Bridge API

Every `/api` route except `health` needs `Authorization: Bearer <token>`: the admin token on the plain port, or a device token (with its client certificate) on the mTLS port.

| Method | Path | Body / query |
| --- | --- | --- |
| GET | `/api/health` | |
| GET | `/api/overview` | `?since=<version>&wait=<≤25 s>` long-polls. Threads, `pending` (approvals and questions, each with `kind`), agents, directories |
| GET | `/api/agents/:id/settings` | The agent's model / effort / mode choices and defaults |
| POST | `/api/threads` | `{agentId, directoryId, prompt, settings?: {id: value}, worktree?: true, title?, branch?}` |
| GET | `/api/threads/:id` | `?limit=`: the thread with its transcript and `pendingInput` |
| POST | `/api/threads/:id/prompt` | `{text}` (also resumes a done or interrupted thread) |
| POST | `/api/threads/:id/settings` | `{id, value}`: change the model, effort or mode |
| POST | `/api/threads/:id/cancel` | Stop the current turn |
| POST | `/api/threads/:id/done` | Mark done |
| POST | `/api/threads/:id/close` | Delete (and its worktree, unless that would lose work) → `{keptWorktree?}` |
| POST | `/api/inputs/:id` | Approval: `{optionId, remember?: true}` (remember: always allow the command). Question: `{answers: {field: value \| [values]}}`. Either: `{cancel: true}` to dismiss or skip |
| GET | `/api/linear/issues` | Your open assigned Linear issues |
| GET | `/api/github/prs` | `?directory=`: your open PRs in that repo, with CI, review, conflicts, unresolved comments, linked threads |
| GET | `/api/github/prs/:owner/:repo/:number` | `{checks, comments, threadIds}` |
| POST | `/api/push/register` | `{token, environment: development \| production, hostId, relayHandle?}` → `{pushEnabled}` |
| POST | `/api/push/unregister` | `{token}` |

## ACP

- The bridge speaks ACP v1. It advertises no `fs` or `terminal` capabilities (agents use their own tools) and form elicitation (agents can ask questions).
- It handles `session/update` (message and thought chunks, tool calls, plans, `session_info_update`, `config_option_update`, `current_mode_update`), `session/request_permission` and `elicitation/create` (form mode; URL mode and forms outside a session are declined). Cancelling a turn answers what it was waiting on with `cancelled`, per the spec.
- Model, effort and mode are session config options; the watch shows the `model`, `thought_level` and `mode` categories.
- Each thread is its own agent process. Agents that support `session/load` are resumed when you reply after a restart, with the thread's settings re-applied.
- `acp-session.ts` turns the protocol into neutral events for the rest of the bridge, so supporting another protocol version means another implementation of that module (plus converters for tool calls and question forms, which use v1's shapes).

## Releasing the CLI

The bridge is published to npm as [`@jacoblee93/agent-overwatch`](https://www.npmjs.com/package/@jacoblee93/agent-overwatch); `bridge/README.md` is its npm page.

```bash
cd bridge
pnpm version patch       # or minor / major: bumps package.json and tags the commit
pnpm publish             # typecheck, tests and a clean build run first (prepublishOnly)
git push --follow-tags
```

`pnpm pack --dry-run` shows what's in the package.

## The app

`scripts/testflight.sh` archives and uploads a TestFlight build using `Config/Local.xcconfig` (see [docs/BUILDING.md](docs/BUILDING.md)).
