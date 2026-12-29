# Setup details

## Agents and directories

The watch can only start threads in directories you add, and only with agents you add.

```bash
cd ~/code/my-project && overwatch dirs add      # or: overwatch dirs add ~/code/other --name "Other"
overwatch dirs                                  # list
overwatch dirs remove my-project
```

Claude Code comes configured (`npx -y @agentclientprotocol/claude-agent-acp`, using your Claude Code login), plus a mock agent for trying things out (the simulator always offers it; a real watch only when it's the only agent). Add any program that speaks ACP over stdio; it runs directly (no shell), in the thread's directory:

```bash
overwatch agents add codex --name Codex -- npx -y @zed-industries/codex-acp
overwatch agents add deepagents --name "Deep Agents" -- dcode --acp
overwatch agents add gemini --name "Gemini CLI" -- gemini --experimental-acp
overwatch agents add box --name "Claude (sandbox)" -- ssh my-box npx -y @agentclientprotocol/claude-agent-acp
overwatch agents                                # list
overwatch agents remove gemini
```

**Deep Agents** (LangChain's open-source agent harness) runs as Deep Agents Code, its prebuilt coding agent ([deepagents-acp](https://reference.langchain.com/python/deepagents-acp)). Install it first:

```bash
uv tool install -U deepagents-code --with deepagents-acp
```

It reads model API keys from the environment (`ANTHROPIC_API_KEY` for Claude): put them in your shell profile, since the daemon runs through your login shell. Make sure `dcode` is on that PATH too (`uv tool update-shell` adds uv's tool folder). To pick a model, add it after the `--` in `provider:model` form, e.g. `-- dcode --acp --model anthropic:claude-sonnet-5`.

`--env KEY=VALUE` sets an environment variable for one agent (stored in the config, which is readable only by you; for secrets, prefer your shell profile). The bridge picks up changes to agents and directories within a second.

## Running the bridge

`overwatch daemon start` installs it as a login item that restarts if it crashes. It runs through your login shell, so agents get the same PATH and environment as in a terminal.

```bash
overwatch daemon status     # running? answering?
overwatch daemon logs       # follow ~/.agent-overwatch/bridge.log
overwatch daemon restart    # after updating
overwatch daemon stop       # stop it and remove it from login
```

`overwatch start` runs it in the foreground instead. Use one or the other.

## Reaching the bridge

The watch connects to the mTLS API (port 7879) and pairing (7880). TLS runs end to end from the watch to the bridge, so whatever's in between must forward raw TCP, not terminate TLS. The supported way is **Tailscale Funnel in raw-TCP mode**: free, nothing to host, and Tailscale can't read the traffic.

```bash
tailscale funnel --bg --tcp=443  tcp://localhost:7879
tailscale funnel --bg --tcp=8443 tcp://localhost:7880
```

- Funnel only allows public ports **443, 8443 and 10000**; use any two (e.g. `--tcp=10000` for the API if something else, like `tailscale serve`, has 443). The bridge reads `tailscale funnel status` when it starts, so it finds them on its own: run `overwatch daemon restart` after changing them. `overwatch pair` puts the pairing port in the QR code when it isn't 8443.
- Easier: `overwatch pair` checks both ports are forwarded, and offers to forward whichever is missing on a free port.
- Both must be forwarded: with only pairing public, a watch pairs and then can't connect. `overwatch doctor` checks this.
- `--bg` makes it permanent, as long as Tailscale runs: turn on **Launch at login** in Tailscale's settings (`overwatch doctor` warns if it's off).
- Funnel must be allowed for the machine in your tailnet policy.

Not using Tailscale? Anything that forwards raw TCP to those ports can work (a VM with the ports open, ngrok TLS passthrough, an SSH tunnel): set `"secure": { "publicURL": "https://<public-name>:<port>" }` (and `"hostname": "0.0.0.0"` to listen on all interfaces). That isn't the tested path, so `overwatch doctor` is your friend.

**Token-only hosts:** on your tailnet you can skip pairing: `tailscale serve --bg 7878`, then add the host on the watch with **Use token instead** and the admin token (`overwatch token`). That only works while the watch can reach your tailnet, through your iPhone.

| Port | What | Auth |
| --- | --- | --- |
| `7878` (`listen`) | Plain HTTP API for localhost tools, curl and the simulator | Admin token |
| `7879` (`secure.port`) | mTLS API for paired watches | Client certificate from the bridge's CA, plus a per-device token |
| `7880` (`secure.pairPort`) | Pairing | The one-time pairing code |

All listen on `127.0.0.1` unless you change `hostname`.

## Pairing

1. Open AgentOverwatch on the watch.
2. Run `overwatch pair` on your Mac. It shows a QR code.
3. In the iPhone app, tap **Scan Code** and point it at the code. (The iPhone's Camera app works too: tap **Open in AgentOverwatch**.) If it won't scan (some terminals stretch it), press **Enter** to open it as an image.

The code is good for 5 minutes, once. The iPhone hands it to the watch over Apple's encrypted watch link; if the watch app is closed, it's delivered when you open it. The watch then makes its own key (in the Secure Enclave on real hardware), gets a client certificate for it, and pins the bridge's CA. From then on it reaches the bridge from any network, with or without your iPhone.

Pairing an address the watch already knows re-pairs it in place, and the bridge revokes the certificate it replaces.

**Without the iPhone app:** run `overwatch pair --type`. On the watch, tap **Type a code instead** (or Hosts → **Add host**), enter the address `overwatch pair --type` prints (just the name, like `my-mac.tailnet.ts.net`) and tap **Pair**, then type the watch's 12-digit code on the Mac. If a host's certificate stops working later, its card on the watch offers **Pair again**.

`overwatch devices` lists paired watches, and `overwatch revoke <id>` cuts one off immediately.

## Push notifications

They work out of the box. The bridge sends them through the **AgentOverwatch relay** (`relay/`, a Cloudflare Worker that holds the app's APNs key; only an app's publisher can have one). The watch registers its push token with the relay for your bridge and gives the bridge an opaque handle, which the bridge can push to and nothing else. Requests are signed with the bridge's own key and rate-limited, and the relay stores no notification contents. `overwatch push` shows the setup, and `overwatch push test` buzzes your wrist.

**With your own APNs key** (for your own build of the app), the relay isn't used: create a key with Apple Push Notifications enabled at [developer.apple.com → Keys](https://developer.apple.com/account/resources/authkeys/add), download the `.p8`, and:

```bash
overwatch push setup ~/Downloads/AuthKey_ABC123DEFG.p8
overwatch daemon restart
```

It asks for your team ID the first time and keeps the key readable only by you. Add `"topic": "<your watch app's bundle ID>"` to the `push` entry, and `"relay": false` to stop the bridge talking to the relay at all. See [building.md](BUILDING.md#push-notifications) for the options.

## GitHub and Linear

Both use logins on your Mac; the watch never handles credentials.

- **GitHub** uses the [GitHub CLI](https://cli.github.com): install it and run `gh auth login`. The bridge never stores a token. A directory shows PRs when it's a checkout with a github.com `origin`; `overwatch github <dir>` shows what the watch will see.
- **Linear:** `overwatch linear login` opens Linear's page for creating a personal API key, then macOS's Keychain prompt to store it. `overwatch linear` shows your issues, and `overwatch linear logout` removes the key. `LINEAR_API_KEY` in your shell profile works too.

## Troubleshooting

**On the watch**, a card at the top of the home screen says what's wrong:

| Card | Meaning | Fix |
| --- | --- | --- |
| *This watch isn't paired anymore* | It was revoked, or the bridge's keys were reset | `overwatch pair` and scan again (it re-pairs in place), or **Pair again** with `overwatch pair --type` |
| *Not authorized* | The token was rejected | Pair again (token hosts: check `overwatch token`) |
| *Bridge identity changed* | The server's certificate isn't from the CA you paired with | `overwatch doctor`, then pair again if you reset the bridge |
| *Can't reach the bridge* | Network trouble, or the bridge isn't running | `overwatch daemon start`, `overwatch doctor`, check your tunnel |
| *This watch is offline* | No network on the watch | Wi-Fi, cellular, or bring your iPhone nearby |

**On the Mac**, `overwatch doctor` checks the Node version, file permissions, that the bridge is serving its own certificate on both ports, and that your public address reaches this bridge (if it shows a different certificate, use `tailscale funnel --tcp`, not plain `tailscale funnel`). `overwatch daemon logs` shows rejected connections and why.

**The watch can't reach a bridge that's up:** run `OVERWATCH_LOG_REQUESTS=1 overwatch start` and use the watch; every request on the mTLS port is logged, so you can see whether they arrive. An occasional `mTLS handshake rejected … ECONNRESET` is normal: the watch drops half-open connections when the app is suspended.

**An agent fails to start:** open the thread for its error (it includes the end of the agent's output). Usually it's a missing login or API key for that agent, or a command that isn't on the daemon's PATH.

## Files

Everything is in `~/.agent-overwatch/`: `config.json` (see `config.example.json` in the package), `threads.json`, `agent-settings.json`, `devices.json`, `push.json`, `relay-key.pem`, `pki/`, `worktrees/` and `bridge.log`.
