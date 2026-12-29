# AgentOverwatch

Your coding agents, over your watch. Start Claude Code, Codex, Deep Agents or any [ACP](https://agentclientprotocol.com) agent on your Mac from your Apple Watch, then approve its tool calls, answer its questions and reply when it's done, without going back to your desk.

<p align="center">
  <img src="docs/images/demo.gif" width="420" alt="Open the app from the watch face, start a thread from a Linear ticket by voice, approve opening a pull request from a notification, and get told when it's done">
</p>

- **See what needs you.** The agent ring shows every running agent and turns amber when one is waiting on you, in the app and on your watch face.
- **Answer from your wrist.** Allow or deny a command (or always allow it), tap an answer to an agent's question, dictate a reply, or mark a thread done, right from the notification. Agents are told their replies are read on a watch, so they keep them short.
- **Start work anywhere.** Dictate a prompt or say "Ask Overwatch" to Siri. Start from a GitHub PR (resolve comments, review, babysit CI) or a Linear issue. Each thread can get its own git worktree, so agents don't collide.
- **Private by design.** Your watch talks to your Mac over mutual TLS (mTLS), with a certificate it gets when you pair. The tunnel in between (Tailscale Funnel or similar) only forwards the encrypted traffic, so code, prompts and transcripts stay between your watch and your Mac. Notifications carry a short summary; see [the privacy policy](docs/PRIVACY.md) for what the push relay sees.

<p align="center">
  <img src="docs/images/home.png" width="240" alt="Home screen: the agent ring and what needs you">
  <img src="docs/images/question.png" width="240" alt="An agent asks which cache to use; tap an answer">
  <img src="docs/images/approval.png" width="240" alt="Approve a shell command, or always allow it">
</p>

```
 Apple Watch ══mTLS══▶ tunnel (raw TCP) ══▶ bridge on your Mac ──ACP over stdio──▶ agents
```

A small bridge runs as a daemon on your Mac (or a devbox, or a sandbox). It starts agents in the directories you allow and keeps their threads. The watch only talks to the bridge.

## Set up the bridge

You need a Mac (or any machine with Node.js 22.18+), and an Apple Watch on watchOS 10 or later.

**1. Install it, and choose what the watch may run.**

```bash
pnpm add -g @jacoblee93/agent-overwatch   # or: npm install -g
overwatch init
```

The watch can only start threads in directories you add. Run this in each relevant project:

```bash
cd ~/code/my-project && overwatch dirs add
```

Claude Code is set up out of the box (using your Claude Code login). To add other ACP agents, see [docs/SETUP.md](docs/SETUP.md#agents-and-directories).

**2. Run it in the background.** It starts at login and restarts if it crashes.

```bash
overwatch daemon start
```

**3. Make it reachable from anywhere.** The watch needs to reach two ports on your Mac: 7879 (the API) and 7880 (pairing). TLS runs end to end, so the tunnel must forward raw TCP. [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) does that for free:

1. Install [Tailscale](https://tailscale.com/download) and sign in (a free personal account is enough). In its settings, turn on **Launch at login**, so a reboot doesn't take your watch offline.
2. Check that `tailscale` runs in a terminal. With the Mac app it lives at `/Applications/Tailscale.app/Contents/MacOS/Tailscale`; the [CLI guide](https://tailscale.com/kb/1080/cli) shows how to put it on your PATH.
3. Forward the two ports. The first time, Tailscale prints a link to turn on Funnel for your tailnet: open it, approve, and run the command again.

```bash
tailscale funnel --bg --tcp=443 tcp://localhost:7879
```

```bash
tailscale funnel --bg --tcp=8443 tcp://localhost:7880
```

Or skip these: once Tailscale is installed and signed in, `overwatch pair` offers to run them for you, on ports that are free. Funnel only allows ports 443, 8443 and 10000; use any two, and the bridge finds them. If something else already has 443 (say, `tailscale serve` for another app), use `--tcp=10000` for the first command. Not using Tailscale? See [docs/SETUP.md](docs/SETUP.md#reaching-the-bridge).

**4. Check it.**

```bash
overwatch doctor
```

It checks that the bridge is running, that your public address reaches *this* bridge, and how to fix anything that's off.

## Get the app

Buy it on the [App Store](https://apps.apple.com/app/id6839026976) or build it yourself from this repo. It's the same app with the same features either way, and the bridge above is free and set up the same way for both.

| | App Store | Build it yourself |
| --- | --- | --- |
| **Cost** | A one-time purchase, which supports the project | Free in the simulator. On your own watch you need an [Apple Developer Program](https://developer.apple.com/programs/) membership ($99 a year) |
| **Install** | From the App Store on your iPhone; the watch app comes with it | Xcode 16 or later, your own team and bundle IDs, then TestFlight |
| **Updates** | Automatic | Pull, rebuild and upload again. TestFlight builds expire after 90 days, so you rebuild at least that often |
| **Notifications** | Work out of the box, through the project's push relay | Need your own APNs key, sent straight from the bridge or through your own relay. Without one, the watch checks in about every 15 minutes |
| **Setup help** | The iPhone app walks you through setting up your Mac | The same, plus the steps below |

If you bought the app, skip the rest of this section: open the iPhone app and follow **Set up your Mac**.

### Build it yourself

You need Xcode 16 or later.

```bash
git clone https://github.com/jacoblee93/agent-overwatch.git
```

```bash
open agent-overwatch/AgentOverwatch.xcodeproj
```

**In the simulator:** pick the `AgentOverwatch` scheme and a watch simulator, and run. To pair, tap **Type a code instead**, enter `localhost` as the address, and run `overwatch pair --type` on your Mac.

**On your own watch:** you need a paid Apple Developer account.

1. Add your team ID and a bundle ID prefix you own:

   ```bash
   cp Config/Local.example.xcconfig Config/Local.xcconfig
   ```

2. Install it with TestFlight. It goes over the internet, so Xcode never has to find your watch on the network. Create the app in App Store Connect, run `scripts/testflight.sh`, and install it from the TestFlight app on your iPhone; the watch app comes with it. Step by step: [docs/BUILDING.md](docs/BUILDING.md).

3. Pair: open AgentOverwatch on the watch, run `overwatch pair` on your Mac, and tap **Scan Code** in the iPhone app (or use the iPhone's Camera app). The iPhone app hands it to the watch, which pairs on its own.

Push notifications for your own build need your own APNs key, through your own relay or straight from the bridge: see [docs/BUILDING.md](docs/BUILDING.md#push-notifications). Without push, the watch still checks in about every 15 minutes, and instantly whenever the app is open.

## The `overwatch` CLI

```
overwatch init                  Create the config (~/.agent-overwatch/config.json) if it doesn't exist
overwatch dirs [add|remove]     Directories the watch can start threads in
overwatch agents [add|remove]   ACP agents the watch can start
overwatch daemon <cmd>          Run in the background: start | stop | restart | status | logs
overwatch start                 Or run in the foreground (Ctrl-C to stop)
overwatch doctor                Check the setup and explain how to fix problems
overwatch pair                  Pair a watch: scan the QR code with the iPhone app or its camera
overwatch pair --type           Or type the 12-digit code the watch shows
overwatch devices               List paired watches
overwatch revoke <id>           Revoke a paired watch (takes effect immediately)
overwatch push [status|test]    Push notifications: the setup and registered watches, or a test buzz
overwatch push setup <.p8>      Send push with your own APNs key instead of the relay
overwatch github [dir]          Your open PRs (in one directory's repo), as the watch sees them
overwatch linear [login|logout] Log in to Linear, or list your assigned issues
overwatch worktrees [clean]     Thread worktrees, or remove the ones with nothing to lose
overwatch token                 Print the admin token (for curl and the simulator)
overwatch --version             Print the version
```

Everything lives in `~/.agent-overwatch/`: the config, threads, paired devices, keys and, for the daemon, `bridge.log`. To update: `pnpm add -g @jacoblee93/agent-overwatch@latest && overwatch daemon restart` (or `npm install -g` the same package).

## More

- [Using it](docs/USAGE.md): the screens, approvals and questions, PRs and Linear, worktrees, notifications
- [Setup details](docs/SETUP.md): agents, tunnels, pairing, GitHub and Linear, complications and Siri, troubleshooting
- [Building the app](docs/BUILDING.md): your own copy, TestFlight, push
- [Security](docs/SECURITY.md): how pairing, mTLS and push are protected
- [Privacy](docs/PRIVACY.md): what the app and the push relay see
- [Development](DEVELOPMENT.md): repo layout, tests, the bridge API, releasing

MIT licensed: see [LICENSE](LICENSE).
